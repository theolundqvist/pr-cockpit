import { isGitLab, validRepo } from "../shared/repository.ts";
import * as github from "./github.ts";
import * as gitlab from "./gitlabReviews.ts";
import * as gitlabFiles from "./gitlabFiles.ts";
import * as gitlabWrites from "./gitlabWrites.ts";
import * as gitlabPipelines from "./gitlabPipelines.ts";
import { projectPath } from "./gitlabClient.ts";
import type { PaletteHit, PrLiveState } from "./review.ts";

// Only the provider sees native ids and remote wire formats. Callers use repository keys and project-local numbers.
function byRepo<A extends unknown[], T>(
  onGithub: (repo: string, ...args: A) => Promise<T>,
  onGitlab: (repo: string, ...args: A) => Promise<T>,
) {
  return (repo: string, ...args: A) => (isGitLab(repo) ? onGitlab : onGithub)(repo, ...args);
}

export const fetchPrDetail: typeof github.fetchPrDetail = byRepo(github.fetchPrDetail, gitlab.fetchPrDetail);
export const fetchPrDetailPart: typeof github.fetchPrDetailPart = byRepo(github.fetchPrDetailPart, gitlab.fetchPrDetail);
export const fetchPrCommentsSince = byRepo(github.fetchPrCommentsSince, gitlab.fetchPrCommentsSince);
export const fetchRepositoryOpenPrs = byRepo(github.fetchRepositoryOpenPrs, gitlab.fetchRepositoryOpenPrs);
export const fetchMergedPrAnalytics = byRepo(github.fetchMergedPrAnalytics, gitlab.fetchMergedPrAnalytics);
export const lookupPr = byRepo(github.lookupPr, gitlab.lookupPr);
export async function fetchPrStates(repo: string, numbers: number[], threads: boolean): Promise<Map<number, PrLiveState> | null> {
  return isGitLab(repo) ? null : github.fetchPrStates(repo, numbers, threads);
}
export const lookupPrIndexes = byRepo(github.lookupPrIndexes, gitlab.lookupPrIndexes);
export const searchRecentPrs = byRepo(github.searchRecentPrs, gitlab.searchRecentPrs);
export const fetchRepoLabels = byRepo(github.fetchRepoLabels, gitlab.fetchRepoLabels);
export const fetchAssignableUsers = byRepo(github.fetchAssignableUsers, gitlab.fetchAssignableUsers);
export const fetchFileContents = byRepo(github.fetchFileContents, gitlabFiles.fetchFileContents);
export const fetchFileHistory = byRepo(github.fetchFileHistory, gitlabFiles.fetchFileHistory);
export const fetchFileHistoryDiff = byRepo(github.fetchFileHistoryDiff, gitlabFiles.fetchFileHistoryDiff);
export const fetchWorkflowRun = byRepo(github.fetchWorkflowRun, gitlabPipelines.fetchWorkflowRun);
export const fetchWorkflowRuns = byRepo(github.fetchWorkflowRuns, gitlabPipelines.fetchWorkflowRuns);
export const fetchRecentWorkflowRuns = byRepo(github.fetchRecentWorkflowRuns, gitlabPipelines.fetchRecentWorkflowRuns);
export const fetchRunJobs: typeof github.fetchRunJobs = byRepo(github.fetchRunJobs, gitlabPipelines.fetchRunJobs);
export const fetchJobLog = byRepo(github.fetchJobLog, gitlabPipelines.fetchJobLog);
export const rerunFailedJobs = byRepo(github.rerunFailedJobs, gitlabPipelines.rerunFailedJobs);
export const resolveReviewThread = byRepo(github.resolveReviewThread, gitlabWrites.resolveReviewThread);
export const mergePullRequest = byRepo(github.mergePullRequest, gitlabWrites.mergePullRequest);
export const commitPrFileEdit: typeof github.commitPrFileEdit = (input) => writesFor(input.repo).commitPrFileEdit(input);

export function writesFor(repo: string) {
  if (!validRepo(repo)) throw new Error("Invalid repository");
  if (!isGitLab(repo)) return github;
  projectPath(repo);
  return gitlabWrites;
}

export async function searchPrs(repos: string[], query: string): Promise<PaletteHit[]> {
  const githubRepos = repos.filter((repo) => !isGitLab(repo));
  const lookups = repos.filter(isGitLab).map((repo) => gitlab.searchPrs(repo, query));
  if (githubRepos.length) lookups.unshift(github.searchPrs(githubRepos, query));
  const results = await Promise.allSettled(lookups);
  const hits = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
  const failed = results.find((result) => result.status === "rejected");
  if (!hits.length && failed) throw failed.reason;
  return hits;
}
