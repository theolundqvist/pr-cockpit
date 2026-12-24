import type { PrDetail, PrDetailScope, PrLiveState } from "./review.ts";
import { fetchPrDetail, fetchPrDetailPart, fetchPrStates, lookupPr, searchRecentPrs } from "./providers.ts";
import {
  backgroundGithubQuota,
  backgroundQuotaAvailable,
  isBackgroundSource,
  repositoryReadQuota,
  GithubRequestError,
  searchClosedPrs,
  searchOpenPrs,
  storedCheckCounts,
} from "./github.ts";
import { withGithubUsageSource, type GithubUsageSource } from "./githubUsage.ts";
import {
  deleteWebhookRegistrationsForPr,
  evictReposNotIn,
  evictStalePrs,
  getPr,
  listPrs,
  listWebhookRegistrations,
  setAutoMergeArmed,
  setSafeMergeApproval,
  dropStaleReviewHandoff,
  setMergingMark,
  upsertPr,
  upsertPrIndex,
  type PrRow,
  type WebhookRegistrationRow,
} from "./db.ts";
import { reconcileForwarders } from "./forwarders.ts";
import { refreshCachedPrDetail } from "./cachedPrDetail.ts";
import { prKeyOf } from "./prKey.ts";
import { inboxRowChanged } from "./inboxRowChange.ts";
import { prefetchDetailImages } from "./imageproxy.ts";
import { fetchMirror, pruneMirrors } from "./mirror.ts";
import { needsMeRank } from "./rank.ts";
import { refreshRepoUsers } from "./repoUsers.ts";
import { createPrRefreshScheduler } from "./refreshScheduler.ts";
import { createMergeabilityRetry, MERGEABILITY_RETRY_DELAYS_MS } from "./mergeabilityRetry.ts";
import { reviewedCommitIn } from "./reviewScore.ts";
import { pollIntervalMs, readSettings, restFallbackEnabled, settingsRepos } from "./settings.ts";
import { discoveredRepos, refreshWorktreeScan } from "./worktreeScan.ts";
import { onPrActivity } from "./activity.ts";
import { invalidateInbox, invalidatePr, publishPollCompleted } from "./rendererInvalidation.ts";
import { cacheGithubActionsForCommit, refreshRecentActions } from "./runLogs.ts";
import { observePrNotifications } from "./notifications.ts";
import { captureError } from "./sentry.ts";
import { reportStorageFailure, repositoryAvailable } from "./systemIssues.ts";
import { watchForWake } from "./wake.ts";
import { forEachWithConcurrency } from "./concurrency.ts";
import { noteReposCompared, webhookCoverageSince } from "./webhookCoverage.ts";
import { isGitLab } from "../shared/repository.ts";
import * as gitlab from "./gitlabReviews.ts";
import { GitLabError } from "./gitlabClient.ts";
import { reportRepositoryUnavailable } from "./systemIssues.ts";
import type { KnownSearchHit, SearchHit } from "./review.ts";

const INDEX_SWEEP_MS = 1_800_000;
const POLL_REFRESH_CONCURRENCY = 3;
// GitHub's search index trails writes by minutes, so bounded sweeps overlap the previous one.
const CLOSED_SWEEP_OVERLAP_MS = 15 * 60_000;

export let lastPollAt: string | null = null;

export function setLastPollAt(value: string | null): void {
  lastPollAt = value;
}

let quotaPauseResetAt: string | null = null;
let openInboxKeys = new Set<string>();

export { backgroundQuotaAvailable };


// Gates background work that spends REST whichever pool its reads use: Actions listings and catalogs.
export async function backgroundRestAllowed(repo?: string, requireInstallation = false): Promise<boolean> {
  if (repo && isGitLab(repo)) return true;
  try {
    const quota = repo === undefined ? (await backgroundGithubQuota()).rest : await repositoryReadQuota(repo, "core", requireInstallation);
    return quota !== undefined && (quota === null || backgroundQuotaAvailable(quota));
  } catch (error) {
    if (error instanceof GithubRequestError && error.kind === "quota") return false;
    throw error;
  }
}

export async function backgroundPollAllowed(repo?: string): Promise<boolean> {
  if (repo && isGitLab(repo)) return true;
  try {
    if (repo !== undefined) {
      const graphql = await repositoryReadQuota(repo, "graphql");
      if (graphql === null || (graphql !== undefined && backgroundQuotaAvailable(graphql))) return true;
      return restFallbackEnabled() && await backgroundRestAllowed(repo);
    }
    const quota = await backgroundGithubQuota();
    if (backgroundQuotaAvailable(quota.graphql) || (restFallbackEnabled() && backgroundQuotaAvailable(quota.rest))) {
      quotaPauseResetAt = null;
      return true;
    }
    if (quotaPauseResetAt !== quota.graphql.resetAt) {
      quotaPauseResetAt = quota.graphql.resetAt;
      console.warn(`background GitHub refreshes paused with ${quota.graphql.remaining} GraphQL points left; resets ${quota.graphql.resetAt}`);
    }
    return false;
  } catch (error) {
    if (error instanceof GithubRequestError && error.kind === "quota") return false;
    throw error;
  }
}

export async function trackedRepos(): Promise<string[]> {
  const repos = new Set(settingsRepos());
  for (const r of await discoveredRepos()) repos.add(r);
  return [...repos];
}

function checkRollupStatus(detail: PrDetail): string {
  return detail.lastCommit.nodes[0]?.commit.statusCheckRollup?.state ?? "NONE";
}

// outdated counts as handled - the code the thread commented on is gone
function countUnresolved(detail: PrDetail): number {
  return detail.reviewThreads.nodes.filter((t) => !t.isResolved && !t.isOutdated).length;
}

const GREPTILE_LOGIN = "greptile-apps";
const GREPTILE_CONFIDENCE_RE = /Confidence Score:\s*(\d)\/5/i;
export const GREPTILE_MENTION_RE = /@greptile/i;

type GreptileComments = { comments: { nodes: Array<{ author: { login: string } | null; body: string }> } };
type GreptileThreads = { reviewThreads: { nodes: Array<{ isResolved: boolean; isOutdated: boolean; comments: { nodes: Array<{ author: { login: string } | null }> } }> } };
type AuthoredBody = { author: { login: string } | null; body: string };
type GreptileActivity = GreptileComments & {
  reviews: { nodes: AuthoredBody[] };
  reviewThreads: { nodes: Array<{ comments: { nodes: AuthoredBody[] } }> };
};

export function lastGreptileComment(detail: GreptileComments): string | null {
  const scored = detail.comments.nodes.filter((c) => c.author?.login === GREPTILE_LOGIN && GREPTILE_CONFIDENCE_RE.test(c.body));
  return scored[scored.length - 1]?.body ?? null;
}

export function greptileConfidence(detail: GreptileComments): number | null {
  const body = lastGreptileComment(detail);
  const match = body?.match(GREPTILE_CONFIDENCE_RE);
  return match ? Number(match[1]) : null;
}

export function greptileRequested(detail: GreptileActivity): boolean {
  const asksGreptile = (node: AuthoredBody) => node.author?.login !== GREPTILE_LOGIN && GREPTILE_MENTION_RE.test(node.body);
  return lastGreptileComment(detail) !== null
    || detail.comments.nodes.some(asksGreptile)
    || detail.reviews.nodes.some((review) => review.author?.login === GREPTILE_LOGIN || asksGreptile(review))
    || detail.reviewThreads.nodes.some((thread) => thread.comments.nodes.some(asksGreptile));
}

// greptile embeds the commit its summary was written against as a link in the same comment
export function greptileReviewedSha(detail: GreptileComments): string | null {
  const body = lastGreptileComment(detail);
  return body === null ? null : reviewedCommitIn(body);
}

export function greptileUnresolvedCount(detail: GreptileThreads): number {
  return detail.reviewThreads.nodes.filter((t) => !t.isResolved && !t.isOutdated && t.comments.nodes[0]?.author?.login === GREPTILE_LOGIN).length;
}

export function prRowFromDetail(repo: string, number: number, detail: PrDetail, fetchedAt: string): PrRow {
  const ciStatus = checkRollupStatus(detail);
  const unresolvedCount = countUnresolved(detail);
  const rank = needsMeRank({
    ciStatus,
    reviewDecision: detail.reviewDecision,
    unresolvedCount,
    mergeable: detail.mergeable,
    isDraft: detail.isDraft,
  });

  return {
    repo,
    number,
    state: detail.isDraft ? "draft" : detail.state,
    is_draft: detail.isDraft ? 1 : 0,
    title: detail.title,
    author: detail.author?.login ?? "unknown",
    base_ref: detail.baseRefName,
    head_ref: detail.headRefName,
    head_sha: detail.headRefOid,
    updated_at: detail.updatedAt,
    additions: detail.additions,
    deletions: detail.deletions,
    changed_files: detail.changedFiles,
    commit_count: detail.commitCount.totalCount,
    mergeable: detail.mergeable,
    merge_state_status: detail.mergeStateStatus,
    // insert-only column (see db.ts's upsertStmt) - only matters the first time a PR is seen, never armed yet
    auto_merge_enabled: 0,
    viewer_is_author: detail.viewerIsAuthor ? 1 : 0,
    viewer_review_requested: detail.viewerReviewRequested ? 1 : 0,
    viewer_review_state: detail.viewerReviewState,
    ci_status: ciStatus,
    review_decision: detail.reviewDecision,
    unresolved_count: unresolvedCount,
    needs_me_rank: rank,
    greptile_confidence: greptileConfidence(detail),
    greptile_reviewed_sha: greptileReviewedSha(detail),
    greptile_unresolved_count: greptileUnresolvedCount(detail),
    detail_json: JSON.stringify(detail),
    fetched_at: fetchedAt,
  };
}

async function refreshPrNow(
  repo: string,
  number: number,
  source: GithubUsageSource = "app detail",
  scope: PrDetailScope = "all",
): Promise<{ followUp: Promise<void> } | void> {
  const previous = getPr(repo, number);
  const snapshotCutoffAt = new Date().toISOString();
  const current = previous ? JSON.parse(previous.detail_json) as PrDetail : null;
  const detail = scope === "all" || current === null
    ? await fetchPrDetail(repo, number, source, current)
    : await fetchPrDetailPart(repo, number, current, scope, source);
  if (!previous || previous.head_sha !== detail.headRefOid) {
    if (!isGitLab(repo)) fetchMirror(repo).catch((err) => console.error(`mirror fetch failed for ${repo}:`, err));
    onPrActivity(repo, number, previous !== null);
  }
  const next = prRowFromDetail(repo, number, detail, snapshotCutoffAt);
  upsertPr(next);
  retryTrackedMergeability(repo, number, detail, source);
  observePrNotifications(previous, next);

  upsertPrIndex([{
    repo,
    number,
    title: detail.title,
    state: detail.state,
    isDraft: detail.isDraft,
    author: detail.author?.login ?? "unknown",
    mergedAt: detail.mergedAt,
    closedAt: detail.closedAt,
    involvesMe: openInboxKeys.has(prKeyOf(repo, number)),
    createdAt: detail.createdAt ?? null,
    updatedAt: detail.updatedAt,
  }]);

  prefetchDetailImages(detail);

  // keyed on the freshly observed state, not the pre-await `previous` snapshot - closed prs can't be re-armed,
  // and a reopened PR needs fresh merge consent
  if (detail.state === "MERGED" || detail.state === "CLOSED") {
    setAutoMergeArmed(repo, number, false);
    setSafeMergeApproval(repo, number, false);
    setMergingMark(repo, number, false);
  }
  dropStaleReviewHandoff(repo, number, detail.state, detail.headRefOid);
  // A refresh that found nothing new reloads no renderer, and a checks-only change reloads the PR page, not the inbox.
  const inboxChanged = !previous || inboxRowChanged(previous, next);
  if (inboxChanged || previous.detail_json !== next.detail_json) invalidatePr(repo, number);
  if (inboxChanged) invalidateInbox();

  if (scope !== "review" && (!isBackgroundSource(source) || await backgroundRestAllowed(repo))) {
    // Cache the native run catalog alongside check contexts, including queued runs
    // without jobs and run IDs that selected-run cache reads will advertise. It takes a
    // REST round trip or more, so the checks and status above are published first and the
    // renderer is told again once the catalog lands; the refresh settles only after both,
    // but the next refresh of this PR starts without waiting for it.
    const followUp = cacheGithubActionsForCommit(repo, number, detail.checksHeadOid ?? detail.headRefOid, undefined, true, detail.lastCommit)
      .catch((error) => console.error(`Actions coverage refresh failed for ${repo}#${number}:`, error))
      .then(() => invalidatePr(repo, number));
    return { followUp };
  }
}

export const refreshPr = createPrRefreshScheduler(refreshPrNow);
const retryTrackedMergeability = createMergeabilityRetry((repo, number, source) => refreshPr(repo, number, source, "checks", "detail"));

export interface PollDeps {
  backgroundPollAllowed: typeof backgroundPollAllowed;
  refreshWorktreeScan: typeof refreshWorktreeScan;
  trackedRepos: typeof trackedRepos;
  listWebhookRegistrations: typeof listWebhookRegistrations;
  refreshRecentActions?: typeof refreshRecentActions;
  actionsListingIntervalMs?: () => number;
  backgroundRestAllowed?: typeof backgroundRestAllowed;
  webhookCoveredSince?: typeof webhookCoverageSince;
  searchOpenPrs: typeof searchOpenPrs;
  gitlabSearch?: typeof gitlab.searchOpenPrs;
  gitlabClosed?: typeof gitlab.searchClosedPrs;
  searchRecentPrs: typeof searchRecentPrs;
  searchClosedPrs: typeof searchClosedPrs;
  getPr: typeof getPr;
  refreshPr: typeof refreshPr;
  lookupPr: (repo: string, number: number) => Promise<{ state: string } | null>;
  fetchPrStates?: typeof fetchPrStates;
  mergeStateRetryMs?: readonly number[];
  deleteWebhookRegistrationsForPr: typeof deleteWebhookRegistrationsForPr;
  reconcileForwarders: typeof reconcileForwarders;
  evictStalePrs: typeof evictStalePrs;
  refreshCachedPrDetail: typeof refreshCachedPrDetail;
  evictReposNotIn: typeof evictReposNotIn;
  pruneMirrors: typeof pruneMirrors;
  upsertPrIndex: typeof upsertPrIndex;
  invalidateInbox: typeof invalidateInbox;
  publishPollCompleted: typeof publishPollCompleted;
}

// GitHub batches personal searches across repositories; GitLab pages one project at a time.
// Only a complete response for a scope can retire its rows or handoffs.
async function searchInbox(deps: PollDeps, repos: string[], githubAllowed: boolean, known: KnownSearchHit) {
  const github = repos.filter((repo) => !isGitLab(repo));
  const groups = repos.filter(isGitLab).map((repo) => [repo]);
  if (github.length && githubAllowed) groups.unshift(github);
  const hits: SearchHit[] = [];
  const covered = new Set<string>();
  const errors: unknown[] = [];
  await forEachWithConcurrency(groups, POLL_REFRESH_CONCURRENCY, async (group) => {
    const repo = group[0]!;
    try {
      const result = await (isGitLab(repo) ? (deps.gitlabSearch ?? gitlab.searchOpenPrs)(repo) : deps.searchOpenPrs(group, known));
      for (const key of group) covered.add(key);
      hits.push(...result);
    } catch (error) {
      if (error instanceof GitLabError && [401, 403, 404].includes(error.status)) reportRepositoryUnavailable(repo);
      errors.push(error);
    }
  });
  if (errors.length && !covered.size) throw errors[0];
  for (const error of errors) reportPollFailure(error, "partial inbox refresh");
  return { hits, covered };
}

type PrTarget = { repo: string; number: number };
type PrChange = PrTarget & { scope: PrDetailScope; counts?: string };

function mergeStateUnknown(live: PrLiveState): boolean {
  return live.state === "OPEN" && !live.isDraft && (live.mergeable === "UNKNOWN" || live.mergeStateStatus === "UNKNOWN");
}

export function createPollOnce(deps: PollDeps): () => Promise<{ checked: number; refreshed: number }> {
  let inFlightPoll: Promise<{ checked: number; refreshed: number }> | null = null;
  let trailingPoll: Promise<{ checked: number; refreshed: number }> | null = null;
  let lastIndexSweepAt: number | null = null;
  // Start of the last closed-PR sweep that covered every repo; the next one only asks for
  // PRs updated since then, and the first sweep after start takes the most recent page.
  let closedSweptAt: number | null = null;
  let actionsListing: Promise<void> | null = null;
  let actionsListedAt = Number.NEGATIVE_INFINITY;
  // When a search last found each PR matching its cached head, update time, and CI; such a PR is
  // not refreshed, so its fetched_at alone would never let a REST search vouch for it again.
  const confirmedAt = new Map<string, number>();
  const lastGitLabSweep = new Map<string, number>();
  // GitHub can count checks differently from the contexts it lists. The same counts ask for no second
  // refresh while the snapshot their first one stored is current; any other difference keeps asking.
  const refreshedFor = new Map<string, { counts: string; fetchedAt: string | undefined }>();
  const checkCounts = new Map<string, { fetchedAt: string; counts: string }>();
  let mergeStateRetry: { attempt: number; targets: Map<string, PrTarget> } | null = null;
  let indexSweep: Promise<void> | null = null;
  let mirrorPrune: Promise<void> | null = null;

  function storedCounts(key: string, cached: PrRow): string {
    const known = checkCounts.get(key);
    if (known?.fetchedAt === cached.fetched_at) return known.counts;
    const counts = storedCheckCounts(JSON.parse(cached.detail_json) as PrDetail);
    checkCounts.set(key, { fetchedAt: cached.fetched_at, counts });
    return counts;
  }

  // The smallest part of the stored PR to reread for it to match GitHub; null when it already does.
  function changedScope(target: PrTarget, live: PrLiveState, comparedAtMs: number): PrDetailScope | null {
    const cached = deps.getPr(target.repo, target.number);
    if (!cached) return "all";
    // Stored after GitHub was asked: the next comparison judges it.
    if (Date.parse(cached.fetched_at) >= comparedAtMs) return null;
    const key = prKeyOf(target.repo, target.number);
    if (live.state !== (cached.state === "draft" ? "OPEN" : cached.state) || live.headRefOid !== cached.head_sha || live.updatedAt !== cached.updated_at
      || live.isDraft !== (cached.is_draft === 1)) return "all";
    const refreshed = refreshedFor.get(key);
    const countsSettled = refreshed?.counts === live.checkCounts && refreshed.fetchedAt === cached.fetched_at;
    const checks = live.ciState !== cached.ci_status
      || (!mergeStateUnknown(live) && (live.mergeable !== cached.mergeable || live.mergeStateStatus !== cached.merge_state_status))
      || (!countsSettled && live.checkCounts !== storedCounts(key, cached));
    const review = live.reviewDecision !== cached.review_decision
      || (live.unresolvedCount !== null && live.unresolvedCount !== cached.unresolved_count);
    return checks && review ? "all" : checks ? "checks" : review ? "review" : null;
  }

  function compare(targets: PrTarget[], live: Map<string, PrLiveState>, comparedAtMs: number): PrChange[] {
    const unknown = new Map<string, PrTarget>();
    const changes = targets.flatMap((target): PrChange[] => {
      const key = prKeyOf(target.repo, target.number);
      const state = live.get(key);
      if (!state) return [];
      if (mergeStateUnknown(state)) unknown.set(key, target);
      const scope = changedScope(target, state, comparedAtMs);
      return scope === null ? [] : [{ ...target, scope, counts: state.checkCounts }];
    });
    retryMergeStates(unknown);
    return changes;
  }

  // A base push resets every PR on it to UNKNOWN until GitHub, once asked, recomputes the state.
  function retryMergeStates(unknown: Map<string, PrTarget>): void {
    if (unknown.size === 0) return;
    if (mergeStateRetry) {
      for (const [key, target] of unknown) mergeStateRetry.targets.set(key, target);
      return;
    }
    mergeStateRetry = { attempt: 0, targets: unknown };
    scheduleMergeStateRetry();
  }

  function scheduleMergeStateRetry(): void {
    const delays = deps.mergeStateRetryMs ?? MERGEABILITY_RETRY_DELAYS_MS;
    const retry = mergeStateRetry!;
    if (retry.attempt >= delays.length || retry.targets.size === 0) {
      mergeStateRetry = null;
      return;
    }
    setTimeout(() => {
      const targets = [...retry.targets.values()].filter((target) => deps.getPr(target.repo, target.number) !== null);
      retry.targets = new Map();
      retry.attempt++;
      void withGithubUsageSource("background poll", async () => {
        const comparedAtMs = Date.now();
        await refreshChanges(compare(targets, await liveStates(targets), comparedAtMs));
      }).catch((error) => reportPollFailure(error, "merge state refresh")).finally(scheduleMergeStateRetry);
    }, delays[retry.attempt]).unref?.();
  }

  async function liveStates(targets: PrTarget[], failed = new Set<string>()): Promise<Map<string, PrLiveState>> {
    const live = new Map<string, PrLiveState>();
    const byRepo = Map.groupBy(targets, (target) => target.repo);
    await Promise.all([...byRepo].map(async ([repo, prs]) => {
      try {
        const threads = (deps.webhookCoveredSince ?? webhookCoverageSince)(repo) === null;
        const states = await deps.fetchPrStates?.(repo, prs.map((pr) => pr.number), threads);
        for (const [number, state] of states ?? []) live.set(prKeyOf(repo, number), state);
      } catch (error) {
        failed.add(repo);
        reportPollFailure(error, `PR state comparison for ${repo}`);
      }
    }));
    return live;
  }

  async function refreshChanges(changes: PrChange[]): Promise<number> {
    let refreshed = 0;
    await forEachWithConcurrency(changes, POLL_REFRESH_CONCURRENCY, async ({ repo, number, scope, counts }) => {
      await deps.refreshPr(repo, number, "background poll", scope, "detail");
      if (counts !== undefined) refreshedFor.set(prKeyOf(repo, number), { counts, fetchedAt: deps.getPr(repo, number)?.fetched_at });
      refreshed++;
    });
    return refreshed;
  }

  async function pollOnceInner(): Promise<{ checked: number; refreshed: number }> {
    await deps.refreshWorktreeScan();
    const configuredRepos = await deps.trackedRepos();
    const repos = configuredRepos.filter(repositoryAvailable);
    const registrations = deps.listWebhookRegistrations();
    const searchableRegistrations = registrations.filter((registration) => repositoryAvailable(registration.repo));
    const keepRepos = [...new Set([...configuredRepos, ...registrations.map((registration) => registration.repo)])];
    deps.evictReposNotIn(keepRepos);
    // Sizing the mirrors walks every file in them (~0.1-0.25s on a 1GB cache), which held
    // each poll's search; pruning only frees disk, so it runs beside the poll, one at a time.
    mirrorPrune ??= deps.pruneMirrors(keepRepos)
      .catch((error) => console.error("mirror prune failed:", error))
      .finally(() => {
        mirrorPrune = null;
      });
    const tracked = new Set(repos);
    const registered = new Set(searchableRegistrations.map((registration) => prKeyOf(registration.repo, registration.number)));
    const searchRepos = [...new Set([...repos, ...searchableRegistrations.map((registration) => registration.repo)])];
    if (searchRepos.length === 0) {
      lastPollAt = new Date().toISOString();
      deps.publishPollCompleted(lastPollAt);
      return { checked: 0, refreshed: 0 };
    }
    const searchAllowed = searchRepos.some((repo) => !isGitLab(repo)) && await deps.backgroundPollAllowed().catch((error) => {
      if (!searchRepos.some(isGitLab)) throw error;
      reportPollFailure(error, "GitHub quota");
      return false;
    });
    // The repo-wide recent-runs listing (two ~2.5s pages per repo) feeds only the Actions page,
    // so the poll neither waits for it nor stacks a second one behind a listing still running.
    // Awaiting it held every poll, and the merges and refreshes awaiting a poll, ~4s past its
    // last inbox change. Relay events ask for a poll every 30 seconds in a busy repository, and
    // each listing costs a few REST requests that ETags rarely save there, so it keeps to the
    // poll interval; webhooks deliver the runs in between.
    const refreshActions = deps.refreshRecentActions;
    const listingInterval = (deps.actionsListingIntervalMs ?? pollIntervalMs)();
    if (refreshActions && !actionsListing && Date.now() - actionsListedAt >= listingInterval) {
      actionsListedAt = Date.now();
      actionsListing = Promise.allSettled(repos.map(async (repo) => {
        if (await (deps.backgroundRestAllowed ?? backgroundRestAllowed)(repo, !searchAllowed)) await refreshActions(repo);
      })).then((results) => {
        results.forEach((result, index) => {
          if (result.status === "rejected") {
            console.warn(`Actions refresh failed for ${repos[index]}:`, result.reason);
          }
        });
      }).finally(() => {
        actionsListing = null;
      });
    }
    // Personal search may be paused while installation-backed Actions reads remain available.
    if (!searchAllowed && !searchRepos.some(isGitLab)) return { checked: 0, refreshed: 0 };

    const searchedAt = Date.now();
    const { hits, covered } = await searchInbox(deps, searchRepos, searchAllowed, (repo, number, updatedAt) => {
      const cached = deps.getPr(repo, number);
      if (!cached || cached.updated_at !== updatedAt) return null;
      // CI moves without touching updatedAt; only webhooks covering the time since this state was last known reveal it.
      const coveredSince = (deps.webhookCoveredSince ?? webhookCoverageSince)(repo);
      const knownAt = Math.max(Date.parse(cached.fetched_at), confirmedAt.get(prKeyOf(repo, number)) ?? Number.NEGATIVE_INFINITY);
      if (coveredSince === null || coveredSince > knownAt) return null;
      return { headRefOid: cached.head_sha, ciState: cached.ci_status };
    });
    const nextOpenInboxKeys = new Set(hits.map((hit) => prKeyOf(hit.repo, hit.number)));
    for (const key of openInboxKeys) {
      const repo = key.slice(0, key.lastIndexOf("#"));
      if (!covered.has(repo) && keepRepos.includes(repo)) nextOpenInboxKeys.add(key);
    }
    const openInboxChanged = nextOpenInboxKeys.size !== openInboxKeys.size
      || [...nextOpenInboxKeys].some((key) => !openInboxKeys.has(key));
    openInboxKeys = nextOpenInboxKeys;
    const cookingEnabled = readSettings().cooking_section_enabled;
    const openHits = hits.filter((hit) => tracked.has(hit.repo) || registered.has(prKeyOf(hit.repo, hit.number)));
    const outsideSearch = searchableRegistrations.filter((registration) =>
      covered.has(registration.repo) && !nextOpenInboxKeys.has(prKeyOf(registration.repo, registration.number)));
    const comparedAtMs = Date.now();
    const targets = [...openHits, ...outsideSearch].filter((pr) => !isGitLab(pr.repo));
    const uncompared = new Set<string>();
    const live = await liveStates(targets, uncompared);
    const liveChanges = new Map(compare(targets, live, comparedAtMs).map((change) => [prKeyOf(change.repo, change.number), change]));
    const changedHits = openHits.filter((hit) => {
      const cached = deps.getPr(hit.repo, hit.number);
      // Backfill existing orders once when the opt-in starts consuming label timestamps.
      if (cookingEnabled && cached) {
        const detail = JSON.parse(cached.detail_json) as PrDetail;
        if (detail.kitchenEnteredAt === undefined && detail.labels?.nodes.some((label) => label.name.trim().toLowerCase() === "order")) return true;
      }
      // fetched_at deliberately stays put: thread resolution moves none of these fields, so only detail staleness repairs it.
      const key = prKeyOf(hit.repo, hit.number);
      const unchanged = live.has(key) ? !liveChanges.has(key) : !!cached && cached.head_sha === hit.headRefOid && cached.updated_at === hit.updatedAt
        && (isGitLab(hit.repo) ? cached.ci_status !== "PENDING" && searchedAt - Date.parse(cached.fetched_at) < 300_000 : cached.ci_status === hit.ciState);
      if (unchanged) confirmedAt.set(prKeyOf(hit.repo, hit.number), searchedAt);
      return !unchanged;
    });
    for (const key of confirmedAt.keys()) if (!nextOpenInboxKeys.has(key)) confirmedAt.delete(key);
    const targetKeys = new Set(targets.map((pr) => prKeyOf(pr.repo, pr.number)));
    for (const known of [refreshedFor, checkCounts]) for (const key of known.keys()) if (!targetKeys.has(key)) known.delete(key);
    // Each refresh is a GraphQL detail plus its Actions catalog (1-3s); after a burst of activity,
    // refreshing one PR at a time held the last one's update for the sum. Quota spend is unchanged.
    // A slot frees once the PR's detail is published: its catalog, which publishes the PR again
    // when it lands, finishes beside the next refreshes and does not hold the poll.
    const refreshed = await refreshChanges(changedHits.map((hit): PrChange => {
      const change = liveChanges.get(prKeyOf(hit.repo, hit.number));
      if (change) return change;
      const cached = deps.getPr(hit.repo, hit.number);
      const onlyCiMoved = !isGitLab(hit.repo) && cached?.head_sha === hit.headRefOid
        && cached.updated_at === hit.updatedAt && cached.ci_status !== hit.ciState;
      return { repo: hit.repo, number: hit.number, scope: onlyCiMoved ? "checks" : "all" };
    }));

    const registrationMembershipChanged = await reconcileRegistrations(outsideSearch, live, liveChanges);
    for (const repo of covered) if (!uncompared.has(repo)) noteReposCompared(repo, searchedAt);

    // Registrations still open after reconciling keep their rows, including in repositories nobody tracks.
    const openRegistrations = deps.listWebhookRegistrations();
    for (const repo of covered) {
      const keepNumbers = [...hits, ...openRegistrations].filter((entry) => entry.repo === repo).map((entry) => entry.number);
      // A PR leaves the open search when it merges or closes; a merge event that was lost, or read
      // GitHub before the merge showed, would otherwise leave its stored snapshot open until reloaded.
      for (const number of deps.evictStalePrs(repo, keepNumbers)) {
        void deps.refreshCachedPrDetail(repo, number, "background poll")
          .catch((error) => console.error(`refresh of ${repo}#${number} after it left the inbox failed:`, error));
      }
    }

    // The index sweep (~1-2.5s of searches every 30 minutes) feeds only All PRs and titles,
    // so the poll does not wait for it; upsertPrIndex keeps its older results from winning.
    if (!indexSweep) {
      indexSweep = sweepPrIndexIfDue(repos.filter((repo) => covered.has(repo)))
        .catch((error) => console.error("pr-index sweep failed:", error))
        .finally(() => {
          indexSweep = null;
        });
    }
    lastPollAt = new Date().toISOString();
    deps.publishPollCompleted(lastPollAt);
    if (openInboxChanged || registrationMembershipChanged) deps.invalidateInbox();
    return { checked: hits.length, refreshed };
  }

  // searchOpenPrs scopes to involves:@me, so an open registered PR can be absent from hits;
  // confirm before dropping, and refresh it here since nothing else will. Without a comparison (GraphQL
  // unavailable, or GitLab) nothing says whether it changed, so it is reread whole.
  async function reconcileRegistrations(
    registrations: WebhookRegistrationRow[], live: Map<string, PrLiveState>, changes: Map<string, PrChange>,
  ): Promise<boolean> {
    let dropped = false;
    for (const reg of registrations) {
      const key = prKeyOf(reg.repo, reg.number);
      try {
        const known = live.get(key);
        const status = known ?? await deps.lookupPr(reg.repo, reg.number);
        if (status?.state === "OPEN") {
          const change = known ? changes.get(key) : { repo: reg.repo, number: reg.number, scope: "all" as const };
          if (change) await refreshChanges([change]);
          continue;
        }
        deps.deleteWebhookRegistrationsForPr(reg.repo, reg.number);
        console.log(`registration dropped (${status?.state ?? "not found"}): ${reg.repo}#${reg.number}`);
        dropped = true;
      } catch (e) {
        console.error(`registration check failed for ${reg.repo}#${reg.number}:`, e);
      }
    }
    if (dropped) deps.reconcileForwarders();
    return dropped;
  }

  async function sweepPrIndexIfDue(repos: string[]): Promise<void> {
    if (lastIndexSweepAt !== null && Date.now() - lastIndexSweepAt < INDEX_SWEEP_MS) return;
    const sweepStartedAt = Date.now();
    lastIndexSweepAt = sweepStartedAt;
    const closedSince = closedSweptAt === null ? null : new Date(closedSweptAt - CLOSED_SWEEP_OVERLAP_MS).toISOString();
    const github = repos.filter((repo) => !isGitLab(repo));
    const sweeps = await Promise.allSettled([
      ...repos.map((repo) => deps.searchRecentPrs(repo)),
      ...repos.filter(isGitLab).map(async (repo) => {
        const last = lastGitLabSweep.get(repo);
        const since = last ? new Date(last - CLOSED_SWEEP_OVERLAP_MS).toISOString() : null;
        const items = await (deps.gitlabClosed ?? gitlab.searchClosedPrs)(repo, since);
        lastGitLabSweep.set(repo, sweepStartedAt);
        return items;
      }),
      ...(github.length ? [deps.searchClosedPrs(github, closedSince).then(({ items, failures }) => {
        for (const failure of failures) console.error(`closed PR search failed for ${failure.repo}:`, failure.error);
        if (!failures.length) closedSweptAt = sweepStartedAt;
        return items;
      })] : []),
    ]);
    let changed = false;
    for (const sweep of sweeps) {
      if (sweep.status === "fulfilled") {
        if (sweep.value.length > 0) {
          deps.upsertPrIndex(sweep.value);
          changed = true;
        }
      } else {
        console.error("pr-index sweep failed:", sweep.reason);
      }
    }
    if (changed) deps.invalidateInbox();
  }

  function poll(): Promise<{ checked: number; refreshed: number }> {
    if (inFlightPoll) {
      // The running poll may already be past its search, so a caller asking now needs the next one;
      // every caller that arrives meanwhile shares that single trailing poll.
      trailingPoll ??= inFlightPoll.catch(() => {}).then(() => {
        trailingPoll = null;
        return poll();
      });
      return trailingPoll;
    }
    // Whoever asked for it, a poll is Cockpit's own schedule.
    inFlightPoll = withGithubUsageSource("background poll", pollOnceInner).finally(() => {
      inFlightPoll = null;
    });
    return inFlightPoll;
  }
  return poll;
}

export const pollOnce = createPollOnce({
  backgroundPollAllowed,
  refreshWorktreeScan,
  trackedRepos,
  listWebhookRegistrations,
  refreshRecentActions,
  searchOpenPrs,
  searchRecentPrs,
  searchClosedPrs,
  getPr,
  refreshPr,
  lookupPr,
  fetchPrStates,
  deleteWebhookRegistrationsForPr,
  reconcileForwarders,
  evictStalePrs,
  refreshCachedPrDetail,
  evictReposNotIn,
  pruneMirrors,
  upsertPrIndex,
  invalidateInbox,
  publishPollCompleted,
});
function reportPollFailure(error: unknown, operation: string): void {
  if (reportStorageFailure(error) || error instanceof GithubRequestError || error instanceof GitLabError) {
    console.warn(`${operation} failed:`, error);
    return;
  }
  console.error(`${operation} failed:`, error);
  captureError(error, operation);
}


const TRANSPORT_RETRY_MIN_MS = 5_000;

export function isTransportFailure(error: unknown): boolean {
  return error instanceof GithubRequestError && error.kind === "transport";
}

// A poll that could not reach GitHub (typically the network is still coming up after a wake)
// retries on a short backoff rather than leaving the queue stale for a whole interval.
export function nextPollDelayMs(consecutiveTransportFailures: number, intervalMs: number): number {
  if (consecutiveTransportFailures === 0) return intervalMs;
  return Math.min(intervalMs, TRANSPORT_RETRY_MIN_MS * 2 ** (consecutiveTransportFailures - 1));
}

export function startPoller(): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let polling = false;
  let wokeDuringPoll = false;
  let transportFailures = 0;
  const tick = () => {
    timer = null;
    polling = true;
    wokeDuringPoll = false;
    pollOnce()
      .then(() => {
        if (transportFailures > 0) console.log(`poll reached GitHub again after ${transportFailures} failed attempt(s)`);
        transportFailures = 0;
      }, (error) => {
        if (!isTransportFailure(error)) {
          transportFailures = 0;
          reportPollFailure(error, "poll");
          return;
        }
        // One line per outage: an offline laptop otherwise logs a stack trace every retry.
        if (transportFailures === 0) console.warn(`poll could not reach GitHub, retrying: ${(error as Error).message}`);
        transportFailures++;
      })
      .finally(() => {
        polling = false;
        timer = setTimeout(tick, wokeDuringPoll ? 0 : nextPollDelayMs(transportFailures, pollIntervalMs()));
      });
  };
  tick();
  watchForWake(() => {
    if (polling) {
      wokeDuringPoll = true;
    } else if (timer !== null) {
      clearTimeout(timer);
      tick();
    }
  });

  for (const row of listPrs()) prefetchDetailImages(JSON.parse(row.detail_json));

  // Keep the first assignee/reviewer picker from opening on a cold cache.
  trackedRepos()
    .then((repos) => Promise.allSettled(repos.map((repo) => refreshRepoUsers(repo))))
    .catch((error) => reportPollFailure(error, "repo-users priming"));
}
