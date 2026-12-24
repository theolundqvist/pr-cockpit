import { isGitLab, reviewFeatures, reviewNumber, reviewRef, validRepo } from "../shared/repository.ts";
import { repositoryRoute, reviewRoute, trustedCli } from "./reviewRoutes.ts";
import { GitLabError, connectGitLab, gitlabAccount, gitlabHost, gitlabViewer } from "./gitlabClient.ts";
import * as gitlab from "./gitlabReviews.ts";
import * as gitlabFiles from "./gitlabFiles.ts";
import { handleWhiteboard } from "./whiteboard.ts";
import { codeScanningAlertNumber, isCodeScanningThread, validateCodeScanningDismissal } from "../shared/codeScanning.js";
import { cookingStage, isBurnt } from "../shared/cookingStage.js";
import { realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  actionsObservation,
  countPrs,
  getCachedPrDetail,
  getDiff,
  getFileContents,
  githubGraphqlUsage,
  githubRestUsage,
  listRunJobsForPrBranch,
  getBodyMedia,
  getPr,
  getPrIndexEntry,
  getPrByBranch,
  getRanks,
  hasSafeMergeApproval,
  listSafeMergeApprovalKeys,
  listReviewHandoffs,
  reviewHandoffHead,
  hasMergingMark,
  listMergingMarkKeys,
  getMergedPrAnalyticsCache,
  upsertMergedPrAnalyticsCache,
  lastWebhookAtForPr,
  webhookScopeSince,
  listArchivedKeys,
  listBodyMedia,
  listFailedMergeKeys,
  listClosedPrs,
  listKitchenHistory,
  type KitchenHistoryRow,
  listPrIndex,
  prIndexCreatedAt,
  listActionWorkflows,
  listWorkflowNames,
  latestWorkflowRunAttempt,
  listPrs,
  listRunJobs,
  listRunJobsForRun,
  workflowRunAttempt,
  workflowRunsForPrBranch,
  workflowRunsForPrBranchSince,
  listWorkflowRuns,
  workflowRunsForLease,
  saveDiff,
  saveFileContents,
  setArchived,
  setSafeMergeApproval,
  setReviewHandoff,
  setMergingMark,
  queueWorkflowRunRerun,
  setAutoMergeArmed,
  setRank,
  unsetRank,
  listWorkflowRunsForPaths,
  listWorkflowRunsMatching,
  hasWorkflowRunsForPath,
  upsertPr,
  upsertCachedPrDetail,
  upsertPrIndex,
  githubHotPrs,
  prAnswerRevision,
  type GithubHotPr,
  type MutationRow,
  type PrIndexRow,
  type PrRow,
  type RunJobRow,
  type WorkflowRunRow,
} from "./db.ts";
import { localCheckoutBranchFor, localCheckoutPathFor, setLocalCheckoutBranch, worktreePathFor, worktreeWindowIdFor } from "./worktreeScan.ts";
import { prKey } from "./prKey.ts";
import { mergeabilityPending, type MergeabilityFields } from "./mergeabilityRetry.ts";
import { isTransportFailure, lastPollAt, pollOnce, prRowFromDetail, refreshPr, trackedRepos } from "./poller.ts";
import { greptileRefusal, greptileUsage } from "./greptileBudget.ts";
import { createConcurrencyLimit, forEachWithConcurrency } from "./concurrency.ts";
import type {
  MergedPrAnalytics,
  FileHistoryCommit,
  FileHistoryDiff,
  PrCommentSince,
  PrDetail,
  RepositoryOpenPr,
} from "./review.ts";
import {
  commitPrFileEdit,
  fetchFileContents,
  fetchFileHistory,
  fetchFileHistoryDiff,
  fetchPrDetail,
  fetchPrCommentsSince,
  fetchMergedPrAnalytics,
  fetchRepositoryOpenPrs,
  rerunFailedJobs,
  lookupPr,
  lookupPrIndexes,
  searchPrs,
  resolveReviewThread,
  fetchRepoLabels,
} from "./providers.ts";
import { StalePrHeadError, type PrDetailScope } from "./review.ts";
import {
  commitPrMerge,
  markPrPathGenerated,
  prHeadPushAccess,
  compactReviewHunks,
  fetchDiff,
  fetchPendingReview,
  fetchGithubQuota,
  githubUserFallbacks,
  GithubRequestError,
  RestRequestError,
  githubAuthStatus,
  startGithubSetup,
  getViewerLogin,
  MAX_MERGED_PR_ANALYTICS_DAYS,
  findCodeScanningAlert,
  setCodeScanningAlertResolved,
  viewerRepos,
  type GithubCredentialQuota,
  type GithubQuota,
} from "./github.ts";
import {
  proxyReplicaRequest,
  replicaEnabled,
  replicaFailedMergeKeys,
  replicaSnapshotResponse,
  replicaStatus,
  replicaViewerLogin,
  setSourceSafeMergeApproval,
} from "./replica.ts";
import { tailscaleServeStatus } from "./tailscaleServe.ts";
import { runtimeSupervisor } from "./supervisor.ts";
import { withGithubUsageSource, type GithubUsageSource } from "./githubUsage.ts";
import type { GithubAuthStatus } from "./githubAuth.ts";
import { handleGithubAppSetup } from "./githubAppSetup.ts";
import { branchesFromMirror, commitsFromMirror, commitStatsFromMirror, conflictFilesFromMirror, conflictMergeFromMirror, diffFromMirror, fetchMirror, fileFromMirror, INCREMENTAL_FETCH_TIMEOUT_MS, materializePrWorktree, MirrorFetchError, mirrorDefaultBranch, resolvedMergeFromMirror, summarizeCommitStats, type MirrorDiffResult, type PullRequestCommit } from "./mirror.ts";
import { cachedGeneratedPathsFromMirror, generatedFilesFromMirror, generatedPathsForCommitsFromMirror } from "./generatedFiles.ts";
import { catalogCoversChecks, checkState, currentChecks, type CheckState } from "./checkState.ts";
import { currentBaseRef, discardMutation, enqueueMutation, isStackLinkList, isTaskIntent, mutationsForPr, retryMutation, type MutationPayload } from "./mutations.ts";
import { lookupStack, planStackMerge } from "./stacks.ts";
import { isMergeMethod, mergeMethodFor, mergeMethodSourceFor, setMergeMethodPreference } from "./mergeMethod.ts";
import { AGENT_DEFAULTS, askViewEnabled, pendingReviewsEnabled, quickGenerateEnabled, readSettings, relayConfig, restFallbackEnabled, restUsageEnabled, RELAY_APP_INSTALL_URL, RELAY_APP_SLUG, REVIEW_HANDOFF_REQUIREMENTS, safeMergeApprovalEnabled, settingsRepos, writeSettings, type AgentSetting, type Settings } from "./settings.ts";
import { claudeBinPath, codexBinPath, ompBinPath } from "./harness.ts";
import { CommitMessageError, generateCommitMessage } from "./commitMessage.ts";
import { askView, parseAskRequest, type AskView } from "./askView.ts";
import { QuickGenerateError, parseQuickGenerateRequest, quickGenerate, quickGenerateConfig, quickGenerateModels } from "./quickGenerate.ts";
import { relayStatus } from "./relayClient.ts";
import { readerCoverageSince } from "./webhookCoverage.ts";
import { relayCoverage } from "./relayCoverage.ts";
import { refreshCachedPrDetail } from "./cachedPrDetail.ts";
import { notePrViewed } from "./recentPrViews.ts";
import { readReleaseStatus } from "./releaseStatus.ts";
import { parseStoredReleaseStatusConfig } from "../shared/releaseStatusConfig.ts";
import { applyUsageStatsSetting, trackCliRequest, trackGithubAuth, trackReposConfigured, trackStep, trackUiBatch, usageStatsEnabled } from "./usageStats.ts";
import { applyErrorReportsSetting } from "./sentry.ts";
import {
  clearRepositoryIssues,
  clearRepositoryUnavailable,
  retrySystemIssue,
  systemIssues,
} from "./systemIssues.ts";
import { testMatcher } from "../ui/src/lib/testPath.js";
import { excludedPath, isReviewPathPattern } from "../shared/reviewFiles.js";
import { handleImage, handleMockImage, prefetchDetailImages } from "./imageproxy.ts";
import {
  agentLogTail,
  agentRunDetail,
  defaultAutofixTemplate,
  defaultFixerTemplate,
  killFixerAgent,
  launchAutofixAgent,
  launchCustomAgent,
  launchPromptAgent,
  listAgentConversations,
  listAgentRunsForPr,
  listFixerAgents,
  type AgentRow,
} from "./agents.ts";
import { checkForUpdate, isUpdateAvailable, runningRev, updatesEnabled } from "./version.ts";
import { spawn } from "node:child_process";
import { repoUsersCached } from "./repoUsers.ts";
import { matchesQuery, parseQuery, wantsHistoricalPrs, type QueryTarget } from "./query.ts";
import { buildWebhookRoutes } from "./webhooks.ts";
import { findDefinition, localFileHistoryPatch, symbolMentionHistory, withSearchCtx } from "./repoSearch.ts";
import { prewarmCodeSearch, searchCodeSnippets } from "./codeSearch.ts";
import { lsTree, showFile } from "./gitShow.ts";
import { QUICK_ACTIONS_PATH } from "../shared/quickActions.js";
import { aggregateReviewScore, aggregateReviewStale, currentReviewerScores, reviewBots } from "./reviewScore.ts";
import { isMockGithub, mockGithub, MOCK_FIXTURE_CLOCK } from "./mockGithub.ts";
import { createTmuxFocusHandler } from "./tmuxFocus.ts";
import type { TmuxFocusHandler } from "./tmuxFocus.ts";
import { needsMeRank } from "./rank.ts";
import { invalidateInbox, invalidatePr } from "./rendererInvalidation.ts";
import { actionJobLog, actionWorkflowGraphs, activateActionsLease, agentJobLogs, cacheActionsRun, cacheGithubActionsForCommit, cacheRepoActionsRun, cacheRepoActionsRunJobs, formatJobLogs, formatRunJobs, reconciliationError, refreshRepoActionsRun, refreshWorkflowRuns, repoActionWorkflowGraphs, storedActionWorkflowGraphs, workflowRunsFetched, type CompactStep } from "./runLogs.ts";
import { claimNotifications, viewerMergedPr } from "./notifications.ts";
import type { NotificationSettings } from "../shared/notificationRules.ts";
const cockpitRoot = process.cwd();

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function hotPrLabel(hot: GithubHotPr): string {
  return `${hot.pr} (${hot.calls} charged core REST calls in the last 60m, mostly ${hot.source})`;
}

// Ranking an hour of calls reads tens of thousands of rows, and every agent read reports it.
const HOT_PRS_TTL_MS = 60_000;
const hotPrsByCredential = new Map<string, { at: number; prs: GithubHotPr[] }>();
function recentHotPrs(credential: string): GithubHotPr[] {
  const now = Date.now();
  let ranked = hotPrsByCredential.get(credential);
  if (!ranked || now - ranked.at >= HOT_PRS_TTL_MS) {
    ranked = { at: now, prs: githubHotPrs(now, credential) };
    hotPrsByCredential.set(credential, ranked);
  }
  return ranked.prs;
}

// hotPrs: name the PR spending core quota when core is exhausted or cooling down.
function githubErrorResponse(error: unknown, message = "GitHub request failed", options: { hotPrs?: boolean } = {}): Response {
  if (error instanceof GitLabError) return json({ error: error.message }, error.status);
  if (!(error instanceof GithubRequestError)) return json({ error: message }, 502);
  const hotPrs = options.hotPrs && error.kind === "quota" && error.resource === "core"
    ? recentHotPrs(error.credential ?? "user") : null;
  const hottest = hotPrs?.[0];
  const response = json({
    error: error.status === 404 ? "GitHub resource not found or inaccessible"
      : hottest ? `${error.message}; hottest PR: ${hotPrLabel(hottest)}` : error.message,
    kind: error.kind,
    ...(error.resetAt ? { resetAt: error.resetAt } : {}),
    ...(hotPrs ? { hotPrs } : {}),
  }, error.status);
  if (error.resetAt) {
    response.headers.set("retry-after", String(Math.max(0, Math.ceil((Date.parse(error.resetAt) - Date.now()) / 1_000))));
  }
  return response;
}

function mirrorErrorResponse(repo: string, error: unknown): Response {
  if (error instanceof MirrorFetchError && error.kind === "deadline") {
    void fetchMirror(repo).catch((failure) => console.error(`background mirror fetch failed for ${repo}:`, failure));
    const response = json({ error: "Git mirror is still loading", building: true }, 503);
    response.headers.set("retry-after", "5");
    return response;
  }
  console.error(`mirror fetch failed for ${repo}:`, error);
  return json({
    error: error instanceof MirrorFetchError ? error.message : "Git mirror fetch failed",
  }, error instanceof MirrorFetchError && error.kind === "network" ? 503 : 502);
}

function localBranchFor(repo: string): string | null {
  return mockGithub?.localBranch(repo) ?? localCheckoutBranchFor(repo);
}

function protocolRedirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
}

// `/open/github.com/<owner>/<repo>/pull/<N>[/<page>]`, also with `https:` before the host: the target for a
// browser rule that sends GitHub PR pages to the app. The browser carries a comment fragment across the redirect.
function handleOpenGithubPr(parts: string[]): Response | null {
  const path = /^https?:$/i.test(parts[1] ?? "") ? parts.slice(2) : parts.slice(1);
  if (!/^(?:www\.)?github\.com$/i.test(path[0] ?? "")) return null;
  const [, owner = "", repo = "", kind, number = "", page] = path;
  const repoPart = /^[A-Za-z0-9_.-]+$/;
  if (!repoPart.test(owner) || !repoPart.test(repo) || kind !== "pull" || !/^[1-9][0-9]*$/.test(number) || (page !== undefined && !/^[A-Za-z]+$/.test(page))) {
    return new Response("invalid PR link", { status: 400 });
  }
  return protocolRedirect(`prcockpit://github.com/${owner}/${repo}/pull/${number}${page ? `/${page}` : ""}`);
}

function handleOpenPr(parts: string[]): Response | null {
  if (parts[0] !== "open") return null;
  const github = handleOpenGithubPr(parts);
  if (github) return github;
  if (parts[1] === gitlabHost) {
    const ref = reviewRef(parts.slice(1).join("/"));
    if (ref) return protocolRedirect(`prcockpit://pr/${ref.repo}/${ref.number}`);
  }
  if (parts.length > 5 && parts[1] === "pr" && parts[2] === gitlabHost && validRepo(parts.slice(2, -1).join("/")) && /^[1-9]\d*$/.test(parts.at(-1)!)) {
    return protocolRedirect(`prcockpit://pr/${parts.slice(2).join("/")}`);
  }
  if (parts.length !== 5 || parts[1] !== "pr") return null;

  let owner: string;
  let repo: string;
  let number: string;
  try {
    [owner, repo, number] = parts.slice(2).map(decodeURIComponent) as [string, string, string];
  } catch {
    return new Response("invalid PR link", { status: 400 });
  }

  const repoPart = /^[A-Za-z0-9_.-]+$/;
  if (!repoPart.test(owner) || !repoPart.test(repo) || !/^[1-9][0-9]*$/.test(number)) {
    return new Response("invalid PR link", { status: 400 });
  }

  return protocolRedirect(`prcockpit://pr/${owner}/${repo}/${number}`);
}

async function handleGitLabAccount(req: Request) {
  if (req.method === "GET") return json(await gitlabAccount());
  const origin = req.headers.get("origin");
  if ((origin && origin !== new URL(req.url).origin) || (req.method === "POST" && !req.headers.get("content-type")?.startsWith("application/json"))) {
    return json({ error: "Connect from Cockpit settings." }, 403);
  }
  if (req.method !== "POST" && req.method !== "DELETE") return json({ error: "Unsupported method" }, 405);
  const input = req.method === "POST" ? await req.json().catch(() => null) as { token?: unknown } | null : null;
  if (req.method === "POST" && typeof input?.token !== "string") return json({ error: "GitLab access token required" }, 400);
  await connectGitLab(typeof input?.token === "string" ? input.token.trim() : null);
  for (const repo of settingsRepos()) if (isGitLab(repo)) clearRepositoryUnavailable(repo);
  return json(await gitlabAccount());
}

async function handleOnboardingRepos(): Promise<Response> {
  try {
    return json(await viewerRepos());
  } catch (err) {
    console.error("onboarding repos fetch failed:", err);
    return json({ error: "couldn't load your repositories — check that gh is authenticated" }, 500);
  }
}

function handleRepoUsers(url: URL): Response {
  const repo = url.searchParams.get("repo") ?? "";
  if (!validRepo(repo)) return json({ error: "invalid repo" }, 400);
  const users = repoUsersCached(repo).map((u) => ({ login: u.login, avatarUrl: u.avatar_url }));
  return json(users);
}

const repoLabelsCache = new Map<string, { at: number; labels: Promise<Array<{ name: string; color: string }>> }>();

async function handleRepoLabels(url: URL): Promise<Response> {
  const repo = url.searchParams.get("repo") ?? "";
  if (!validRepo(repo)) return json({ error: "invalid repo" }, 400);
  let entry = repoLabelsCache.get(repo);
  if (!entry || Date.now() - entry.at > 60 * 60_000) {
    entry = { at: Date.now(), labels: fetchRepoLabels(repo) };
    repoLabelsCache.set(repo, entry);
  }
  try {
    return json(await entry.labels);
  } catch (err) {
    repoLabelsCache.delete(repo);
    console.error(`repo-labels fetch failed for ${repo}:`, err);
    return json({ error: "couldn't load labels" }, 502);
  }
}

// stale once commits landed after the reviewed sha; addressed once stale and that reviewer's threads are all resolved
export function greptileScoreStatus(pr: PrRow): "stale" | "addressed" | null {
  if (pr.greptile_confidence == null) return null;
  if (!pr.greptile_reviewed_sha || pr.greptile_reviewed_sha === pr.head_sha) return null;
  return pr.greptile_unresolved_count === 0 ? "addressed" : "stale";
}

// pr_index lacks review/base fields; those qualifiers just never match a historical row
function stubPrRowFromIndex(entry: PrIndexRow): PrRow {
  return {
    repo: entry.repo,
    number: entry.number,
    state: entry.state,
    is_draft: entry.is_draft,
    title: entry.title,
    author: entry.author,
    base_ref: "",
    head_ref: "",
    head_sha: "",
    updated_at: entry.updated_at,
    additions: 0,
    deletions: 0,
    changed_files: 0,
    commit_count: 0,
    mergeable: "",
    merge_state_status: "",
    auto_merge_enabled: 0,
    viewer_is_author: 0,
    viewer_review_requested: 0,
    viewer_review_state: null,
    ci_status: "NONE",
    review_decision: null,
    unresolved_count: 0,
    needs_me_rank: 0,
    greptile_confidence: null,
    greptile_reviewed_sha: null,
    greptile_unresolved_count: 0,
    detail_json: "{}",
    fetched_at: entry.updated_at,
  };
}

// Labels live in detail_json; parse it only when a clause reads them.
function queryTarget(pr: PrRow): QueryTarget {
  let labels: string[] | undefined;
  return {
    author: pr.author,
    repo: pr.repo,
    title: pr.title,
    number: pr.number,
    state: pr.state,
    is_draft: pr.is_draft,
    base_ref: pr.base_ref,
    head_ref: pr.head_ref,
    review_decision: pr.review_decision,
    get labels() {
      return labels ??= labelNames(JSON.parse(pr.detail_json));
    },
  };
}

// falls back to raw totals when detail_json predates the files field or the 100-file cap was hit
export function statsExcludingFiles(additions: number, deletions: number, files: PrDetail["files"] | undefined, testRe: RegExp, generatedPaths: ReadonlySet<string>): { additions: number; deletions: number } {
  if (!files || !Array.isArray(files.nodes) || files.totalCount > files.nodes.length) {
    return { additions, deletions };
  }
  additions = 0;
  deletions = 0;
  for (const f of files.nodes) {
    if (excludedPath(f.path, testRe, generatedPaths)) continue;
    additions += f.additions;
    deletions += f.deletions;
  }
  return { additions, deletions };
}

type GeneratedFilesContext = { repo: string; number: number; base: string; head: string; additions: number; deletions: number; files: PrDetail["files"]; testPattern: RegExp };
const generatedFileQueue = new Map<string, GeneratedFilesContext>();
const generatedFileStats = new Map<string, { base: string; head: string; testSource: string; additions: number; deletions: number }>();
const noGeneratedPaths = new Set<string>();
let generatedFileWorkerRunning = false;

async function warmGeneratedFiles(): Promise<void> {
  generatedFileWorkerRunning = true;
  try {
    while (generatedFileQueue.size) {
      // A replica cut off from its source would fail every queued PR on every inbox read; the queue stays for
      // the inbox read after it reconnects.
      if (replicaEnabled() && !replicaStatus().connected) return;
      const [key, context] = generatedFileQueue.entries().next().value!;
      try {
        let paths: readonly string[];
        if (replicaEnabled()) {
          const url = new URL(`/api/pr/${context.repo}/${context.number}/generated-files`, "http://localhost");
          url.searchParams.set("base", context.base);
          url.searchParams.set("head", context.head);
          url.searchParams.set("mode", "three-dot");
          const response = (await proxyReplicaRequest(new Request(url.href), url))!;
          // 503 is transient: the source is still cloning the repo (and keeps going without us) or is unreachable.
          // The next inbox read asks again.
          if (response.status === 503) continue;
          if (!response.ok) throw new Error(`Generated file source returned HTTP ${response.status}: ${await response.text()}`);
          const data: unknown = await response.json();
          if (!data || typeof data !== "object" || !("status" in data) || data.status !== "ok"
            || !("paths" in data) || !Array.isArray(data.paths) || !data.paths.every((path: unknown) => typeof path === "string")) {
            throw new Error("Generated file source returned invalid metadata");
          }
          paths = data.paths;
        } else {
          const result = await generatedFilesFromMirror(context.repo, context.base, context.head, "three-dot");
          if (result.status !== "ok") continue;
          paths = result.paths;
        }
        const stats = statsExcludingFiles(context.additions, context.deletions, context.files, context.testPattern, new Set(paths));
        generatedFileStats.set(key, { base: context.base, head: context.head, testSource: context.testPattern.source, ...stats });
        invalidateInbox();
      } catch (error) {
        // A repo the source cannot mirror fails the same way on every read, and each read costs it a git fetch, so
        // this head keeps its full line counts until it changes.
        console.error(`generated file rules failed for ${key}; counting its generated files until the head changes:`, error);
        const stats = statsExcludingFiles(context.additions, context.deletions, context.files, context.testPattern, noGeneratedPaths);
        generatedFileStats.set(key, { base: context.base, head: context.head, testSource: context.testPattern.source, ...stats });
      } finally {
        if (generatedFileQueue.get(key) === context) generatedFileQueue.delete(key);
      }
    }
  } finally {
    generatedFileWorkerRunning = false;
  }
}

// Rows show at most three description thumbnails and count the rest.
function mediaFields(media: string[] = []): { media: string[]; mediaCount: number } {
  return { media: media.slice(0, 3), mediaCount: media.length };
}

// A row's media viewer asks for the whole list only when it opens; rows carry just the first three.
function handlePrMedia(repoName: string, num: number): Response {
  const media = getBodyMedia(repoName, num);
  return media ? json({ media }) : json({ error: "PR is not cached yet" }, 404);
}

function handleClosed(url: URL, runtime: HttpRuntime): Response {
  const requestedLimit = Number(url.searchParams.get("limit"));
  const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
    ? Math.min(requestedLimit, 200)
    : 100;
  const media = listBodyMedia();
  const kitchen = url.pathname === "/api/kitchen-history";
  const settings = kitchen ? readSettings() : null;
  if (settings && !settings.cooking_section_enabled) return json({ prs: [], hasMore: false });
  const attributed = settings?.merged_by_me_notifications_enabled === true;
  const offset = Math.max(0, Math.min(Number(url.searchParams.get("offset")) || 0, 1000000));
  const rows = kitchen ? listKitchenHistory(limit + 1, Math.floor(offset), attributed) : listClosedPrs(limit);
  const prs = rows.slice(0, limit).map((pr) => ({
    repo: pr.repo,
    number: pr.number,
    title: pr.title,
    author: pr.author,
    state: pr.state,
    isDraft: pr.is_draft === 1,
    createdAt: pr.created_at,
    updatedAt: pr.updated_at,
    mergedAt: pr.merged_at,
    closedAt: pr.closed_at,
    terminalAt: pr.merged_at ?? pr.closed_at ?? pr.updated_at,
    ...(media.has(prKey(pr)) ? mediaFields(media.get(prKey(pr))) : {}),
    ...(attributed ? { mergedByMe: attributeMerge(runtime, pr as KitchenHistoryRow) } : {}),
  }));
  return json({ prs, ...(kitchen ? { hasMore: rows.length > limit } : {}) });
}

// Details cached before merge attribution existed, or fetched while it was off, lack the merger
// or a bot merge's orderer. Only the page being served refetches them, a couple at a time.
const mergeBackfillLimit = createConcurrencyLimit(2);
const mergeBackfills = new Set<string>();

function attributeMerge(runtime: HttpRuntime, row: KitchenHistoryRow): boolean {
  const [viewerLogin, mergedBy, orderedBy, hasMergedBy, hasOrderedBy] = row.merge_attribution ? JSON.parse(row.merge_attribution) as unknown[] : [];
  const botMerge = (mergedBy as { __typename?: unknown } | null)?.__typename === "Bot";
  const key = prKey(row);
  if ((!hasMergedBy || (botMerge && !hasOrderedBy)) && !mergeBackfills.has(key)) {
    mergeBackfills.add(key);
    const revalidate = getPr(row.repo, row.number) ? runtime.revalidateTrackedPr : runtime.revalidateCachedPrDetail;
    // The revalidator reports failures; the next history read retries.
    void mergeBackfillLimit(() => revalidate(row.repo, row.number, "background poll"))
      .catch(() => {})
      .finally(() => mergeBackfills.delete(key));
  }
  return viewerMergedPr({ viewerLogin, mergedBy, orderedBy });
}

function inboxRows(prs: PrRow[]) {
  const ranks = getRanks();
  const mergeApprovals = safeMergeApprovalEnabled() ? listSafeMergeApprovalKeys() : new Set<string>();
  const reviewHandoffs = listReviewHandoffs();
  const mergingMarks = listMergingMarkKeys();
  const failedMergeKeys = replicaEnabled() ? replicaFailedMergeKeys() : listFailedMergeKeys();
  const agentByPr = new Map<string, AgentRow>(listFixerAgents().map((a) => [prKey(a), a]));
  const settings = readSettings();
  const testMatchers = new Map<string, RegExp>();
  const defaultBranches = new Map<string, string | null>();

  const rows = prs.map((pr) => {
    let testRe = testMatchers.get(pr.repo);
    if (!testRe) {
      testRe = testMatcher(settings.test_path_regex, settings.hidden_review_paths[pr.repo]);
      testMatchers.set(pr.repo, testRe);
    }
    if (!defaultBranches.has(pr.repo)) defaultBranches.set(pr.repo, mirrorDefaultBranch(pr.repo));
    const defaultBranch = defaultBranches.get(pr.repo) ?? null;
    const greptileStatus = greptileScoreStatus(pr);
    const detail = JSON.parse(pr.detail_json);
    const hasReviewShape = Array.isArray(detail.reviews?.nodes) && Array.isArray(detail.comments?.nodes) && Array.isArray(detail.reviewRequests?.nodes);
    const perReviewer = hasReviewShape ? currentReviewerScores(detail) : {};
    const reviewScore = aggregateReviewScore(perReviewer, pr.greptile_confidence);
    const reviewScoreStale = aggregateReviewStale(perReviewer, reviewScore);
    const key = prKey(pr);
    const handoff = reviewHandoffs.get(key);
    const readyAt = detail.state === "OPEN" && handoff?.headSha === pr.head_sha && !ordered(labelNames(detail)) ? handoff.markedAt : null;
    const base = detail.baseRefOid;
    let cachedStats = generatedFileStats.get(key);
    if (!cachedStats || cachedStats.base !== base || cachedStats.head !== pr.head_sha || cachedStats.testSource !== testRe.source) cachedStats = undefined;
    let stats = cachedStats ?? statsExcludingFiles(pr.additions, pr.deletions, detail.files, testRe, noGeneratedPaths);
    if (!cachedStats && !isMockGithub && !isGitLab(pr.repo) && typeof base === "string" && FULL_SHA_RE.test(base) && FULL_SHA_RE.test(pr.head_sha)
      && Array.isArray(detail.files?.nodes) && detail.files.totalCount === detail.files.nodes.length) {
      const generatedPaths = cachedGeneratedPathsFromMirror(pr.repo, base, pr.head_sha, "three-dot");
      if (generatedPaths !== null) {
        stats = statsExcludingFiles(pr.additions, pr.deletions, detail.files, testRe, generatedPaths);
        generatedFileStats.set(key, { base, head: pr.head_sha, testSource: testRe.source, ...stats });
      } else {
        const pending = generatedFileQueue.get(key);
        if (!pending || pending.base !== base || pending.head !== pr.head_sha || pending.testPattern.source !== testRe.source) {
          generatedFileQueue.set(key, { repo: pr.repo, number: pr.number, base, head: pr.head_sha, additions: pr.additions, deletions: pr.deletions, files: detail.files, testPattern: testRe });
        }
      }
    }
    return {
      repo: pr.repo,
      number: pr.number,
      title: pr.title,
      author: pr.author,
      ...(isGitLab(pr.repo) ? { avatarUrl: detail.author?.avatarUrl, viewerLogin: detail.viewerLogin } : {}),
      state: pr.state,
      isDraft: pr.is_draft === 1,
      baseRef: pr.base_ref,
      // Null until the repository has a mirror to name its default branch.
      baseIsDefaultBranch: defaultBranch === null ? null : pr.base_ref === defaultBranch,
      headRef: pr.head_ref,
      headSha: pr.head_sha,
      // Tracked details carry GitHub's creation time; historical stubs and details cached before the field
      // fall back to what the index recorded, else null — never updatedAt.
      createdAt: typeof detail.createdAt === "string" ? detail.createdAt : prIndexCreatedAt(pr.repo, pr.number),
      updatedAt: pr.updated_at,
      kitchenEnteredAt: detail.kitchenEnteredAt ?? null,
      additions: stats.additions,
      deletions: stats.deletions,
      rawAdditions: pr.additions,
      rawDeletions: pr.deletions,
      changedFiles: pr.changed_files,
      mergeable: pr.mergeable,
      mergeStateStatus: pr.merge_state_status,
      autoMergeEnabled: pr.auto_merge_enabled === 1,
      viewerIsAuthor: pr.viewer_is_author === 1,
      viewerReviewRequested: pr.viewer_review_requested === 1,
      viewerReviewState: pr.viewer_review_state,
      ciStatus: pr.ci_status,
      reviewDecision: pr.review_decision,
      unresolvedCount: pr.unresolved_count,
      needsMeRank: pr.needs_me_rank,
      greptileConfidence: pr.greptile_confidence,
      greptileStatus,
      reviewScore,
      reviewScoreStale,
      windowId: worktreeWindowIdFor(pr.repo, pr.head_ref),
      worktreePath: worktreePathFor(pr.repo, pr.head_ref),
      localCheckoutPath: localCheckoutPathFor(pr.repo),
      localBranch: localBranchFor(pr.repo),
      rank: ranks.get(prKey(pr)) ?? null,
      fixerAgentState: agentByPr.get(prKey(pr))?.state ?? null,
      fixerAgentExitReason: agentByPr.get(prKey(pr))?.exit_reason ?? null,
      mergeFailed: pr.state === "OPEN" && failedMergeKeys.has(prKey(pr)),
      approvedForSafeMerge: detail.state === "OPEN" && mergeApprovals.has(prKey(pr)),
      markedMerging: detail.state === "OPEN" && mergingMarks.has(prKey(pr)),
      readyForReview: readyAt !== null,
      // Set-aside entries return once a mark is newer than the set-aside.
      readyForReviewAt: readyAt,
      descriptionDigest: pr.body_digest ?? null,
      labels: Array.isArray(detail.labels?.nodes)
        ? detail.labels.nodes.map((label: { name: string; color?: string }) => ({ name: label.name, color: label.color ?? null }))
        : [],
      ...mediaFields(pr.body_media ? JSON.parse(pr.body_media) as string[] : undefined),
    };
  });
  if (!generatedFileWorkerRunning && generatedFileQueue.size) void warmGeneratedFiles();
  return rows;
}

async function primaryViewer() {
  if (replicaEnabled()) return replicaViewerLogin();
  const repos = settingsRepos();
  if (repos.length && repos.every(isGitLab)) return (await gitlabViewer().catch(() => null))?.username ?? null;
  return getViewerLogin().catch(() => null);
}

async function handleInbox(url: URL): Promise<Response> {
  const wantArchived = url.searchParams.get("archived") === "1";
  const archivedKeys = listArchivedKeys();
  let prs = listPrs().filter((pr) => archivedKeys.has(prKey(pr)) === wantArchived);
  const q = url.searchParams.get("q");
  const viewerLogin = await primaryViewer();
  if (q) {
    const gitlabLogin = replicaEnabled() ? prs.find((pr) => isGitLab(pr.repo))?.detail_json : null;
    const gitlabUser = gitlabLogin ? JSON.parse(gitlabLogin).viewerLogin : !replicaEnabled() && settingsRepos().some(isGitLab) ? (await gitlabViewer().catch(() => null))?.username : null;
    const login = (repo: string) => isGitLab(repo) ? gitlabUser ?? null : viewerLogin;
    const parsed = parseQuery(q);
    prs = prs.filter((pr) => matchesQuery(queryTarget(pr), parsed, { archived: wantArchived, viewer: login(pr.repo) }));
    if (wantsHistoricalPrs(parsed)) {
      const liveKeys = new Set(prs.map(prKey));
      const historical = listPrIndex()
        .map(stubPrRowFromIndex)
        .filter((pr) => !liveKeys.has(prKey(pr)) && matchesQuery(queryTarget(pr), parsed, { archived: false, viewer: login(pr.repo) }));
      prs = [...prs, ...historical];
    }
  }
  const rows = inboxRows(prs);
  return json({ prs: rows, lastPollAt: isMockGithub ? MOCK_FIXTURE_CLOCK : lastPollAt, viewerLogin });
}

const UNTRACKED_STALE_MS = 5 * 60_000;
const AGENT_REVALIDATE_MS = 60_000;
type AgentReadAttempt = { startedAt: number; webhookAt: string | null };

function beginAgentRead(
  attempts: Map<string, AgentReadAttempt>, repo: string, number: number, useSnapshot = true,
): boolean {
  const key = `${repo}#${number}`;
  const previous = attempts.get(key);
  const webhookAt = lastWebhookAtForPr(repo, number);
  const startedAt = Date.now();
  const lastStartedAt = previous?.startedAt ?? (useSnapshot ? Date.parse(cachedPrSnapshot(repo, number)?.row.fetched_at ?? "") : NaN);
  const newerWebhook = webhookAt !== null
    && Date.parse(webhookAt) > lastStartedAt
    && webhookAt !== previous?.webhookAt;
  if (startedAt - lastStartedAt < AGENT_REVALIDATE_MS && !newerWebhook) return false;
  attempts.set(key, { startedAt, webhookAt });
  return true;
}

function createPrDetailRevalidator(
  refresh: (repo: string, number: number, source: GithubUsageSource, scope: PrDetailScope) => Promise<void>,
  agentAttempts: Map<string, AgentReadAttempt>,
  revalidating: Map<string, Promise<void>>,
): (repo: string, number: number, source: GithubUsageSource, scope?: PrDetailScope) => Promise<void> {
  return (repo, number, source, scope = "all") => {
    const pr = `${repo}#${number}`;
    const key = `${pr} ${scope}`;
    let revalidation = revalidating.get(`${pr} all`) ?? revalidating.get(key);
    if (!revalidation) {
      if (source === "agent read" && !beginAgentRead(agentAttempts, repo, number)) return Promise.resolve();
      revalidation = refresh(repo, number, source, scope);
      revalidating.set(key, revalidation);
      void revalidation.catch((err) => console.error(`background revalidate failed for ${repo}#${number}:`, err));
      void revalidation.then(
        () => revalidating.delete(key),
        () => revalidating.delete(key),
      );
    }
    return revalidation;
  };
}

type HttpDependencies = {
  fetchPrDetail: typeof fetchPrDetail;
  fetchGithubQuota: typeof fetchGithubQuota;
  fetchMergedPrAnalytics: typeof fetchMergedPrAnalytics;
  fetchRepositoryOpenPrs: typeof fetchRepositoryOpenPrs;
  trackedRepos: typeof trackedRepos;
  fetchPrCommentsSince: typeof fetchPrCommentsSince;
  fetchPendingReview: typeof fetchPendingReview;
  lookupPrIndexes: typeof lookupPrIndexes;
  commitPrFileEdit: typeof commitPrFileEdit;
  commitPrMerge: typeof commitPrMerge;
  prHeadPushAccess: typeof prHeadPushAccess;
  markPrPathGenerated: typeof markPrPathGenerated;
  githubAuthStatus: typeof githubAuthStatus;
  startGithubSetup: typeof startGithubSetup;
  generateCommitMessage: typeof generateCommitMessage;
  resolveReviewThread: typeof resolveReviewThread;
  refreshPr: typeof refreshPr;
  handleTmuxFocus: TmuxFocusHandler;
  activateActionsLease: typeof activateActionsLease;
  cacheActionsRun: typeof cacheActionsRun;
  cacheRepoActionsRun: typeof cacheRepoActionsRun;
  refreshRepoActionsRun: typeof refreshRepoActionsRun;
  cacheGithubActionsForCommit: typeof cacheGithubActionsForCommit;
  actionWorkflowGraphs: typeof actionWorkflowGraphs;
  actionJobLog: typeof actionJobLog;
  rerunFailedJobs: typeof rerunFailedJobs;
  pollOnce: typeof pollOnce;
  webhookCoveredSince: typeof readerCoverageSince;
};

type HttpRuntime = HttpDependencies & {
  revalidateCachedPrDetail: (repo: string, number: number, source: GithubUsageSource, scope?: PrDetailScope) => Promise<void>;
  revalidateTrackedPr: (repo: string, number: number, source: GithubUsageSource, scope?: PrDetailScope) => Promise<void>;
  allPrsCache: Map<string, { prs: RepositoryOpenPr[]; fetchedAt: number }>;
  allPrsRefreshes: Map<string, Promise<RepositoryOpenPr[]>>;
};

const defaultHttpDependencies: HttpDependencies = {
  fetchPrDetail,
  fetchGithubQuota,
  fetchMergedPrAnalytics,
  fetchRepositoryOpenPrs,
  trackedRepos,
  fetchPrCommentsSince,
  fetchPendingReview,
  lookupPrIndexes,
  commitPrFileEdit,
  commitPrMerge,
  prHeadPushAccess,
  markPrPathGenerated,
  githubAuthStatus,
  startGithubSetup,
  generateCommitMessage,
  resolveReviewThread,
  refreshPr,
  handleTmuxFocus: createTmuxFocusHandler(),
  activateActionsLease,
  cacheActionsRun,
  cacheRepoActionsRun,
  refreshRepoActionsRun,
  cacheGithubActionsForCommit,
  actionWorkflowGraphs,
  actionJobLog,
  rerunFailedJobs,
  pollOnce,
  webhookCoveredSince: readerCoverageSince,
};
async function handleGithubQuota(runtime: HttpRuntime): Promise<Response> {
  const repos = settingsRepos();
  if (repos.length && repos.every(isGitLab)) return json(null);
  try {
    return json({ ...await runtime.fetchGithubQuota(), userFallbacks: githubUserFallbacks() });
  } catch (err) {
    // The renderer polls quota; while offline a stack trace per poll buries everything else.
    if (isTransportFailure(err)) console.warn(`GitHub quota fetch failed: ${(err as Error).message}`);
    else console.error("GitHub quota fetch failed:", err);
    return json({ error: "GitHub quota unavailable" }, 502);
  }
}

function validBaseBranch(base: string): boolean {
  return base.length <= 255
    && REF_RE.test(base)
    && !base.startsWith(".")
    && !base.endsWith(".")
    && !base.endsWith("/")
    && !base.includes("..")
    && !base.includes("//")
    && !base.includes("@{")
    && base.split("/").every((part) => part !== "." && part !== ".." && !part.startsWith(".") && !part.endsWith(".lock"));
}

const MERGED_PR_ANALYTICS_FRESH_MS = 5 * 60_000;
const mergedPrAnalyticsRefreshes = new Map<string, Promise<MergedPrAnalytics>>();

function windowedMergedPrAnalytics(full: MergedPrAnalytics, days: number): MergedPrAnalytics {
  if (days >= MAX_MERGED_PR_ANALYTICS_DAYS) return full;
  const cutoff = Date.parse(full.asOf) - days * 24 * 60 * 60_000;
  return { ...full, pullRequests: full.pullRequests.filter((pr) => Date.parse(pr.mergedAt) >= cutoff) };
}

function refreshMergedPrAnalytics(repo: string, base: string, runtime: HttpRuntime): Promise<MergedPrAnalytics> {
  const key = `${repo}\0${base}`;
  const inFlight = mergedPrAnalyticsRefreshes.get(key);
  if (inFlight) return inFlight;
  const refresh = runtime.fetchMergedPrAnalytics(repo, base)
    .then((full) => {
      upsertMergedPrAnalyticsCache(repo, base, JSON.stringify(full), full.asOf);
      return full;
    })
    .finally(() => mergedPrAnalyticsRefreshes.delete(key));
  mergedPrAnalyticsRefreshes.set(key, refresh);
  return refresh;
}

async function handleMergedPrAnalytics(url: URL, runtime: HttpRuntime): Promise<Response> {
  const repo = url.searchParams.get("repo") ?? "";
  const base = url.searchParams.get("base") ?? "";
  const rawDays = url.searchParams.get("days");
  const days = rawDays === null ? MAX_MERGED_PR_ANALYTICS_DAYS : Number(rawDays);
  if (
    !validRepo(repo)
    || !validBaseBranch(base)
    || !Number.isSafeInteger(days)
    || days < 1
  ) {
    return json({ error: "invalid repo/base/days" }, 400);
  }

  // Serve the durable copy immediately and revalidate past freshness in the
  // background, so revisiting the screen never waits on GitHub.
  const cappedDays = Math.min(days, MAX_MERGED_PR_ANALYTICS_DAYS);
  const cached = getMergedPrAnalyticsCache(repo, base);
  if (cached) {
    if (Date.now() - Date.parse(cached.fetched_at) > MERGED_PR_ANALYTICS_FRESH_MS) {
      refreshMergedPrAnalytics(repo, base, runtime).catch((err) => {
        console.error(`merged-pr analytics refresh failed for ${repo}@${base}:`, err);
      });
    }
    return json(windowedMergedPrAnalytics(JSON.parse(cached.payload_json) as MergedPrAnalytics, cappedDays));
  }
  try {
    return json(windowedMergedPrAnalytics(await refreshMergedPrAnalytics(repo, base, runtime), cappedDays));
  } catch (err) {
    return githubErrorResponse(err);
  }
}

const ALL_PRS_FRESH_MS = 60_000;

async function handleAllPrs(url: URL, runtime: HttpRuntime): Promise<Response> {
  try {
    const tracked = new Set(await runtime.trackedRepos());
    const requested = url.searchParams.getAll("repo");
    if (requested.some((repo) => !validRepo(repo) || !tracked.has(repo))) {
      return json({ error: "repo is not tracked" }, 400);
    }
    const repos = [...new Set(requested.length ? requested : tracked)].sort();
    if (!repos.length) return json({ prs: [] });
    const now = Date.now();
    for (const [scope, cached] of runtime.allPrsCache) {
      if (now - cached.fetchedAt >= ALL_PRS_FRESH_MS) runtime.allPrsCache.delete(scope);
    }
    const prs: RepositoryOpenPr[] = [];
    const failures: string[] = [];
    const mixed = repos.some(isGitLab) && repos.some((repo) => !isGitLab(repo));
    for (const repo of repos) {
      let rows = runtime.allPrsCache.get(repo)?.prs;
      if (!rows) {
        let refresh = runtime.allPrsRefreshes.get(repo);
        if (!refresh) {
          refresh = runtime.fetchRepositoryOpenPrs(repo).then((rows) => {
            runtime.allPrsCache.set(repo, { prs: rows, fetchedAt: Date.now() });
            return rows;
          }).finally(() => runtime.allPrsRefreshes.delete(repo));
          runtime.allPrsRefreshes.set(repo, refresh);
        }
        try { rows = await refresh; }
        catch (error) {
          if (!mixed || failures.length + 1 === repos.length) throw error;
          failures.push(repo);
          continue;
        }
      }
      for (const pr of rows) {
        const current = getPr(pr.repo, pr.number);
        prs.push(current && current.updated_at >= pr.updatedAt && current.title !== pr.title
          ? { ...pr, title: current.title, updatedAt: current.updated_at }
          : pr);
      }
    }
    prs.sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt)
      || left.repo.localeCompare(right.repo)
      || left.number - right.number
    );
    const media = listBodyMedia();
    return json({ ...(failures.length ? { unavailableRepos: failures } : {}), prs: prs.map((pr) => media.has(prKey(pr)) ? { ...pr, ...mediaFields(media.get(prKey(pr))) } : pr) });
  } catch (err) {
    return githubErrorResponse(err);
  }
}

async function handleGithubUsage(runtime: HttpRuntime): Promise<Response> {
  try {
    const resources = await runtime.fetchGithubQuota();
    const credential = resources.identity ?? "user";
    const recording = restUsageEnabled();
    return json({
      quota: resources.graphql,
      rest: resources.rest,
      search: resources.search,
      userFallbacks: githubUserFallbacks(),
      usage: githubGraphqlUsage(resources.graphql.used, resources.graphql.limit, resources.graphql.resetAt, Date.now(), credential),
      // null while REST usage recording is off for this installation.
      restUsage: recording ? githubRestUsage(resources.rest.used, resources.rest.resetAt, credential) : null,
      greptile: greptileUsage(),
      ...(resources.identities ? {
        restRecordingEnabled: recording,
        identities: resources.identities.map((identity) => ({
          identity: identity.identity,
          kind: identity.kind,
          ...(identity.installationId === undefined ? {} : { installationId: identity.installationId }),
          repositories: identity.repositories,
          quota: identity.graphql,
          rest: identity.rest,
          search: identity.search,
          fetchedAt: identity.fetchedAt,
          usage: identity.graphql
            ? githubGraphqlUsage(identity.graphql.used, identity.graphql.limit, identity.graphql.resetAt, Date.now(), identity.identity)
            : null,
          restUsage: recording && identity.rest
            ? githubRestUsage(identity.rest.used, identity.rest.resetAt, identity.identity)
            : null,
        })),
      } : {}),
    });
  } catch (err) {
    if (isTransportFailure(err)) console.warn(`GitHub usage fetch failed: ${(err as Error).message}`);
    else console.error("GitHub usage fetch failed:", err);
    return githubErrorResponse(err, "GitHub usage unavailable");
  }
}

async function handleRestRecording(req: Request): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || !("enabled" in body) || typeof body.enabled !== "boolean") {
    return json({ error: "enabled must be a boolean" }, 400);
  }
  writeSettings({ rest_usage_enabled: body.enabled });
  return json({ enabled: restUsageEnabled() });
}

async function handleGreptileBudget(req: Request): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || !("budget" in body)) return json({ error: "budget must be a whole number or null" }, 400);
  try {
    writeSettings({ greptile_budget: body.budget });
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
  return json(greptileUsage());
}


const DETAIL_REVALIDATING_HEADER = "x-cockpit-revalidating";

// Resolved threads bump neither updatedAt nor head SHA, so the poller's change gate misses them.
// With live webhook coverage every PR event is recorded in pr_webhook_activity, so only a newer
// event (or the safety net) makes the detail stale.
const TRACKED_STALE_MS = 60_000;
const COVERED_STALE_MS = 30 * 60_000;
const AGENT_SNAPSHOT_RECENT_MS = 5 * 60_000;

export function trackedDetailIsStale(
  fetchedAt: string,
  nowMs: number,
  lastWebhookAt: string | null = null,
  coveredSince: number | null = null,
): boolean {
  const fetchedAtMs = new Date(fetchedAt).getTime();
  if (coveredSince === null || coveredSince > fetchedAtMs) return nowMs - fetchedAtMs > TRACKED_STALE_MS;
  if (lastWebhookAt !== null && Date.parse(lastWebhookAt) > fetchedAtMs) return true;
  return nowMs - fetchedAtMs > COVERED_STALE_MS;
}

// A stored UNKNOWN is retried by the refresh that found it; one stored long ago is reread when opened.
const TRANSIENT_MERGEABILITY_STALE_MS = 30_000;

export function mergeabilityNeedsRefresh(
  fetchedAt: string,
  detail: MergeabilityFields,
  nowMs: number,
): boolean {
  return mergeabilityPending(detail) && nowMs - new Date(fetchedAt).getTime() > TRANSIENT_MERGEABILITY_STALE_MS;
}

function trackedMergeabilityDetail(tracked: PrRow): MergeabilityFields {
  return {
    state: tracked.state,
    isDraft: tracked.is_draft === 1,
    mergeable: tracked.mergeable,
    mergeStateStatus: tracked.merge_state_status,
  };
}

class CheckoutTargetError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function checkoutTargetFor(checkout: string, file: string | null): Promise<{ path: string; target: string }> {
  let canonicalCheckout: string;
  try {
    canonicalCheckout = await realpath(checkout);
  } catch {
    throw new CheckoutTargetError(404, `checkout no longer exists: ${checkout}`);
  }
  if (!file) return { path: canonicalCheckout, target: canonicalCheckout };
  if (path.isAbsolute(file) || file.includes("\0")) throw new CheckoutTargetError(400, "invalid file path");
  const candidate = path.resolve(canonicalCheckout, file);
  const checkoutPrefix = canonicalCheckout.endsWith(path.sep) ? canonicalCheckout : `${canonicalCheckout}${path.sep}`;
  if (!candidate.startsWith(checkoutPrefix)) throw new CheckoutTargetError(400, "file path escapes the checkout");
  let target: string;
  try {
    target = await realpath(candidate);
  } catch {
    throw new CheckoutTargetError(404, `${file} does not exist in the PR checkout`);
  }
  if (!target.startsWith(checkoutPrefix)) throw new CheckoutTargetError(400, "file symlink escapes the checkout");
  return { path: canonicalCheckout, target };
}

function withBaseBranchPr(
  repoName: string,
  num: number,
  detail: PrDetail,
): Record<string, unknown> {
  compactReviewHunks(detail);
  const basePr = getPrByBranch(repoName, detail.baseRefName);
  const headRef = detail.headRefName;
  const lastCommit = detail.lastCommit && {
    ...detail.lastCommit,
    nodes: detail.lastCommit.nodes.map((node) => {
      const rollup = node.commit.statusCheckRollup;
      if (!rollup?.contexts.nodes.length) return node;
      const checks = currentChecks(rollup.contexts.nodes);
      const states = checks.map(checkState);
      const complete = rollup.contexts.pageInfo
        ? !rollup.contexts.pageInfo.hasNextPage
        : rollup.contexts.nodes.length < 100;
      const state = states.includes("running") ? "PENDING"
        : states.some((state) => state === "failed" || state === "cancelled") ? "FAILURE"
        : !complete ? "PENDING" : "SUCCESS";
      return {
        ...node,
        commit: {
          ...node.commit,
          statusCheckRollup: {
            ...rollup,
            state,
            contexts: {
              ...rollup.contexts,
              pageInfo: rollup.contexts.pageInfo ?? { hasNextPage: !complete, endCursor: null },
              nodes: checks,
            },
          },
        },
      };
    }),
  };
  return {
    ...detail,
    lastCommit,
    reviewerScores: currentReviewerScores(detail),
    baseBranchPrNumber: basePr && basePr.number !== num ? basePr.number : null,
    worktreePath: headRef ? worktreePathFor(repoName, headRef) : null,
    windowId: headRef ? worktreeWindowIdFor(repoName, headRef) : null,
    localCheckoutPath: localCheckoutPathFor(repoName),
    localBranch: localBranchFor(repoName),
    mergeMethod: mergeMethodFor(repoName, detail.baseRefName),
    mergeMethodSource: mergeMethodSourceFor(repoName, detail.baseRefName),
    approvedForSafeMerge: approvedForSafeMerge(repoName, num, detail.state),
    markedMerging: detail.state === "OPEN" && hasMergingMark(repoName, num),
    readyForReview: readyForReview(repoName, num, detail.state, detail.headRefOid, labelNames(detail)),
  };
}

// Explicit consent lives apart from pins; it reads false once the feature is off or the PR is closed or merged.
// `state` is GitHub's detail state: tracked rows store every draft, even a closed one, as "draft".
function approvedForSafeMerge(repo: string, number: number, state: string): boolean {
  return state === "OPEN" && safeMergeApprovalEnabled() && hasSafeMergeApproval(repo, number);
}

// An agent's handoff covers exactly the head it verified, and only while the PR stays open and unordered:
// once Theo orders it, the PR has left review and belongs to Kitchen.
function readyForReview(repo: string, number: number, state: unknown, headSha: unknown, labels: string[]): boolean {
  return state === "OPEN" && !ordered(labels) && typeof headSha === "string" && headSha !== "" && reviewHandoffHead(repo, number) === headSha;
}

function ordered(labels: string[]): boolean {
  return labels.some((name) => name === "order" || name.startsWith("kitchen:"));
}

function labelNames(detail: { labels?: { nodes?: Array<{ name: string }> } }): string[] {
  return Array.isArray(detail.labels?.nodes) ? detail.labels.nodes.map((label) => label.name) : [];
}

function cachedPrSnapshot(repoName: string, num: number) {
  const tracked = getPr(repoName, num);
  const cached = getCachedPrDetail(repoName, num);
  const row = !tracked ? cached : cached && cached.fetched_at > tracked.fetched_at ? cached : tracked;
  return row ? { row, tracked: !!tracked } : null;
}

type AgentSnapshotStatus = {
  fetchedAt: string;
  freshness: "recent" | "outdated";
  newerActivityAt: string | null;
  // Why the read could not catch up with newerActivityAt.
  refreshError?: string;
};

export function snapshotStatus(
  fetchedAt: string,
  lastWebhookAt: string | null,
  nowMs = Date.now(),
  coveredSince: number | null = null,
): AgentSnapshotStatus {
  const fetchedAtMs = Date.parse(fetchedAt);
  const newerActivityAt = lastWebhookAt && Date.parse(lastWebhookAt) > fetchedAtMs ? lastWebhookAt : null;
  const ageMs = nowMs - fetchedAtMs;
  const recentMs = coveredSince !== null && coveredSince <= fetchedAtMs ? COVERED_STALE_MS : AGENT_SNAPSHOT_RECENT_MS;
  return {
    fetchedAt,
    freshness: newerActivityAt || !Number.isFinite(ageMs) || ageMs < 0 || ageMs > recentMs ? "outdated" : "recent",
    newerActivityAt,
  };
}

async function handlePrDetail(
  repoName: string, num: number,
  runtime: HttpRuntime,
  awaitFresh = false,
  prefetch = false,
  recordView = true,
): Promise<Response> {
  if (prefetch) {
    const cached = cachedPrSnapshot(repoName, num);
    return cached ? json(withBaseBranchPr(repoName, num, JSON.parse(cached.row.detail_json))) : notPreloaded();
  }
  if (recordView) {
    if (!isMockGithub && !isGitLab(repoName)) void fetchMirror(repoName).catch(() => {});
    notePrViewed(repoName, num);
    trackStep("pr-opened");
  }

  let snapshot = cachedPrSnapshot(repoName, num);
  if (snapshot) {
    let detail = JSON.parse(snapshot.row.detail_json);
    const nowMs = Date.now();
    const lastWebhookAt = lastWebhookAtForPr(repoName, num);
    const stale = snapshot.tracked
      ? trackedDetailIsStale(snapshot.row.fetched_at, nowMs, lastWebhookAt, runtime.webhookCoveredSince(repoName))
      : nowMs - Date.parse(snapshot.row.fetched_at) > UNTRACKED_STALE_MS;
    const mergeabilityStale = mergeabilityNeedsRefresh(
      snapshot.row.fetched_at,
      "head_ref" in snapshot.row ? trackedMergeabilityDetail(snapshot.row) : detail,
      nowMs,
    );
    const revalidate = snapshot.tracked ? runtime.revalidateTrackedPr : runtime.revalidateCachedPrDetail;
    if (!stale && !mergeabilityStale) return json(withBaseBranchPr(repoName, num, detail));
    // A tracked refresh also re-reads the Actions catalog and takes seconds, so paint the
    // stored snapshot now. The UI follows up with ?fresh=1, which joins this revalidation.
    const revalidation = revalidate(repoName, num, "app detail");
    if (!stale || !snapshot.tracked) return json(withBaseBranchPr(repoName, num, detail));
    if (!awaitFresh) {
      return json(withBaseBranchPr(repoName, num, detail), 200, { [DETAIL_REVALIDATING_HEADER]: "1" });
    }
    try {
      await revalidation;
      snapshot = cachedPrSnapshot(repoName, num);
      if (snapshot) detail = JSON.parse(snapshot.row.detail_json);
    } catch (err) {
      console.error(`stale detail refresh failed for ${repoName}#${num}:`, err);
    }
    return json(withBaseBranchPr(repoName, num, detail));
  }

  try {
    const snapshotCutoffAt = new Date().toISOString();
    const detail = await runtime.fetchPrDetail(repoName, num, "app detail");
    if (recordView) {
      const actionsCatalog = runtime.cacheGithubActionsForCommit(repoName, num, detail.checksHeadOid ?? detail.headRefOid, undefined, true, detail.lastCommit)
        .catch((error) => console.error(`Actions coverage refresh failed for ${repoName}#${num}:`, error));
      // The PR view paints before the catalog finishes.
      void actionsCatalog.then(() => invalidatePr(repoName, num));
    }
    upsertCachedPrDetail({
      repo: repoName,
      number: num,
      head_sha: detail.headRefOid,
      detail_json: JSON.stringify(detail),
      fetched_at: snapshotCutoffAt,
    });
    prefetchDetailImages(detail);
    const stored = cachedPrSnapshot(repoName, num)!.row;
    return json(withBaseBranchPr(repoName, num, JSON.parse(stored.detail_json)));
  } catch (err) {
    console.error(`detail fetch failed for ${repoName}#${num}:`, err);
    return githubErrorResponse(err);
  }
}

type AgentPrAnswer = {
  checksHead: string;
  revision: string;
  fetchedAt: string;
  tracked: boolean;
  // Webhooks report every later change: the poll compares it with GitHub, or it is closed and its checks ended.
  eventsSuffice: boolean;
  mergeability: MergeabilityFields;
  state: PrAgentState;
  stateJson: Buffer;
};
const AGENT_ANSWER_LIMIT = 256;
const agentAnswers = new Map<string, AgentPrAnswer>();

// The stored PR as agents read it, rebuilt only after a write that can change it: a hundred listeners
// polling unchanged PRs must not parse and serialize them again on every poll.
function agentPrAnswer(repo: string, num: number): AgentPrAnswer | null {
  const key = prKey({ repo, number: num });
  const known = agentAnswers.get(key);
  if (known && known.revision === prAnswerRevision(repo, num, known.checksHead)) return known;
  agentAnswers.delete(key);
  const snapshot = cachedPrSnapshot(repo, num);
  if (!snapshot) return null;
  if (!isMockGithub && !isGitLab(repo)) void fetchMirror(repo).catch(() => {});
  const detail = JSON.parse(snapshot.row.detail_json) as PrDetail;
  const checksHead = detail.checksHeadOid ?? detail.headRefOid;
  const state = buildPrAgentState(`${repo}${reviewNumber(repo, num)}`, detail);
  const answer = {
    checksHead,
    revision: prAnswerRevision(repo, num, checksHead),
    fetchedAt: snapshot.row.fetched_at,
    tracked: snapshot.tracked,
    eventsSuffice: snapshot.tracked || (detail.state !== "OPEN"
      && !detail.lastCommit.nodes[0]?.commit.statusCheckRollup?.contexts.nodes.some((check) => checkState(check) === "running")),
    mergeability: "head_ref" in snapshot.row ? trackedMergeabilityDetail(snapshot.row)
      : { state: detail.state, isDraft: detail.isDraft, mergeable: detail.mergeable, mergeStateStatus: detail.mergeStateStatus },
    state,
    stateJson: Buffer.from(JSON.stringify(state)),
  };
  agentAnswers.set(key, answer);
  if (agentAnswers.size > AGENT_ANSWER_LIMIT) agentAnswers.delete(agentAnswers.keys().next().value!);
  return answer;
}

// CI reports every job transition, so an answer that only lacks those may trail GitHub this long.
const AGENT_CHECKS_LAG_MS = 60_000;
const LISTENER_CHECKS_LAG_MS = 30_000;

async function readAgentPr(repo: string, num: number, runtime: HttpRuntime, listening: boolean): Promise<{ answer: AgentPrAnswer; refreshError: string | null } | Response> {
  const answer = agentPrAnswer(repo, num);
  if (!answer) {
    try {
      await runtime.revalidateCachedPrDetail(repo, num, "agent read");
    } catch (err) {
      console.error(`detail fetch failed for ${repo}#${num}:`, err);
      return githubErrorResponse(err, undefined, { hotPrs: true });
    }
    const stored = agentPrAnswer(repo, num);
    return stored ? { answer: stored, refreshError: null } : json({ error: "PR snapshot unavailable" }, 503);
  }
  const nowMs = Date.now();
  const lastWebhookAt = lastWebhookAtForPr(repo, num);
  const coveredSince = runtime.webhookCoveredSince(repo);
  const { freshness, newerActivityAt } = snapshotStatus(answer.fetchedAt, lastWebhookAt, nowMs, answer.eventsSuffice ? coveredSince : null);
  const fetchedAtMs = Date.parse(answer.fetchedAt);
  // Without full webhook coverage, something other than the recorded events may have changed too.
  const scope = newerActivityAt && coveredSince !== null && coveredSince <= fetchedAtMs
    ? webhookScopeSince(repo, num, answer.fetchedAt) : "all";
  if (scope === "checks" && nowMs - fetchedAtMs < (listening ? LISTENER_CHECKS_LAG_MS : AGENT_CHECKS_LAG_MS)) {
    return { answer, refreshError: null };
  }
  const stale = answer.tracked || (answer.eventsSuffice && coveredSince !== null && coveredSince <= fetchedAtMs)
    ? trackedDetailIsStale(answer.fetchedAt, nowMs, lastWebhookAt, coveredSince)
    : nowMs - Date.parse(answer.fetchedAt) > UNTRACKED_STALE_MS;
  if (freshness !== "outdated" && !stale && !mergeabilityNeedsRefresh(answer.fetchedAt, answer.mergeability, nowMs)) {
    return { answer, refreshError: null };
  }
  const revalidation = (answer.tracked ? runtime.revalidateTrackedPr : runtime.revalidateCachedPrDetail)(repo, num, "agent read", scope);
  // Age alone can refresh in the background; known newer activity must be joined.
  if (!newerActivityAt) return { answer, refreshError: null };
  // The revalidator reports failures; retain an explicitly outdated cache on quota/outage.
  const refreshError = await revalidation.then(() => null, (error) => error instanceof Error ? error.message : String(error));
  return { answer: agentPrAnswer(repo, num) ?? answer, refreshError };
}

// bulk cache-warming for the inbox: serves only what's already stored, never hits GitHub
const BULK_DETAIL_KEY_CAP = 100;

function bulkDetailKeys(url: URL): { key: string; repo: string; number: number }[] {
  const keys = (url.searchParams.get("keys") ?? "").split(",").filter(Boolean).slice(0, BULK_DETAIL_KEY_CAP);
  return keys.flatMap((key) => {
    const ref = reviewRef(key);
    return ref ? [{ key, ...ref }] : [];
  });
}

function handlePrDetails(url: URL): Response {
  const details: Record<string, unknown> = {};
  for (const { key, repo, number } of bulkDetailKeys(url)) {
    const snapshot = cachedPrSnapshot(repo, number);
    if (snapshot) details[key] = withBaseBranchPr(repo, number, JSON.parse(snapshot.row.detail_json));
  }
  return json({ details });
}

// Inbox rows for any stored PR: tracked PRs exactly as the inbox lists them, PRs opened by link from their cached detail.
async function handlePrRows(url: URL): Promise<Response> {
  const prs: PrRow[] = [];
  for (const { key, repo, number } of bulkDetailKeys(url)) {
    const tracked = getPr(repo, number);
    if (tracked) {
      prs.push(tracked);
      continue;
    }
    const cached = getCachedPrDetail(repo, number);
    if (!cached) continue;
    try {
      prs.push(prRowFromDetail(repo, number, JSON.parse(cached.detail_json), cached.fetched_at));
    } catch (err) {
      console.error(`cached detail for ${key} has no inbox row:`, err);
    }
  }
  const rows = Object.fromEntries(inboxRows(prs).map((row) => [prKey(row), row]));
  const viewerLogin = await primaryViewer();
  return json({ rows, viewerLogin });
}

type PrLinkState = {
  title: string;
  state: "open" | "draft" | "approved" | "merging" | "ordered" | "merged" | "closed";
  // Cockpit's Kitchen stage title, or "Burnt" when the order needs intervention.
  kitchen: string | null;
  ci: "passing" | "failing" | "running" | null;
  // Present and true when an agent marked the current head ready for review.
  ready?: boolean;
};
const LINK_CI_STATES: Record<string, PrLinkState["ci"]> = {
  SUCCESS: "passing",
  FAILURE: "failing",
  ERROR: "failing",
  PENDING: "running",
  EXPECTED: "running",
};

// Compact state for PR links shown outside Cockpit, from the cache only: tracked rows carry labels and CI,
// and the repository index covers merged, closed and other authors' PRs. Unknown keys are omitted, never fetched.
function handlePrStates(url: URL): Response {
  const states: Record<string, PrLinkState> = {};
  const defaultBranches = new Map<string, string | null>();
  let failedMergeKeys: Set<string> | null = null;
  let mergeApprovals: Set<string> | null = null;
  let mergingMarks: Set<string> | null = null;
  let reviewHandoffs: Map<string, { headSha: string; markedAt: string }> | null = null;
  for (const { key, repo, number } of bulkDetailKeys(url)) {
    const tracked = getPr(repo, number);
    if (tracked) {
      const detail = JSON.parse(tracked.detail_json);
      const labels = labelNames(detail);
      if (!defaultBranches.has(repo)) defaultBranches.set(repo, mirrorDefaultBranch(repo));
      const defaultBranch = defaultBranches.get(repo) ?? null;
      failedMergeKeys ??= replicaEnabled() ? replicaFailedMergeKeys() : listFailedMergeKeys();
      mergeApprovals ??= safeMergeApprovalEnabled() ? listSafeMergeApprovalKeys() : new Set<string>();
      mergingMarks ??= listMergingMarkKeys();
      reviewHandoffs ??= listReviewHandoffs();
      const pr = {
        state: tracked.state,
        labels,
        mergeFailed: tracked.state === "OPEN" && failedMergeKeys.has(key),
        baseIsDefaultBranch: defaultBranch === null ? null : tracked.base_ref === defaultBranch,
      };
      const open = tracked.state !== "MERGED" && tracked.state !== "CLOSED";
      const isOrdered = ordered(labels);
      const ready = detail.state === "OPEN" && !isOrdered && tracked.head_sha !== "" && reviewHandoffs.get(key)?.headSha === tracked.head_sha;
      states[key] = {
        title: tracked.title,
        state: tracked.state === "MERGED" ? "merged"
          : tracked.state === "CLOSED" ? "closed"
          : isOrdered ? "ordered"
          : open && mergingMarks.has(key) ? "merging"
          : open && mergeApprovals.has(key) ? "approved"
          : tracked.is_draft === 1 ? "draft"
          : "open",
        kitchen: isBurnt(pr) ? "Burnt" : cookingStage(pr)?.title ?? null,
        ci: open ? LINK_CI_STATES[tracked.ci_status] ?? null : null,
        ...(ready ? { ready: true } : {}),
      };
      continue;
    }
    const indexed = getPrIndexEntry(repo, number);
    if (!indexed) continue;
    states[key] = {
      title: indexed.title,
      state: indexed.state === "MERGED" ? "merged"
        : indexed.state === "CLOSED" ? "closed"
        : indexed.is_draft === 1 ? "draft"
        : "open",
      kitchen: null,
      ci: null,
    };
  }
  return json({ states });
}

type PrSummaryCheck = { name: string; state: CheckState; required: boolean; url: string | null; logBytes: number | null };
type PrSummaryWorkflowRun = { id: number; attempt: number; workflow: string; status: string; conclusion: string | null; holds: "PENDING" | "FAILURE" | "CANCELLED" };
type PrSummaryComment = { author: string; body: string; createdAt: string };
type PrSummaryThread = { handle: string; path: string; line: number | null; outdated: boolean; comments: PrSummaryComment[] };
type PrSummaryReview = PrSummaryComment & { state: string; url: string | null };
type PrSummaryNewComment = PrSummaryComment & {
  kind: PrCommentSince["kind"];
  path: string | null;
  line: number | null;
  state: string | null;
  url: string | null;
};

export interface PrAgentSummary {
  ref: string;
  title: string;
  body: string;
  author: string;
  base: string;
  headSha: string;
  head: string;
  createdAt: string;
  url: string;
  state: string;
  draft: boolean;
  merge: string;
  approvedForSafeMerge: boolean;
  markedMerging: boolean;
  readyForReview: boolean;
  pinned: boolean;
  labels: string[];
  review: string;
  updatedAt: string;
  snapshot: AgentSnapshotStatus | null;
  ci: { headSha: string; checksFetched: boolean; state: string; complete: boolean; passed: number; running: number; failed: number; cancelled: number; skipped: number; checks: PrSummaryCheck[]; workflowRuns: PrSummaryWorkflowRun[] };
  openComments: PrSummaryThread[];
  openCommentsComplete: boolean;
  reviews: PrSummaryReview[];
  reviewsComplete: boolean;
  newCommentsSince: string | null;
  newComments: PrSummaryNewComment[];
  newCommentsComplete: boolean;
  newCommentsError: string | null;
  quota: (Omit<GithubQuota, "identities"> & {
    hotPrs: GithubHotPr[];
    identities?: Array<GithubCredentialQuota & { hotPrs: GithubHotPr[] }>;
  }) | null;
}


export function reviewThreadHandle(threadId: string): string {
  return createHash("sha256").update(threadId).digest("hex").slice(0, 10);
}
function compactText(value: unknown): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text.length <= 800 ? text : `${text.slice(0, 797)}...`;
}

function snapshotAge(fetchedAt: string): string {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(fetchedAt)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

// The part of an answer that only a new prAnswerRevision can change; the rest is read per request.
type PrAgentState = Omit<PrAgentSummary, keyof PrAgentVolatile>;
type PrAgentVolatile = Pick<PrAgentSummary, "approvedForSafeMerge" | "markedMerging" | "readyForReview" | "pinned" | "snapshot"
  | "newCommentsSince" | "newComments" | "newCommentsComplete" | "newCommentsError" | "quota">;

function buildPrAgentState(ref: string, detail: PrDetail): PrAgentState {
  const rollup = detail.lastCommit?.nodes?.[0]?.commit?.statusCheckRollup;
  const checksFetched = detail.lastCommit?.nodes?.[0] !== undefined;
  const checkNodes = currentChecks(rollup?.contexts?.nodes ?? []);
  const { repo, number } = reviewRef(ref)!;
  const checksHead = detail.checksHeadOid ?? detail.headRefOid;
  const observation = actionsObservation(repo, number);
  const runs = latestActionRunAttempts(workflowRunsForLease(repo, number, checksHead));
  const latestRuns = new Map<string, WorkflowRunRow>();
  for (const run of runs) {
    const identity = run.workflow_path || run.workflow_name;
    if ((latestRuns.get(identity)?.run_id ?? 0) < run.run_id) latestRuns.set(identity, run);
  }
  // Catalog evidence belongs to the head, not to an active viewer or detail-fetch time.
  const workflowCoverageComplete = observation?.head_sha === checksHead && observation.bootstrapped_at !== null
    && catalogCoversChecks(checkNodes, runs);
  let workflowsPending = false;
  let workflowsFailed = false;
  let workflowsCancelled = false;
  const workflowRuns: PrSummaryWorkflowRun[] = [];
  for (const run of latestRuns.values()) {
    // A completed run may own no jobs (approval required, cancelled before start); its conclusion settles it.
    const pending = run.status !== "completed" || run.jobs_fetched_at === null;
    const failed = run.conclusion !== null && FAILED_ACTION_CONCLUSIONS[run.conclusion] === true;
    const cancelled = run.conclusion === "cancelled";
    workflowsPending ||= pending;
    workflowsFailed ||= failed;
    workflowsCancelled ||= cancelled;
    if (pending || failed || cancelled) {
      workflowRuns.push({
        id: run.run_id, attempt: run.run_attempt, workflow: run.workflow_name, status: run.status, conclusion: run.conclusion,
        holds: pending ? "PENDING" : failed ? "FAILURE" : "CANCELLED",
      });
    }
  }
  const checks: PrSummaryCheck[] = [];
  const counts: Record<CheckState, number> = { passed: 0, running: 0, failed: 0, cancelled: 0, skipped: 0 };
  // a cached log turns a red check into something an agent can read without another GitHub call
  const logBytesByJob = new Map<number, number>();
  for (const job of listRunJobs(repo, checksHead)) {
    if (job.log_bytes !== null) logBytesByJob.set(job.job_id, job.log_bytes);
  }
  for (const check of checkNodes) {
    const state = checkState(check);
    // Historical contexts remain in the detail cache, not in this current-head summary.
    counts[state] += 1;
    const name = String(check.__typename === "CheckRun" ? check.name : check.context);
    const jobId = check.__typename === "CheckRun"
      ? check.databaseId ?? Number(check.detailsUrl?.match(/\/jobs?\/(\d+)/)?.[1] ?? 0) : 0;
    checks.push({
      name,
      state,
      required: check.isRequired === true,
      url: check.__typename === "CheckRun" ? check.detailsUrl ?? null : check.targetUrl ?? null,
      logBytes: logBytesByJob.get(jobId) ?? null,
    });
  }

  const openComments: PrSummaryThread[] = detail.reviewThreads.nodes
    .filter((thread) => !thread.isResolved)
    .map((thread) => ({
      handle: reviewThreadHandle(thread.id),
      path: thread.path,
      line: thread.line,
      outdated: thread.isOutdated,
      comments: thread.comments.nodes.map((comment) => ({
        author: comment.author?.login ?? "unknown",
        body: comment.body,
        createdAt: comment.createdAt,
      })),
    }));

  const checkPageComplete = checksFetched && (!rollup ||
    (rollup.contexts.pageInfo ? !rollup.contexts.pageInfo.hasNextPage : rollup.contexts.nodes.length < 100));
  const commentPagesComplete =
    detail.reviewThreads.pageInfo?.hasNextPage === false &&
    detail.reviewThreads.nodes
      .filter((thread) => !thread.isResolved)
      .every((thread) => thread.comments.pageInfo?.hasNextPage === false);

  return {
    ref,
    title: compactText(detail.title),
    body: String(detail.body ?? ""),
    url: String(detail.url ?? ""),
    author: String(detail.author?.login ?? "unknown"),
    base: String(detail.baseRefName ?? ""),
    head: String(detail.headRefName ?? ""),
    headSha: String(detail.headRefOid ?? ""),
    createdAt: String(detail.createdAt ?? ""),
    state: String(detail.state ?? "UNKNOWN"),
    draft: detail.isDraft === true,
    merge: String(detail.mergeStateStatus ?? detail.mergeable ?? "UNKNOWN"),
    labels: (detail.labels?.nodes ?? []).map((label) => label.name),
    review: String(detail.reviewDecision ?? "NONE"),
    updatedAt: String(detail.updatedAt ?? ""),
    ci: {
      headSha: String(detail.headRefOid ?? ""), checksFetched,
      state: counts.running || workflowsPending ? "PENDING" : counts.failed || workflowsFailed ? "FAILURE"
        : !workflowCoverageComplete || !checkPageComplete ? "PENDING"
        : counts.cancelled || workflowsCancelled ? "CANCELLED" : checks.length || latestRuns.size ? "SUCCESS" : "NONE",
      complete: checkPageComplete && workflowCoverageComplete && !workflowsPending,
      ...counts, checks, workflowRuns,
    },
    openComments,
    openCommentsComplete: commentPagesComplete,
    reviews: detail.reviews.nodes
      .filter((review) => review.body.trim())
      .map((review) => ({
        author: review.author?.login ?? "unknown",
        state: review.state,
        body: review.body,
        createdAt: review.submittedAt,
        url: review.databaseId && detail.url ? `${detail.url}#pullrequestreview-${review.databaseId}` : null,
      })),
    reviewsComplete: detail.reviews.pageInfo?.hasNextPage === false,
  };
}

function prAgentVolatile(
  state: PrAgentState,
  snapshot: AgentSnapshotStatus | null,
  quota: GithubQuota | null,
  newCommentsSince: string | null,
  commentsSince: PrCommentSince[],
  commentsError: string | null,
): PrAgentVolatile {
  const { repo, number } = reviewRef(state.ref)!;
  return {
    approvedForSafeMerge: approvedForSafeMerge(repo, number, state.state),
    markedMerging: state.state === "OPEN" && hasMergingMark(repo, number),
    readyForReview: readyForReview(repo, number, state.state, state.headSha, state.labels),
    pinned: getRanks().has(`${repo}#${number}`),
    snapshot,
    newCommentsSince,
    newComments: commentsSince,
    newCommentsComplete: commentsError === null,
    newCommentsError: commentsError,
    quota: quota && {
      ...quota,
      hotPrs: recentHotPrs(quota.identity ?? "user"),
      identities: quota.identities?.map((identity) => ({
        ...identity, hotPrs: recentHotPrs(identity.identity),
      })),
    },
  };
}

export function buildPrAgentSummary(
  ref: string,
  detail: PrDetail & { agentSnapshot?: AgentSnapshotStatus },
  quota: GithubQuota | null,
  newCommentsSince: string | null = null,
  commentsSince: PrCommentSince[] = [],
  commentsError: string | null = null,
): PrAgentSummary {
  const state = buildPrAgentState(ref, detail);
  return { ...state, ...prAgentVolatile(state, detail.agentSnapshot ?? null, quota, newCommentsSince, commentsSince, commentsError) };
}

export interface AgentSummaryFormatOptions {
  comments?: boolean;
  body?: boolean;
  digest?: boolean;
}

function newCommentLine(comment: PrSummaryNewComment): string {
  const location = comment.path ? ` · \`${comment.path}${comment.line == null ? "" : `:${comment.line}`}\`` : "";
  const verdict = comment.state ? ` · ${comment.state.toLowerCase().replace(/_/g, " ")}` : "";
  return `- @${comment.author} · ${comment.kind}${verdict}${location}: ${compactText(comment.body)}${comment.url ? ` — ${comment.url}` : ""}`;
}

function openThreadLines(summary: PrAgentSummary, staleMarkers: string[]): string[] {
  const lines: string[] = [];
  if (summary.openComments.length === 0) lines.push("_No open review comments._");
  for (const thread of summary.openComments) {
    lines.push(`- \`${thread.handle}\` · \`${thread.path}${thread.line == null ? "" : `:${thread.line}`}\`${thread.outdated ? " · OUTDATED" : ""}${thread.outdated && thread.comments.some((comment) => staleMarkers.some((marker) => comment.body.includes(marker))) ? " · STALE AUTO-RESOLVE — resolve manually" : ""}`);
    for (const comment of thread.comments) lines.push(`  - @${comment.author}: ${compactText(comment.body)}`);
  }
  if (!summary.openCommentsComplete) lines.push("_Partial: review threads or replies may be missing._");
  return lines;
}

function formatPrAgentDigest(summary: PrAgentSummary, includeComments: boolean, staleMarkers: string[]): string {
  const lines: string[] = [];
  if (summary.snapshot?.freshness === "outdated") {
    lines.push(`Cached snapshot: OUTDATED · ${snapshotAge(summary.snapshot.fetchedAt)} old · ${summary.snapshot.fetchedAt}`);
    if (summary.snapshot.newerActivityAt) lines.push(`Known newer activity: webhook received ${summary.snapshot.newerActivityAt}.`);
    if (summary.snapshot.refreshError) lines.push(`Refresh failed: ${summary.snapshot.refreshError}`);
  }
  const coreExhausted = coreExhaustionLine(summary);
  if (coreExhausted) lines.push(coreExhausted);
  const attention = summary.ci.checks.filter((check) => check.state === "failed" || check.state === "cancelled");
  const settledRuns = summary.ci.workflowRuns.filter((run) => run.holds !== "PENDING");
  if (attention.length > 0 || settledRuns.length > 0) {
    lines.push(`CI: ${summary.ci.state}`);
    for (const check of attention) {
      const log = check.logBytes === null ? "" : ` · log cached (${Math.max(1, Math.round(check.logBytes / 1024))} KB)`;
      lines.push(`- ${check.state.toUpperCase()}${check.required ? " required" : ""}: ${check.name}${log}`);
    }
    lines.push(...settledRuns.map(workflowRunLine));
    if (attention.some((check) => check.logBytes !== null)) {
      lines.push(`Read a cached log with \`pr-cockpit ${summary.ref} --logs [check name]\`.`);
    }
  }
  if (summary.ci.running > 0) {
    lines.push(`Inspect queued and running Actions state with \`pr-cockpit ${summary.ref} --jobs\`.`);
  }
  if (includeComments) {
    if (summary.newCommentsError) lines.push(`New comments unavailable: ${summary.newCommentsError}`);
    const commentLines = summary.newComments.length > 0
      ? summary.newComments.map(newCommentLine)
      : summary.openComments.length > 0 ? openThreadLines(summary, staleMarkers) : [];
    if (commentLines.length > 0) {
      if (lines.length > 0) lines.push("");
      lines.push(...commentLines);
    }
  }
  if (lines.length === 0) lines.push(`No new comments. CI: ${summary.ci.state} · Review: ${summary.review}.`);
  return `${mergeApprovalLine(summary)}\n${mergingMarkLine(summary)}\n${reviewHandoffLine(summary)}\n${lines.join("\n")}\n`;
}

function workflowRunLine(run: PrSummaryWorkflowRun): string {
  const state = run.status === "completed" ? run.conclusion ?? "completed" : run.status;
  const jobs = run.status === "completed" && run.holds === "PENDING" ? " · jobs not cached yet" : "";
  return `- WORKFLOW ${state.toUpperCase()}: ${run.workflow} · run ${run.id} attempt ${run.attempt}${jobs}`;
}

function mergeApprovalLine(summary: PrAgentSummary): string {
  return `Merge approval: ${summary.approvedForSafeMerge ? "approved for safe merge" : "not granted"}`;
}

function mergingMarkLine(summary: PrAgentSummary): string {
  return `Merging mark: ${summary.markedMerging ? "marked merging (Theo approved; not merge authority)" : "not marked"}`;
}

function reviewHandoffLine(summary: PrAgentSummary): string {
  return `Review handoff: ${summary.readyForReview ? "ready for review" : "not marked"}`;
}

function activeAgentQuota(summary: PrAgentSummary) {
  const { repo } = reviewRef(summary.ref)!;
  return summary.quota?.identities?.find((identity) => identity.kind === "app" && identity.repositories.includes(repo))
    ?? summary.quota;
}

function coreExhaustionLine(summary: PrAgentSummary): string | null {
  const quota = activeAgentQuota(summary);
  const hottest = quota?.hotPrs[0];
  return quota?.rest?.remaining === 0
    ? `GitHub ${"kind" in quota && quota.kind === "app" ? "App " : ""}core REST quota exhausted until ${quota.rest.resetAt}${hottest ? `; hottest PR: ${hotPrLabel(hottest)}` : ""}.`
    : null;
}

export function formatPrAgentSummary(summary: PrAgentSummary, options: AgentSummaryFormatOptions = {}): string {
  const { comments: includeComments = true, body: includeBody = true, digest = false } = options;
  const { repo, number } = reviewRef(summary.ref)!;
  const ciName = isGitLab(repo) ? "GitLab pipelines" : "GitHub Actions";
  const staleMarkers = reviewBots().flatMap((bot) => bot.staleMarker ? [bot.staleMarker] : []);
  if (digest) return formatPrAgentDigest(summary, includeComments, staleMarkers);
  const lines = [
    `# ${isGitLab(repo) ? "Merge Request" : "Pull Request"} ${reviewNumber(repo, number)}: ${summary.title}`,
    "",
    `State: ${summary.state}`,
    `Draft: ${summary.draft}`,
    `Author: @${summary.author}`,
    `Base: ${summary.base}`,
    `Head: ${summary.head}`,
    `Head SHA: ${summary.headSha}`,
    `Merge state: ${summary.merge}`,
    mergeApprovalLine(summary),
    mergingMarkLine(summary),
    reviewHandoffLine(summary),
    `Labels: ${summary.labels.length ? summary.labels.join(", ") : "none"}`,
    `Created: ${summary.createdAt}`,
    `Updated: ${summary.updatedAt}`,
    `URL: ${summary.url}`,
  ];
  if (summary.snapshot) {
    const { fetchedAt, freshness, newerActivityAt, refreshError } = summary.snapshot;
    lines.push("", `Cached snapshot: ${freshness === "outdated" ? "OUTDATED · " : ""}${snapshotAge(fetchedAt)} old · ${fetchedAt}`);
    if (newerActivityAt) {
      lines.push(`Known newer activity: webhook received ${newerActivityAt}. This snapshot does not include that activity.`);
    }
    if (refreshError) lines.push(`Refresh failed: ${refreshError}`);
    const activeQuota = activeAgentQuota(summary);
    if (activeQuota?.graphql?.remaining === 0 && !restFallbackEnabled()) {
      lines.push(`Refresh unavailable until ${activeQuota.graphql.resetAt}: GitHub ${"kind" in activeQuota && activeQuota.kind === "app" ? "App " : ""}GraphQL quota exhausted.`);
    }
    const coreExhausted = coreExhaustionLine(summary);
    if (coreExhausted) lines.push(coreExhausted);
  }

  lines.push("", "## Body", "");
  lines.push(includeBody ? summary.body || "_No body._" : `_Omitted. Read it with \`pr-cockpit ${summary.ref}\`._`);
  lines.push("", "## Cockpit Status", "");
  lines.push(
    `Review: ${summary.review} · CI: ${summary.ci.state}`,
    `Checks: ${summary.ci.passed} passed · ${summary.ci.running} running · ${summary.ci.failed} failed · ${summary.ci.cancelled} cancelled · ${summary.ci.skipped} skipped · ${summary.ci.checks.length} total${!summary.ci.checksFetched ? " · NOT FETCHED" : summary.ci.complete ? "" : " · PARTIAL (checks or workflow coverage incomplete)"}`,
  );
  for (const check of summary.ci.checks) {
    const log = check.logBytes === null ? "" : ` · log cached (${Math.max(1, Math.round(check.logBytes / 1024))} KB)`;
    lines.push(`- ${check.state.toUpperCase()}${check.required ? " required" : ""}: ${check.name}${log}${check.url ? ` — ${check.url}` : ""}`);
  }
  lines.push(...summary.ci.workflowRuns.map(workflowRunLine));
  if (summary.ci.checks.some((check) => check.logBytes !== null)) {
    lines.push("", `Read a cached log with \`pr-cockpit ${summary.ref} --logs [check name]\` instead of polling ${ciName}.`);
  }
  if (summary.ci.running > 0) {
    lines.push("", `Inspect queued and running ${reviewFeatures(repo).checks} state with \`pr-cockpit ${summary.ref} --jobs\` instead of polling ${ciName}.`);
  }

  if (includeComments && summary.newCommentsSince) {
    lines.push("", `## New Comments Since ${summary.newCommentsSince}`, "");
    if (summary.newCommentsError) lines.push(`_New comments unavailable: ${summary.newCommentsError}_`);
    else if (summary.newComments.length === 0) lines.push("_No new comments._");
    for (const comment of summary.newComments) lines.push(newCommentLine(comment));
  } else if (includeComments) {
    lines.push("", "## Reviews", "");
    if (summary.reviews.length === 0) lines.push("_No review bodies._");
    for (const review of summary.reviews) {
      lines.push(`- @${review.author} · ${review.state.toLowerCase().replace(/_/g, " ")} · ${review.createdAt}: ${compactText(review.body)}${review.url ? ` — ${review.url}` : ""}`);
    }
    if (!summary.reviewsComplete) lines.push(`_Partial: newer reviews may be missing; read them with \`pr-cockpit ${summary.ref} --new-since DATE\`._`);
    lines.push("", "## Open Review Comments", "");
    lines.push(...openThreadLines(summary, staleMarkers));
  }

  lines.push("", summary.quota
    ? `${summary.quota.identities ? "Personal quota" : "Quota"}: REST ${summary.quota.rest.remaining}/${summary.quota.rest.limit} left · GraphQL ${summary.quota.graphql.remaining}/${summary.quota.graphql.limit} left${summary.quota.search ? ` · Search ${summary.quota.search.remaining}/${summary.quota.search.limit} left` : ""}`
    : "Quota: unavailable");
  // Every PR over 100 calls, and at least the five hottest.
  const hotPrs = summary.quota?.hotPrs.filter((hot, index) => index < 5 || hot.calls > 100) ?? [];
  if (hotPrs.length) {
    lines.push(`${summary.quota?.identities ? "Personal hot PRs" : "Hot PRs"} (charged core REST calls, last 60m): ${hotPrs.map((hot) => `${hot.pr} ${hot.calls} (mostly ${hot.source})`).join(" · ")}`);
  }
  for (const identity of summary.quota?.identities ?? []) {
    if (identity.kind !== "app") continue;
    const resource = (quota: GithubCredentialQuota["rest"]) => quota ? `${quota.remaining}/${quota.limit} left` : "unknown";
    lines.push(`GitHub App quota (installation ${identity.installationId ?? identity.identity}): REST ${resource(identity.rest)} · GraphQL ${resource(identity.graphql)} · Search ${resource(identity.search)}`);
    const hot = identity.hotPrs.filter((pr, index) => index < 5 || pr.calls > 100);
    if (hot.length) {
      lines.push(`GitHub App hot PRs (installation ${identity.installationId ?? identity.identity}, charged core REST calls, last 60m): ${hot.map((pr) => `${pr.pr} ${pr.calls} (mostly ${pr.source})`).join(" · ")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}


async function handleAgentPr(
  repoName: string, num: number,
  url: URL,
  runtime: HttpRuntime,
): Promise<Response> {
  const format = url.searchParams.get("format") ?? "markdown";
  if (format !== "markdown" && format !== "json") return json({ error: "format must be markdown or json" }, 400);
  const commentsInput = url.searchParams.get("comments");
  if (commentsInput !== null && commentsInput !== "0" && commentsInput !== "1") return json({ error: "comments must be 0 or 1" }, 400);
  const includeComments = commentsInput !== "0";
  const bodyInput = url.searchParams.get("body");
  if (bodyInput !== null && bodyInput !== "0" && bodyInput !== "1") return json({ error: "body must be 0 or 1" }, 400);
  const includeBody = bodyInput !== "0";
  const digestInput = url.searchParams.get("digest");
  if (digestInput !== null && digestInput !== "0" && digestInput !== "1") return json({ error: "digest must be 0 or 1" }, 400);
  const digest = digestInput === "1";
  const sinceInput = url.searchParams.get("since");
  let newCommentsSince: string | null = null;
  if (sinceInput !== null) {
    const sinceMs = Date.parse(sinceInput);
    if (!Number.isFinite(sinceMs)) return json({ error: "since must be an ISO date or timestamp" }, 400);
    newCommentsSince = new Date(sinceMs).toISOString();
  }

  let quota: GithubQuota | null = null;
  try {
    if (!isGitLab(repoName)) quota = await runtime.fetchGithubQuota();
  } catch (err) {
    console.error("GitHub quota fetch failed:", err);
  }
  const listening = url.searchParams.get("fresh") === "1" || url.searchParams.get("listen") === "1";
  const read = await readAgentPr(repoName, num, runtime, listening);
  if (read instanceof Response) return read;
  const { answer, refreshError } = read;
  const fresh = url.searchParams.get("fresh") === "1";
  // A webhook may arrive during revalidation. Listen retries rather than emitting that snapshot.
  if (fresh && snapshotStatus(answer.fetchedAt, lastWebhookAtForPr(repoName, num)).newerActivityAt) {
    return json({ error: "PR snapshot predates known activity" }, 409);
  }
  let commentsSince: PrCommentSince[] = [];
  let commentsError: string | null = null;
  if (includeComments && newCommentsSince !== null) {
    try {
      commentsSince = await runtime.fetchPrCommentsSince(repoName, num, newCommentsSince);
    } catch (err) {
      // The cached PR state is still current; only the comment delta is missing from this answer.
      console.error(`Comments fetch failed for ${repoName}${reviewNumber(repoName, num)}:`, err);
      commentsError = reconciliationError(err);
    }
  }
  const snapshot = snapshotStatus(answer.fetchedAt, lastWebhookAtForPr(repoName, num), Date.now(),
    answer.eventsSuffice ? runtime.webhookCoveredSince(repoName) : null);
  if (refreshError && snapshot.newerActivityAt) snapshot.refreshError = refreshError;
  if (fresh && snapshot.newerActivityAt) {
    return json({ error: "PR snapshot predates known activity" }, 409);
  }
  const volatile = prAgentVolatile(answer.state, snapshot, quota, newCommentsSince, commentsSince, commentsError);
  if (format === "json") {
    // Both objects have fields, so replacing the first's closing brace with a comma joins them.
    const body = Buffer.concat([answer.stateJson.subarray(0, -1), Buffer.from(`,${JSON.stringify(volatile).slice(1)}`)]);
    return new Response(body, { headers: { "content-type": "application/json" } });
  }
  const summary = { ...answer.state, ...volatile };
  return new Response(formatPrAgentSummary(summary, { comments: includeComments, body: includeBody, digest }), {
    headers: { "content-type": "text/markdown; charset=utf-8" },
  });
}

function markReviewThreadResolved(repo: string, number: number, threadId: string): void {
  const snapshot = cachedPrSnapshot(repo, number);
  const tracked = snapshot && "head_ref" in snapshot.row ? snapshot.row : null;
  if (tracked) {
    const detail = JSON.parse(tracked.detail_json) as PrDetail;
    const thread = detail.reviewThreads.nodes.find((candidate) => candidate.id === threadId);
    if (!thread || thread.isResolved) return;
    thread.isResolved = true;
    const unresolved = detail.reviewThreads.nodes.filter((candidate) => !candidate.isResolved && !candidate.isOutdated);
    upsertPr({
      ...tracked,
      unresolved_count: unresolved.length,
      needs_me_rank: needsMeRank({
        ciStatus: tracked.ci_status,
        reviewDecision: tracked.review_decision,
        unresolvedCount: unresolved.length,
        mergeable: tracked.mergeable,
        isDraft: tracked.is_draft === 1,
      }),
      greptile_unresolved_count: unresolved.filter(
        (candidate) => candidate.comments.nodes[0]?.author?.login === "greptile-apps",
      ).length,
      detail_json: JSON.stringify(detail),
    });
    invalidatePr(repo, number);
    invalidateInbox();
    return;
  }
  const cached = snapshot?.row;
  if (!cached) return;
  const detail = JSON.parse(cached.detail_json) as PrDetail;
  const thread = detail.reviewThreads.nodes.find((candidate) => candidate.id === threadId);
  if (!thread || thread.isResolved) return;
  thread.isResolved = true;
  upsertCachedPrDetail({ ...cached, detail_json: JSON.stringify(detail) });
  invalidatePr(repo, number);
}

function fieldValue(payload: object, field: string): unknown {
  return Reflect.get(payload, field);
}

function requiredString(payload: object, field: string): string {
  const value = fieldValue(payload, field);
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  return value;
}

function requiredBoolean(payload: object, field: string): boolean {
  const value = fieldValue(payload, field);
  if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
  return value;
}

function requiredLogins(payload: object): string[] {
  const logins = fieldValue(payload, "logins");
  if (!Array.isArray(logins) || logins.length === 0 || !logins.every((login): login is string => typeof login === "string")) {
    throw new Error("logins must be a non-empty string array");
  }
  return logins;
}

function requiredLabels(payload: object): string[] {
  const labels = fieldValue(payload, "labels");
  if (!Array.isArray(labels) || labels.length === 0 || !labels.every((label): label is string => typeof label === "string" && label.length > 0)) {
    throw new Error("labels must be a non-empty string array");
  }
  return labels;
}

function reviewThreadByHandle(detail: PrDetail, handle: unknown) {
  if (typeof handle !== "string" || !/^[0-9a-f]{10}$/.test(handle)) throw new Error("valid thread handle required");
  const matches = detail.reviewThreads.nodes.filter((thread) => reviewThreadHandle(thread.id) === handle);
  if (matches.length === 0) throw new Error("review thread handle not found");
  if (matches.length > 1) throw new Error("review thread handle is ambiguous");
  return matches[0]!;
}

export function normalizeAgentMutation(repo: string, number: number, detail: PrDetail, input: unknown): MutationPayload {
  if (!input || typeof input !== "object" || Array.isArray(input) || !("kind" in input) || typeof input.kind !== "string") {
    throw new Error("mutation kind required");
  }
  switch (input.kind) {
    case "merge": {
      const force = fieldValue(input, "force");
      const method = fieldValue(input, "method");
      if ("force" in input && typeof force !== "boolean") throw new Error("force must be a boolean");
      if ("method" in input && !isMergeMethod(method)) throw new Error("invalid merge method");
      const baseRef = currentBaseRef(repo, number);
      return {
        kind: "merge",
        force: force === true,
        baseRef,
        headSha: detail.headRefOid,
        method: isMergeMethod(method) ? method : mergeMethodFor(repo, baseRef),
        source: isMergeMethod(method) ? "explicit" : mergeMethodSourceFor(repo, baseRef),
      };
    }
    case "stack-link": {
      const pullRequests = fieldValue(input, "pullRequests");
      if (!isStackLinkList(pullRequests)) throw new Error("pullRequests must list two or more distinct pull request numbers, bottom to top");
      return { kind: "stack-link", pullRequests };
    }
    case "reply-to-thread": {
      const thread = reviewThreadByHandle(detail, fieldValue(input, "threadHandle"));
      const rootCommentId = thread.comments.nodes[0]?.databaseId;
      if (!Number.isInteger(rootCommentId)) throw new Error("review thread has no replyable root comment");
      return { kind: "reply-to-thread", rootCommentId: rootCommentId!, body: requiredString(input, "body") };
    }
    case "resolve-thread": {
      const resolved = fieldValue(input, "resolved");
      if ("resolved" in input && typeof resolved !== "boolean") throw new Error("resolved must be a boolean");
      const thread = reviewThreadByHandle(detail, fieldValue(input, "threadHandle"));
      const choice = fieldValue(input, "codeScanningDismissal");
      if (choice !== undefined && !isCodeScanningThread(thread)) throw new Error("CodeQL dismissal is only available for security-bot threads");
      const codeScanningDismissal = choice !== undefined || (resolved !== false && isCodeScanningThread(thread))
        ? validateCodeScanningDismissal(choice) : undefined;
      return { kind: "resolve-thread", threadId: thread.id, resolved: resolved !== false, ...(codeScanningDismissal ? { codeScanningDismissal } : {}) };
    }
    case "comment":
      return { kind: "comment", body: requiredString(input, "body") };
    case "review-verdict": {
      const event = fieldValue(input, "event");
      if (event !== "APPROVE" && event !== "REQUEST_CHANGES" && event !== "COMMENT") throw new Error("invalid review event");
      return { kind: "review-verdict", event, body: requiredString(input, "body"), ...(isGitLab(repo) ? { headSha: detail.headRefOid } : {}) };
    }
    case "update-branch":
    case "ready-for-review":
    case "convert-to-draft":
    case "close":
    case "reopen":
      return { kind: input.kind };
    case "auto-merge":
      return { kind: "auto-merge", enable: requiredBoolean(input, "enable") };
    case "github-auto-merge": {
      const enable = requiredBoolean(input, "enable");
      if (!enable) return { kind: "github-auto-merge", enable: false };
      const method = fieldValue(input, "method");
      if (!isMergeMethod(method)) throw new Error("invalid merge method");
      return { kind: "github-auto-merge", enable: true, method };
    }
    case "inline-comment": {
      const line = fieldValue(input, "line");
      const side = fieldValue(input, "side");
      if (!Number.isInteger(line) || Number(line) < 1) throw new Error("line must be a positive integer");
      if (side !== "LEFT" && side !== "RIGHT") throw new Error("side must be LEFT or RIGHT");
      const startLine = fieldValue(input, "startLine");
      const startSide = fieldValue(input, "startSide");
      if (startLine === undefined && startSide === undefined) {
        return {
          kind: "inline-comment",
          ...(isGitLab(repo) ? { headSha: detail.headRefOid } : {}),
          path: requiredString(input, "path"),
          line: Number(line),
          side,
          body: requiredString(input, "body"),
        };
      }
      if (!Number.isInteger(startLine) || Number(startLine) < 1) throw new Error("startLine must be a positive integer");
      if (startSide !== "LEFT" && startSide !== "RIGHT") throw new Error("startSide must be LEFT or RIGHT");
      return {
        kind: "inline-comment",
        path: requiredString(input, "path"),
        line: Number(line),
        side,
        startLine: Number(startLine),
        startSide,
        body: requiredString(input, "body"),
      };
    }
    case "assign":
    case "unassign":
    case "request-reviewers":
    case "unrequest-reviewers":
      return { kind: input.kind, logins: requiredLogins(input) };
    case "add-labels":
    case "remove-labels":
      return { kind: input.kind, labels: requiredLabels(input) };
    case "edit-body": {
      const body = requiredString(input, "body");
      if (fieldValue(input, "task") !== undefined) throw new Error("send checkbox ticks as tasks: [{ key, checked }]");
      const tasks = fieldValue(input, "tasks");
      if (tasks === undefined) return { kind: "edit-body", body };
      if (!Array.isArray(tasks) || tasks.length === 0 || !tasks.every(isTaskIntent)) throw new Error("tasks must list keys with checked booleans");
      return { kind: "edit-body", body, tasks: tasks.map((task) => ({ key: task.key, checked: task.checked })) };
    }
    case "edit-title":
      return { kind: "edit-title", title: requiredString(input, "title") };
    case "edit-base":
      return { kind: "edit-base", base: requiredString(input, "base") };
    default:
      throw new Error(`unsupported mutation kind: ${input.kind}`);
  }
}

async function agentStackMerge(repo: string, number: number, input: object): Promise<MutationPayload> {
  if ("force" in input) throw new Error("a stack merge cannot bypass merge requirements");
  const method = fieldValue(input, "method");
  if ("method" in input && !isMergeMethod(method)) throw new Error("invalid merge method");
  if ("bypassRules" in input && input.bypassRules !== true) throw new Error("bypassRules must be true or omitted");
  const { stack } = await lookupStack(repo, number, "user action", true);
  if (!stack) throw new Error(`${repo}#${number} is not in a GitHub stack`);
  const { layers, blocker } = planStackMerge(stack, number);
  if (blocker) throw new Error(blocker);
  return {
    kind: "stack-merge",
    ...("bypassRules" in input ? { bypassRules: true } : {}),
    stack: stack.number,
    baseRef: stack.baseRef,
    layers: layers.map((layer) => {
      const headSha = cachedPrSnapshot(repo, layer.number)?.row.head_sha;
      if (!headSha) throw new Error(`Read ${repo}#${layer.number} in Cockpit before merging its stack`);
      return { number: layer.number, headSha };
    }),
    method: isMergeMethod(method) ? method : mergeMethodFor(repo, stack.baseRef),
  };
}

async function handlePrStack(repo: string, number: number, url: URL, agent: boolean): Promise<Response> {
  const format = agent ? url.searchParams.get("format") ?? "markdown" : "json";
  if (format !== "markdown" && format !== "json") return json({ error: "format must be markdown or json" }, 400);
  const { stack, fetchedAt } = await lookupStack(repo, number, agent ? "agent read" : "app detail", url.searchParams.get("fresh") === "1");
  if (!stack) {
    return format === "json" ? json({ stack: null, fetchedAt }) : new Response(`${repo}#${number} is not in a GitHub stack.\n`, {
      headers: { "content-type": "text/markdown; charset=utf-8" },
    });
  }
  const plan = planStackMerge(stack, number);
  const mergeThrough = {
    layers: plan.layers.map((layer) => ({ number: layer.number, headSha: layer.headSha })),
    method: mergeMethodFor(repo, stack.baseRef),
    blocker: plan.blocker,
  };
  if (format === "json") {
    const position = stack.layers.find((layer) => layer.number === number)!.position;
    return json({ stack: { ...stack, size: stack.layers.length, position, mergeThrough }, fetchedAt });
  }
  return new Response([
    `# Stack #${stack.number} into ${stack.baseRef}`,
    stack.url,
    "",
    ...stack.layers.map((layer) => [
      `${layer.position}. #${layer.number}${layer.number === number ? " (this PR)" : ""}`,
      layer.state === "OPEN" ? `${layer.draft ? "DRAFT" : "OPEN"} ${layer.queued ? "QUEUED" : layer.mergeState}` : layer.state,
      `${layer.headRef} ${layer.headSha.slice(0, 7)}`,
      layer.title,
    ].join(" · ")),
    "",
    mergeThrough.blocker
      ? `Cannot merge through #${number}: ${mergeThrough.blocker}`
      : `Merging through #${number} lands ${mergeThrough.layers.map((layer) => `#${layer.number}`).join(", ")} in ${stack.baseRef} via ${stack.mergeQueue ? "the merge queue" : mergeThrough.method}, or nothing if GitHub rejects any layer`,
    "",
  ].join("\n"), { headers: { "content-type": "text/markdown; charset=utf-8" } });
}

async function handleAgentMutation(repoName: string, num: number, req: Request): Promise<Response> {
  const stored = cachedPrSnapshot(repoName, num)?.row;
  if (!stored) return json({ error: "PR is not cached yet" }, 404);
  const detail = JSON.parse(stored.detail_json) as PrDetail;
  const requestBody: unknown = await req.json().catch(() => null);
  try {
    if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody) || !("payload" in requestBody)) {
      throw new Error("mutation payload required");
    }
    const input = requestBody.payload;
    const payload = input && typeof input === "object" && "kind" in input && input.kind === "stack-merge"
      ? await agentStackMerge(repoName, num, input)
      : normalizeAgentMutation(repoName, num, detail, input);
    const refusal = greptileRefusal(repoName, num, detail, payload);
    if (refusal) return json({ error: refusal }, 403);
    return json({ id: enqueueMutation({ repo: repoName, number: num, payload, cli: true }) }, 201);
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
}

async function handleResolveReviewThread(
  repoName: string, num: number,
  handle: string,
  runtime: HttpRuntime,
  req: Request,
): Promise<Response> {
  if (!/^[0-9a-f]{10}$/.test(handle)) {
    return json({ error: "invalid PR reference or thread handle" }, 400);
  }
  const stored = cachedPrSnapshot(repoName, num)?.row;
  if (!stored) return json({ error: "PR is not cached yet" }, 404);
  const detail = JSON.parse(stored.detail_json) as PrDetail;
  let thread;
  try {
    thread = reviewThreadByHandle(detail, handle);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return json({ error: message }, message.endsWith("not found") ? 404 : message.endsWith("ambiguous") ? 409 : 400);
  }
  let dismissal;
  try {
    const text = await req.text();
    const body = text ? JSON.parse(text) : {};
    if (!isGitLab(repoName) && isCodeScanningThread(thread)) {
      dismissal = validateCodeScanningDismissal(body?.codeScanningDismissal);
    } else if (body?.codeScanningDismissal !== undefined) {
      throw new Error("CodeQL dismissal is only available for security-bot threads");
    }
  } catch (err) {
    return json({ error: `${String(err)}${isCodeScanningThread(thread) ? "; use pr-cockpit dismiss-alert with an explicit reason" : ""}` }, 400);
  }
  const alreadyResolved = thread.isResolved;
  try {
    if (dismissal) {
      const alert = codeScanningAlertNumber(thread, repoName)
        ?? await findCodeScanningAlert(repoName, num, thread.path, thread.line);
      await setCodeScanningAlertResolved(repoName, alert, true, dismissal);
    }
    await runtime.resolveReviewThread(repoName, thread.id);
  } catch (err) {
    return githubErrorResponse(err, "GitHub thread resolution failed");
  }
  try {
    if (getPr(repoName, num)) {
      await runtime.revalidateTrackedPr(repoName, num, "mutation recovery");
    } else {
      await runtime.revalidateCachedPrDetail(repoName, num, "mutation recovery");
    }
  } catch (err) {
    console.error(`post-resolution refresh failed for ${repoName}#${num}:`, err);
  }
  markReviewThreadResolved(repoName, num, thread.id);
  return json({ resolved: true, alreadyResolved });
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

function resolvePrContext(repoName: string, num: number): { headSha: string; headRef: string; baseRef: string; baseSha: string | null } | null {
  const stored = cachedPrSnapshot(repoName, num)?.row;
  if (!stored) return null;
  const detail = JSON.parse(stored.detail_json) as { headRefName: string; baseRefName: string; baseRefOid?: string };
  return {
    headSha: stored.head_sha,
    headRef: detail.headRefName,
    baseRef: "base_ref" in stored ? stored.base_ref : detail.baseRefName,
    baseSha: detail.baseRefOid ?? null,
  };
}

async function handlePrConflicts(repoName: string, num: number): Promise<Response> {
  const ctx = resolvePrContext(repoName, num);
  if (!ctx) return json({ error: "PR is not cached yet" }, 404);
  if (isMockGithub) return json({ files: mockGithub!.conflictFiles(repoName, num) });

  try {
    await fetchMirror(repoName, INCREMENTAL_FETCH_TIMEOUT_MS);
  } catch (err) {
    return mirrorErrorResponse(repoName, err);
  }

  const result = await conflictFilesFromMirror(repoName, `refs/heads/${ctx.baseRef}`, ctx.headSha);
  if (result.status === "conflicts") return json({ files: result.files });
  if (result.status === "clean") return json({ error: "No conflicts found against the latest base branch" }, 409);
  if (result.status === "merge-failed") {
    console.error(`conflict merge-tree failed for ${repoName}#${num}: ${result.error}`);
    return json({ error: `Couldn't determine conflicting files: ${result.error}` }, 503);
  }
  return json({ error: "Couldn't determine conflicting files" }, 503);
}

// The conflict editor's starting point: the latest base branch merged into the cached head, with every
// conflicted file's text and whether the viewer may push the resolution.
async function handlePrConflictMerge(repoName: string, num: number, runtime: HttpRuntime): Promise<Response> {
  if (!reviewFeatures(repoName).conflictEditor) return json({ error: "Resolve conflicts on GitLab." }, 422);
  const ctx = resolvePrContext(repoName, num);
  if (!ctx) return json({ error: "PR is not cached yet" }, 404);
  if (isMockGithub) {
    const merge = mockGithub!.conflictMerge(repoName, num);
    return merge ? json(merge) : json({ error: "No conflicts found against the latest base branch" }, 409);
  }

  try {
    await fetchMirror(repoName, INCREMENTAL_FETCH_TIMEOUT_MS);
  } catch (err) {
    return mirrorErrorResponse(repoName, err);
  }
  const result = await conflictMergeFromMirror(repoName, `refs/heads/${ctx.baseRef}`, ctx.headSha, { head: ctx.headRef, base: ctx.baseRef });
  if (result.status === "clean") return json({ error: "No conflicts found against the latest base branch" }, 409);
  if (result.status === "merge-failed") {
    console.error(`conflict merge-tree failed for ${repoName}#${num}: ${result.error}`);
    return json({ error: `Couldn't merge the base branch: ${result.error}` }, 503);
  }
  if (result.status !== "conflicts") return json({ error: "Couldn't merge the base branch" }, 503);
  const push = await runtime.prHeadPushAccess(repoName, num).catch((error) => {
    console.error(`push access lookup failed for ${repoName}#${num}:`, error);
    return { allowed: true, reason: null };
  });
  return json({ headSha: result.headSha, baseSha: result.baseSha, headRef: ctx.headRef, baseRef: ctx.baseRef, files: result.files, push });
}

// Per-commit counts for the timeline. Aggregate mirror file lists here so large histories never
// cross into the renderer; when the mirror has nothing to say, the client uses GraphQL totals.
async function handlePrCommitStats(repoName: string, num: number, url: URL, signal: AbortSignal): Promise<Response> {
  const ctx = resolvePrContext(repoName, num);
  if (!ctx) return json({ error: "PR is not cached yet" }, 404);
  if (isMockGithub || !ctx.baseSha) return json({ commits: {} });
  const testPatternSource = url.searchParams.get("testPattern");
  if (testPatternSource === null) return json({ error: "testPattern is required" }, 400);
  let testPattern: RegExp;
  try {
    testPattern = new RegExp(testPatternSource);
  } catch {
    return json({ error: "testPattern is invalid" }, 400);
  }

  let result = await commitStatsFromMirror(repoName, ctx.baseSha, ctx.headSha);
  if (result.status === "missing-commit") {
    try {
      await fetchMirror(repoName, INCREMENTAL_FETCH_TIMEOUT_MS);
      result = await commitStatsFromMirror(repoName, ctx.baseSha, ctx.headSha);
    } catch (err) {
      return mirrorErrorResponse(repoName, err);
    }
  }
  if (result.status !== "ok") return json({ commits: {} });
  const generated = await generatedPathsForCommitsFromMirror(repoName, result.commits, signal);
  if (generated.status !== "ok") return json({ commits: {} });
  return json({ commits: summarizeCommitStats(result.commits, testPattern, generated.generatedByCommit) });
}

function notPreloaded(): Response {
  return new Response(null, { status: 204 });
}

function diffResponse(patch: Uint8Array | string): Response {
  return new Response(patch, { headers: { "content-type": "text/x-diff" } });
}

const diffComputations = new Map<string, Promise<MirrorDiffResult>>();

// A background preload and the interactive open of the same diff share one git process and one write.
function computeMirrorDiff(repo: string, key: string, base: string, head: string, mode: "two-dot" | "three-dot"): Promise<MirrorDiffResult> {
  const computationKey = `${repo}\0${key}`;
  let computation = diffComputations.get(computationKey);
  if (!computation) {
    computation = diffFromMirror(repo, base, head, mode)
      .then((result) => {
        if (result.status === "ok") saveDiff(key, result.patch);
        return result;
      })
      .finally(() => diffComputations.delete(computationKey));
    diffComputations.set(computationKey, computation);
  }
  return computation;
}

async function mirrorDiffResponse(
  repo: string,
  key: string,
  base: string,
  head: string,
  mode: "two-dot" | "three-dot",
  prefetch: boolean,
  unavailable: string,
): Promise<Response> {
  const cached = getDiff(key);
  if (cached !== null) return diffResponse(cached);

  let result = await computeMirrorDiff(repo, key, base, head, mode);
  if (prefetch && result.status !== "ok") return notPreloaded();
  if (result.status === "missing-commit") {
    // mirror exists but hasn't seen these commits yet - bounded incremental fetch, retry once in-request
    try {
      await fetchMirror(repo, INCREMENTAL_FETCH_TIMEOUT_MS);
      result = await computeMirrorDiff(repo, key, base, head, mode);
    } catch (err) {
      return mirrorErrorResponse(repo, err);
    }
  }
  if (result.status === "ok") return diffResponse(result.patch);
  if (result.status === "no-mirror") {
    // no mirror yet at all - a cold clone can take minutes, so kick it off async and tell the client to retry
    fetchMirror(repo).catch((err) => console.error(`on-demand mirror clone failed for ${repo}:`, err));
    return new Response(JSON.stringify({ building: true }), {
      status: 503,
      headers: { "content-type": "application/json", "retry-after": "5" },
    });
  }
  return new Response(unavailable, { status: 502 });
}

type DiffRangeParams =
  | { mode: "two-dot"; base: string; head: string }
  | { mode: "three-dot"; base: string | null; head: string | null };

// An explicit base compares two-dot unless `mode=three-dot` asks for the PR's own diff from a base the
// client captured; without a base the server resolves the PR's current base, always three-dot.
function diffRangeParams(url: URL): DiffRangeParams | string {
  const base = url.searchParams.get("base");
  const head = url.searchParams.get("head");
  const mode = url.searchParams.get("mode");
  if (mode !== null && mode !== "two-dot" && mode !== "three-dot") return "mode must be two-dot or three-dot";
  if (base !== null) {
    if (!base || !head || !FULL_SHA_RE.test(base) || !FULL_SHA_RE.test(head)) return "base and head must be 40-char commit shas";
    return mode === "three-dot" ? { mode, base, head } : { mode: "two-dot", base, head };
  }
  if (mode === "two-dot") return "two-dot mode requires base";
  if (head !== null && !FULL_SHA_RE.test(head)) return "head must be a 40-char commit sha";
  return { mode: "three-dot", base: null, head };
}

async function handlePrDiff(repoName: string, num: number, url: URL): Promise<Response> {
  const params = diffRangeParams(url);
  if (typeof params === "string") return new Response(params, { status: 400 });
  const prefetch = url.searchParams.get("prefetch") === "1";

  if (isGitLab(repoName)) {
    const ctx = resolvePrContext(repoName, num);
    const base = params.base ?? ctx?.baseSha;
    const head = params.head ?? ctx?.headSha;
    const key = base && head ? `${repoName}:${base}${params.mode === "two-dot" ? ".." : "..."}${head}` : null;
    const cached = key ? getDiff(key) : null;
    if (cached !== null) return diffResponse(cached);
    if (prefetch) return notPreloaded();
    const patch = await gitlabFiles.fetchDiff(repoName, num, base ?? undefined, head, params.mode === "two-dot");
    if (key) saveDiff(key, patch);
    return diffResponse(patch);
  }

  if (params.mode === "two-dot") {
    const { base, head } = params;
    if (isMockGithub) return new Response("range diffs unavailable in mock mode", { status: 404 });
    // mirror is the only backend that can serve true two-dot; GitHub's compare API is three-dot
    return mirrorDiffResponse(repoName, `${base}..${head}`, base, head, "two-dot", prefetch, "mirror unavailable for this range");
  }
  const { base, head } = params;

  const ctx = resolvePrContext(repoName, num);
  if (head !== null && !ctx) return prefetch ? notPreloaded() : json({ error: "PR is not cached yet" }, 404);
  const baseCommit = base ?? (ctx ? ctx.baseSha ?? `refs/heads/${ctx.baseRef}` : null);
  const diffHead = head ?? ctx?.headSha ?? null;
  const diffKey = baseCommit && diffHead ? `${baseCommit}...${diffHead}` : null;
  if (ctx && baseCommit && diffHead && !isMockGithub) {
    return mirrorDiffResponse(repoName, diffKey!, baseCommit, diffHead, "three-dot", prefetch, "mirror unavailable for this pull request");
  }
  if (prefetch) return notPreloaded();

  try {
    const patch = head !== null && baseCommit
      ? await fetchDiff(repoName, num, baseCommit, head)
      : await fetchDiff(repoName, num);
    if (diffKey) saveDiff(diffKey, patch);
    return diffResponse(patch);
  } catch (error) {
    return githubErrorResponse(error, "GitHub diff fetch failed");
  }
}

async function handlePrGeneratedFiles(repoName: string, num: number, url: URL): Promise<Response> {
  const params = diffRangeParams(url);
  if (typeof params === "string") return json({ error: params }, 400);
  if (isMockGithub || isGitLab(repoName)) return json({ status: "ok", paths: [] });
  const ctx = resolvePrContext(repoName, num);
  if (!ctx) return json({ error: "PR is not cached yet" }, 404);
  const baseCommit = params.base ?? ctx.baseSha ?? `refs/heads/${ctx.baseRef}`;
  const diffHead = params.head ?? ctx.headSha;
  try {
    let result = await generatedFilesFromMirror(repoName, baseCommit, diffHead, params.mode);
    if (result.status !== "ok" && url.searchParams.get("prefetch") === "1") return notPreloaded();
    if (result.status !== "ok") {
      await fetchMirror(repoName, INCREMENTAL_FETCH_TIMEOUT_MS);
      result = await generatedFilesFromMirror(repoName, baseCommit, diffHead, params.mode);
    }
    // The mirror was just fetched, so a commit it still lacks will not arrive by asking again.
    if (result.status !== "ok") return json({ error: "The PR's commits are not in the repository mirror", status: result.status }, 404);
    return json(result);
  } catch (error) {
    return mirrorErrorResponse(repoName, error);
  }
}

async function handleAgentPrDiff(repoName: string, num: number, url: URL): Promise<Response> {
  if (!resolvePrContext(repoName, num)) return json({ error: "PR is not cached yet" }, 404);
  return handlePrDiff(repoName, num, url);
}

type CachedActionsContext = {
  repoName: string;
  num: number;
  headSha: string;
  currentHeadSha: string;
  headBranch: string;
  mergeSha: string | null;
  baseSha: string | null;
  commits: PullRequestCommit[];
};

function cachedActionsContext(repoName: string, num: number, prefetch = false): CachedActionsContext | Response {
  const cached = cachedPrSnapshot(repoName, num)?.row;
  if (!cached) return prefetch ? notPreloaded() : json({ error: "PR is not cached yet" }, 404);
  const detail = JSON.parse(cached.detail_json) as PrDetail;
  const commits = (detail.commitList?.nodes ?? []).map(({ commit }) => ({
    sha: commit.oid,
    headline: commit.messageHeadline,
    committedAt: commit.committedDate,
  }));
  return {
    repoName,
    num,
    headSha: detail.checksHeadOid ?? detail.headRefOid,
    headBranch: detail.headRefName,
    mergeSha: detail.mergeCommit?.oid ?? null,
    currentHeadSha: detail.checksHeadOid ?? detail.headRefOid,
    baseSha: detail.baseRefOid ?? null,
    commits,
  };
}

// A long-lived branch lists thousands of commits and git log spends ~40 ms walking them on every
// Actions request; a base..head range of commit SHAs never changes, so recent ranges are kept.
const MIRRORED_COMMIT_RANGES = 16;
const mirroredCommitRanges = new Map<string, PullRequestCommit[]>();

async function mirroredActionCommits(context: CachedActionsContext, prefetch = false) {
  if (!context.baseSha) return null;
  const range = `${context.repoName}\0${context.baseSha}..${context.currentHeadSha}`;
  const known = mirroredCommitRanges.get(range);
  if (known) return known;
  let result = await commitsFromMirror(context.repoName, context.baseSha, context.currentHeadSha);
  if (!prefetch && (result.status === "no-mirror" || result.status === "missing-commit")) {
    try {
      await fetchMirror(context.repoName, INCREMENTAL_FETCH_TIMEOUT_MS);
      result = await commitsFromMirror(context.repoName, context.baseSha, context.currentHeadSha);
    } catch (error) {
      return mirrorErrorResponse(context.repoName, error);
    }
  }
  if (result.status !== "ok") return null;
  mirroredCommitRanges.set(range, result.commits);
  if (mirroredCommitRanges.size > MIRRORED_COMMIT_RANGES) mirroredCommitRanges.delete(mirroredCommitRanges.keys().next().value!);
  return result.commits;
}

async function selectedActionsContext(
  repoName: string, num: number,
  url: URL,
  prefetch = false,
): Promise<CachedActionsContext | Response> {
  const context = cachedActionsContext(repoName, num, prefetch);
  if (context instanceof Response) return context;
  const requested = url.searchParams.get("sha");
  if (requested === null || requested === context.currentHeadSha) return context;
  if (!FULL_SHA_RE.test(requested)) return json({ error: "invalid commit SHA" }, 400);
  if (context.commits.some((commit) => commit.sha === requested)) return { ...context, headSha: requested };
  if (!isMockGithub && !isGitLab(repoName)) {
    const commits = await mirroredActionCommits(context, prefetch);
    if (commits instanceof Response) return commits;
    if (commits?.some((commit) => commit.sha === requested)) return { ...context, headSha: requested };
    if (prefetch && !commits) return notPreloaded();
  }
  return json({ error: "commit is not part of this pull request" }, 400);
}

async function handleActionCommits(repoName: string, num: number, url: URL): Promise<Response> {
  const prefetch = url.searchParams.get("prefetch") === "1";
  const context = cachedActionsContext(repoName, num, prefetch);
  if (context instanceof Response) return context;
  if (isMockGithub || isGitLab(repoName)) return json({ headSha: context.currentHeadSha, commits: context.commits });
  const commits = await mirroredActionCommits(context, prefetch);
  if (commits instanceof Response) return commits;
  if (!commits) return prefetch ? notPreloaded() : json({ error: "Pull request commits are still loading" }, 503);
  return json({ headSha: context.currentHeadSha, commits });
}

async function handleActionsLease(repoName: string, num: number, runtime: HttpRuntime): Promise<Response> {
  const context = cachedActionsContext(repoName, num);
  if (context instanceof Response) return context;
  await runtime.activateActionsLease(context.repoName, context.num, context.headSha);
  return json({ ok: true });
}

function serializeActionRun(run: WorkflowRunRow, workflowName = run.workflow_name) {
  return {
    repo: run.repo,
    id: run.run_id,
    attempt: run.run_attempt,
    prNumber: run.pr_number,
    headSha: run.head_sha,
    headBranch: run.head_branch,
    workflowName,
    workflowPath: staticWorkflowPath(run.workflow_path),
    displayTitle: run.display_title || run.workflow_name,
    event: run.event,
    actorLogin: run.actor_login,
    status: run.status,
    conclusion: run.conclusion,
    reconciled: run.reconciled_at !== null,
    eventAt: run.event_at,
    createdAt: run.created_at,
    updatedAt: run.updated_at,
    runStartedAt: run.run_started_at,
    runNumber: run.run_number,
    htmlUrl: run.html_url,
  };
}

function staticWorkflowPath(path: string): string {
  const refMarker = path.indexOf("@refs/");
  return refMarker === -1 ? path : path.slice(0, refMarker);
}

function workflowPathLabel(path: string): string {
  const basename = staticWorkflowPath(path).split("/").at(-1) ?? path;
  return basename.replace(/\.ya?ml$/i, "");
}

interface SerializedActionJob {
  id: number;
  runId: number;
  attempt: number;
  headSha: string;
  headBranch: string;
  workflowName: string;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  htmlUrl: string | null;
  runnerName: string | null;
  runnerGroupName: string | null;
  labels: string[];
  failedStep: string | null;
  steps: CompactStep[];
  logBytes: number | null;
  logError: string | null;
}

function serializeActionJob(job: RunJobRow): SerializedActionJob {
  const labels = JSON.parse(job.labels_json) as string[];
  return {
    id: job.job_id,
    runId: job.run_id,
    attempt: job.run_attempt,
    headSha: job.head_sha,
    headBranch: job.head_branch,
    workflowName: job.workflow_name,
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    startedAt: job.started_at,
    completedAt: job.completed_at,
    htmlUrl: job.html_url,
    runnerName: job.runner_name,
    runnerGroupName: job.runner_group_name,
    labels,
    failedStep: job.failed_step,
    steps: JSON.parse(job.steps_json) as CompactStep[],
    logBytes: job.log_bytes,
    logError: job.log_error,
  };
}
const ACTIVE_ACTION_STATUSES: Record<string, true> = {
  queued: true,
  pending: true,
  waiting: true,
  in_progress: true,
  requested: true,
};
const FAILED_ACTION_CONCLUSIONS: Record<string, true> = {
  failure: true,
  timed_out: true,
  action_required: true,
  startup_failure: true,
  stale: true,
};

function actionRunMatchesStatus(run: WorkflowRunRow, filter: string): boolean {
  if (!filter || filter === "all") return true;
  if (filter === "running") return ACTIVE_ACTION_STATUSES[run.status] === true;
  if (filter === "succeeded") return run.conclusion === "success";
  if (filter === "failed") return run.conclusion !== null && FAILED_ACTION_CONCLUSIONS[run.conclusion] === true;
  if (filter === "cancelled") return run.conclusion === "cancelled";
  return true;
}

function latestActionRunAttempts(runs: WorkflowRunRow[]): WorkflowRunRow[] {
  const latest = new Map<string, WorkflowRunRow>();
  for (const run of runs) {
    const key = `${run.repo}:${run.run_id}`;
    const current = latest.get(key);
    if (!current || run.run_attempt > current.run_attempt) latest.set(key, run);
  }
  return [...latest.values()].sort((left, right) => Date.parse(right.event_at) - Date.parse(left.event_at));
}

async function handleReleaseStatus(req: Request): Promise<Response> {
  const forwarded = req.headers.get("x-pr-cockpit-replica-release-status");
  const config = forwarded === null ? readSettings().release_status : parseStoredReleaseStatusConfig(forwarded);
  if (!config) return json({ configured: false });
  if (!(await trackedRepos()).includes(config.repo)) return json({ error: `${config.repo} is not a tracked repository` }, 404);
  return json(await readReleaseStatus(config));
}

async function handleRepoActions(url: URL): Promise<Response> {
  const tracked = await trackedRepos();
  // Repeated repo/workflow params are ANDed by dimension and ORed within each dimension.
  const requestedRepos = url.searchParams.getAll("repo").filter(Boolean);
  const unknownRepo = requestedRepos.find((repo) => !tracked.includes(repo));
  if (unknownRepo) return json({ error: "repo is not tracked" }, 404);
  const repos = requestedRepos.length > 0 ? [...new Set(requestedRepos)] : tracked;
  const requestedWorkflows = [...new Set(url.searchParams.getAll("workflow").filter(Boolean))];
  const status = url.searchParams.get("status") ?? "all";
  const headSha = url.searchParams.get("headSha") ?? "";
  const backgroundPrefetch = url.searchParams.get("prefetch") === "1";
  if (headSha && !/^[0-9a-f]{40}$/i.test(headSha)) return json({ error: "invalid head sha" }, 400);
  const page = Math.max(1, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1);
  const catalog = listActionWorkflows(repos);
  const catalogByRepoPath = new Map(catalog.map((workflow) => [`${workflow.repo}\n${workflow.path}`, workflow]));
  const workflowNameFor = (run: WorkflowRunRow): string =>
    catalogByRepoPath.get(`${run.repo}\n${staticWorkflowPath(run.workflow_path)}`)?.name
      ?? workflowPathLabel(run.workflow_path);
  // The facet unions the catalog with observed runs so quiet workflows outside the
  // recent-runs window remain selectable, and dynamic-only paths remain listed.
  const recentRuns = listWorkflowRuns(repos, 1000);
  const facetByPath = new Map<string, string>();
  for (const workflow of catalog) {
    if (workflow.state === "active") facetByPath.set(workflow.path, workflow.name);
  }
  for (const run of recentRuns) {
    const path = staticWorkflowPath(run.workflow_path);
    if (path && !facetByPath.has(path)) facetByPath.set(path, workflowNameFor(run));
  }
  const workflows = [...facetByPath].map(([path, name]) => ({ path, name }))
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
  const selectedWorkflowPaths = new Set<string>();
  for (const value of requestedWorkflows) {
    if (facetByPath.has(value)) {
      selectedWorkflowPaths.add(value);
      continue;
    }
    const lowered = value.toLocaleLowerCase();
    for (const workflow of catalog) {
      if (workflow.name.toLocaleLowerCase() === lowered) selectedWorkflowPaths.add(workflow.path);
    }
  }
  let allRuns = selectedWorkflowPaths.size > 0
    ? listWorkflowRunsForPaths(repos, [...selectedWorkflowPaths], 1000)
    : recentRuns;
  if (selectedWorkflowPaths.size > 0) {
    // Cached rows answer immediately and the per-workflow fetch refreshes them behind the
    // response. It blocks only for a workflow with no cached run that this process has not
    // fetched yet; a workflow that never runs would otherwise wait on GitHub on every visit.
    const targets = catalog.filter((workflow) => selectedWorkflowPaths.has(workflow.path));
    const refresh = Promise.allSettled(targets.map((workflow) => refreshWorkflowRuns(workflow.repo, workflow.workflow_id)))
      .then((results) => {
        results.forEach((result, index) => {
          if (result.status === "rejected") {
            console.error(`Workflow runs refresh failed for ${targets[index].repo} ${targets[index].path}:`, result.reason);
          }
        });
      });
    if (targets.some((workflow) => !workflowRunsFetched(workflow.repo, workflow.workflow_id) && !hasWorkflowRunsForPath(workflow.repo, workflow.path))) {
      await refresh;
      allRuns = listWorkflowRunsForPaths(repos, [...selectedWorkflowPaths], 1000);
    }
  }
  const latestRuns = latestActionRunAttempts(allRuns);
  const commitRuns = headSha ? latestRuns.filter((run) => run.head_sha === headSha) : latestRuns;
  const workflowRuns = requestedWorkflows.length > 0
    ? commitRuns.filter((run) => selectedWorkflowPaths.has(staticWorkflowPath(run.workflow_path)))
    : commitRuns;
  const latestSuccessful = selectedWorkflowPaths.size === 1
    ? workflowRuns.find((run) => run.conclusion === "success") ?? null
    : null;
  const filtered = workflowRuns.filter((run) => actionRunMatchesStatus(run, status));
  const pageSize = 50;
  const start = (page - 1) * pageSize;
  const runId = Number(url.searchParams.get("runId"));
  let selectedRun: WorkflowRunRow | null = null;
  let jobs: SerializedActionJob[] = [];
  if (Number.isSafeInteger(runId) && runId > 0 && repos.length === 1) {
    selectedRun = commitRuns.find((run) => run.run_id === runId) ?? null;
    if (!selectedRun) return json({ error: "workflow run not found" }, 404);
    if (headSha) {
      for (const run of commitRuns) {
        if (
          !(isMockGithub && run.run_attempt > 1)
          && (run.jobs_fetched_at === null || ACTIVE_ACTION_STATUSES[run.status] === true)
        ) {
          await cacheRepoActionsRunJobs(run, undefined, backgroundPrefetch);
        }
      }
      const latestAttempts = new Map(commitRuns.map((run) => [run.run_id, run.run_attempt]));
      jobs = listRunJobs(selectedRun.repo, headSha)
        .filter((job) => latestAttempts.get(job.run_id) === job.run_attempt)
        .map(serializeActionJob);
    } else {
      if (
        !(isMockGithub && selectedRun.run_attempt > 1)
        && (selectedRun.jobs_fetched_at === null || ACTIVE_ACTION_STATUSES[selectedRun.status] === true)
      ) {
        await cacheRepoActionsRunJobs(selectedRun, undefined, backgroundPrefetch);
      }
      jobs = listRunJobsForRun(selectedRun.repo, selectedRun.run_id, selectedRun.run_attempt).map(serializeActionJob);
    }
  }
  return json({
    repos: tracked,
    workflows,
    runs: filtered.slice(start, start + pageSize).map((run) => serializeActionRun(run, workflowNameFor(run))),
    latestSuccessful: latestSuccessful ? serializeActionRun(latestSuccessful, workflowNameFor(latestSuccessful)) : null,
    selectedRun: selectedRun ? serializeActionRun(selectedRun, workflowNameFor(selectedRun)) : null,
    jobs,
    page,
    hasMore: start + pageSize < filtered.length,
  });
}

async function handleRerunFailedJobs(repo: string, runId: number, runtime: HttpRuntime): Promise<Response> {
  if (!(await trackedRepos()).includes(repo)) return json({ error: "repo is not tracked" }, 404);
  const run = latestWorkflowRunAttempt(repo, runId);
  if (!run) return json({ error: "workflow run not found" }, 404);
  if (run.status !== "completed") return json({ error: "Only completed workflow runs can be re-run" }, 409);
  const hasFailedJobs = listRunJobsForRun(repo, runId, run.run_attempt)
    .some((job) => job.conclusion !== null && FAILED_ACTION_CONCLUSIONS[job.conclusion] === true);
  if (!hasFailedJobs) return json({ error: "This workflow run has no failed jobs to re-run" }, 409);
  try {
    await runtime.rerunFailedJobs(repo, runId);
    if (isGitLab(repo)) {
      await runtime.refreshRepoActionsRun(run);
      const refreshed = latestWorkflowRunAttempt(repo, runId)!;
      await cacheRepoActionsRunJobs(refreshed);
      return json({ ok: true, run: serializeActionRun(refreshed) });
    }
    const queued = queueWorkflowRunRerun(repo, runId, isMockGithub ? "in_progress" : "queued");
    if (!queued) return json({ error: "workflow run disappeared before it could be queued" }, 409);
    const workflow = listActionWorkflows([repo])
      .find((candidate) => candidate.path === staticWorkflowPath(queued.workflow_path));
    return json({
      ok: true,
      run: serializeActionRun(queued, workflow?.name ?? workflowPathLabel(queued.workflow_path)),
    });
  } catch (error) {
    if (error instanceof RestRequestError) return json({ error: error.message }, error.status);
    return json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }
}

async function handleRepoActionGraph(url: URL): Promise<Response> {
  const repo = url.searchParams.get("repo") ?? "";
  const headSha = url.searchParams.get("headSha") ?? "";
  if (!(await trackedRepos()).includes(repo)) return json({ error: "repo is not tracked" }, 404);
  if (!/^[0-9a-f]{40}$/i.test(headSha)) return json({ error: "invalid head sha" }, 400);
  try {
    return json({ headSha, workflows: await repoActionWorkflowGraphs(repo, headSha) });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }
}

async function handleRepoActionLog(jobId: string, url: URL): Promise<Response> {
  const repo = url.searchParams.get("repo") ?? "";
  const headSha = url.searchParams.get("headSha") ?? "";
  const id = Number(jobId);
  if (!repo || !headSha || !Number.isSafeInteger(id) || id <= 0) {
    return json({ error: "invalid repo, headSha, or job id" }, 400);
  }
  try {
    const result = await actionJobLog(repo, headSha, id, undefined, url.searchParams.get("prefetch") === "1");
    if (!result) return json({ error: "job is not cached for this workflow run" }, 404);
    return json({
      job: serializeActionJob(result.job),
      body: result.body,
      state: result.state,
    });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }
}

async function refreshActionsContext(context: CachedActionsContext, runtime: HttpRuntime): Promise<void> {
  const current = context.headSha === context.currentHeadSha;
  if (!current || isGitLab(context.repoName)) {
    await runtime.cacheGithubActionsForCommit(context.repoName, context.num, context.headSha, undefined, current);
    return;
  }
  void runtime.activateActionsLease(context.repoName, context.num, context.headSha).catch((error) => {
    console.error(`Actions cache refresh failed for ${context.repoName}#${context.num}:`, error);
  });
}
async function handleActions(repoName: string, num: number, url: URL, runtime: HttpRuntime): Promise<Response> {
  const prefetch = url.searchParams.get("prefetch") === "1";
  const context = await selectedActionsContext(repoName, num, url, prefetch);
  if (context instanceof Response) return context;
  try {
    if (!prefetch) await refreshActionsContext(context, runtime);
    const currentRuns = latestActionRunAttempts(
      workflowRunsForLease(context.repoName, context.num, context.headSha),
    );
    if (prefetch && currentRuns.length === 0) return notPreloaded();
    const catalog = listActionWorkflows([context.repoName]);
    const workflowNameFor = (run: WorkflowRunRow): string =>
      catalog.find((workflow) => workflow.path === staticWorkflowPath(run.workflow_path))?.name
        ?? workflowPathLabel(run.workflow_path);
    const attempts = new Map(currentRuns.map((run) => [run.run_id, run.run_attempt]));
    const runs = currentRuns.map((run) => serializeActionRun(run, workflowNameFor(run)));
    const jobs = listRunJobs(context.repoName, context.headSha)
      .filter((job) => attempts.get(job.run_id) === job.run_attempt)
      .map(serializeActionJob);
    return json({ headSha: context.headSha, runs, jobs });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }
}
async function handleActionGraphs(repoName: string, num: number, url: URL, runtime: HttpRuntime): Promise<Response> {
  const prefetch = url.searchParams.get("prefetch") === "1";
  const context = await selectedActionsContext(repoName, num, url, prefetch);
  if (context instanceof Response) return context;
  try {
    if (prefetch) {
      const workflows = await storedActionWorkflowGraphs(context.repoName, context.num, context.headSha);
      return workflows ? json({ headSha: context.headSha, workflows }) : notPreloaded();
    }
    await refreshActionsContext(context, runtime);
    const workflows = await runtime.actionWorkflowGraphs(context.repoName, context.num, context.headSha);
    return json({ headSha: context.headSha, workflows });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }
}


async function handleActionLog(
  repoName: string, num: number,
  jobId: string,
  url: URL,
  runtime: HttpRuntime,
): Promise<Response> {
  const context = await selectedActionsContext(repoName, num, url);
  if (context instanceof Response) return context;
  const id = Number(jobId);
  if (!Number.isSafeInteger(id) || id <= 0) return json({ error: "invalid job id" }, 400);
  try {
    const result = await runtime.actionJobLog(
      context.repoName,
      context.headSha,
      id,
      undefined,
      url.searchParams.get("prefetch") === "1",
    );
    if (!result) return json({ error: "job is not cached for this PR commit" }, 404);
    return json({
      job: serializeActionJob(result.job),
      body: result.body,
      state: result.state,
    });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }
}

function selectedActionsRun(context: CachedActionsContext, url: URL): WorkflowRunRow | Response | null {
  const rawRunId = url.searchParams.get("runId");
  const rawAttempt = url.searchParams.get("attempt");
  if (rawRunId === null) {
    return rawAttempt === null ? null : json({ error: "runId is required with attempt" }, 400);
  }
  const runId = Number(rawRunId);
  const attempt = rawAttempt === null ? null : Number(rawAttempt);
  if (!Number.isSafeInteger(runId) || runId <= 0 || (attempt !== null && (!Number.isSafeInteger(attempt) || attempt <= 0))) {
    return json({ error: "valid Actions run ID and attempt required" }, 400);
  }
  const run = attempt === null
    ? latestWorkflowRunAttempt(context.repoName, runId)
    : workflowRunAttempt(context.repoName, runId, attempt);
  const owned = run !== null && ((run.head_branch === context.headBranch && (run.pr_number === null || run.pr_number === context.num))
    || run.head_sha === context.mergeSha);
  return owned ? run : json({ error: "Actions run or attempt is not cached for this PR branch or merge commit" }, 404);
}

function handleAgentPrJobs(repoName: string, num: number, url: URL): Response {
  const context = cachedActionsContext(repoName, num);
  if (context instanceof Response) return context;
  const selectedRun = selectedActionsRun(context, url);
  if (selectedRun instanceof Response) return selectedRun;
  const runs = selectedRun ? [selectedRun] : latestActionRunAttempts(
    workflowRunsForPrBranch(context.repoName, context.num, context.headBranch),
  ).filter((run) => run.head_sha === context.headSha);
  const rows = selectedRun
    ? listRunJobsForRun(context.repoName, selectedRun.run_id, selectedRun.run_attempt)
    : listRunJobsForPrBranch(context.repoName, context.num, context.headBranch).filter((job) => job.head_sha === context.headSha);
  if (url.searchParams.get("format") === "json") {
    return json({
      headBranch: context.headBranch,
      runs: runs.map((run) => serializeActionRun(run)),
      selectedRun: selectedRun ? serializeActionRun(selectedRun) : null,
      jobs: rows.map(serializeActionJob),
    });
  }
  return new Response(formatRunJobs(selectedRun?.head_sha ?? context.headSha, rows), {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

async function handleAgentCacheRun(
  repoName: string, num: number,
  runId: string,
  runtime: HttpRuntime,
): Promise<Response> {
  const context = cachedActionsContext(repoName, num);
  if (context instanceof Response) return context;
  const id = Number(runId);
  if (!Number.isSafeInteger(id) || id <= 0) return json({ error: "valid Actions run ID required" }, 400);

  try {
    const result = await runtime.cacheActionsRun(
      context.repoName,
      context.num,
      context.headSha,
      context.headBranch,
      context.mergeSha,
      id,
    );
    if (result === "ownership-mismatch") {
      return json({ error: "Actions run belongs neither to this PR branch nor to its merge commit" }, 409);
    }
    const selected = latestWorkflowRunAttempt(context.repoName, id);
    const jobs = selected
      ? listRunJobsForRun(context.repoName, id, selected.run_attempt)
      : [];
    return new Response(`Actions run ${id}: ${result}\n\n${formatRunJobs(selected?.head_sha ?? context.headSha, jobs)}`, {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  } catch (error) {
    return json({
      error: reconciliationError(error),
      cachedDataUsable: latestWorkflowRunAttempt(context.repoName, id) !== null,
    }, 502);
  }
}

async function handleAgentPrLogs(repoName: string, num: number, url: URL): Promise<Response> {
  const context = cachedActionsContext(repoName, num);
  if (context instanceof Response) return context;
  const selectedRun = selectedActionsRun(context, url);
  if (selectedRun instanceof Response) return selectedRun;
  const headSha = selectedRun?.head_sha ?? context.headSha;
  const check = url.searchParams.get("check") ?? undefined;
  const logs = await agentJobLogs(context.repoName, headSha, check, selectedRun ?? undefined);
  const selection = selectedRun ? `Actions run ${selectedRun.run_id}, attempt ${selectedRun.run_attempt} · ${selectedRun.status} · ${headSha}\n\n` : "";
  return new Response(selection + formatJobLogs(headSha, logs), {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

const AGENT_RUN_ROWS = 30;

function formatAgentRun(run: WorkflowRunRow): string {
  const title = run.display_title && run.display_title !== run.workflow_name ? ` — ${run.display_title.slice(0, 100)}` : "";
  return `- ${run.workflow_name} · run ${run.run_id}, attempt ${run.run_attempt} · ${run.conclusion ?? run.status} · ${run.head_branch} ${run.head_sha.slice(0, 11)} · ${run.event} · ${run.event_at}${title}`;
}

const AGENT_RUN_REFRESH_MS = 120_000;
const AGENT_RUN_REFRESH_CONCURRENCY = 4;

// A run's completion event can be lost while its jobs' events arrive, and the repository listing
// scrolls past a busy repo's runs within hours, so a run the cache still shows active is reread.
async function refreshActiveRuns(runs: WorkflowRunRow[], runtime: HttpRuntime): Promise<{ runs: WorkflowRunRow[]; error: string | null }> {
  const refreshed = new Map<number, WorkflowRunRow>();
  let error: string | null = null;
  const stale = runs.filter((run) => run.status !== "completed"
    && Date.now() - Date.parse(`${run.fetched_at.replace(" ", "T")}Z`) >= AGENT_RUN_REFRESH_MS);
  await forEachWithConcurrency(stale, AGENT_RUN_REFRESH_CONCURRENCY, async (run) => {
    try {
      refreshed.set(run.run_id, await runtime.refreshRepoActionsRun(run));
    } catch (failure) {
      error ??= `could not refresh run ${run.run_id} from GitHub: ${reconciliationError(failure)}`;
    }
  });
  return { runs: runs.map((run) => refreshed.get(run.run_id) ?? run), error };
}

// Branch runs (staging and production deploys among them) that belong to no PR.
async function handleAgentRepoRuns(repo: string, url: URL, runtime: HttpRuntime): Promise<Response> {
  if (!(await trackedRepos()).includes(repo)) return json({ error: "repo is not tracked" }, 404);
  const branch = url.searchParams.get("branch") ?? "";
  const workflows = url.searchParams.getAll("workflow").filter(Boolean);
  const status = url.searchParams.get("status") ?? "all";
  const rawRunId = url.searchParams.get("runId");
  const scope = `${branch ? `branch ${branch} in ` : ""}${repo}`;
  if (rawRunId === null) {
    const listed = await refreshActiveRuns(
      latestActionRunAttempts(listWorkflowRunsMatching({ repo, branch, workflows }, 1000))
        .filter((run) => actionRunMatchesStatus(run, status))
        .slice(0, AGENT_RUN_ROWS),
      runtime,
    );
    const runs = listed.runs.filter((run) => actionRunMatchesStatus(run, status));
    if (url.searchParams.get("format") === "json") {
      return json({ repo, branch: branch || null, runs: runs.map((run) => serializeActionRun(run)), refreshError: listed.error });
    }
    const warning = listed.error ? `Warning: ${listed.error}; active runs may be stale.\n\n` : "";
    const body = runs.length === 0
      ? `No cached Actions runs match for ${scope}.\n`
      : `Cached Actions runs for ${scope}, newest first\n\n${runs.map(formatAgentRun).join("\n")}\n`;
    return new Response(warning + body, { headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  const runId = Number(rawRunId);
  if (!Number.isSafeInteger(runId) || runId <= 0) return json({ error: "valid Actions run ID required" }, 400);
  const cached = latestWorkflowRunAttempt(repo, runId);
  if (!cached || (branch && cached.head_branch !== branch)) return json({ error: `Actions run is not cached for ${scope}` }, 404);
  const selected = await refreshActiveRuns([cached], runtime);
  const run = selected.runs[0]!;
  // Webhooks keep active runs' jobs current; a completed run is fetched once if none arrived.
  if (run.status === "completed" && run.jobs_fetched_at === null) {
    try {
      await cacheRepoActionsRunJobs(run);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 502);
    }
  }
  const jobs = listRunJobsForRun(repo, run.run_id, run.run_attempt);
  if (url.searchParams.get("format") === "json") {
    return json({ repo, branch: branch || null, selectedRun: serializeActionRun(run), jobs: jobs.map(serializeActionJob), refreshError: selected.error });
  }
  const warning = selected.error ? `Warning: ${selected.error}; run state may be stale.\n\n` : "";
  return new Response(`${warning}${formatAgentRun(run)}\n\n${formatRunJobs(run.head_sha, jobs)}`, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

async function handleAgentRepoCacheRun(repo: string, runId: string, runtime: HttpRuntime): Promise<Response> {
  if (!(await trackedRepos()).includes(repo)) return json({ error: "repo is not tracked" }, 404);
  const id = Number(runId);
  if (!Number.isSafeInteger(id) || id <= 0) return json({ error: "valid Actions run ID required" }, 400);
  try {
    const result = await runtime.cacheRepoActionsRun(repo, id);
    const run = latestWorkflowRunAttempt(repo, id)!;
    return new Response(`Actions run ${id}: ${result}\n\n${formatAgentRun(run)}\n\n${formatRunJobs(run.head_sha, listRunJobsForRun(repo, id, run.run_attempt))}`, {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  } catch (error) {
    return json({
      error: reconciliationError(error),
      cachedDataUsable: latestWorkflowRunAttempt(repo, id) !== null,
    }, 502);
  }
}

async function handleAgentRepoLogs(repo: string, url: URL): Promise<Response> {
  if (!(await trackedRepos()).includes(repo)) return json({ error: "repo is not tracked" }, 404);
  const runId = Number(url.searchParams.get("runId"));
  if (!Number.isSafeInteger(runId) || runId <= 0) return json({ error: "valid Actions run ID required" }, 400);
  const run = latestWorkflowRunAttempt(repo, runId);
  if (!run) return json({ error: `Actions run is not cached for ${repo}; run cache-run first` }, 404);
  const logs = await agentJobLogs(repo, run.head_sha, url.searchParams.get("check") ?? undefined, run);
  return new Response(`Actions run ${run.run_id}, attempt ${run.run_attempt} · ${run.status} · ${run.head_sha}\n\n${formatJobLogs(run.head_sha, logs)}`, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

async function handleAgentPrFile(repoName: string, num: number, url: URL): Promise<Response> {
  const path = url.searchParams.get("path") ?? "";
  if (!path || path.startsWith("/") || path.includes("\0")) return json({ error: "valid path query param required" }, 400);

  const ctx = resolvePrContext(repoName, num);
  if (!ctx) return json({ error: "PR is not cached yet" }, 404);

  const cacheKey = isGitLab(repoName) ? `${repoName}:${ctx.headSha}` : ctx.headSha;
  const cached = getFileContents(cacheKey, path);
  if (cached !== null) return new Response(cached, { headers: { "content-type": "text/plain; charset=utf-8" } });
  if (isGitLab(repoName)) {
    const file = await fetchFileContents(repoName, path, ctx.headSha);
    if ("tooLarge" in file) return json({ error: "file too large" }, 413);
    saveFileContents(cacheKey, path, file.content);
    return new Response(file.content, { headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  if (isMockGithub) return json({ error: "file is not cached" }, 404);

  let result = await fileFromMirror(repoName, ctx.headSha, path);
  if (result.status === "no-mirror") {
    fetchMirror(repoName).catch((err) => console.error(`on-demand mirror clone failed for ${repoName}:`, err));
    return new Response(JSON.stringify({ building: true }), {
      status: 503,
      headers: { "content-type": "application/json", "retry-after": "5" },
    });
  }
  if (result.status === "missing-commit") {
    try {
      await fetchMirror(repoName, INCREMENTAL_FETCH_TIMEOUT_MS);
      result = await fileFromMirror(repoName, ctx.headSha, path);
    } catch (err) {
      return mirrorErrorResponse(repoName, err);
    }
  }
  if (result.status === "ok") {
    saveFileContents(cacheKey, path, result.content);
    return new Response(result.content, { headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  if (result.status === "not-found" || result.status === "missing-commit") return json({ error: "not found" }, 404);
  return json({ error: "mirror read failed" }, 502);
}

async function handleSearchPrs(url: URL): Promise<Response> {
  const q = url.searchParams.get("q")?.trim() ?? "";
  if (!q) return json({ results: [] });
  const repos = (await trackedRepos()).filter((repo) => !q.startsWith("!") || isGitLab(repo));
  const results = /^[#!]?\d+$/.test(q) ? [] : await searchPrs(repos, q);
  const numMatch = q.match(/^[#!]?(\d+)$/);
  if (numMatch) {
    const number = Number(numMatch[1]);
    const lookups = await Promise.all(repos.map((r) => lookupPr(r, number).catch(() => null)));
    for (const hit of lookups) {
      if (hit && !results.some((r) => r.repo === hit.repo && r.number === hit.number)) {
        results.unshift(hit);
      }
    }
  }
  return json({ results });
}

async function handleFile(url: URL): Promise<Response> {
  const repo = url.searchParams.get("repo");
  const path = url.searchParams.get("path");
  const sha = url.searchParams.get("sha");
  if (!validRepo(repo) || !isRepoFilePath(path) || !sha) return json({ error: "repo, path and sha query params required" }, 400);

  const cacheKey = isGitLab(repo) ? `${repo}:${sha}` : sha;
  const cached = getFileContents(cacheKey, path);
  if (cached !== null) return json({ content: cached });

  try {
    const result = await fetchFileContents(repo, path, sha);
    if ("tooLarge" in result) return json({ tooLarge: true });
    saveFileContents(cacheKey, path, result.content);
    return json({ content: result.content });
  } catch (error) {
    return githubErrorResponse(error, "GitHub file fetch failed");
  }
}

const MAX_COMMIT_HEADLINE_LENGTH = 200;
function isRepoFilePath(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && !value.startsWith("/")
    && !value.includes("\0")
    && value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function isWorkflowScopeError(path: string, error: unknown): boolean {
  return path.startsWith(".github/workflows/")
    && error instanceof GithubRequestError
    && (
      error.graphqlErrors.some(({ type, message }) =>
        type === "FORBIDDEN" && /personal access token/i.test(message ?? ""))
      || /REST request failed: 403.*(?:personal access token|resource not accessible)/is.test(error.message)
    );
}
const AUTH_SCOPE_ALLOWED: Record<string, true> = { repo: true, workflow: true };

function requestedAuthScopes(value: unknown): string[] | null {
  if (value === undefined) return ["repo", "workflow"];
  if (!Array.isArray(value) || value.length === 0) return null;
  const scopes = [...new Set(value)];
  return scopes.every((scope) => typeof scope === "string" && AUTH_SCOPE_ALLOWED[scope]) ? scopes.sort() as string[] : null;
}

function githubSetupResponse(auth: GithubAuthStatus, status = 401): Response {
  return json({ error: auth.error ?? "GitHub setup required.", code: "github-setup", auth }, status);
}




async function handlePrFileEdit(req: Request, runtime: HttpRuntime): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "invalid file edit request" }, 400);
  }
  const { repo, number, path, expectedHeadOid, content, message } = body as Record<string, unknown>;
  if (
    typeof repo !== "string"
    || !validRepo(repo)
    || typeof number !== "number"
    || !Number.isSafeInteger(number)
    || number <= 0
    || !isRepoFilePath(path)
    || typeof expectedHeadOid !== "string"
    || !FULL_SHA_RE.test(expectedHeadOid)
    || typeof content !== "string"
    || !content.isWellFormed()
    || typeof message !== "string"
  ) {
    return json({ error: "invalid file edit request" }, 400);
  }

  const headline = message.trim();
  if (!headline || headline.length > MAX_COMMIT_HEADLINE_LENGTH || /[\r\n]/.test(headline)) {
    return json({ error: "invalid file edit request" }, 400);
  }

  try {
    const { commitOid } = await runtime.commitPrFileEdit({
      repo,
      number,
      path,
      expectedHeadOid: expectedHeadOid.toLowerCase(),
      content,
      message: headline,
    });
    void runtime.refreshPr(repo, number, "file edit").catch((error) => console.error(`PR detail refresh failed after file edit for ${repo}#${number}:`, error));
    return json({ ok: true, commitOid });
  } catch (error) {
    if (error instanceof StalePrHeadError) {
      return json({ error: error.message, code: "stale-head" }, 409);
    }
    if (isGitLab(repo)) return githubErrorResponse(error, "GitLab commit failed");
    const workflowScopeMissing = isWorkflowScopeError(path, error);
    const requiredScopes = workflowScopeMissing ? ["repo", "workflow"] : ["repo"];
    let auth = await runtime.githubAuthStatus(requiredScopes);
    if (workflowScopeMissing && auth.ok) {
      auth = { ...auth, ok: false, state: "missing-scopes", error: "Allow workflow access.", missingScopes: ["workflow"] };
    }
    if (!auth.ok) return githubSetupResponse(auth, 403);
    console.error(`PR file edit failed for ${repo}#${number}:`, error);
    return json({ error: "GitHub commit failed" }, 502);
  }
}

async function handleMarkGenerated(req: Request, runtime: HttpRuntime): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "invalid generated-file request" }, 400);
  const { repo, number, pattern } = body as Record<string, unknown>;
  if (typeof repo === "string" && !reviewFeatures(repo).markGenerated) return json({ error: "Generated file rules require GitHub." }, 422);
  if (typeof repo !== "string" || !validRepo(repo)
    || typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0
    || !isReviewPathPattern(pattern)) {
    return json({ error: "invalid generated-file request" }, 400);
  }
  try {
    const { commitOid } = await runtime.markPrPathGenerated(repo, number, pattern);
    if (commitOid) void runtime.refreshPr(repo, number, "file edit").catch((error) => console.error(`PR detail refresh failed after marking ${pattern} generated in ${repo}#${number}:`, error));
    return json({ ok: true, commitOid });
  } catch (error) {
    if (error instanceof StalePrHeadError) return json({ error: error.message, code: "stale-head" }, 409);
    const auth = await runtime.githubAuthStatus(["repo"]);
    if (!auth.ok) return githubSetupResponse(auth, 403);
    console.error(`marking ${pattern} generated failed for ${repo}#${number}:`, error);
    return json({ error: "GitHub commit failed" }, 502);
  }
}

function conflictResolutions(value: unknown): Array<{ path: string; content: string }> | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const resolutions: Array<{ path: string; content: string }> = [];
  const paths = new Set<string>();
  for (const file of value) {
    if (!file || typeof file !== "object") return null;
    const { path, content } = file as Record<string, unknown>;
    if (!isRepoFilePath(path) || paths.has(path) || typeof content !== "string" || !content.isWellFormed()) return null;
    paths.add(path);
    resolutions.push({ path, content });
  }
  return resolutions;
}

const CONFLICTS_CHANGED = "The conflicts changed; reload before committing";

async function handlePrConflictMergeCommit(req: Request, runtime: HttpRuntime): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "invalid merge request" }, 400);
  const { repo, number, expectedHeadOid, baseOid, files } = body as Record<string, unknown>;
  if (typeof repo === "string" && !reviewFeatures(repo).conflictEditor) return json({ error: "Resolve conflicts on GitLab." }, 422);
  const resolutions = conflictResolutions(files);
  if (
    typeof repo !== "string" || !validRepo(repo)
    || typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0
    || typeof expectedHeadOid !== "string" || !FULL_SHA_RE.test(expectedHeadOid)
    || typeof baseOid !== "string" || !FULL_SHA_RE.test(baseOid)
    || !resolutions
  ) {
    return json({ error: "invalid merge request" }, 400);
  }
  const headSha = expectedHeadOid.toLowerCase();
  const baseSha = baseOid.toLowerCase();
  if (isMockGithub) {
    const result = await mockGithub!.commitConflictMerge(repo, number, headSha, baseSha, resolutions.map(({ path }) => path));
    if (result.status === "ok") return json({ ok: true, commitOid: result.commitOid });
    return json({ error: result.status === "stale-head" ? new StalePrHeadError().message : CONFLICTS_CHANGED, code: "stale-head" }, 409);
  }

  let built = await resolvedMergeFromMirror(repo, baseSha, headSha, resolutions);
  if (built.status === "no-mirror" || built.status === "missing-commit") {
    try {
      await fetchMirror(repo, INCREMENTAL_FETCH_TIMEOUT_MS);
    } catch (err) {
      return mirrorErrorResponse(repo, err);
    }
    built = await resolvedMergeFromMirror(repo, baseSha, headSha, resolutions);
  }
  if (built.status === "conflicts-changed") return json({ error: CONFLICTS_CHANGED, code: "stale-head" }, 409);
  if (built.status !== "ok") {
    if (built.status === "merge-failed") console.error(`conflict merge failed for ${repo}#${number}: ${built.error}`);
    return json({ error: "Couldn't build the merge commit" }, 503);
  }

  const { merge } = built;
  try {
    const { commitOid } = await runtime.commitPrMerge({ repo, number, expectedHeadOid: headSha, baseOid: baseSha, ...merge });
    void runtime.refreshPr(repo, number, "user action").catch((error) => console.error(`PR detail refresh failed after merge commit for ${repo}#${number}:`, error));
    return json({ ok: true, commitOid });
  } catch (error) {
    if (error instanceof StalePrHeadError) return json({ error: error.message, code: "stale-head" }, 409);
    const workflowScopeMissing = merge.entries.some(({ path }) => isWorkflowScopeError(path, error));
    let auth = await runtime.githubAuthStatus(workflowScopeMissing ? ["repo", "workflow"] : ["repo"]);
    if (workflowScopeMissing && auth.ok) {
      auth = { ...auth, ok: false, state: "missing-scopes", error: "Allow workflow access.", missingScopes: ["workflow"] };
    }
    if (!auth.ok) return githubSetupResponse(auth, 403);
    console.error(`merge commit failed for ${repo}#${number}:`, error);
    return json({ error: "GitHub commit failed" }, 502);
  }
}

async function handleCommitMessage(req: Request, runtime: HttpRuntime): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "invalid commit message request" }, 400);
  }
  const { repo, number, path, hunk } = body as Record<string, unknown>;
  if (
    typeof repo !== "string"
    || !validRepo(repo)
    || typeof number !== "number"
    || !Number.isSafeInteger(number)
    || number <= 0
    || !isRepoFilePath(path)
    || typeof hunk !== "string"
    || hunk.length === 0
    || hunk.length > 30_000
    || !hunk.isWellFormed()
  ) {
    return json({ error: "invalid commit message request" }, 400);
  }

  const stored = cachedPrSnapshot(repo, number)?.row;
  if (!stored) return json({ error: "PR is not cached yet" }, 404);
  const detail = JSON.parse(stored.detail_json) as { title?: string };
  const title = detail.title ?? ("title" in stored && typeof stored.title === "string" ? stored.title : "");
  try {
    const message = await runtime.generateCommitMessage({
      title,
      path,
      hunk,
    });
    return json({ message });
  } catch (error) {
    if (error instanceof CommitMessageError) {
      return json({ error: error.message, code: error.code }, error.code === "omp-auth" ? 409 : 503);
    }
    console.error(`Commit message generation failed for ${repo}#${number}:`, error);
    return json({ error: "Commit message generation failed" }, 502);
  }
}

// Config and model discovery serve the Settings form before the feature is saved on; only generation is gated.
async function handleQuickGenerate(req: Request, url: URL): Promise<Response> {
  try {
    if (req.method === "GET" && url.pathname === "/api/quick-generate/config") return json(quickGenerateConfig());
    if (req.method === "GET" && url.pathname === "/api/quick-generate/models") {
      return json({ models: await quickGenerateModels(url.searchParams.get("key") ?? "", req.signal) });
    }
    if (req.method !== "POST" || url.pathname !== "/api/quick-generate") return json({ error: "not found" }, 404);
    if (!quickGenerateEnabled()) return json({ error: "Quick generate is disabled in Settings." }, 403);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ error: "invalid JSON body" }, 400);
    }
    const input = parseQuickGenerateRequest(body);
    const encoder = new TextEncoder();
    const closed = new AbortController();
    const signal = AbortSignal.any([req.signal, closed.signal]);
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: unknown) => {
          if (!closed.signal.aborted) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        };
        try {
          send({ type: "done", text: await quickGenerate(input, (text) => send({ type: "text", text }), signal) });
        } catch (error) {
          if (!(error instanceof QuickGenerateError)) console.error("Quick generate failed:", error);
          send({ type: "error", message: error instanceof QuickGenerateError ? error.message : "Quick generate failed." });
        }
        if (!closed.signal.aborted) controller.close();
      },
      cancel() {
        closed.abort();
      },
    });
    return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof QuickGenerateError) return json({ error: error.message }, error.status);
    console.error("Quick generate failed:", error);
    return json({ error: "Quick generate failed." }, 500);
  }
}

async function handleAsk(req: Request): Promise<Response> {
  if (req.method !== "POST") return json({ error: "not found" }, 404);
  if (!askViewEnabled()) return json({ error: "Ask is off in Settings." }, 403);
  let question: string;
  let view: AskView;
  try {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ error: "invalid JSON body" }, 400);
    }
    ({ question, view } = parseAskRequest(body));
  } catch (error) {
    if (error instanceof QuickGenerateError) return json({ error: error.message }, error.status);
    throw error;
  }
  const encoder = new TextEncoder();
  let open = true;
  // One JSON event per line: steps and answer text while it runs, then a final answer or error.
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: unknown) => {
        if (open) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      try {
        send({ type: "answer", ...await askView(question, view, send, req.signal) });
      } catch (error) {
        if (!(error instanceof QuickGenerateError)) console.error("Ask failed:", error);
        send({ type: "error", message: error instanceof QuickGenerateError ? error.message : "Ask failed." });
      }
      if (open) controller.close();
    },
    cancel() {
      open = false;
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}

// headRef reaches `git fetch origin <ref>` - a leading-dash value would be parsed as a git option, so forbid it
const REF_RE = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;

const MIN_SEARCH_QUERY = 2;

async function handleRepoSearch(req: Request, url: URL): Promise<Response> {
  const repo = url.searchParams.get("repo") ?? "";
  const sha = url.searchParams.get("sha") ?? "";
  const headRef = url.searchParams.get("headRef") ?? "";
  const q = url.searchParams.get("q") ?? "";
  if (!validRepo(repo) || !FULL_SHA_RE.test(sha) || !REF_RE.test(headRef)) return json({ error: "invalid repo/sha/headRef" }, 400);
  if (q.length < MIN_SEARCH_QUERY) return json({ status: "ok", matches: [] });
  return withSearchCtx(repo, headRef, sha, async (ctx) => {
    if (ctx.status !== "ok") return json({ status: ctx.status });
    return json({ status: "ok", matches: await searchCodeSnippets(ctx.checkout, repo, sha, q, req.signal) });
  });
}
async function handleRepoDefinition(req: Request, url: URL): Promise<Response> {
  const repo = url.searchParams.get("repo") ?? "";
  const sha = url.searchParams.get("sha") ?? "";
  const headRef = url.searchParams.get("headRef") ?? "";
  const symbol = url.searchParams.get("symbol") ?? "";
  const fromPath = url.searchParams.get("path") ?? "";
  if (!validRepo(repo) || !FULL_SHA_RE.test(sha) || !REF_RE.test(headRef) || !symbol || symbol.length > 200 || !fromPath) {
    return json({ error: "invalid repo/sha/headRef/symbol/path" }, 400);
  }
  const line = Number(url.searchParams.get("line") ?? "");
  const character = Number(url.searchParams.get("col") ?? "");
  const query = Number.isInteger(line) && line > 0 && Number.isInteger(character) && character >= 0
    ? { repo, position: { line, character } }
    : undefined;
  return withSearchCtx(repo, headRef, sha, async (ctx) => {
    if (ctx.status !== "ok") return json({ status: ctx.status });
    const result = await findDefinition(ctx.checkout, sha, symbol, fromPath, req.signal, query);
    return json({ status: "ok", ...result });
  });
}


async function handleRepoFiles(url: URL): Promise<Response> {
  const repo = url.searchParams.get("repo") ?? "";
  const sha = url.searchParams.get("sha") ?? "";
  const headRef = url.searchParams.get("headRef") ?? "";
  if (!validRepo(repo) || !FULL_SHA_RE.test(sha) || !REF_RE.test(headRef)) return json({ error: "invalid repo/sha/headRef" }, 400);
  return withSearchCtx(repo, headRef, sha, async (ctx) => {
    if (ctx.status !== "ok") return json({ status: ctx.status });
    void prewarmCodeSearch(ctx.checkout, repo, sha);
    const generated = await generatedFilesFromMirror(repo, sha, sha, "two-dot");
    if (generated.status !== "ok") return json({ status: generated.status });
    return json({ status: "ok", paths: lsTree(ctx.checkout, repo, sha), generatedPaths: generated.paths });
  });
}

async function handleRepoFile(url: URL): Promise<Response> {
  const repo = url.searchParams.get("repo") ?? "";
  const sha = url.searchParams.get("sha") ?? "";
  const headRef = url.searchParams.get("headRef") ?? "";
  const path = url.searchParams.get("path") ?? "";
  if (!validRepo(repo) || !FULL_SHA_RE.test(sha) || !REF_RE.test(headRef) || !path) {
    return json({ error: "invalid repo/sha/headRef/path" }, 400);
  }
  return withSearchCtx(repo, headRef, sha, (ctx) => {
    if (ctx.status !== "ok") return json({ status: ctx.status });
    const content = showFile(ctx.checkout, sha, path);
    if (content === null) return json({ status: "not-found" });
    return json({ status: "ok", content });
  });
}

// Resolve branch tips only after a fresh fetch; don't present an old staging revision as current.
async function handleRepoBranches(url: URL): Promise<Response> {
  if (!readSettings().file_finder_enabled) return json({ error: "not found" }, 404);
  const repo = url.searchParams.get("repo") ?? "";
  if (!validRepo(repo)) return json({ error: "invalid repo" }, 400);
  try {
    await fetchMirror(repo, INCREMENTAL_FETCH_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof MirrorFetchError && error.kind === "deadline") return json({ status: "fetching" });
    console.warn(`mirror fetch before listing branches failed for ${repo}:`, error);
    return json({ status: "fetch-failed" });
  }
  const result = await branchesFromMirror(repo);
  if (result.status === "no-mirror") return json({ status: "fetching" });
  return json(result);
}

// Quick actions are repository configuration: always the default branch in the local mirror, never a PR's copy.
async function handleRepoQuickActions(url: URL): Promise<Response> {
  const repo = url.searchParams.get("repo") ?? "";
  if (!validRepo(repo)) return json({ error: "invalid repo" }, 400);
  const result = await fileFromMirror(repo, "HEAD", QUICK_ACTIONS_PATH);
  if (result.status === "no-mirror" || result.status === "missing-commit") {
    void fetchMirror(repo).catch(() => {});
    return json({ status: "fetching" });
  }
  if (result.status === "ok") return json({ status: "ok", content: result.content });
  return json({ status: result.status === "read-failed" ? "read-failed" : "not-found" });
}

const FILE_HISTORY_TTL_MS = 5 * 60_000;
const FILE_HISTORY_CAP = 200;
const fileHistoryCache = new Map<string, { commits: FileHistoryCommit[]; fetchedAt: number }>();

async function handleFileHistory(req: Request, url: URL): Promise<Response> {
  const repo = url.searchParams.get("repo") ?? "";
  const path = url.searchParams.get("path") ?? "";
  const base = url.searchParams.get("base") ?? "";
  const symbol = url.searchParams.get("symbol") ?? "";
  const baseSha = url.searchParams.get("baseSha") ?? "";
  if (!validRepo(repo) || !path || !REF_RE.test(base)) return json({ error: "invalid repo/path/base" }, 400);
  if (symbol && (!FULL_SHA_RE.test(baseSha) || symbol.length > 200)) {
    return json({ error: "invalid symbol history ref" }, 400);
  }
  const key = `${repo}\n${base}\n${path}\n${baseSha}\n${symbol}`;
  const cached = fileHistoryCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < FILE_HISTORY_TTL_MS) return json({ commits: cached.commits });
  try {
    let commits: FileHistoryCommit[];
    if (symbol) {
      const result = await withSearchCtx(repo, base, baseSha, async (ctx) => {
        if (ctx.status !== "ok") return json({ error: ctx.status }, 503);
        return symbolMentionHistory(ctx.checkout, baseSha, path, symbol, req.signal);
      });
      if (result instanceof Response) return result;
      commits = result;
    } else {
      commits = await fetchFileHistory(repo, path, base);
    }
    if (fileHistoryCache.size >= FILE_HISTORY_CAP) {
      const oldest = fileHistoryCache.keys().next().value;
      if (oldest !== undefined) fileHistoryCache.delete(oldest);
    }
    fileHistoryCache.set(key, { commits, fetchedAt: Date.now() });
    return json({ commits });
  } catch (err) {
    console.error("file history fetch failed:", err);
    return json({ error: "couldn't load file history" }, 502);
  }
}

const FILE_HISTORY_DIFF_CAP = 200;
type CachedFileHistoryDiff = FileHistoryDiff | { localPatch: string } | null;
const fileHistoryDiffCache = new Map<string, CachedFileHistoryDiff>();

async function handleFileHistoryDiff(req: Request, url: URL): Promise<Response> {
  const repo = url.searchParams.get("repo") ?? "";
  const sha = url.searchParams.get("sha") ?? "";
  const path = url.searchParams.get("path") ?? "";
  const local = url.searchParams.get("local") === "1";
  if (!validRepo(repo) || !FULL_SHA_RE.test(sha) || !path) return json({ error: "invalid repo/sha/path" }, 400);
  const key = `${local ? "local" : "github"}\n${repo}\n${sha}\n${path}`;
  if (fileHistoryDiffCache.has(key)) return json(fileHistoryDiffCache.get(key) ?? { notFound: true });
  try {
    let entry: CachedFileHistoryDiff;
    if (local) {
      const patch = await withSearchCtx(repo, "", sha, async (ctx) => {
        if (ctx.status !== "ok") return json({ error: ctx.status }, 503);
        return localFileHistoryPatch(ctx.checkout, sha, path, req.signal);
      });
      if (patch instanceof Response) return patch;
      entry = patch === null ? null : { localPatch: patch };
    } else {
      entry = await fetchFileHistoryDiff(repo, sha, path);
    }
    if (fileHistoryDiffCache.size >= FILE_HISTORY_DIFF_CAP) {
      const oldest = fileHistoryDiffCache.keys().next().value;
      if (oldest !== undefined) fileHistoryDiffCache.delete(oldest);
    }
    fileHistoryDiffCache.set(key, entry);
    return json(entry ?? { notFound: true });
  } catch (err) {
    console.error("file history diff fetch failed:", err);
    return json({ error: "couldn't load diff" }, 502);
  }
}

const PR_INDEX_KEY_CAP = 100;

function prIndexResponse(rows: PrIndexRow[]): Response {
  return json({
    prs: rows.map((r) => ({
      repo: r.repo,
      number: r.number,
      title: r.title,
      state: r.state,
      isDraft: r.is_draft === 1,
      author: r.author,
      updatedAt: r.updated_at,
    })),
  });
}

async function handlePrIndex(url: URL, runtime: HttpRuntime): Promise<Response> {
  const requestedKeys = url.searchParams.get("keys");
  if (requestedKeys === null) return prIndexResponse(listPrIndex());

  const requested = requestedKeys
    .split(",")
    .slice(0, PR_INDEX_KEY_CAP)
    .flatMap((key) => {
      const ref = reviewRef(key);
      return ref ? [{ key, ...ref }] : [];
    });
  const byKey = new Map<string, PrIndexRow>();
  const missingByRepo = new Map<string, number[]>();
  for (const ref of requested) {
    const cached = getPrIndexEntry(ref.repo, ref.number);
    if (cached) {
      byKey.set(ref.key, cached);
      continue;
    }
    const numbers = missingByRepo.get(ref.repo) ?? [];
    numbers.push(ref.number);
    missingByRepo.set(ref.repo, numbers);
  }

  const lookups = await Promise.allSettled(
    [...missingByRepo].map(([repo, numbers]) => runtime.lookupPrIndexes(repo, numbers)),
  );
  for (const result of lookups) {
    if (result.status === "rejected") {
      if (!(result.reason instanceof GithubRequestError && result.reason.status === 404)) {
        console.error("PR title lookup failed:", result.reason);
      }
      continue;
    }
    upsertPrIndex(result.value);
    for (const entry of result.value) {
      byKey.set(prKey(entry), {
        repo: entry.repo,
        number: entry.number,
        title: entry.title,
        state: entry.state,
        is_draft: entry.isDraft ? 1 : 0,
        author: entry.author,
        updated_at: entry.updatedAt,
        closed_at: entry.closedAt ?? null,
        merged_at: entry.mergedAt ?? null,
        created_at: entry.createdAt ?? null,
        involves_me: entry.involvesMe ? 1 : 0,
      });
    }
  }

  return prIndexResponse(requested.flatMap(({ key }) => {
    const row = byKey.get(key);
    return row ? [row] : [];
  }));
}

async function handleRefresh(runtime: HttpRuntime): Promise<Response> {
  const result = await runtime.pollOnce();
  return json(result);
}

async function handlePendingReview(
  repoName: string, num: number,
  req: Request,
  runtime: HttpRuntime,
): Promise<Response> {
  const enabled = pendingReviewsEnabled() || req.headers.get("x-pr-cockpit-replica-pending-reviews") === "1";
  if (!enabled || !reviewFeatures(repoName).pendingReviews) return json({ review: null });
  try {
    return json({ review: await runtime.fetchPendingReview(repoName, num) });
  } catch (error) {
    return githubErrorResponse(error, "GitHub pending review fetch failed");
  }
}
async function handleRetrySystemIssue(req: Request, runtime: HttpRuntime): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || !("id" in body) || typeof body.id !== "string") {
    return json({ error: "system issue id required" }, 400);
  }
  retrySystemIssue(body.id);
  void runtime.pollOnce().catch((error) => console.warn("system issue retry poll failed:", error));
  return json({ issues: systemIssues() });
}


async function handlePutSettings(req: Request, runtime: HttpRuntime): Promise<Response> {
  let body: Partial<{
    repos: string;
    default_repo: string;
    poll_interval_s: number;
    replica_ssh_host: string;
    per_view_window_size: boolean;
    per_view_window_position: boolean;
    theme: string;
    font_interface: string;
    font_ui: string;
    font_code: string;
    font_comments: string;
    code_theme: string;
    general_scale: number;
    diff_scale: number;
    hide_sidebar: boolean;
    hide_tests_default: boolean;
    newest_comments_first: boolean;
    test_path_regex: string;
    diff_layout: string;
    force_merge_repos: string;
    agents: AgentSetting[];
    keybind_open_app: string;
    keybind_open_palette: string;
    agent_harness: string;
    relay_url: string;
    notifications: NotificationSettings;
    pending_reviews_enabled: boolean;
    description_unread_dots: boolean;
    inbox_labels: string;
    whiteboard_enabled: boolean;
    github_stacks_enabled: boolean;
    comment_links_enabled: boolean;
    conflict_editor_enabled: boolean;
    safe_merge_approval_enabled: boolean;
    group_drag_enabled: boolean;
    queue_time_controls_enabled: boolean;
    cooking_section_enabled: boolean;
    merged_by_me_notifications_enabled: boolean;
    review_file_menu_enabled: boolean;
    file_finder_enabled: boolean;
    hidden_review_paths: Settings["hidden_review_paths"];
    agent_conversations_enabled: boolean;
    rest_fallback_enabled: boolean;
    quick_generate_enabled: boolean;
    quick_generate_key: string;
    quick_generate_model: string;
    quick_generate_env_file: string;
    ask_view_enabled: boolean;
    personal_quick_actions: string;
    release_status: unknown;
    pr_grouping: Settings["pr_grouping"];
  }>;
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }
  if (body && typeof body === "object" && "rest_usage_enabled" in body) {
    return json({ error: "Reload Cockpit to change REST recording." }, 400);
  }
  const previousSettings = readSettings();
  const previousReplica = previousSettings.replica_ssh_host;
  const previousRepos = previousSettings.repos;
  // A replica's merge-consent flag mirrors its source, which may be ahead of the mirror: every explicit value is
  // forwarded, lands only as the source confirms it, and is never re-applied by the local patch.
  const replica = replicaEnabled();
  if (replica && body.safe_merge_approval_enabled !== undefined) {
    try {
      await setSourceSafeMergeApproval(body.safe_merge_approval_enabled === true);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 502);
    }
  }
  let settings: Settings;
  try {
    settings = writeSettings(replica ? { ...body, safe_merge_approval_enabled: undefined } : body);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
  applyUsageStatsSetting();
  await applyErrorReportsSetting();
  if (settings.repos !== previousRepos) {
    clearRepositoryIssues();
    void runtime.pollOnce().catch((error) => console.warn("repository settings poll failed:", error));
    trackReposConfigured();
  }
  if (settings.replica_ssh_host !== previousReplica && Bun.env.COCKPIT_LAUNCHER) {
    setTimeout(() => process.exit(1), 250);
  }
  return json(withAgentPromptDefaults(settings));
}

const AGENT_PROMPT_DEFAULTS: Record<string, () => string> = {
  fixer: defaultFixerTemplate,
  autofix: defaultAutofixTemplate,
};

function withAgentPromptDefaults(settings: Settings) {
  const serve = tailscaleServeStatus();
  return {
    ...settings,
    agents: settings.agents.map((a) => ({ ...a, prompt_default: AGENT_PROMPT_DEFAULTS[a.id]?.() ?? "" })),
    agent_defaults: AGENT_DEFAULTS,
    harness_available: { claude: claudeBinPath() !== null, omp: ompBinPath() !== null, codex: codexBinPath() !== null },
    ...(serve.enabled ? { tailscale_serve: serve } : {}),
  };
}

function handleRelayStatus(): Response {
  return json({ url: relayConfig().url, ...relayStatus() });
}

let coverageErrorLogged = false;

let appExistsCache: { value: boolean; fetchedAt: number } | null = null;

async function relayAppExists(): Promise<boolean> {
  if (isMockGithub) return true;
  if (appExistsCache && Date.now() - appExistsCache.fetchedAt < 10 * 60_000) return appExistsCache.value;
  let exists = true;
  try {
    const res = await fetch(`https://api.github.com/apps/${RELAY_APP_SLUG}`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    exists = res.status !== 404;
  } catch {
    exists = true;
  }
  appExistsCache = { value: exists, fetchedAt: Date.now() };
  return exists;
}

async function handleRelayCoverage(url: URL): Promise<Response> {
  const param = url.searchParams.get("repos");
  const repos = (param !== null ? param.split(",").map((r) => r.trim()).filter(Boolean) : settingsRepos()).filter((repo) => validRepo(repo) && !isGitLab(repo));
  if (repos.length === 0) return json({ repos: {}, installUrl: null, appExists: false });
  if (isMockGithub) {
    return json({ repos: Object.fromEntries(repos.map((repo) => [repo, true])), installUrl: RELAY_APP_INSTALL_URL, appExists: true });
  }
  const appExists = await relayAppExists();
  try {
    return json({ repos: await relayCoverage(repos), installUrl: RELAY_APP_INSTALL_URL, appExists });
  } catch (err) {
    if (!coverageErrorLogged) {
      console.warn("relay coverage lookup failed:", err);
      coverageErrorLogged = true;
    }
    return json({ repos: null, installUrl: RELAY_APP_INSTALL_URL, appExists });
  }
}

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const GITHUB_APP_EVENTS = [
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_review_thread",
  "issue_comment",
  "check_run",
  "check_suite",
  "status",
  "push",
  "workflow_run",
  "workflow_job",
];

function handleGithubAppStart(url: URL, port: number): Response {
  const org = url.searchParams.get("org") ?? "";
  if (!org) return html("<p>missing org query param</p>", 400);
  const manifest = {
    name: "pr-cockpit-relay",
    url: "https://github.com/theolundqvist/pr-cockpit",
    hook_attributes: { url: `${relayConfig().url}/github`, active: true },
    redirect_url: `http://127.0.0.1:${port}/api/github-app/callback`,
    public: true,
    default_permissions: { pull_requests: "read", checks: "read", statuses: "read", issues: "read", contents: "read", actions: "read", metadata: "read" },
    default_events: GITHUB_APP_EVENTS,
  };
  return html(`<!doctype html>
<meta charset="utf-8">
<title>pr-cockpit — GitHub App setup</title>
<body onload="document.forms[0].submit()">
<form method="post" action="https://github.com/organizations/${escapeHtml(encodeURIComponent(org))}/settings/apps/new">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
</form>
<p>Redirecting to GitHub…</p>
</body>`);
}

async function handleGithubAppCallback(url: URL): Promise<Response> {
  if (isMockGithub) return html("<p>GitHub App setup is unavailable in screenshot fixture mode.</p>", 404);
  const code = url.searchParams.get("code") ?? "";
  const res = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: { accept: "application/vnd.github+json", "user-agent": "pr-cockpit" },
  });
  if (!res.ok) {
    return html(
      `<!doctype html>
<meta charset="utf-8">
<title>pr-cockpit — GitHub App setup failed</title>
<p>GitHub rejected the app-creation code (it expires after a few minutes and is single-use). Go back to cockpit Settings and click "Set up GitHub App…" again.</p>`,
      502,
    );
  }
  const { html_url, webhook_secret } = (await res.json()) as { html_url: string; webhook_secret: string; slug: string };
  return html(`<!doctype html>
<meta charset="utf-8">
<title>pr-cockpit — GitHub App created</title>
<h1>GitHub App created</h1>
<ol>
<li><a href="${escapeHtml(html_url)}/installations/new">Install it on your org</a> and select the repos to relay.</li>
<li>Point the relay at the new webhook secret (this secret is shown only on this local page):
<pre>cd relay &amp;&amp; echo '${escapeHtml(webhook_secret)}' | bunx wrangler secret put WEBHOOK_SECRET</pre></li>
</ol>`);
}

function handleHealthz(): Response {
  const serve = tailscaleServeStatus();
  return json({
    root: cockpitRoot,
    supervisor: runtimeSupervisor(),
    pid: process.pid,
    lastPollAt,
    prCount: countPrs(),
    replica: replicaEnabled() ? replicaStatus() : null,
    ...(serve.enabled ? { tailscaleServe: serve } : {}),
  });
}

const USAGE_BODY_LIMIT = 32 * 1024;

// Statistics turned off still answer 204 and keep nothing.
async function handleUsage(req: Request): Promise<Response> {
  if (!usageStatsEnabled()) return new Response(null, { status: 204 });
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength > USAGE_BODY_LIMIT) return json({ error: "usage batch too large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }
  const batch = body && typeof body === "object" ? body as { session?: unknown; client?: unknown; events?: unknown } : {};
  if (!trackUiBatch(batch.session, batch.client, batch.events)) return json({ error: "invalid usage batch" }, 400);
  return new Response(null, { status: 204 });
}

function handleShutdown(): Response {
  setTimeout(() => process.exit(0), 100);
  return json({ ok: true });
}

let updateSpawned = false;

// mirrors the shell's updateAndRestart gating: resolves only once the pull settles, success or failure
function handleUpdate(): Promise<Response> {
  if (!updatesEnabled()) {
    return Promise.resolve(json({ error: "updates are disabled for this installation" }, 403));
  }
  if (updateSpawned) return Promise.resolve(json({ ok: true }));
  updateSpawned = true;
  const root = `${import.meta.dir}/..`;
  const child = spawn(`${root}/scripts/update`, [], { cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (!settled && stdout.includes("PULL_OK")) {
        settled = true;
        child.unref();
        resolve(json({ ok: true }));
      }
    });
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.once("exit", () => {
      if (settled) return;
      settled = true;
      updateSpawned = false;
      const match = stderr.match(/UPDATE_FAILED (.*)/);
      resolve(json({ error: match?.[1]?.trim() || "update failed" }, 500));
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      updateSpawned = false;
      resolve(json({ error: err.message }, 500));
    });
  });
}

function serializeMutation(row: MutationRow) {
  return {
    id: row.id,
    repo: row.repo,
    number: row.number,
    kind: row.kind,
    payload: JSON.parse(row.payload_json),
    state: row.state === "refreshing" || row.state === "running" ? "pending" : row.state,
    // GitHub took the write; only the cache refresh that confirms it is outstanding.
    accepted: row.state === "refreshing",
    error: row.error,
    createdAt: row.created_at,
  };
}

async function handleEnqueueMutation(req: Request): Promise<Response> {
  const body = (await req.json()) as { repo: string; number: number; payload: MutationPayload };
  try {
    const id = enqueueMutation({
      repo: body.repo,
      number: body.number,
      payload: body.payload,
      allowPendingReviews: req.headers.get("x-pr-cockpit-replica-pending-reviews") === "1",
    });
    return json({ id }, 201);
  } catch (err) {
    return json({ error: String(err) }, 400);
  }
}

function handleListMutations(url: URL): Response {
  const repo = url.searchParams.get("repo");
  const number = url.searchParams.get("number");
  if (!repo || !number) return json({ error: "repo and number query params required" }, 400);
  return json({ mutations: mutationsForPr(repo, Number(number)).map(serializeMutation) });
}

function handleRetryMutation(id: string): Response {
  retryMutation(Number(id));
  return json({ ok: true });
}

function handleDiscardMutation(id: string): Response {
  discardMutation(Number(id));
  return json({ ok: true });
}

async function handleSetArchived(req: Request): Promise<Response> {
  const body = (await req.json()) as { repo: string; number: number; archived: boolean };
  setArchived(body.repo, body.number, body.archived);
  invalidateInbox();
  return json({ ok: true });
}

async function handleReorder(req: Request): Promise<Response> {
  const body = (await req.json()) as { repo: string; number: number; position: number | null };
  if (body.position === null) {
    unsetRank(body.repo, body.number);
  } else {
    setRank(body.repo, body.number, body.position);
  }
  invalidateInbox();
  return json({ ok: true });
}

// Consent only for the exact open PR; it launches nothing and changes no merge gate.
async function handleMergeApproval(repoName: string, num: number, req: Request): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  const approved = body && typeof body === "object" && "approved" in body ? body.approved : null;
  if (typeof approved !== "boolean") return json({ error: "approved must be a boolean" }, 400);
  if (approved) {
    if (!safeMergeApprovalEnabled()) return json({ error: "safe merge approval is disabled" }, 409);
    const pr = getPr(repoName, num);
    if (!pr || JSON.parse(pr.detail_json).state !== "OPEN") return json({ error: `${repoName}#${num} is not an open inbox PR` }, 409);
  }
  if (setSafeMergeApproval(repoName, num, approved)) {
    invalidatePr(repoName, num);
    invalidateInbox();
  }
  trackStep("merge-approval", approved ? "on" : "off");
  return json({ approvedForSafeMerge: approved });
}

const REVIEW_REQUEST_RE = /(^|[^A-Za-z0-9])@review([^A-Za-z0-9]|$)/;

// One settled review per PR: a success on any earlier head of this PR satisfies the
// gate, so ordinary fix pushes after that round never demand another review.
async function requiredReviewSucceeded(
  repoName: string,
  num: number,
  detail: PrDetail,
  runtime: HttpRuntime,
): Promise<boolean> {
  const requirement = REVIEW_HANDOFF_REQUIREMENTS[repoName];
  if (!requirement || detail.baseRefName !== requirement.integrationBase) return true;

  // A push-triggered run on this PR's branch reviews one of its heads; issue_comment runs
  // execute on the base commit, so tie them to an @review comment on this PR by actor and
  // the comment's narrow creation window. Runs older than the PR never count, so an
  // earlier PR that reused the branch name cannot satisfy the gate.
  const prCreatedAt = detail.createdAt ?? prIndexCreatedAt(repoName, num);
  if (!prCreatedAt) return false;
  const comments = await runtime.fetchPrCommentsSince(repoName, num, "1970-01-01T00:00:00.000Z").catch(() => []);
  const reviewComments = comments.filter((comment) => REVIEW_REQUEST_RE.test(comment.body));
  const pushRuns = workflowRunsForPrBranchSince(repoName, num, detail.headRefName, requirement.workflowPath, prCreatedAt)
    .filter((run) => run.event !== "issue_comment");
  const commentRuns = reviewComments.length === 0 ? [] : workflowRunsForPrBranchSince(
    repoName, num, requirement.integrationBase, requirement.workflowPath, prCreatedAt,
  ).filter((run) => {
    if (run.event !== "issue_comment" || run.actor_login === null) return false;
    const runCreatedAt = Date.parse(run.created_at ?? run.event_at);
    return Number.isFinite(runCreatedAt) && reviewComments.some((comment) => comment.author === run.actor_login
      && Number.isFinite(Date.parse(comment.createdAt))
      && comment.createdAt <= (run.created_at ?? run.event_at)
      && runCreatedAt - Date.parse(comment.createdAt) <= 2 * 60_000);
  });
  return [...pushRuns, ...commentRuns].some((run) => listRunJobsForRun(repoName, run.run_id, run.run_attempt)
    .some((job) => job.name === requirement.jobName && job.status === "completed" && job.conclusion === "success"));
}

// Only an agent marks a PR ready for review, at the head it verified; the app may only clear the mark.
async function handleReviewHandoff(
  repoName: string, num: number,
  req: Request,
  runtime: HttpRuntime,
  agent: boolean,
): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  const ready = body && typeof body === "object" && "ready" in body ? body.ready : null;
  if (typeof ready !== "boolean") return json({ error: "ready must be a boolean" }, 400);
  if (ready && !agent) return json({ error: "only an agent marks a PR ready for review" }, 403);
  let headSha: string | null = null;
  if (ready) {
    if (!getPr(repoName, num)) return json({ error: `${repoName}#${num} is not an open inbox PR` }, 409);
    // The mark must name the head GitHub has now, not one a lagging cache still holds.
    try {
      await runtime.revalidateTrackedPr(repoName, num, "user action");
    } catch (err) {
      return githubErrorResponse(err, `GitHub refresh of ${repoName}#${num} failed`);
    }
    const pr = getPr(repoName, num);
    if (!pr || JSON.parse(pr.detail_json).state !== "OPEN") return json({ error: `${repoName}#${num} is not an open inbox PR` }, 409);
    const detail = JSON.parse(pr.detail_json) as PrDetail;
    const openThreads = detail.reviewThreads.nodes.filter((thread) => !thread.isResolved && !thread.isOutdated);
    if (openThreads.length > 0) {
      const handles = openThreads.map((thread) => reviewThreadHandle(thread.id)).join(", ");
      return json({
        error: `cannot mark ${repoName}#${num} ready: ${openThreads.length} open review thread${openThreads.length === 1 ? "" : "s"} remain${openThreads.length === 1 ? "s" : ""} (handles: ${handles}); resolve them first`,
      }, 409);
    }
    if (!(await requiredReviewSucceeded(repoName, num, detail, runtime))) {
      const requirement = REVIEW_HANDOFF_REQUIREMENTS[repoName]!;
      return json({
        error: `cannot mark ${repoName}#${num} ready: required review ${requirement.workflowPath} / ${requirement.jobName} has not succeeded for this PR; run pr-cockpit comment ${repoName}#${num} with @review`,
      }, 409);
    }
    headSha = pr.head_sha;
  }
  if (setReviewHandoff(repoName, num, headSha)) {
    invalidatePr(repoName, num);
    invalidateInbox();
  }
  trackStep("mark-ready", ready ? "on" : "off", agent ? { client: "cli" } : {});
  return json({ readyForReview: ready, headSha });
}

// An agent marks a PR Merging once Theo approved it in chat, so the queue shows it needs no second look.
// The mark is display only: it grants no merge authority and is not safe-merge approval. It survives pushes and
// ends on close, merge, or unmark; the app may only clear it.
async function handleMergingMark(repoName: string, num: number, req: Request, agent: boolean): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  const merging = body && typeof body === "object" && "merging" in body ? body.merging : null;
  if (typeof merging !== "boolean") return json({ error: "merging must be a boolean" }, 400);
  if (merging && !agent) return json({ error: "only an agent marks a PR merging" }, 403);
  if (merging) {
    const pr = getPr(repoName, num);
    if (!pr || JSON.parse(pr.detail_json).state !== "OPEN") return json({ error: `${repoName}#${num} is not an open inbox PR` }, 409);
  }
  if (setMergingMark(repoName, num, merging)) {
    invalidatePr(repoName, num);
    invalidateInbox();
  }
  trackStep("mark-merging", merging ? "on" : "off", agent ? { client: "cli" } : {});
  return json({ markedMerging: merging });
}

function runGit(root: string, args: string[]): { success: boolean; stdout: string; stderr: string } {
  try {
    const proc = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
    return { success: proc.success, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  } catch (err) {
    return { success: false, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
}

function gitMessage(result: { stdout: string; stderr: string }): string {
  return [result.stderr, result.stdout].join("\n").trim().replace(/\s+/g, " ") || "Git refused the branch switch.";
}

async function handleSwitchBranch(req: Request): Promise<Response> {
  const body = (await req.json()) as { repo?: string; headRef?: string };
  const repo = body.repo;
  const headRef = body.headRef?.trim();
  if (!repo || !validRepo(repo) || !headRef) {
    return json({ error: "repo and headRef are required" }, 400);
  }

  const checkoutPath = localCheckoutPathFor(repo);
  if (!checkoutPath) return json({ error: "no local checkout found for this repository" }, 404);

  if (!runGit(checkoutPath, ["check-ref-format", "--branch", headRef]).success) {
    return json({ error: "headRef must be a local branch name" }, 400);
  }
  if (!runGit(checkoutPath, ["show-ref", "--verify", "--quiet", `refs/heads/${headRef}`]).success) {
    return json({ error: `branch ${headRef} is not available in ${checkoutPath}` }, 404);
  }

  const currentBranch = runGit(checkoutPath, ["branch", "--show-current"]);
  if (!currentBranch.success) return json({ error: `couldn't inspect ${checkoutPath}: ${gitMessage(currentBranch)}` }, 503);
  const previousBranch = currentBranch.stdout.trim();
  if (previousBranch === headRef) {
    setLocalCheckoutBranch(repo, headRef);
    return json({ ok: true, alreadyOnBranch: true, checkoutPath, branch: headRef });
  }

  const existingWorktree = worktreePathFor(repo, headRef);
  if (existingWorktree && existingWorktree !== checkoutPath) {
    const status = runGit(existingWorktree, ["status", "--porcelain"]);
    if (!status.success) return json({ error: `couldn't inspect ${existingWorktree}: ${gitMessage(status)}` }, 503);
    if (status.stdout.trim()) {
      return json({ error: `${headRef} has uncommitted changes in ${existingWorktree}; won't check it out twice.` }, 409);
    }
  }

  const switched = runGit(checkoutPath, ["switch", "--ignore-other-worktrees", headRef]);
  if (!switched.success) return json({ error: `couldn't switch ${checkoutPath}: ${gitMessage(switched)}` }, 409);

  setLocalCheckoutBranch(repo, headRef);
  return json({ ok: true, checkoutPath, previousBranch, branch: headRef });
}

async function handleMergeMethod(repoName: string, num: number, req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }
  const method = body && typeof body === "object" && "method" in body ? body.method : null;
  if (!isMergeMethod(method)) return json({ error: "method must be merge, squash, or rebase" }, 400);
  if (method === "rebase" && !reviewFeatures(repoName).rebaseMerge) return json({ error: "GitLab controls the merge strategy" }, 422);
  try {
    const baseRef = currentBaseRef(repoName, num);
    setMergeMethodPreference(repoName, baseRef, method);
    return json({ method, source: "explicit", baseRef });
  } catch (err) {
    return json({ error: String(err) }, 409);
  }
}

async function handleCheckout(repoName: string, num: number, url: URL) {
  const headSha = cachedPrSnapshot(repoName, num)?.row.head_sha;
  if (!headSha || !FULL_SHA_RE.test(headSha)) return json({ error: `no known PR head commit for ${repoName}#${num}` }, 404);
  try {
    const checkout = await materializePrWorktree(repoName, num, headSha);
    return json(await checkoutTargetFor(checkout, url.searchParams.get("file")));
  } catch (err) {
    if (err instanceof CheckoutTargetError) return json({ error: err.message }, err.status);
    if (err instanceof MirrorFetchError) return mirrorErrorResponse(repoName, err);
    return json({ error: err instanceof Error ? err.message : String(err) }, 502);
  }
}

export function buildFetchHandler(port: number, dependencyOverrides: Partial<HttpDependencies> = {}) {
  const dependencies: HttpDependencies = { ...defaultHttpDependencies, ...dependencyOverrides };
  const agentAttempts = new Map<string, AgentReadAttempt>();
  const revalidating = new Map<string, Promise<void>>();
  const commentAttempts = new Map<string, AgentReadAttempt>();
  const comments = new Map<string, { pending: boolean; promise: Promise<PrCommentSince[]> }>();
  const runtime: HttpRuntime = {
    ...dependencies,
    fetchPrCommentsSince: async (repo, number, since) => {
      const key = `${repo}#${number}`;
      if (!comments.get(key)?.pending && (beginAgentRead(commentAttempts, repo, number, false) || !comments.has(key))) {
        // Fetch a complete, boundary-independent set once; moving --new-since cursors
        // must not bypass the per-PR window.
        const fetched = dependencies.fetchPrCommentsSince(repo, number, "1970-01-01T00:00:00.000Z");
        const entry = { pending: true, promise: fetched };
        comments.set(key, entry);
        void fetched.then(() => { entry.pending = false; }, () => { entry.pending = false; });
      }
      return (await comments.get(key)!.promise).filter((comment) => Date.parse(comment.createdAt) >= Date.parse(since));
    },
    allPrsCache: new Map(),
    allPrsRefreshes: new Map(),
    revalidateCachedPrDetail: createPrDetailRevalidator((repo, number, source, scope) =>
      refreshCachedPrDetail(repo, number, source, scope, {
        fetchPrDetail: dependencies.fetchPrDetail,
        cacheGithubActionsForCommit: dependencies.cacheGithubActionsForCommit,
      }), agentAttempts, revalidating),
    revalidateTrackedPr: createPrDetailRevalidator(async (repo, number, source, scope) => {
      await dependencies.refreshPr(repo, number, source, scope);
    }, agentAttempts, revalidating),
  };
  const webhookRoute = buildWebhookRoutes();
  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (isMockGithub && url.pathname === "/api/image") {
      return handleMockImage(url, req.headers.get("range"));
    }
    if (isMockGithub && req.method !== "GET") {
      let allowed = (req.method === "POST" && url.pathname === "/api/archive")
        || (req.method === "POST" && url.pathname === "/api/inbox/reorder")
        || (req.method === "POST" && url.pathname === "/api/commit-message")
        || (req.method === "POST" && url.pathname === "/api/pr-conflict-merge")
        || (req.method === "POST" && url.pathname === "/api/quick-generate")
        || (req.method === "POST" && url.pathname === "/api/ask")
        || (req.method === "POST" && url.pathname === "/api/auth/setup")
        || (req.method === "POST" && url.pathname === "/api/usage")
        || (req.method === "PUT" && url.pathname === "/api/settings")
        || (req.method === "PUT" && url.pathname === "/api/whiteboard")
        || (req.method === "POST" && url.pathname === "/api/notifications/claim")
        || (req.method === "POST" && url.pathname === "/api/system-issues/retry")
        || (req.method === "DELETE" && parts.length === 3 && parts[0] === "api" && parts[1] === "mutations")
        || (req.method === "POST" && parts.length === 6 && parts[0] === "api" && parts[1] === "pr" && (parts[5] === "merge-method" || parts[5] === "merge-approval" || parts[5] === "review-handoff" || parts[5] === "merging"))
        || (
          req.method === "POST" && parts.length === 7 &&
          parts[0] === "api" && parts[1] === "actions" && parts[2] === "runs" &&
          parts[6] === "rerun-failed-jobs"
        );
      const mutationRequest = url.pathname === "/api/mutations"
        || (parts.length === 7 && parts[0] === "api" && parts[1] === "agent" && parts[2] === "pr" && parts[6] === "mutations");
      if (!allowed && req.method === "POST" && mutationRequest) {
        const body: unknown = await req.clone().json().catch(() => null);
        const allowedKinds: Record<string, true> = {
          "github-auto-merge": true,
          "edit-body": true,
          "edit-title": true,
          "edit-base": true,
          "reopen": true,
          "pending-inline-comment": true,
          "edit-pending-comment": true,
          "delete-pending-comment": true,
          "discard-pending-review": true,
        };
        allowed = Boolean(
          body && typeof body === "object" && "payload" in body &&
          body.payload && typeof body.payload === "object" && "kind" in body.payload &&
          typeof body.payload.kind === "string" && (
            allowedKinds[body.payload.kind]
            || (body.payload.kind === "review-verdict" && "pendingReviewId" in body.payload)
          ),
        );
      }
      if (!allowed) return json({ error: "screenshot fixture mode is read-only" }, 405);
    }

    if (req.method === "GET" && url.pathname === "/api/replica/inbox") {
      return replicaSnapshotResponse(req);
    }
    if (req.method === "GET" && url.pathname === "/api/replica/status") {
      return json(replicaStatus());
    }
    if (req.method === "POST" && url.pathname === "/api/notifications/claim") {
      return json({ notifications: claimNotifications() });
    }
    // Personal board data belongs to this installation, never to a replica's upstream.
    if (url.pathname === "/api/whiteboard") return handleWhiteboard(req);
    // Provider keys live on this machine, so quick generation and asks never reach a replica's source.
    if (url.pathname === "/api/quick-generate" || url.pathname.startsWith("/api/quick-generate/")) {
      return handleQuickGenerate(req, url);
    }
    if (url.pathname === "/api/ask") return handleAsk(req);
    if (url.pathname === "/api/gitlab/account") {
      if (replicaEnabled()) return json({ error: "Manage GitLab on the source Cockpit server." }, 409);
      return handleGitLabAccount(req);
    }
    const replicaResponse = await proxyReplicaRequest(req, url);
    if (replicaResponse) return replicaResponse;

    if (req.method === "GET") {
      const openPrResponse = handleOpenPr(parts);
      if (openPrResponse) return openPrResponse;
    }

    const webhookResponse = await webhookRoute(req, url);
    if (webhookResponse) return webhookResponse;

    if (req.method === "GET" && url.pathname === "/api/quota") {
      return handleGithubQuota(runtime);
    }
    if (req.method === "GET" && url.pathname === "/api/merged-pr-analytics") {
      return handleMergedPrAnalytics(url, runtime);
    }
    if (req.method === "GET" && url.pathname === "/api/github-usage") {
      return handleGithubUsage(runtime);
    }
    if (req.method === "PUT" && url.pathname === "/api/github-usage/recording") {
      return handleRestRecording(req);
    }
    if (req.method === "PUT" && url.pathname === "/api/github-usage/greptile") {
      return handleGreptileBudget(req);
    }
    if (req.method === "GET" && url.pathname === "/api/actions/runs") {
      return handleRepoActions(url);
    }
    if (req.method === "GET" && url.pathname === "/api/release-status") {
      return handleReleaseStatus(req);
    }
    if (req.method === "GET" && url.pathname === "/api/actions/graph") {
      return handleRepoActionGraph(url);
    }
    if (req.method === "GET" && url.pathname === "/api/notifications/workflows") {
      return json({ workflows: listWorkflowNames() });
    }
    if (
      req.method === "GET" &&
      parts.length === 5 &&
      parts[0] === "api" &&
      parts[1] === "actions" &&
      parts[2] === "jobs" &&
      parts[4] === "log"
    ) {
      return handleRepoActionLog(parts[3]!, url);
    }
    if (req.method === "GET" && url.pathname === "/api/inbox") {
      return handleInbox(url);
    }
    if (req.method === "GET" && url.pathname === "/api/all-prs") {
      return handleAllPrs(url, runtime);
    }
    if (req.method === "GET" && (url.pathname === "/api/closed" || url.pathname === "/api/kitchen-history")) {
      return handleClosed(url, runtime);
    }
    // Not a replica-local path: a replica forwards UI usage so its source install reports it.
    if (req.method === "POST" && url.pathname === "/api/usage") {
      return handleUsage(req);
    }
    if (req.method === "GET" && url.pathname === "/api/auth/status") {
      const scopes = requestedAuthScopes(url.searchParams.get("scopes")?.split(","));
      if (!scopes) return json({ error: "invalid auth scopes" }, 400);
      const status = await runtime.githubAuthStatus(scopes);
      trackGithubAuth(status.state);
      return json(status);
    }
    if (req.method === "POST" && url.pathname === "/api/auth/setup") {
      const body = await req.json().catch(() => null) as { scopes?: unknown } | null;
      const scopes = requestedAuthScopes(body?.scopes);
      if (!scopes) return json({ error: "invalid auth scopes" }, 400);
      const status = await runtime.startGithubSetup(scopes);
      trackGithubAuth(status.state);
      return json(status);
    }
    if (req.method === "GET" && url.pathname === "/api/onboarding/repos") {
      if (url.searchParams.get("provider") === "gitlab") return json(await gitlab.viewerRepos());
      return handleOnboardingRepos();
    }
    if (req.method === "GET" && url.pathname === "/api/repo-users") {
      return handleRepoUsers(url);
    }
    if (req.method === "GET" && url.pathname === "/api/repo-labels") {
      return handleRepoLabels(url);
    }
    if (req.method === "POST" && url.pathname === "/api/archive") {
      return handleSetArchived(req);
    }
    if (req.method === "POST" && url.pathname === "/api/inbox/reorder") {
      return handleReorder(req);
    }
    if (req.method === "GET" && url.pathname === "/api/search-prs") {
      return handleSearchPrs(url);
    }
    if (req.method === "GET" && url.pathname === "/api/pr-index") {
      return handlePrIndex(url, runtime);
    }
    if (req.method === "GET" && url.pathname === "/api/pr-details") {
      return url.searchParams.get("rows") === "1" ? handlePrRows(url) : handlePrDetails(url);
    }
    if (req.method === "GET" && url.pathname === "/api/pr-states") {
      return handlePrStates(url);
    }
    if (req.method === "GET" && url.pathname === "/api/file") {
      return handleFile(url);
    }
    if (req.method === "POST" && url.pathname === "/api/pr-file-edit") {
      return handlePrFileEdit(req, runtime);
    }
    if (req.method === "POST" && url.pathname === "/api/pr-conflict-merge") {
      return handlePrConflictMergeCommit(req, runtime);
    }
    if (req.method === "POST" && url.pathname === "/api/pr-generated") {
      return handleMarkGenerated(req, runtime);
    }
    if (req.method === "POST" && url.pathname === "/api/commit-message") {
      return handleCommitMessage(req, runtime);
    }
    if (req.method === "GET" && url.pathname === "/api/file-history") {
      return handleFileHistory(req, url);
    }
    if (req.method === "GET" && url.pathname === "/api/file-history/diff") {
      return handleFileHistoryDiff(req, url);
    }
    if (req.method === "GET" && url.pathname === "/api/repo-search") {
      return handleRepoSearch(req, url);
    }
    if (req.method === "GET" && url.pathname === "/api/repo-definition") {
      return handleRepoDefinition(req, url);
    }
    if (req.method === "GET" && url.pathname === "/api/repo-files") {
      return handleRepoFiles(url);
    }
    if (req.method === "GET" && url.pathname === "/api/repo-quick-actions") {
      return handleRepoQuickActions(url);
    }
    if (req.method === "GET" && url.pathname === "/api/repo-file") {
      return handleRepoFile(url);
    }
    if (req.method === "GET" && url.pathname === "/api/repo-branches") {
      return handleRepoBranches(url);
    }
    if (req.method === "GET" && url.pathname === "/api/image") {
      return handleImage(url, req.headers.get("range"));
    }
    if (req.method === "GET" && url.pathname === "/api/relay/status") {
      return handleRelayStatus();
    }
    if (req.method === "GET" && url.pathname === "/api/relay/coverage") {
      return handleRelayCoverage(url);
    }
    if (url.pathname === "/api/github-app/quota" || url.pathname.startsWith("/api/github-app/quota/")) {
      if (isMockGithub) return url.pathname === "/api/github-app/quota" && req.method === "GET"
        ? json({ app: null }) : json({ error: "App registration is unavailable in fixture mode" }, 405);
      return handleGithubAppSetup(req);
    }
    if (req.method === "GET" && url.pathname === "/api/github-app/start") {
      return handleGithubAppStart(url, port);
    }
    if (req.method === "GET" && url.pathname === "/api/github-app/callback") {
      return handleGithubAppCallback(url);
    }
    if (req.method === "GET" && url.pathname === "/healthz") {
      return handleHealthz();
    }
    if (req.method === "GET" && url.pathname === "/api/system-issues") {
      return json({ issues: systemIssues() });
    }
    if (req.method === "POST" && url.pathname === "/api/system-issues/retry") {
      return handleRetrySystemIssue(req, runtime);
    }
    if (req.method === "POST" && url.pathname === "/api/shutdown") {
      return handleShutdown();
    }
    if (req.method === "GET" && url.pathname === "/api/version") {
      return json({ updateAvailable: isUpdateAvailable(), rev: runningRev() });
    }
    if (req.method === "POST" && url.pathname === "/api/version") {
      if (!updatesEnabled()) return json({ error: "updates are disabled for this installation" }, 403);
      try {
        await checkForUpdate();
        return json({ updateAvailable: isUpdateAvailable(), rev: runningRev() });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 502);
      }
    }
    if (req.method === "POST" && url.pathname === "/api/update") {
      return handleUpdate();
    }
    if (req.method === "POST" && url.pathname === "/api/refresh") {
      return handleRefresh(runtime);
    }
    if (req.method === "GET" && url.pathname === "/api/settings") {
      return json(withAgentPromptDefaults(readSettings()));
    }
    if (req.method === "PUT" && url.pathname === "/api/settings") {
      return handlePutSettings(req, runtime);
    }
    if (req.method === "POST" && url.pathname === "/api/mutations") {
      return handleEnqueueMutation(req);
    }
    if (req.method === "GET" && url.pathname === "/api/mutations") {
      return handleListMutations(url);
    }
    if (
      req.method === "POST" &&
      parts.length === 4 &&
      parts[0] === "api" &&
      parts[1] === "mutations" &&
      parts[3] === "retry"
    ) {
      return handleRetryMutation(parts[2]!);
    }
    if (req.method === "DELETE" && parts.length === 3 && parts[0] === "api" && parts[1] === "mutations") {
      return handleDiscardMutation(parts[2]!);
    }
    if (req.method === "POST" && url.pathname === "/api/switch-branch") {
      return handleSwitchBranch(req);
    }
    if (req.method === "POST" && url.pathname === "/api/tmux/focus") {
      return runtime.handleTmuxFocus(req);
    }
    if (req.method === "GET" && url.pathname === "/api/agents") {
      return json({ agents: listFixerAgents() });
    }
    if (req.method === "GET" && url.pathname === "/api/agents/conversations") {
      return json({ conversations: listAgentConversations() });
    }
    if (req.method === "POST" && url.pathname === "/api/agents/prompt") {
      const body = (await req.json()) as { repo: string; number: number; instruction: string };
      if (!validRepo(body.repo) || !Number.isInteger(body.number)) {
        return json({ error: "invalid repo/number" }, 400);
      }
      if (typeof body.instruction !== "string" || !body.instruction.trim()) {
        return json({ error: "instruction required" }, 400);
      }
      try {
        await launchPromptAgent(body.repo, body.number, body.instruction.trim());
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 409);
      }
      return json({ ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/agents/autofix") {
      const body = (await req.json()) as { repo: string; number: number };
      if (!validRepo(body.repo) || !Number.isInteger(body.number)) {
        return json({ error: "invalid repo/number" }, 400);
      }
      try {
        await launchAutofixAgent(body.repo, body.number);
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 409);
      }
      return json({ ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/agents/custom") {
      const body = (await req.json()) as { repo: string; number: number; agentId: string };
      if (!validRepo(body.repo) || !Number.isInteger(body.number) || typeof body.agentId !== "string") {
        return json({ error: "invalid repo/number/agentId" }, 400);
      }
      try {
        await launchCustomAgent(body.repo, body.number, body.agentId);
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 409);
      }
      return json({ ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/agents/kill") {
      const body = (await req.json()) as { repo: string; number: number };
      if (!validRepo(body.repo) || !Number.isInteger(body.number)) {
        return json({ error: "invalid repo/number" }, 400);
      }
      killFixerAgent(body.repo, body.number);
      setAutoMergeArmed(body.repo, body.number, false);
      invalidatePr(body.repo, body.number);
      invalidateInbox();
      return json({ ok: true });
    }
    if (req.method === "GET" && url.pathname === "/api/agents/log") {
      const repo = url.searchParams.get("repo") ?? "";
      const number = Number(url.searchParams.get("number"));
      const log = await agentLogTail(repo, number);
      if (log === null) return json({ error: "no agent" }, 404);
      return json({ log });
    }
    if (req.method === "GET" && url.pathname === "/api/agents/runs") {
      const repo = url.searchParams.get("repo") ?? "";
      const number = Number(url.searchParams.get("number"));
      return json({ runs: listAgentRunsForPr(repo, number) });
    }
    if (req.method === "GET" && url.pathname === "/api/agents/runs/detail") {
      const id = Number(url.searchParams.get("id"));
      const detail = await agentRunDetail(id);
      if (!detail) return json({ error: "no such run" }, 404);
      return json(detail);
    }
    if (url.pathname.startsWith("/api/agent/repo/") || url.pathname.startsWith("/api/actions/runs/")) {
      const target = repositoryRoute(url.pathname);
      if (!target) return json({ error: "invalid repository or run" }, 400);
      const { repo, resource } = target;
      if (req.method === "GET" && resource === "runs") return handleAgentRepoRuns(repo, url, runtime);
      if (req.method === "GET" && resource === "logs") return handleAgentRepoLogs(repo, url);
      if (req.method === "POST" && resource.startsWith("runs/")) {
        if (!trustedCli(req, url)) return json({ error: "trusted CLI request required" }, 403);
        return handleAgentRepoCacheRun(repo, resource.split("/")[1]!, runtime);
      }
      if (req.method === "POST" && Number.isSafeInteger(Number(resource))) return handleRerunFailedJobs(repo, Number(resource), runtime);
    }
    if (url.pathname.startsWith("/api/pr/") || url.pathname.startsWith("/api/agent/pr/")) {
      const target = reviewRoute(url.pathname);
      if (!target) return json({ error: "invalid PR reference" }, 400);
      const { repo: repoName, num, resource, agent } = target;
      if (agent && req.method === "POST" && !trustedCli(req, url)) {
        return json({ error: resource.startsWith("threads/") && req.headers.get("x-pr-cockpit-cli") === "1"
          ? "loopback CLI request required" : "trusted CLI request required" }, 403);
      }
      if (req.method === "POST") {
        if (resource === "review-handoff") return handleReviewHandoff(repoName, num, req, runtime, agent);
        if (resource === "merging") return handleMergingMark(repoName, num, req, agent);
        if (agent) {
          if (resource === "actions-lease") return handleActionsLease(repoName, num, runtime);
          if (resource === "mutations") return handleAgentMutation(repoName, num, req);
          if (resource.startsWith("runs/")) return handleAgentCacheRun(repoName, num, resource.split("/")[1]!, runtime);
          if (resource.startsWith("threads/")) return handleResolveReviewThread(repoName, num, resource.slice(8), runtime, req);
        } else {
          if (resource === "merge-approval") return handleMergeApproval(repoName, num, req);
          if (resource === "merge-method") return handleMergeMethod(repoName, num, req);
        }
      }
      if (req.method === "GET" && agent) {
        switch (resource) {
          case "": return handleAgentPr(repoName, num, url, runtime);
          case "diff": return handleAgentPrDiff(repoName, num, url);
          case "jobs": return handleAgentPrJobs(repoName, num, url);
          case "logs": return handleAgentPrLogs(repoName, num, url);
          case "file": return handleAgentPrFile(repoName, num, url);
          case "stack": return handlePrStack(repoName, num, url, true);
        }
      } else if (req.method === "GET") {
        switch (resource) {
          case "": return handlePrDetail(repoName, num, runtime, url.searchParams.get("fresh") === "1", url.searchParams.get("prefetch") === "1", url.searchParams.get("view") !== "0");
          case "media": return handlePrMedia(repoName, num);
          case "diff": return handlePrDiff(repoName, num, url);
          case "generated-files": return handlePrGeneratedFiles(repoName, num, url);
          case "commit-stats": return handlePrCommitStats(repoName, num, url, req.signal);
          case "pending-review": return handlePendingReview(repoName, num, req, runtime);
          case "actions": return handleActions(repoName, num, url, runtime);
          case "actions/commits": return handleActionCommits(repoName, num, url);
          case "actions/graph": return handleActionGraphs(repoName, num, url, runtime);
          case "conflicts": return handlePrConflicts(repoName, num);
          case "stack": return handlePrStack(repoName, num, url, false);
          case "conflict-merge": return handlePrConflictMerge(repoName, num, runtime);
          case "checkout": return handleCheckout(repoName, num, url);
        }
        if (resource.startsWith("actions/jobs/")) return handleActionLog(repoName, num, resource.split("/")[2]!, url, runtime);
      }
    }

    const staticFile = Bun.file(`static${url.pathname === "/" ? "/index.html" : url.pathname}`);
    if (await staticFile.exists()) {
      // Hashed assets are immutable; everything else (index.html) must revalidate so
      // Electron's heuristic disk cache never pins a stale bundle after an update.
      const cacheControl = /^\/assets\/.+-[\w-]{8,}\./.test(url.pathname)
        ? "public, max-age=31536000, immutable"
        : "no-cache";
      return new Response(staticFile, { headers: { "Cache-Control": cacheControl } });
    }

    return new Response("not found", { status: 404 });
  }
  // REST helpers take no source, so requests made for a PR screen or an agent are labeled here: an
  // agent's GET reads, its other requests act on the PR (mutations, thread resolution, leases).
  // Everything else names its own source deeper down or stays unattributed.
  const httpUsageSource = (method: string, pathname: string): GithubUsageSource | null => {
    if (pathname.startsWith("/api/agent/")) return method === "GET" ? "agent read" : "user action";
    if (pathname.startsWith("/api/pr/")) return "app detail";
    if (pathname === "/api/pr-file-edit") return "file edit";
    if (pathname === "/api/pr-conflict-merge") return "user action";
    return null;
  };
  return async function fetchHandler(req: Request): Promise<Response> {
    let status = 500;
    try {
      const source = httpUsageSource(req.method, new URL(req.url).pathname);
      const response = await (source === null ? route(req) : withGithubUsageSource(source, () => route(req)));
      status = response.status;
      return response;
    } catch (error) {
      if (error instanceof GitLabError) {
        status = error.status;
        return json({ error: error.message }, status);
      }
      if (!(error instanceof GithubRequestError)) throw error;
      console.error("GitHub request failed:", error);
      const response = githubErrorResponse(error, undefined, {
        hotPrs: httpUsageSource(req.method, new URL(req.url).pathname) === "agent read",
      });
      status = response.status;
      return response;
    } finally {
      trackCliRequest(req, status);
    }
  };
}
