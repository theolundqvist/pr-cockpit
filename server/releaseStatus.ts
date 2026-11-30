import type { ReleaseStatusConfig } from "../shared/releaseStatusConfig.ts";
import { listActionWorkflows, listWorkflowRunsMatching, type WorkflowRunRow } from "./db.ts";
import { getViewerLogin, readRepositoryJson } from "./github.ts";
import { refreshWorkflowRuns } from "./runLogs.ts";

export type ReleaseLight = "green" | "red" | "running" | "unknown";

export interface ReleaseCommit {
  sha: string;
  title: string;
  at: string | null;
}

export interface ReleaseVerdict {
  sha: string;
  state: string;
  description: string;
  reason: string;
  url: string | null;
  at: string;
}

export interface ReleaseRun {
  id: number;
  name: string;
  headSha: string;
  status: string;
  conclusion: string | null;
  at: string | null;
  url: string | null;
}

export interface ReleaseItem {
  level: "High" | "Medium";
  section: string;
  text: string;
  pr: number | null;
  url: string;
}

export interface ReleaseStatus {
  configured: true;
  repo: string;
  checkedAt: string;
  staging: {
    light: ReleaseLight;
    branch: string;
    context: string;
    head: ReleaseCommit | null;
    verdict: ReleaseVerdict | null;
    previous: (ReleaseVerdict & { behind: number }) | null;
    stale: boolean;
    backendReleasedAt: string | null;
    error: string | null;
  };
  production: {
    light: ReleaseLight;
    branch: string;
    workflow: string;
    latest: ReleaseRun | null;
    deployed: ReleaseRun | null;
    backendReleasedAt: string | null;
    error: string | null;
  };
  release: {
    branch: string;
    viewer: string | null;
    pr: { number: number; title: string; url: string; headSha: string; updatedAt: string } | null;
    fresh: boolean | null;
    hold: string | null;
    items: ReleaseItem[];
    checked: number;
    error: string | null;
  };
  rows: ReleaseRow[];
}

export interface ReleaseRow {
  kind: "staging" | "production" | "signoff" | "item";
  light: ReleaseLight | null;
  stale: boolean;
  label: string;
  backendReleasedAt?: string | null;
  url: string | null;
}

const PREVIOUS_VERDICT_DEPTH = 5;
const CACHE_MS = 30_000;
const RECEIPT_SCAN = 500;
const PRODUCTION_RUN_SCAN = 40;
const DELIVERY_LOOKUPS = 8;
const STATUS_PAGES = 3;
// The receipt workflow's run name: staging-release/<lane>/<producer run>/<attempt>/<sha>/<state>/<version>.
const BACKEND_RECEIPT_RE = /^staging-release\/backend\/\d+\/\d+\/[0-9a-f]{40}\/success\/\d+\.\d+\.\d+(?:[.-][A-Za-z0-9]+)*$/;

type RestBranch = { commit: { sha: string; commit: { message: string; committer: { date: string } | null } } };
type RestStatus = { context: string; state: string; description: string | null; target_url: string | null; created_at: string };
export type RestCreatedStatus = RestStatus & { creator: { login: string; type: string } | null };
type RestCommit = { sha: string };
type RestPull = { number: number; title: string; html_url: string; body: string | null; updated_at: string; head: { ref: string; sha: string } };
type RestCheckRuns = { check_runs: Array<{ status: string; conclusion: string | null; started_at: string | null }> };

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const enc = encodeURIComponent;

async function branchHead(repo: string, branch: string): Promise<ReleaseCommit> {
  const body = await readRepositoryJson<RestBranch>(repo, `/repos/${repo}/branches/${enc(branch)}`);
  return {
    sha: body.commit.sha,
    title: body.commit.commit.message.split("\n", 1)[0] ?? "",
    at: body.commit.commit.committer?.date ?? null,
  };
}

async function commitVerdict(repo: string, sha: string, context: string): Promise<ReleaseVerdict | null> {
  const statuses = await readRepositoryJson<RestStatus[]>(repo, `/repos/${repo}/commits/${sha}/statuses?per_page=100`);
  const status = statuses.find((item) => item.context === context);
  if (!status) return null;
  const description = status.description ?? "";
  return { sha, state: status.state, description, reason: verdictReason(description), url: status.target_url, at: status.created_at };
}

export function verdictReason(description: string): string {
  return description.replace(/^\s*\w+:\s+/, "").split(/[;,]/, 1)[0]!.trim();
}

function verdictLight(state: string | undefined): ReleaseLight {
  if (state === "success") return "green";
  if (state === "failure" || state === "error") return "red";
  if (state === "pending") return "running";
  return "unknown";
}

const staticPath = (path: string): string => path.replace(/@.*$/, "");

// Only a successful run of the receipt workflow dispatched by the trusted sender confirms a staging backend
// deploy; producer runs that pass their own wait can still have a rollout that failed or was reverted.
export function latestBackendReceiptAt(
  runs: Pick<WorkflowRunRow, "workflow_path" | "event" | "actor_login" | "status" | "conclusion" | "display_title" | "created_at">[],
  path: string,
  sender: string,
): string | null {
  let latest: string | null = null;
  for (const run of runs) {
    if (staticPath(run.workflow_path) !== path || run.event !== "repository_dispatch" || run.actor_login !== sender) continue;
    if (run.status !== "completed" || run.conclusion !== "success" || !BACKEND_RECEIPT_RE.test(run.display_title)) continue;
    if (run.created_at && (!latest || run.created_at > latest)) latest = run.created_at;
  }
  return latest;
}

async function stagingBackendReleasedAt(config: ReleaseStatusConfig): Promise<string | null> {
  const path = config.staging_receipt_workflow;
  const sender = config.staging_receipt_sender;
  if (!path || !sender) return null;
  const workflow = listActionWorkflows([config.repo]).find((item) => item.path === path);
  if (workflow) await refreshWorkflowRuns(config.repo, workflow.workflow_id).catch(() => 0);
  return latestBackendReceiptAt(listWorkflowRunsMatching({ repo: config.repo, branch: "", workflows: [path] }, RECEIPT_SCAN), path, sender);
}

async function stagingStatus(config: ReleaseStatusConfig): Promise<ReleaseStatus["staging"]> {
  const base = { branch: config.staging_branch, context: config.staging_status_context };
  const backendReleasedAt = await stagingBackendReleasedAt(config).catch(() => null);
  try {
    const head = await branchHead(config.repo, config.staging_branch);
    const verdict = await commitVerdict(config.repo, head.sha, config.staging_status_context);
    let previous: ReleaseVerdict & { behind: number } | null = null;
    if (!verdict) {
      const commits = await readRepositoryJson<RestCommit[]>(
        config.repo,
        `/repos/${config.repo}/commits?sha=${head.sha}&per_page=${PREVIOUS_VERDICT_DEPTH + 1}`,
      );
      const verdicts = await Promise.all(
        commits.slice(1).map((commit) => commitVerdict(config.repo, commit.sha, config.staging_status_context)),
      );
      const behind = verdicts.findIndex((item) => item !== null && item.state !== "pending");
      if (behind >= 0) previous = { ...verdicts[behind]!, behind: behind + 1 };
    }
    return { ...base, light: verdictLight((verdict ?? previous)?.state), stale: !verdict, head, verdict, previous, backendReleasedAt, error: null };
  } catch (error) {
    return { ...base, light: "unknown", stale: true, head: null, verdict: null, previous: null, backendReleasedAt, error: errorText(error) };
  }
}

function storedRun(run: WorkflowRunRow): ReleaseRun {
  return {
    id: run.run_id,
    name: run.workflow_name,
    headSha: run.head_sha,
    status: run.status,
    conclusion: run.conclusion,
    at: run.updated_at ?? run.created_at,
    url: run.html_url,
  };
}

function runLight(run: ReleaseRun | null): ReleaseLight {
  if (!run) return "unknown";
  if (run.status !== "completed") return "running";
  if (run.conclusion === "success") return "green";
  if (run.conclusion === "failure" || run.conclusion === "timed_out" || run.conclusion === "startup_failure") return "red";
  return "unknown";
}

// Per commit: when the deploy workflow's GITHUB_TOKEN marked the backend delivered, or null once every run of that
// commit has settled without it. A desktop-only or failed run never sets the status, so it never counts.
const backendDeliveries = new Map<string, { at: string | null; runs: string }>();
const lastBackendRelease = new Map<string, string>();

export function backendDeliveredAt(
  statuses: RestCreatedStatus[],
  context: string,
  runs: Pick<WorkflowRunRow, "html_url">[],
): string | null {
  return statuses.find((status) =>
    status.context === context && status.state === "success"
    && status.creator?.login === "github-actions[bot]" && status.creator.type === "Bot"
    && runs.some((run) => run.html_url !== null
      && (status.target_url === run.html_url || status.target_url?.startsWith(`${run.html_url}/attempts/`))))?.created_at ?? null;
}

async function backendDelivered(repo: string, sha: string, context: string, runs: WorkflowRunRow[]): Promise<string | null> {
  for (let page = 1; page <= STATUS_PAGES; page++) {
    const statuses = await readRepositoryJson<RestCreatedStatus[]>(repo, `/repos/${repo}/commits/${sha}/statuses?per_page=100&page=${page}`);
    const delivered = backendDeliveredAt(statuses, context, runs);
    if (delivered) return delivered;
    if (statuses.length < 100) return null;
  }
  throw new Error(`${sha.slice(0, 7)} has more than ${STATUS_PAGES * 100} commit statuses`);
}

async function productionBackendReleasedAt(config: ReleaseStatusConfig, rows: WorkflowRunRow[], memoKey: string): Promise<string | null> {
  const context = config.production_backend_status;
  if (!context) return null;
  const bySha = new Map<string, WorkflowRunRow[]>();
  for (const row of rows) bySha.set(row.head_sha, [...(bySha.get(row.head_sha) ?? []), row]);
  let lookups = 0;
  try {
    for (const [sha, runs] of bySha) {
      const key = `${memoKey}\n${sha}`;
      const signature = runs.map((run) => `${run.run_id}.${run.run_attempt}.${run.status}`).join(",");
      let known = backendDeliveries.get(key);
      if (!known || (known.at === null && known.runs !== signature)) {
        if (lookups++ >= DELIVERY_LOOKUPS) break;
        known = { at: await backendDelivered(config.repo, sha, context, runs), runs: signature };
        if (known.at || runs.every((run) => run.status === "completed")) backendDeliveries.set(key, known);
      }
      if (known.at) {
        lastBackendRelease.set(memoKey, known.at);
        return known.at;
      }
    }
  } catch {
    // A failed lookup keeps the last confirmed release rather than dropping it.
  }
  return lastBackendRelease.get(memoKey) ?? null;
}

async function productionStatus(config: ReleaseStatusConfig): Promise<ReleaseStatus["production"]> {
  const base = { branch: config.production_branch, workflow: config.deploy_workflow };
  const memoKey = `${config.repo}\n${config.production_branch}\n${config.deploy_workflow}\n${config.production_backend_status}`;
  try {
    const workflow = listActionWorkflows([config.repo]).find((item) => item.path === config.deploy_workflow);
    if (!workflow) throw new Error(`${config.deploy_workflow} is not in the Actions catalog yet`);
    await refreshWorkflowRuns(config.repo, workflow.workflow_id);
    const rows = listWorkflowRunsMatching(
      { repo: config.repo, branch: config.production_branch, workflows: [config.deploy_workflow] },
      PRODUCTION_RUN_SCAN,
    ).filter((run) => staticPath(run.workflow_path) === config.deploy_workflow);
    const seen = new Set<number>();
    const runs = rows.filter((run) => !seen.has(run.run_id) && seen.add(run.run_id)).map(storedRun);
    const latest = runs[0] ?? null;
    const deployed = runs.find((run) => run.status === "completed" && run.conclusion === "success") ?? null;
    const backendReleasedAt = await productionBackendReleasedAt(config, rows, memoKey);
    return { ...base, light: runLight(latest), latest, deployed, backendReleasedAt, error: null };
  } catch (error) {
    const backendReleasedAt = config.production_backend_status ? lastBackendRelease.get(memoKey) ?? null : null;
    return { ...base, light: "unknown", latest: null, deployed: null, backendReleasedAt, error: errorText(error) };
  }
}

function githubSlug(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-");
}

function plainItemText(text: string): string {
  const plain = text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
  return plain.length > 220 ? `${plain.slice(0, 219)}…` : plain;
}

export function parseReleaseChecklist(
  body: string,
  viewer: string,
  prUrl: string,
): { hold: string | null; items: ReleaseItem[]; checked: number } {
  const slugs = new Map<string, number>();
  const mention = new RegExp(`@${viewer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i");
  const items: ReleaseItem[] = [];
  const holdLines: string[] = [];
  let checked = 0;
  let section = "";
  let risk: { level: ReleaseItem["level"]; anchor: string } | null = null;
  let inHold = false;
  let fenced = false;
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    if (/^>\s*\[!CAUTION\]/i.test(line)) {
      inHold = true;
      continue;
    }
    if (inHold) {
      if (line.startsWith(">")) {
        holdLines.push(line.replace(/^>\s?/, ""));
        continue;
      }
      inHold = false;
    }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const base = githubSlug(heading[2]!);
      const count = slugs.get(base) ?? 0;
      slugs.set(base, count + 1);
      const anchor = count === 0 ? base : `${base}-${count}`;
      const level = /^(high|medium) risk\b/i.exec(heading[2]!.trim())?.[1];
      if (heading[1]!.length <= 2) section = heading[2]!.trim();
      risk = level ? { level: level.toLowerCase() === "high" ? "High" : "Medium", anchor } : null;
      continue;
    }
    if (/^\s*<details\b/i.test(line)) {
      risk = null;
      continue;
    }
    const item = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (!risk || !item || !mention.test(item[2]!)) continue;
    if (item[1] !== " ") {
      checked++;
      continue;
    }
    items.push({
      level: risk.level,
      section,
      text: plainItemText(item[2]!),
      pr: Number(/#(\d+)/.exec(item[2]!)?.[1]) || null,
      url: `${prUrl}#${risk.anchor}`,
    });
  }
  const hold = holdLines.join(" ").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
  return { hold: hold || null, items, checked };
}

export function assessedReleaseHead(body: string): string | null {
  return /\brelease head \[`([0-9a-f]{7,40})`\]/i.exec(body)?.[1]?.toLowerCase() ?? null;
}

async function reviewPassed(repo: string, sha: string, check: string): Promise<boolean> {
  const body = await readRepositoryJson<RestCheckRuns>(
    repo,
    `/repos/${repo}/commits/${sha}/check-runs?check_name=${enc(check)}&filter=latest&per_page=20`,
  );
  const latest = body.check_runs.sort((a, b) => (b.started_at ?? "").localeCompare(a.started_at ?? ""))[0];
  return latest?.status === "completed" && latest.conclusion === "success";
}

async function releaseStatus(config: ReleaseStatusConfig): Promise<ReleaseStatus["release"]> {
  const base: ReleaseStatus["release"] = {
    branch: config.release_branch, viewer: null, pr: null, fresh: null, hold: null, items: [], checked: 0, error: null,
  };
  try {
    const head = `${config.repo.split("/")[0]}:${config.release_branch}`;
    const [pull] = await readRepositoryJson<RestPull[]>(config.repo, `/repos/${config.repo}/pulls?state=open&base=${enc(config.production_branch)}&head=${enc(head)}&per_page=1`);
    if (!pull) return base;
    base.pr = { number: pull.number, title: pull.title, url: pull.html_url, headSha: pull.head.sha, updatedAt: pull.updated_at };
    const body = pull.body ?? "";
    const assessed = assessedReleaseHead(body);
    const [viewer, fresh] = await Promise.all([
      getViewerLogin(),
      assessed !== null && pull.head.sha.toLowerCase().startsWith(assessed) && reviewPassed(config.repo, pull.head.sha, config.release_review_check),
    ]);
    const parsed = parseReleaseChecklist(body, viewer, pull.html_url);
    return {
      ...base,
      viewer,
      fresh,
      hold: parsed.hold,
      items: fresh ? parsed.items : [],
      checked: parsed.checked,
      error: null,
    };
  } catch (error) {
    return { ...base, error: errorText(error) };
  }
}

const link = (url: string | null | undefined): string | null => (url?.startsWith("https://") ? url : null);

function stagingRow({ light, stale, verdict, previous }: ReleaseStatus["staging"]): ReleaseRow {
  const shown = verdict ?? previous;
  const row = { kind: "staging" as const, light, stale, url: link(shown?.url) };
  const failed = shown?.reason ? `failed: ${shown.reason}` : "failed";
  if (stale) {
    if (light === "red") return { ...row, label: `Staging — checking · last ${failed}` };
    if (light === "green") return { ...row, label: "Staging — checking · last green" };
    return { ...row, label: "Staging — checking" };
  }
  if (light === "green") return { ...row, label: "Staging — green" };
  if (light === "red") return { ...row, label: `Staging — ${failed}` };
  if (light === "running") return { ...row, label: "Staging — checking" };
  return { ...row, label: "Staging — unknown" };
}

function productionRow({ light, deployed }: ReleaseStatus["production"], url: string | null): ReleaseRow {
  const row = { kind: "production" as const, light, stale: false, url };
  if (light === "red") return { ...row, label: "Production — deploy failed" };
  if (light === "running") return { ...row, label: "Production — deploy in progress" };
  if (deployed) return { ...row, label: `Production — deployed ${deployed.headSha.slice(0, 7)}` };
  return { ...row, label: "Production — unknown" };
}

export function releaseRows(status: Omit<ReleaseStatus, "rows">): ReleaseRow[] {
  const checkedAt = Date.parse(status.checkedAt);
  function withRelease(row: ReleaseRow, backendReleasedAt: string | null): ReleaseRow {
    const overdue = backendReleasedAt !== null && checkedAt - Date.parse(backendReleasedAt) > 3_600_000;
    return { ...row, backendReleasedAt, ...(overdue && { light: "red", stale: false }) };
  }
  const cutUrl = status.release.pr ? `prcockpit://pr/${status.repo}/${status.release.pr.number}` : null;
  const rows = [
    withRelease(stagingRow(status.staging), status.staging.backendReleasedAt),
    withRelease(productionRow(status.production, cutUrl), status.production.backendReleasedAt),
  ];
  const items = status.release.items;
  if (!items.length) return rows;
  rows.push({ kind: "signoff", light: null, stale: false, label: `Your sign-off — ${items.length} medium/high`, url: link(items[0]!.url) });
  if (items.length > 1) {
    for (const item of items) {
      rows.push({ kind: "item", light: null, stale: false, label: `${item.level} · ${item.pr ? `#${item.pr}` : item.section}`, url: link(item.url) });
    }
  }
  return rows;
}

let cached: { key: string; at: number; value: Promise<ReleaseStatus> } | null = null;

export function readReleaseStatus(config: ReleaseStatusConfig, now = Date.now()): Promise<ReleaseStatus> {
  const key = JSON.stringify(config);
  if (cached && cached.key === key && now - cached.at < CACHE_MS) return cached.value;
  const value = (async (): Promise<ReleaseStatus> => {
    const [staging, production, release] = await Promise.all([
      stagingStatus(config),
      productionStatus(config),
      releaseStatus(config),
    ]);
    const status = { configured: true as const, repo: config.repo, checkedAt: new Date().toISOString(), staging, production, release };
    return { ...status, rows: releaseRows(status) };
  })();
  cached = { key, at: now, value };
  value.catch(() => {
    if (cached?.value === value) cached = null;
  });
  return value;
}
