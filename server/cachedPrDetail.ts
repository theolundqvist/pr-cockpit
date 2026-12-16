import { getCachedPrDetail, upsertCachedPrDetail } from "./db.ts";
import type { PrDetail, PrDetailScope } from "./review.ts";
import { fetchPrDetail, fetchPrDetailPart } from "./providers.ts";
import { withGithubUsageSource, type GithubUsageSource } from "./githubUsage.ts";
import { prefetchDetailImages } from "./imageproxy.ts";
import { createMergeabilityRetry } from "./mergeabilityRetry.ts";
import { invalidatePr } from "./rendererInvalidation.ts";
import { cacheGithubActionsForCommit } from "./runLogs.ts";

export interface CachedPrDetailDeps {
  fetchPrDetail: typeof fetchPrDetail;
  fetchPrDetailPart: typeof fetchPrDetailPart;
  cacheGithubActionsForCommit: typeof cacheGithubActionsForCommit;
}

const defaultDeps: CachedPrDetailDeps = { fetchPrDetail, fetchPrDetailPart, cacheGithubActionsForCommit };
const retryCachedMergeability = createMergeabilityRetry((repo, number, source) => refreshCachedPrDetail(repo, number, source, "checks"));

// Refreshes the detail snapshot of a PR outside the tracked inbox (one the user opened from
// All PRs or a link). Like a tracked refresh, the snapshot is published before the Actions
// catalog lands and the renderer is told again once it has.
export function refreshCachedPrDetail(
  repo: string,
  number: number,
  source: GithubUsageSource,
  scope: PrDetailScope = "all",
  deps: Partial<CachedPrDetailDeps> = {},
): Promise<void> {
  const { fetchPrDetail, fetchPrDetailPart, cacheGithubActionsForCommit } = { ...defaultDeps, ...deps };
  // The Actions catalog below reads REST for the same source as the detail.
  return withGithubUsageSource(source, async () => {
    const snapshotCutoffAt = new Date().toISOString();
    const cached = getCachedPrDetail(repo, number);
    const current = cached ? JSON.parse(cached.detail_json) as PrDetail : null;
    const detail = scope === "all" || current === null
      ? await fetchPrDetail(repo, number, source, current)
      : await fetchPrDetailPart(repo, number, current, scope, source);
    upsertCachedPrDetail({
      repo,
      number,
      head_sha: detail.headRefOid,
      detail_json: JSON.stringify(detail),
      fetched_at: snapshotCutoffAt,
    });
    retryCachedMergeability(repo, number, detail, source);
    invalidatePr(repo, number);
    prefetchDetailImages(detail);
    if (scope === "review") return;
    await cacheGithubActionsForCommit(repo, number, detail.checksHeadOid ?? detail.headRefOid, undefined, true, detail.lastCommit)
      .catch((error) => console.error(`Actions coverage refresh failed for ${repo}#${number}:`, error));
    invalidatePr(repo, number);
  });
}
