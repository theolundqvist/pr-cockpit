export class StalePrHeadError extends Error {
  constructor(message = "PR head changed; reload before committing") {
    super(message);
    this.name = "StalePrHeadError";
  }
}

export interface MergedPrAnalyticsPullRequest {
  number: number;
  title: string;
  url: string;
  author: string;
  mergedAt: string;
}

export interface MergedPrAnalytics {
  repo: string;
  base: string;
  asOf: string;
  pullRequests: MergedPrAnalyticsPullRequest[];
}

export interface SearchHit {
  repo: string;
  number: number;
  title: string;
  updatedAt: string;
  headRefOid: string;
  ciState: string;
}

// An open PR's current state on GitHub, compared with its stored detail to decide what to reread.
export interface PrLiveState {
  state: PrState;
  isDraft: boolean;
  updatedAt: string;
  headRefOid: string;
  mergeable: string;
  mergeStateStatus: string;
  reviewDecision: string | null;
  ciState: string;
  checkCounts: string;
  unresolvedCount: number | null;
}

export type KnownSearchHit = (repo: string, number: number, updatedAt: string) => Pick<SearchHit, "headRefOid" | "ciState"> | null;

export interface RepositoryOpenPr {
  repo: string;
  number: number;
  title: string;
  author: string;
  state: "OPEN";
  viewerLogin?: string;
  avatarUrl?: string;
  isDraft: boolean;
  updatedAt: string;
  createdAt: string | null;
}

export interface PaletteHit {
  repo: string;
  number: number;
  title: string;
  state: string;
}

export interface PrIndexEntry {
  repo: string;
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  author: string;
  updatedAt: string;
  // Creation time; absent from producers that never read it, so the index keeps what it has.
  createdAt?: string | null;
  mergedAt?: string | null;
  closedAt?: string | null;
  involvesMe?: boolean;
}

export interface ViewerRepo {
  nameWithOwner: string;
  pushedAt: string | null;
  isPrivate: boolean;
}

export interface AssignableUser {
  id: string;
  login: string;
  avatarUrl: string;
}

export type RepoLabel = { name: string; color: string };

export interface Reaction {
  content: string;
  count: number;
  viewerReacted: boolean;
}

export type Author = { __typename?: string; login: string; avatarUrl: string };

export type ReviewNode = { id: string; databaseId?: number | null; author: Author | null; state: string; body: string; submittedAt: string };

export type CommentNode = { id: string; databaseId?: number | null; author: Author | null; body: string; createdAt: string };

export type ThreadCommentNode = { id: string; databaseId: number | null; diffHunk: string; author: Author | null; body: string; createdAt: string; pullRequestReview?: { state: string } | null };

export type PrState = "OPEN" | "CLOSED" | "MERGED";

export type PrDetailShape<Rx> = {
  id: string;
  title: string;
  number: number;
  state: PrState;
  mergedAt: string | null;
  // absent in snapshots cached before it was fetched; null until merged
  mergeCommit?: { oid: string } | null;
  // absent in snapshots cached before it was fetched; null until merged
  mergedBy?: { __typename?: string; login: string } | null;
  // Who last added the merge queue's `order` label; read only for bot merges while merge attribution is on.
  orderedBy?: { login: string } | null;
  // Latest cached `order` label addition, not a Kitchen stage transition.
  kitchenEnteredAt?: string | null;
  closedAt: string | null;
  isDraft: boolean;
  author: Author | null;
  baseRefName: string;
  baseRefOid: string;
  headRefName: string;
  // absent in snapshots cached before it was fetched; null when the head repository was deleted
  headRepository?: { nameWithOwner: string } | null;
  headRefOid: string;
  body: string;
  // absent from REST fallbacks and snapshots cached before it was fetched; null while the body was never edited
  lastEditedAt?: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  files: { totalCount: number; nodes: Array<{ path: string; additions: number; deletions: number }> };
  mergeable: string;
  mergeStateStatus: string;
  viewerCanMergeAsAdmin: boolean;
  autoMergeRequest: { mergeMethod: string; enabledBy: { login: string } | null } | null;
  reviewDecision: string | null;
  createdAt?: string;
  updatedAt: string;
  url: string;
  commitCount: { totalCount: number };
  lastCommit: {
    nodes: Array<{
      commit: {
        statusCheckRollup: {
          state: string;
          contexts: {
            pageInfo?: { hasNextPage: boolean; endCursor: string | null };
            nodes: Array<
              | {
                  __typename: "CheckRun";
                  databaseId?: number | null;
                  name: string;
                  status: string;
                  conclusion: string | null;
                  title?: string | null;
                  detailsUrl: string | null;
                  startedAt: string | null;
                  completedAt: string | null;
                  isRequired: boolean;
                  checkSuite: { app?: { databaseId: number | null } | null; workflowRun: { databaseId: number | null; workflow: { databaseId?: number | null; name: string } } | null } | null;
                }
              | {
                  __typename: "StatusContext";
                  context: string;
                  state: string;
                  targetUrl: string | null;
                  createdAt: string;
                  isRequired: boolean;
                }
            >;
          };
        } | null;
      };
    }>;
  };
  commitList: {
    nodes: Array<{
      commit: {
        oid: string;
        abbreviatedOid: string;
        messageHeadline: string;
        committedDate: string;
        additions?: number;
        deletions?: number;
        statusCheckRollup?: { state: string } | null;
        author: { name: string | null; user: { login: string; avatarUrl: string } | null } | null;
        parents: { nodes: Array<{ oid: string }> };
      };
    }>;
  };
  labels: { nodes: Array<{ name: string; color?: string }> };
  assignees: { nodes: Array<{ login: string }> };
  reviewRequests: {
    nodes: Array<{ requestedReviewer: { __typename: string; login?: string; avatarUrl?: string; name?: string } | null }>;
  };
  reviews: { pageInfo?: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<ReviewNode & Rx> };
  comments: { pageInfo?: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<CommentNode & Rx> };
  reviewThreads: {
    pageInfo?: { hasNextPage: boolean; endCursor: string | null };
    nodes: Array<{
      id: string;
      isResolved: boolean;
      isOutdated: boolean;
      path: string;
      line: number | null;
      diffSide: string;
      comments: { pageInfo?: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<ThreadCommentNode & Rx> };
    }>;
  };
} & Rx;

export type PrDetail = PrDetailShape<{ reactions: Reaction[] }> & {
  checksHeadOid?: string;
  viewerLogin: string;
  viewerIsAuthor: boolean;
  viewerReviewRequested: boolean;
  viewerReviewState: string | null;
};

export type PrDetailScope = "all" | "checks" | "review";

export interface PrCommentSince {
  kind: "comment" | "review" | "review comment" | "thread";
  author: string;
  body: string;
  createdAt: string;
  path: string | null;
  line: number | null;
  state: string | null;
  url: string | null;
}

export interface RunJobStep {
  name: string;
  number: number;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
}

export interface RunJob {
  id: number;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  head_branch?: string;
  workflow_name?: string;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  html_url: string | null;
  runner_name?: string | null;
  runner_group_name?: string | null;
  labels?: string[];
  steps: RunJobStep[];
}

export interface ActionWorkflow {
  id: number;
  name: string;
  path: string;
  state: string;
}

export interface WorkflowRun {
  id: number;
  run_attempt: number;
  head_sha: string;
  head_branch: string;
  name: string;
  path: string;
  display_title?: string;
  event?: string;
  actor?: { login?: string } | null;
  status: string;
  conclusion: string | null;
  created_at?: string;
  updated_at: string;
  run_started_at?: string;
  run_number?: number;
  pull_requests?: Array<{ number?: number }>;
  html_url: string | null;
  check_suite_id?: number;
  workflow_id?: number;
}

export interface FileHistoryCommit {
  sha: string;
  subject: string;
  author: string;
  date: string;
  prNumber: number | null;
}

export interface FileHistoryDiff {
  patch: string | undefined;
  additions: number;
  deletions: number;
  status: string;
  previous_filename: string | null;
}

export type FileContents = { content: string } | { tooLarge: true };

export type PrFileEdit = {
  repo: string;
  number: number;
  path: string;
  expectedHeadOid: string;
  content: string;
  message: string;
};
