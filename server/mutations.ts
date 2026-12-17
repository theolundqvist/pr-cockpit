import { codeScanningAlertNumber, isCodeScanningThread, validateCodeScanningDismissal } from "../shared/codeScanning.js";
import { revisionTaskChanges, setTasksByKey, taskChanges, taskStates } from "../shared/taskList.js";
import {
  deleteGreptileRequest,
  deleteMutation,
  deleteSupersededFailedMerges,
  getCachedPrDetail,
  getMutation,
  getPr,
  insertGreptileRequest,
  insertMutation,
  listMutationsForPr,
  listRefreshingMutations,
  listPendingMutations,
  setAutoMergeArmed,
  setMutationRefreshing,
  setMutationState,
  type MutationRow,
} from "./db.ts";
import type { PrDetail } from "./review.ts";
import { writesFor } from "./providers.ts";
import { isGitLab, reviewFeatures, validRepo } from "../shared/repository.ts";
import {
  addPendingInlineComment,
  deletePendingReviewComment,
  discardPendingReview,
  editPendingReviewComment,
  fetchPullRequestBodyRevision,
  setGithubAutoMerge,
  setCodeScanningAlertResolved,
  findCodeScanningAlert,
  submitPendingReview,
  updatePullRequestBody,
} from "./github.ts";
import { withGithubUsageSource } from "./githubUsage.ts";
import { pollOnce, refreshPr } from "./poller.ts";
import { prKeyOf } from "./prKey.ts";
import { killFixerAgent, launchFixerAgent } from "./agents.ts";
import { refreshRepoUsers } from "./repoUsers.ts";
import { isMergeMethod, isMergeMethodSource, mergeAllowedNow, MERGEABLE_NOW_STATES, mergeWithLearning, mergeWithSelection, type MergeMethod, type MergeMethodSource } from "./mergeMethod.ts";
import { pendingReviewsEnabled } from "./settings.ts";
import { invalidateInbox } from "./rendererInvalidation.ts";
import { trackStep } from "./usageStats.ts";
import { requestsGreptile } from "./greptileBudget.ts";
import { awaitStackMerge, linkStack, StackMergeError, startStackMerge, type ReviewedStack } from "./stacks.ts";

export type TaskIntent = { key: string; checked: boolean };

export function isTaskIntent(value: unknown): value is TaskIntent {
  return !!value && typeof value === "object"
    && "key" in value && typeof value.key === "string" && value.key.length > 0
    && "checked" in value && typeof value.checked === "boolean";
}

export type MutationPayload =
  | { kind: "comment"; body: string; commentNodeId?: string }
  | { kind: "reply-to-thread"; rootCommentId: number; body: string }
  | { kind: "resolve-thread"; threadId: string; resolved: boolean; codeScanningDismissal?: { reason: string; comment?: string } }
  | { kind: "review-verdict"; headSha?: string; event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body: string; pendingReviewId?: number }
  | { kind: "merge"; force: boolean; baseRef: string; headSha: string; method: MergeMethod; source: MergeMethodSource }
  | { kind: "stack-link"; pullRequests: number[] }
  | ({ kind: "stack-merge"; request?: { uuid: string } } & ReviewedStack)
  | { kind: "update-branch" }
  | { kind: "ready-for-review" }
  | { kind: "convert-to-draft" }
  | { kind: "close" }
  | { kind: "reopen" }
  // With `tasks`, `body` is only the client's preview.
  | { kind: "edit-body"; body: string; tasks?: TaskIntent[] }
  | { kind: "edit-title"; title: string }
  | { kind: "edit-base"; base: string }
  | { kind: "auto-merge"; enable: boolean }
  | { kind: "github-auto-merge"; enable: true; method: MergeMethod }
  | { kind: "github-auto-merge"; enable: false }
  | { kind: "inline-comment"; headSha?: string; path: string; line: number; side: "LEFT" | "RIGHT"; startLine?: number; startSide?: "LEFT" | "RIGHT"; body: string }
  | { kind: "pending-inline-comment"; headSha: string; path: string; line: number; side: "LEFT" | "RIGHT"; startLine?: number; startSide?: "LEFT" | "RIGHT"; body: string }
  | { kind: "edit-pending-comment"; reviewId: number; commentId: number; body: string }
  | { kind: "delete-pending-comment"; reviewId: number; commentId: number }
  | { kind: "discard-pending-review"; reviewId: number }
  | { kind: "assign"; logins: string[] }
  | { kind: "unassign"; logins: string[] }
  | { kind: "request-reviewers"; logins: string[] }
  | { kind: "unrequest-reviewers"; logins: string[] }
  | { kind: "add-labels"; labels: string[] }
  | { kind: "remove-labels"; labels: string[] };
const MUTATION_REFRESH_RETRY_MS = 30_000;
const mutationRefreshTimers = new Map<number, Timer>();

function cancelMutationRefresh(id: number): void {
  clearTimeout(mutationRefreshTimers.get(id));
  mutationRefreshTimers.delete(id);
}
function scheduleMutationRefresh(id: number, retry: () => Promise<void>): void {
  cancelMutationRefresh(id);
  const timer = setTimeout(() => {
    mutationRefreshTimers.delete(id);
    void retry();
  }, MUTATION_REFRESH_RETRY_MS);
  timer.unref();
  mutationRefreshTimers.set(id, timer);
}

const KNOWN_KINDS: ReadonlySet<string> = new Set([
  "comment",
  "reply-to-thread",
  "resolve-thread",
  "review-verdict",
  "merge",
  "stack-link",
  "stack-merge",
  "update-branch",
  "ready-for-review",
  "convert-to-draft",
  "close",
  "reopen",
  "edit-body",
  "edit-title",
  "edit-base",
  "auto-merge",
  "github-auto-merge",
  "inline-comment",
  "pending-inline-comment",
  "edit-pending-comment",
  "delete-pending-comment",
  "discard-pending-review",
  "assign",
  "unassign",
  "request-reviewers",
  "unrequest-reviewers",
  "add-labels",
  "remove-labels",
]);

const PENDING_KINDS: Record<string, true> = {
  "pending-inline-comment": true,
  "edit-pending-comment": true,
  "delete-pending-comment": true,
  "discard-pending-review": true,
};
function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isStackLinkList(value: unknown): value is number[] {
  return Array.isArray(value) && value.length >= 2 && value.every(positiveId) && new Set(value).size === value.length;
}

function validPendingLocation(value: {
  line?: unknown;
  side?: unknown;
  startLine?: unknown;
  startSide?: unknown;
}): boolean {
  if (!positiveId(value.line) || (value.side !== "LEFT" && value.side !== "RIGHT")) return false;
  if (value.startLine === undefined) return value.startSide === undefined;
  return positiveId(value.startLine)
    && (value.startSide === undefined || value.startSide === "LEFT" || value.startSide === "RIGHT");
}

function assertMutationPayload(value: unknown): asserts value is MutationPayload {
  if (!value || typeof value !== "object" || !("kind" in value) || typeof value.kind !== "string" || !KNOWN_KINDS.has(value.kind)) {
    throw new Error("invalid mutation payload");
  }
  if (value.kind === "resolve-thread") {
    if (!("threadId" in value) || typeof value.threadId !== "string" || !value.threadId
      || !("resolved" in value) || typeof value.resolved !== "boolean") {
      throw new Error("thread resolution requires a thread ID and resolved boolean");
    }
    if ("codeScanningDismissal" in value && value.codeScanningDismissal !== undefined) validateCodeScanningDismissal(value.codeScanningDismissal);
  }
  if (value.kind === "merge") {
    if (!("force" in value) || typeof value.force !== "boolean" ||
      !("baseRef" in value) || typeof value.baseRef !== "string" || !value.baseRef ||
      !("method" in value) || !isMergeMethod(value.method) ||
      !("source" in value) || !isMergeMethodSource(value.source) || (value.source === "default" && value.method !== "squash")) {
      throw new Error("merge requires a valid branch and method snapshot");
    }
    // A window still running the previous build sends no head, which would merge whatever was pushed since review.
    if (!("headSha" in value)) throw new Error("Cockpit was updated; reload the window before merging");
    if (typeof value.headSha !== "string" || !/^[0-9a-f]{40}$/i.test(value.headSha)) throw new Error("merge requires the reviewed head SHA");
  }
  if (value.kind === "stack-link" && !("pullRequests" in value && isStackLinkList(value.pullRequests))) {
    throw new Error("linking a stack requires two or more distinct pull request numbers, bottom to top");
  }
  if (value.kind === "stack-merge") {
    if ("force" in value) throw new Error("a stack merge cannot bypass merge requirements");
    if ("bypassRules" in value && value.bypassRules !== true) throw new Error("bypassRules must be true or omitted");
    if (!("stack" in value) || !positiveId(value.stack)
      || !("baseRef" in value) || typeof value.baseRef !== "string" || !value.baseRef
      || !("method" in value) || !isMergeMethod(value.method)
      || !("layers" in value) || !Array.isArray(value.layers) || value.layers.length === 0
      || !value.layers.every((layer: unknown) => !!layer && typeof layer === "object"
        && "number" in layer && positiveId(layer.number)
        && "headSha" in layer && typeof layer.headSha === "string" && /^[0-9a-f]{40}$/i.test(layer.headSha))) {
      throw new Error("a stack merge requires the stack, its base, a method, and the reviewed head of every layer");
    }
  }
  if (value.kind === "github-auto-merge") {
    if (!("enable" in value) || typeof value.enable !== "boolean") throw new Error("GitHub auto-merge requires enable");
    if (value.enable && (!("method" in value) || !isMergeMethod(value.method))) {
      throw new Error("enabling GitHub auto-merge requires a valid merge method");
    }
    if (!value.enable && "method" in value) throw new Error("disabling GitHub auto-merge must not include a merge method");
  }
  if (value.kind === "review-verdict" && "pendingReviewId" in value && value.pendingReviewId !== undefined && !positiveId(value.pendingReviewId)) {
    throw new Error("pending review verdict requires a valid review ID");
  }
  if (value.kind === "pending-inline-comment") {
    if (!("headSha" in value) || typeof value.headSha !== "string" || !/^[0-9a-f]{40}$/i.test(value.headSha)
      || !("path" in value) || typeof value.path !== "string" || !value.path
      || !("body" in value) || typeof value.body !== "string" || !value.body.trim()
      || !validPendingLocation(value)) {
      throw new Error("pending inline comment requires a head SHA, body, and valid diff location");
    }
  }
  if (value.kind === "edit-pending-comment") {
    if (!("reviewId" in value) || !positiveId(value.reviewId)
      || !("commentId" in value) || !positiveId(value.commentId)
      || !("body" in value) || typeof value.body !== "string" || !value.body.trim()) {
      throw new Error("editing a pending comment requires valid review and comment IDs and a body");
    }
  }
  if (value.kind === "delete-pending-comment") {
    if (!("reviewId" in value) || !positiveId(value.reviewId) || !("commentId" in value) || !positiveId(value.commentId)) {
      throw new Error("deleting a pending comment requires valid review and comment IDs");
    }
  }
  if (value.kind === "discard-pending-review" && (!("reviewId" in value) || !positiveId(value.reviewId))) {
    throw new Error("discarding a pending review requires a valid review ID");
  }
  // A window still running the previous build sends `task`; without this it would publish its stale preview.
  if (value.kind === "edit-body" && "task" in value) throw new Error("Cockpit was updated; reload the window before ticking checkboxes");
  if (value.kind === "edit-body" && "tasks" in value && value.tasks !== undefined
    && !(Array.isArray(value.tasks) && value.tasks.length > 0 && value.tasks.every(isTaskIntent))) {
    throw new Error("task edits require task keys and checked booleans");
  }
}

// Mutations the CLI queued in this process; the origin is not persisted, so it is unknown after a restart.
const cliMutations = new Set<number>();

export function enqueueMutation(params: {
  repo: string;
  number: number;
  payload: MutationPayload;
  allowPendingReviews?: boolean;
  cli?: boolean;
}): number {
  assertMutationPayload(params.payload);
  if ((PENDING_KINDS[params.payload.kind]
    || (params.payload.kind === "review-verdict" && params.payload.pendingReviewId !== undefined))
    && !(params.allowPendingReviews || pendingReviewsEnabled())) {
    throw new Error("pending reviews are disabled");
  }
  if (!validRepo(params.repo)) throw new Error(`invalid repo ${params.repo}`);
  assertSupportedMutation(params.repo, params.payload);
  if (params.payload.kind === "edit-title" && !params.payload.title.trim()) {
    throw new Error("pull request title cannot be empty");
  }
  if (params.payload.kind === "edit-base" && !params.payload.base.trim()) {
    throw new Error("base branch cannot be empty");
  }
  if (params.payload.kind === "stack-link" && params.payload.pullRequests[0] !== params.number) {
    throw new Error("a stack link is filed on its bottom pull request");
  }
  if (params.payload.kind === "stack-merge" && params.payload.layers.at(-1)!.number !== params.number) {
    throw new Error("a stack merge is filed on the layer it merges through");
  }
  if (params.payload.kind === "resolve-thread") requireResolutionThread(params.repo, params.number, params.payload);
  const createdAt = new Date().toISOString();
  const id = insertMutation({
    repo: params.repo,
    number: params.number,
    kind: params.payload.kind,
    payload_json: JSON.stringify(params.payload),
    created_at: createdAt,
  });
  if (requestsGreptile(params.payload)) insertGreptileRequest({ mutation_id: id, repo: params.repo, number: params.number, created_at: createdAt });
  if (params.cli) cliMutations.add(id);
  if (params.payload.kind === "merge") {
    deleteSupersededFailedMerges(params.repo, params.number, id);
    invalidateInbox();
  }
  kickWorker();
  return id;
}

export function mutationsForPr(repo: string, number: number): MutationRow[] {
  return listMutationsForPr(repo, number);
}

// Inbox rows flag PRs whose latest merge attempt failed, so leaving the failed state refreshes them.
export function retryMutation(id: number): void {
  cancelMutationRefresh(id);
  setMutationState(id, "pending", null);
  invalidateInbox();
  kickWorker();
}

export function discardMutation(id: number): void {
  cancelMutationRefresh(id);
  cliMutations.delete(id);
  deleteMutation(id);
  deleteGreptileRequest(id);
  invalidateInbox();
}

// untracked PRs opened in the detail view live in pr_detail_cache, not the tracked prs table
function requirePrRef(repo: string, number: number): { headSha: string; nodeId: string; mergeStateStatus: string } {
  const pr = getPr(repo, number);
  if (pr) return { headSha: pr.head_sha, nodeId: (JSON.parse(pr.detail_json) as { id: string }).id, mergeStateStatus: pr.merge_state_status };
  const cached = getCachedPrDetail(repo, number);
  if (!cached) throw new Error(`no cached PR for ${repo}#${number}`);
  const detail = JSON.parse(cached.detail_json) as PrDetail;
  return { headSha: cached.head_sha, nodeId: detail.id, mergeStateStatus: detail.mergeStateStatus };
}

// Reads the freshest cached base after refreshes and for preference writes.
export function currentBaseRef(repo: string, number: number): string {
  const pr = getPr(repo, number);
  if (pr?.base_ref) return pr.base_ref;
  const detail: unknown = JSON.parse(getCachedPrDetail(repo, number)?.detail_json ?? "null");
  if (detail && typeof detail === "object" && "baseRefName" in detail && typeof detail.baseRefName === "string" && detail.baseRefName) {
    return detail.baseRefName;
  }
  // never guess: learned merge methods are keyed on the base, and a wrongly squashed
  // merge-commit-only branch is exactly what this policy exists to prevent
  throw new Error(`no base ref known for ${repo}#${number} - cannot pick merge method`);
}

function requireResolutionThread(repo: string, number: number, payload: Extract<MutationPayload, { kind: "resolve-thread" }>) {
  const detail = JSON.parse(getPr(repo, number)?.detail_json ?? getCachedPrDetail(repo, number)?.detail_json ?? "null") as PrDetail | null;
  const thread = detail?.reviewThreads?.nodes.find((thread) => thread.id === payload.threadId);
  if (!thread) throw new Error("Review thread is not cached; refresh the PR before resolving it");
  if (payload.resolved && isCodeScanningThread(thread)) validateCodeScanningDismissal(payload.codeScanningDismissal);
  if (!isCodeScanningThread(thread) && payload.codeScanningDismissal !== undefined) throw new Error("CodeQL dismissal is only available for security-bot threads");
  return thread;
}

const TASK_WRITE_EDITS = 20;
const TASK_WRITE_ROUNDS = 5;
const TASK_WRITE_LOOKUP_DELAYS_MS = [250, 500, 1000];

// GitHub's edit history can trail a description write it already acknowledged, and can list an edit before its
// text; only `deletedAt` marks an edit whose text is gone.
async function readTaskWrite(repo: string, number: number, cursor: string | null, body: string) {
  for (let attempt = 0; ; attempt++) {
    const revision = await fetchPullRequestBodyRevision(repo, number, TASK_WRITE_EDITS);
    const seen = cursor === null ? revision.edits.length : revision.edits.findIndex((edit) => edit.id === cursor);
    if (seen < 0 || (cursor === null && revision.totalEdits > revision.edits.length)) {
      throw new Error("Description changed too often to confirm the checkbox write; reload and check the checklist");
    }
    const since = revision.edits.slice(0, seen).reverse();
    const ours = since.findLastIndex((edit) => edit.body === body);
    const overwritten = since.slice(0, Math.max(ours, 0));
    if (overwritten.some((edit) => edit.deletedAt !== null)) {
      throw new Error("A hidden description edit overlapped the checkbox write; reload and check the checklist");
    }
    const readable = overwritten.flatMap((edit) => edit.body ?? []);
    if (ours >= 0 && readable.length === overwritten.length) {
      return {
        revision,
        earlier: revision.edits.slice(seen).reverse().flatMap((edit) => edit.body ?? []),
        overwritten: readable,
        latest: ours === since.length - 1,
      };
    }
    const delay = TASK_WRITE_LOOKUP_DELAYS_MS[attempt];
    if (delay === undefined) {
      throw new Error(ours < 0
        ? "GitHub has not recorded the checkbox write in the description history; reload and check the checklist"
        : "GitHub has not recorded an edit that overlapped the checkbox write; reload and check the checklist");
    }
    await Bun.sleep(delay);
  }
}

// GitHub keeps the last description write whole. An edit that lands between our read and our write is
// overwritten, so its own checkbox changes, and its text when ours is the newest write, are carried into
// another write, as GitHub's own task lists do.
async function writeTasks(repo: string, number: number, writes: TaskIntent[]): Promise<string> {
  const read = await fetchPullRequestBodyRevision(repo, number, 1);
  let base = read.body;
  let head = read.body;
  let cursor = read.edits[0]?.id ?? null;
  const carried = new Map<string, TaskIntent>();
  for (let round = 0; round < TASK_WRITE_ROUNDS; round++) {
    const { body, missing } = setTasksByKey(base, [...carried.values(), ...writes]);
    if (missing.some((task) => writes.includes(task))) throw new Error("Checklist changed on GitHub; discard and reload before ticking again");
    if (body === base) return body;
    await updatePullRequestBody(repo, number, body);
    const write = await readTaskWrite(repo, number, cursor, body);
    const earlier = [...write.earlier, head];
    let previous = head;
    let text: string | null = null;
    let overwrote = false;
    for (const edit of write.overwritten) {
      if (edit === previous) continue;
      const own = revisionTaskChanges(earlier, edit);
      for (const change of own ?? taskChanges(previous, edit)) carried.set(change.key, change);
      if (own === null) text = edit;
      overwrote = true;
      earlier.push(edit);
      previous = edit;
    }
    if (write.latest && !overwrote) return body;
    base = !write.latest ? write.revision.body : text === null ? body : setTasksByKey(text, taskStates(body)).body;
    head = write.revision.body;
    cursor = write.revision.edits[0]?.id ?? cursor;
  }
  throw new Error("Description kept changing during the checkbox write; reload and check the checklist");
}

function assertSupportedMutation(repo: string, payload: MutationPayload) {
  const features = reviewFeatures(repo);
  if (!features.pendingReviews && (PENDING_KINDS[payload.kind] || (payload.kind === "review-verdict" && payload.pendingReviewId !== undefined))) {
    throw new Error("Post GitLab comments directly instead of starting a pending review.");
  }
  if (isGitLab(repo) && (payload.kind === "inline-comment" || (payload.kind === "review-verdict" && payload.event === "APPROVE")) && !/^[0-9a-f]{40}$/i.test(payload.headSha ?? "")) {
    throw new Error("Review the current GitLab head before submitting.");
  }
  if (!features.nativeAutoMerge && (payload.kind === "github-auto-merge" || payload.kind === "auto-merge")) throw new Error("GitHub auto-merge requires a GitHub repository.");
  if (isGitLab(repo) && (payload.kind === "stack-link" || payload.kind === "stack-merge")) throw new Error("Stacks require a GitHub repository.");
  if (!features.taskEdits && payload.kind === "edit-body" && payload.tasks) throw new Error("Edit the GitLab description to change its checklist.");
  if (!features.rebaseMerge && payload.kind === "merge" && payload.method === "rebase") throw new Error("GitLab controls the merge strategy.");
  if (!features.requestChanges && payload.kind === "review-verdict" && payload.event === "REQUEST_CHANGES") throw new Error("Leave a comment on GitLab instead.");
}

// returns whether this mutation took the PR out of the open set (merge/close), so the caller polls broadly
async function executeMutation(row: MutationRow): Promise<boolean> {
  const payload: unknown = JSON.parse(row.payload_json);
  assertMutationPayload(payload);
  assertSupportedMutation(row.repo, payload);
  const remote = writesFor(row.repo);
  switch (payload.kind) {
    case "comment": {
      const commentNodeId = await remote.postIssueComment(row.repo, row.number, payload.body);
      row.payload_json = JSON.stringify({ ...payload, commentNodeId });
      return false;
    }
    case "reply-to-thread":
      await remote.postReviewCommentReply(row.repo, row.number, payload.rootCommentId, payload.body);
      return false;
    case "resolve-thread": {
      const thread = requireResolutionThread(row.repo, row.number, payload);
      const alertNumber = isGitLab(row.repo) ? null : codeScanningAlertNumber(thread, row.repo)
        ?? (isCodeScanningThread(thread) && thread ? await findCodeScanningAlert(row.repo, row.number, thread.path, thread.line) : null);
      if (alertNumber) await setCodeScanningAlertResolved(row.repo, alertNumber, payload.resolved, payload.codeScanningDismissal);
      await remote.setThreadResolved(row.repo, payload.threadId, payload.resolved);
      return false;
    }
    case "review-verdict": {
      const pr = getPr(row.repo, row.number);
      const viewerLogin = await remote.getViewerLogin();
      let event = payload.event;
      let body = payload.body;
      if (event !== "COMMENT" && pr?.author === viewerLogin) {
        if (isGitLab(row.repo)) throw new Error("You cannot approve your own merge request.");
        const prefix = event === "APPROVE" ? "**APPROVED**" : "**CHANGES REQUESTED**";
        body = body ? `${prefix}\n\n${body}` : prefix;
        event = "COMMENT";
      }
      if (payload.pendingReviewId === undefined) {
        await remote.postReview(row.repo, row.number, event, body, payload.headSha);
      }
      else await submitPendingReview(row.repo, row.number, payload.pendingReviewId, event, body);
      return false;
    }
    case "merge": {
      // Force skips Cockpit's own merge gate; GitHub still decides whether the merge is allowed.
      await refreshPr(row.repo, row.number, "mutation recovery");
      const currentBase = currentBaseRef(row.repo, row.number);
      if (currentBase !== payload.baseRef) {
        throw new Error(`PR retargeted from ${payload.baseRef} to ${currentBase}; confirm the merge method again`);
      }
      const pr = requirePrRef(row.repo, row.number);
      if (pr.headSha !== payload.headSha) {
        throw new Error(`PR head moved from ${payload.headSha.slice(0, 7)} to ${pr.headSha.slice(0, 7)}; review the new head before merging`);
      }
      if (!payload.force && !mergeAllowedNow(row.repo, { merge_state_status: pr.mergeStateStatus })) {
        throw new Error(`Cockpit merge gate rejected ${pr.mergeStateStatus}`);
      }
      await mergeWithSelection(row.repo, row.number, payload.baseRef, payload.method, payload.source, payload.headSha);
      return true;
    }
    case "stack-link":
      await linkStack(row.repo, payload.pullRequests);
      return false;
    case "stack-merge": {
      const uuid = await startStackMerge(row.repo, row.number, payload);
      row.payload_json = JSON.stringify({ ...payload, request: uuid === null ? undefined : { uuid } });
      return true;
    }
    case "update-branch":
      await remote.updatePullRequestBranch(row.repo, row.number);
      return false;
    case "ready-for-review": {
      await remote.markPullRequestReadyForReview(row.repo, requirePrRef(row.repo, row.number).nodeId);
      return false;
    }
    case "convert-to-draft":
      await remote.convertPullRequestToDraft(row.repo, requirePrRef(row.repo, row.number).nodeId);
      return false;
    case "close":
      await remote.closePullRequest(row.repo, row.number);
      return true;
    case "reopen":
      await remote.reopenPullRequest(row.repo, row.number);
      return false;
    case "edit-body": {
      if (!payload.tasks) {
        await remote.updatePullRequestBody(row.repo, row.number, payload.body);
        return false;
      }
      // Ticks queued behind this one join its write; accepted ticks still awaiting the cache join its confirmation.
      const queued: Array<{ id: number; state: string; tasks: TaskIntent[] }> = [];
      for (const other of listMutationsForPr(row.repo, row.number)) {
        if (other.id === row.id || other.kind !== "edit-body" || (other.state !== "pending" && other.state !== "refreshing")) continue;
        const otherPayload: unknown = JSON.parse(other.payload_json);
        assertMutationPayload(otherPayload);
        if (otherPayload.kind !== "edit-body") continue;
        // A whole-description edit queued later must still land after every tick before it.
        if (!otherPayload.tasks) {
          if (other.state === "pending") break;
          continue;
        }
        queued.push({ id: other.id, state: other.state, tasks: otherPayload.tasks });
      }
      const writes = [...payload.tasks, ...queued.filter((other) => other.state === "pending").flatMap((other) => other.tasks)];
      const body = await writeTasks(row.repo, row.number, writes);
      const confirmed = [...queued.filter((other) => other.state === "refreshing").flatMap((other) => other.tasks), ...writes];
      row.payload_json = JSON.stringify({ ...payload, body, tasks: [...new Map(confirmed.map((task) => [task.key, task])).values()] });
      for (const other of queued) {
        cancelMutationRefresh(other.id);
        deleteMutation(other.id);
      }
      return false;
    }
    case "edit-title":
      await remote.updatePullRequestTitle(row.repo, row.number, payload.title);
      return false;
    case "edit-base":
      await remote.updatePullRequestBase(row.repo, row.number, payload.base);
      return false;
    case "inline-comment": {
      const headSha = payload.headSha ?? requirePrRef(row.repo, row.number).headSha;
      await remote.postInlineComment(row.repo, row.number, headSha, payload);
      return false;
    }
    case "pending-inline-comment":
      await addPendingInlineComment(row.repo, row.number, payload.headSha, {
        path: payload.path,
        line: payload.line,
        side: payload.side,
        ...(payload.startLine === undefined
          ? {}
          : { startLine: payload.startLine, startSide: payload.startSide ?? payload.side }),
        body: payload.body,
      });
      return false;
    case "edit-pending-comment":
      await editPendingReviewComment(row.repo, row.number, payload.reviewId, payload.commentId, payload.body);
      return false;
    case "delete-pending-comment":
      await deletePendingReviewComment(row.repo, row.number, payload.reviewId, payload.commentId);
      return false;
    case "discard-pending-review":
      await discardPendingReview(row.repo, row.number, payload.reviewId);
      return false;
    // Cockpit bot auto-merge: a fixer agent waits/fixes, then the supervisor merges.
    case "auto-merge": {
      const pr = getPr(row.repo, row.number);
      if (!pr) throw new Error(`no cached PR for ${row.repo}#${row.number}`);
      if (payload.enable) {
        if (!pr.is_draft && MERGEABLE_NOW_STATES.has(pr.merge_state_status)) {
          await mergeWithLearning(row.repo, row.number, pr.base_ref);
          return true;
        }
        await launchFixerAgent(row.repo, row.number);
        setAutoMergeArmed(row.repo, row.number, true);
        return false;
      }
      killFixerAgent(row.repo, row.number);
      setAutoMergeArmed(row.repo, row.number, false);
      return false;
    }
    case "github-auto-merge":
      await setGithubAutoMerge(requirePrRef(row.repo, row.number).nodeId, payload.enable ? payload.method : null);
      return false;
    case "assign":
      await remote.addAssignees(row.repo, row.number, payload.logins);
      return false;
    case "unassign":
      await remote.removeAssignees(row.repo, row.number, payload.logins);
      return false;
    case "request-reviewers":
      await remote.requestReviewers(row.repo, row.number, payload.logins);
      return false;
    case "unrequest-reviewers":
      await remote.removeRequestedReviewers(row.repo, row.number, payload.logins);
      return false;
    case "add-labels":
      await remote.addLabels(row.repo, row.number, payload.labels);
      return false;
    case "remove-labels":
      await remote.removeLabels(row.repo, row.number, payload.labels);
      return false;
  }
}

function sameGithubText(left: string, right: string): boolean {
  return left.replaceAll("\r\n", "\n").trimEnd() === right.replaceAll("\r\n", "\n").trimEnd();
}

function mutationReflected(row: Pick<MutationRow, "repo" | "number" | "payload_json" | "created_at">): boolean {
  const payload: unknown = JSON.parse(row.payload_json);
  assertMutationPayload(payload);
  if (payload.kind !== "comment" && payload.kind !== "edit-body" && payload.kind !== "resolve-thread") return true;
  const tracked = getPr(row.repo, row.number);
  const cached = getCachedPrDetail(row.repo, row.number);
  const snapshot = !tracked ? cached : cached && cached.fetched_at > tracked.fetched_at ? cached : tracked;
  if (!snapshot) return payload.kind === "resolve-thread";
  const detail = JSON.parse(snapshot.detail_json) as PrDetail;
  if (payload.kind === "resolve-thread") {
    const thread = detail.reviewThreads?.nodes.find((candidate) => candidate.id === payload.threadId);
    return !thread || thread.isResolved === payload.resolved;
  }
  // A republished description may legitimately differ, so a task edit confirms by its tasks' states. A whole-body
  // edit also confirms once GitHub records a later edit: a newer description replaced it, while a stale read still
  // carries the edit time from before this mutation was queued.
  if (payload.kind === "edit-body") {
    // Closed PRs can retain an accepted checkbox write that a later description replaced.
    if ((detail.state === "MERGED" || detail.state === "CLOSED") && Date.parse(detail.updatedAt) > Date.parse(row.created_at)) return true;
    if (!payload.tasks) {
      return sameGithubText(detail.body, payload.body)
        || (!!detail.lastEditedAt && Date.parse(detail.lastEditedAt) > Date.parse(row.created_at));
    }
    const { body, missing } = setTasksByKey(detail.body, payload.tasks);
    return !missing.length && body === detail.body;
  }
  // GitHub accepted a comment that neither its acknowledgement nor a lookup identified; matching its text could
  // confirm an older duplicate instead, so the refresh alone completes it.
  if (!payload.commentNodeId) return true;
  return detail.comments.nodes.some((comment) => comment.id === payload.commentNodeId);
}

type MutationCompletionDependencies = {
  refreshPr: typeof refreshPr;
  pollOnce: typeof pollOnce;
  deleteMutation: typeof deleteMutation;
  setMutationState: typeof setMutationState;
  scheduleRecovery?: (id: number, retry: () => Promise<void>) => void;
};

const mutationCompletionDependencies: MutationCompletionDependencies = {
  refreshPr,
  pollOnce,
  deleteMutation,
  setMutationState,
};

// Writes that change only the review part of a PR (reviews, comments, threads, decision) confirm against that
// part alone, a single read instead of a full refresh with its checks pages; big PRs took 3-6 s for the latter.
const REVIEW_SCOPED_KINDS: Record<string, true> = {
  "comment": true,
  "reply-to-thread": true,
  "resolve-thread": true,
  "review-verdict": true,
  "inline-comment": true,
  "pending-inline-comment": true,
  "edit-pending-comment": true,
  "delete-pending-comment": true,
  "discard-pending-review": true,
};

export async function finalizeMutation(
  row: Pick<MutationRow, "id" | "repo" | "number" | "kind" | "payload_json" | "created_at">,
  merged: boolean,
  dependencies = mutationCompletionDependencies,
): Promise<void> {
  // A later checkbox write absorbed this row and owns its confirmation.
  if (!getMutation(row.id)) {
    cancelMutationRefresh(row.id);
    return;
  }
  const scope = REVIEW_SCOPED_KINDS[row.kind] ? "review" : "all";
  try {
    const uuid = row.kind === "stack-merge" ? (JSON.parse(row.payload_json) as { request?: { uuid: string } }).request?.uuid : undefined;
    if (uuid) await withGithubUsageSource("mutation recovery", () => awaitStackMerge(row.repo, row.number, uuid, () => !!getMutation(row.id)));
    await dependencies.refreshPr(row.repo, row.number, "mutation recovery", scope, "detail");
    if (merged) await dependencies.pollOnce();
    if (!mutationReflected(row)) throw new Error("refreshed cache does not contain the accepted change");
  } catch (err) {
    if (err instanceof StackMergeError) {
      dependencies.setMutationState(row.id, "failed", err.message);
      return;
    }
    const error = `GitHub accepted ${row.kind}, but cache refresh failed: ${err instanceof Error ? err.message : String(err)}`;
    dependencies.setMutationState(row.id, "refreshing", error);
    console.warn(error);
    const retry = () => finalizeMutation(row, merged, dependencies);
    (dependencies.scheduleRecovery ?? scheduleMutationRefresh)(row.id, retry);
    return;
  }
  cancelMutationRefresh(row.id);
  dependencies.deleteMutation(row.id);
  // A verdict also moves state outside the review part, such as mergeability; that full read follows off the queue.
  if (scope === "review") {
    void dependencies.refreshPr(row.repo, row.number, "mutation recovery", "all", "detail").catch((error) => {
      console.warn(`refresh after ${row.kind} of ${row.repo}#${row.number} failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

export async function recoverRefreshingMutations(
  dependencies: MutationCompletionDependencies = mutationCompletionDependencies,
): Promise<void> {
  for (const row of listRefreshingMutations()) {
    const settled = finalizeMutation(row, false, dependencies);
    // Startup awaits this recovery, and GitHub may take minutes to finish a stack merge.
    if (row.kind !== "stack-merge") await settled;
  }
}

type MutationProcessorDependencies = MutationCompletionDependencies & {
  setMutationRefreshing: typeof setMutationRefreshing;
  executeMutation: typeof executeMutation;
};

const mutationProcessorDependencies: MutationProcessorDependencies = {
  setMutationRefreshing,
  ...mutationCompletionDependencies,
  executeMutation,
};

export async function processMutation(row: MutationRow, dependencies = mutationProcessorDependencies): Promise<void> {
  const { settled } = await startMutation(row, dependencies);
  await settled;
}

// Resolves once GitHub has answered the write; `settled` follows once the cache reflects the answer.
async function startMutation(row: MutationRow, dependencies: MutationProcessorDependencies): Promise<{ settled: Promise<void> }> {
  // Only a running row can have reached GitHub unconfirmed, so a restart fails it and keeps the rest pending.
  dependencies.setMutationState(row.id, "running", null);
  let merged: boolean;
  try {
    // Queued writes are labeled "user action" like their GraphQL mutations; refreshes inside name their own source.
    merged = await withGithubUsageSource("user action", () => dependencies.executeMutation(row));
  } catch (err) {
    trackStep(`mutation:${row.kind}`, "failed", cliMutations.has(row.id) ? { client: "cli" } : {});
    dependencies.setMutationState(row.id, "failed", String(err));
    const payload: unknown = JSON.parse(row.payload_json);
    const taskEdit = row.kind === "edit-body" && !!payload && typeof payload === "object" && "tasks" in payload;
    if (row.kind === "merge") {
      deleteSupersededFailedMerges(row.repo, row.number, row.id);
      invalidateInbox();
    }
    if (row.kind !== "merge" && !taskEdit) return { settled: Promise.resolve() };
    const settled = dependencies.refreshPr(row.repo, row.number, "mutation recovery", "all", "detail").catch((refreshErr) => {
      // Keep the mutation error if refreshing its explanation also fails.
      console.warn(`refresh after failed ${row.kind} of ${row.repo}#${row.number} failed: ${refreshErr instanceof Error ? refreshErr.message : String(refreshErr)}`);
    });
    return { settled };
  }
  trackStep(`mutation:${row.kind}`, "ok", cliMutations.has(row.id) ? { client: "cli" } : {});
  cliMutations.delete(row.id);
  dependencies.setMutationRefreshing(row.id, row.payload_json);
  return { settled: finalizeMutation(row, merged, dependencies) };
}

// Writes reach GitHub one at a time. A PR's later writes wait for its accepted write to reach the cache, since they
// may read it, but GitHub already holds the write, so a refresh that never settles holds that PR for at most this long.
// Other PRs never wait on that confirmation, and the user's own writes go before agents' CLI writes.
const CONFIRMATION_WAIT_MS = 15_000;
// Writes that read no cached PR state an earlier write on the same PR could change skip its confirmation wait;
// they still run after every earlier write on their PR.
const CACHE_INDEPENDENT_KINDS: Record<string, true> = {
  "comment": true,
  "reply-to-thread": true,
  "review-verdict": true,
  "assign": true,
  "unassign": true,
  "request-reviewers": true,
  "unrequest-reviewers": true,
  "add-labels": true,
  "remove-labels": true,
};

let draining = false;
let wakeDrain: (() => void) | null = null;

export function kickWorker(): void {
  if (draining) {
    wakeDrain?.();
    return;
  }
  draining = true;
  drainQueue().finally(() => {
    draining = false;
  });
}

// The oldest pending write of each PR is its only candidate; a user's write goes before an agent's.
function nextRunnableMutation(confirming: ReadonlyMap<string, unknown>): MutationRow | null {
  const seen = new Set<string>();
  let agentRow: MutationRow | null = null;
  for (const row of listPendingMutations()) {
    const key = prKeyOf(row.repo, row.number);
    if (seen.has(key)) continue;
    seen.add(key);
    if (confirming.has(key) && !CACHE_INDEPENDENT_KINDS[row.kind]) continue;
    if (!cliMutations.has(row.id)) return row;
    agentRow ??= row;
  }
  return agentRow;
}

export async function drainQueue(dependencies = mutationProcessorDependencies, confirmationWaitMs = CONFIRMATION_WAIT_MS): Promise<void> {
  const confirming = new Map<string, Promise<void>>();
  for (;;) {
    const row = nextRunnableMutation(confirming);
    if (!row) {
      if (!confirming.size) return;
      // A confirmation ending or a new write (kickWorker) may make a row runnable.
      const woken = Promise.withResolvers<void>();
      wakeDrain = woken.resolve;
      await Promise.race([...confirming.values(), woken.promise]);
      wakeDrain = null;
      continue;
    }
    const key = prKeyOf(row.repo, row.number);
    const { settled } = await startMutation(row, dependencies);
    const confirmation: Promise<void> = Promise.race([settled, Bun.sleep(confirmationWaitMs)]).then(() => {
      if (confirming.get(key) === confirmation) confirming.delete(key);
    });
    confirming.set(key, confirmation);
  }
}
