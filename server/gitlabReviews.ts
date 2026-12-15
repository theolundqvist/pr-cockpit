import { reviewUrl } from "../shared/repository.ts";
import { GitLabError, gitlabHost, gitlabViewer, pages, projectPath, request, type GitLabUser } from "./gitlabClient.ts";
import { fileStats, type GitLabCommit, type GitLabDiff } from "./gitlabFiles.ts";
import { pipelineState, type Pipeline } from "./gitlabPipelines.ts";
import type { AssignableUser, MergedPrAnalytics, PaletteHit, PrCommentSince, PrDetail, PrIndexEntry, RepoLabel, RepositoryOpenPr, SearchHit, ViewerRepo } from "./review.ts";

interface MergeRequest {
  id: number;
  iid: number;
  title: string;
  description: string | null;
  author: GitLabUser;
  state: string;
  draft: boolean;
  source_project_id: number | null;
  target_project_id: number;
  source_branch: string;
  target_branch: string;
  created_at: string;
  updated_at: string;
  merged_at: string | null;
  closed_at: string | null;
  merge_commit_sha: string | null;
  merge_user: GitLabUser | null;
  sha: string;
  has_conflicts: boolean;
  detailed_merge_status: string;
  assignees: GitLabUser[];
  reviewers: GitLabUser[];
  labels: string[];
  head_pipeline?: Pipeline | null;
  changes_count?: string;
  diff_refs?: { base_sha: string; start_sha: string; head_sha: string } | null;
  user?: { can_merge?: boolean };
}

interface ApprovalState {
  approved: boolean;
  approvals_left: number;
  approved_by: { user: GitLabUser; approved_at: string }[];
}

interface Note {
  id: number;
  body: string;
  author: GitLabUser;
  system: boolean;
  created_at: string;
  resolvable: boolean;
  resolved: boolean;
  position?: { new_line?: number; old_line?: number; new_path: string; old_path: string; head_sha: string } | null;
}

export interface Discussion { id: string; individual_note: boolean; notes: Note[] }

export function mrPath(repo: string, iid: number) {
  return `${projectPath(repo)}/merge_requests/${iid}`;
}

export function mergeRequest(repo: string, iid: number): Promise<MergeRequest> {
  return request(mrPath(repo, iid));
}

function actor(user: GitLabUser) {
  return { login: user.username, avatarUrl: user.avatar_url ?? "", __typename: user.bot ? "Bot" : "User" };
}

function requestState(mr: MergeRequest) {
  if (mr.state === "merged") return "MERGED";
  if (mr.state === "closed") return "CLOSED";
  return "OPEN";
}

function mergeStatus(mr: MergeRequest) {
  if (mr.has_conflicts || mr.detailed_merge_status === "conflict") return "DIRTY";
  switch (mr.detailed_merge_status) {
    case "mergeable": return "CLEAN";
    case "need_rebase": return "BEHIND";
    case "checking": case "unchecked": case "preparing": return "UNKNOWN";
    default: return "BLOCKED";
  }
}

function indexEntry(repo: string, mr: MergeRequest): PrIndexEntry {
  return {
    repo, number: mr.iid, title: mr.title, author: mr.author.username, state: requestState(mr), isDraft: mr.draft,
    mergedAt: mr.merged_at, closedAt: mr.closed_at, createdAt: mr.created_at, updatedAt: mr.updated_at,
  };
}

export async function viewerRepos(): Promise<ViewerRepo[]> {
  if (!await gitlabViewer()) return [];
  const projects = await pages<{ path_with_namespace: string; last_activity_at: string; visibility: string }>("/projects", {
    membership: "true", order_by: "last_activity_at", simple: "true", archived: "false",
  }, 1);
  return projects.map((p) => ({ nameWithOwner: `${gitlabHost}/${p.path_with_namespace}`, pushedAt: p.last_activity_at, isPrivate: p.visibility !== "public" }));
}

export async function fetchAssignableUsers(repo: string): Promise<AssignableUser[]> {
  if (!await gitlabViewer()) return [];
  const users = await pages<GitLabUser>(`${projectPath(repo)}/members/all`);
  return users.map((user) => ({ id: String(user.id), ...actor(user) }));
}

export async function fetchRepoLabels(repo: string): Promise<RepoLabel[]> {
  const labels = await pages<RepoLabel>(`${projectPath(repo)}/labels`);
  return labels.map(({ name, color }) => ({ name, color: color.replace(/^#/, "") }));
}

function list(repo: string, params: Record<string, string | number>, maxPages?: number) {
  return pages<MergeRequest>(`${projectPath(repo)}/merge_requests`, { scope: "all", order_by: "updated_at", ...params }, maxPages);
}

export async function fetchRepositoryOpenPrs(repo: string): Promise<RepositoryOpenPr[]> {
  const [rows, viewer] = await Promise.all([list(repo, { state: "opened" }), gitlabViewer()]);
  return rows.map((mr) => ({ ...indexEntry(repo, mr), state: "OPEN", createdAt: mr.created_at, viewerLogin: viewer?.username ?? "", avatarUrl: mr.author.avatar_url ?? "" }));
}

export async function searchOpenPrs(repo: string): Promise<SearchHit[]> {
  const user = await gitlabViewer();
  if (!user) return [];
  const queries: Record<string, number>[] = [{ author_id: user.id }, { assignee_id: user.id }, { reviewer_id: user.id }];
  const rows = await Promise.all(queries.map((filter) => list(repo, { state: "opened", ...filter })));
  return Array.from(new Map(rows.flat().map((mr) => [mr.iid, mr])).values(), (mr) => ({
    repo, number: mr.iid, title: mr.title, updatedAt: mr.updated_at, headRefOid: mr.sha,
    ciState: pipelineState(mr.head_pipeline?.status),
  }));
}

export async function searchRecentPrs(repo: string): Promise<PrIndexEntry[]> {
  return (await list(repo, {}, 1)).map((mr) => indexEntry(repo, mr));
}

export async function searchClosedPrs(repo: string, since: string | null) {
  const results = await Promise.all(["merged", "closed"].map((state) => list(repo,
    { state, ...(since ? { updated_after: since } : {}) }, since ? Infinity : 1)));
  return results.flat().map((mr) => indexEntry(repo, mr));
}

export async function searchPrs(repo: string, search: string): Promise<PaletteHit[]> {
  return (await list(repo, { search, in: "title" }, 1)).map((mr) => indexEntry(repo, mr));
}

export async function lookupPr(repo: string, number: number): Promise<PaletteHit | null> {
  try { return indexEntry(repo, await mergeRequest(repo, number)); }
  catch (error) {
    if (error instanceof GitLabError && error.status === 404) return null;
    throw error;
  }
}

export async function lookupPrIndexes(repo: string, numbers: number[]): Promise<PrIndexEntry[]> {
  const wanted = new Set(numbers);
  const items: PrIndexEntry[] = [];
  for (let i = 0; i < numbers.length; i += 50) {
    const query = numbers.slice(i, i + 50).map((id) => `iids[]=${id}`).join("&");
    const found = await pages<MergeRequest>(`${projectPath(repo)}/merge_requests?${query}`, { scope: "all" });
    for (const mr of found) if (wanted.has(mr.iid)) items.push(indexEntry(repo, mr));
  }
  return items;
}

export async function fetchMergedPrAnalytics(repo: string, base: string): Promise<MergedPrAnalytics> {
  const asOf = new Date().toISOString();
  const since = new Date(Date.parse(asOf) - 180 * 86_400_000).toISOString();
  const rows = await list(repo, { state: "merged", target_branch: base, updated_after: since });
  const pullRequests = rows.flatMap((mr) => mr.merged_at && mr.merged_at >= since
    ? [{ number: mr.iid, title: mr.title, url: reviewUrl(repo, mr.iid), author: mr.author.username, mergedAt: mr.merged_at }] : []);
  return { repo, base, asOf, pullRequests };
}

function noteNode(note: Note) {
  return { id: String(note.id), databaseId: note.id, author: actor(note.author), body: note.body, createdAt: note.created_at, reactions: [] };
}

export function discussionNodes(iid: number, head: string, discussions: Discussion[]) {
  const comments: PrDetail["comments"]["nodes"] = [];
  const threads: PrDetail["reviewThreads"]["nodes"] = [];
  for (const discussion of discussions) {
    const notes = discussion.notes.filter((note) => !note.system);
    const root = notes[0];
    if (!root) continue;
    const pos = root.position;
    if (discussion.individual_note || (!pos && !root.resolvable)) {
      comments.push(...notes.map(noteNode));
      continue;
    }
    threads.push({
      id: `${iid}:${discussion.id}`, isResolved: root.resolved, isOutdated: !!pos && pos.head_sha !== head,
      path: pos?.new_path ?? pos?.old_path ?? "", line: pos?.new_line ?? pos?.old_line ?? null,
      diffSide: pos?.old_line && !pos.new_line ? "LEFT" : "RIGHT",
      comments: { nodes: notes.map((note) => ({ ...noteNode(note), diffHunk: "" })) },
    });
  }
  return { comments: { nodes: comments }, reviewThreads: { nodes: threads } };
}

export async function fetchPrCommentsSince(repo: string, number: number, since: string): Promise<PrCommentSince[]> {
  const notes = await pages<Note>(`${mrPath(repo, number)}/notes`, { order_by: "created_at", sort: "desc" });
  return notes.filter((note) => !note.system && Date.parse(note.created_at) > Date.parse(since)).map((note) => ({
    kind: note.position ? "review comment" : "comment", author: note.author.username, body: note.body, createdAt: note.created_at,
    path: note.position?.new_path ?? null, line: note.position?.new_line ?? note.position?.old_line ?? null, state: null,
    url: `${reviewUrl(repo, number)}#note_${note.id}`,
  }));
}

export async function fetchPrDetail(repo: string, iid: number): Promise<PrDetail> {
  const path = mrPath(repo, iid);
  const [mr, viewer] = await Promise.all([mergeRequest(repo, iid), gitlabViewer()]);
  const refs = mr.diff_refs;
  if (!refs?.base_sha || !refs.head_sha || refs.head_sha !== mr.sha) throw new GitLabError("GitLab is preparing this diff. Refresh the merge request shortly.", 409);
  const [diffs, commits, discussions, approval] = await Promise.all([
    pages<GitLabDiff>(`${path}/diffs`), pages<GitLabCommit>(`${path}/commits`),
    viewer ? pages<Discussion>(`${path}/discussions`) : [],
    request<ApprovalState>(`${path}/approvals`).catch((e) => {
      if (e instanceof GitLabError && [401, 403, 404].includes(e.status)) return null;
      throw e;
    }),
  ]);
  if (mr.changes_count && Number.parseInt(mr.changes_count, 10) > diffs.length) throw new GitLabError("GitLab returned an incomplete file list. Open this merge request on GitLab.", 422);
  const files = diffs.map(fileStats);
  const reviews = (approval?.approved_by ?? []).map(({ user, approved_at }) => ({
    id: `approval:${user.id}`, author: actor(user), submittedAt: approved_at, state: "APPROVED", body: "", reactions: [],
  }));
  const pipeline = mr.head_pipeline;
  const checksHeadOid = pipeline?.project_id === mr.target_project_id ? pipeline.sha : undefined;
  const status = mergeStatus(mr);
  const approvalRequired = approval?.approvals_left || mr.detailed_merge_status === "not_approved";
  return {
    checksHeadOid, id: String(mr.iid), number: mr.iid, state: requestState(mr), title: mr.title, author: actor(mr.author), body: mr.description ?? "",
    mergedAt: mr.merged_at, closedAt: mr.closed_at, mergeCommit: mr.merge_commit_sha ? { oid: mr.merge_commit_sha } : null,
    mergedBy: mr.merged_at && mr.merge_user ? actor(mr.merge_user) : null, isDraft: mr.draft,
    baseRefName: mr.target_branch, baseRefOid: refs.base_sha, headRefName: mr.source_branch, headRefOid: refs.head_sha,
    headRepository: mr.source_project_id === mr.target_project_id ? { nameWithOwner: repo } : null,
    additions: files.reduce((n, file) => n + file.additions, 0), deletions: files.reduce((n, file) => n + file.deletions, 0),
    changedFiles: files.length, files: { totalCount: files.length, nodes: files },
    mergeable: status === "DIRTY" ? "CONFLICTING" : status === "UNKNOWN" ? "UNKNOWN" : "MERGEABLE", mergeStateStatus: status,
    viewerCanMergeAsAdmin: false, autoMergeRequest: null,
    reviewDecision: approvalRequired ? "REVIEW_REQUIRED" : reviews.length && approval?.approved ? "APPROVED" : null,
    createdAt: mr.created_at, updatedAt: mr.updated_at, url: reviewUrl(repo, iid), commitCount: { totalCount: commits.length },
    lastCommit: { nodes: [{ commit: { statusCheckRollup: pipeline ? {
      state: pipelineState(pipeline.status), contexts: { nodes: [{ __typename: "StatusContext", context: pipeline.name || `Pipeline #${pipeline.iid}`,
        state: pipeline.status === "skipped" ? "SKIPPED" : pipelineState(pipeline.status), targetUrl: pipeline.web_url, createdAt: pipeline.created_at, isRequired: false }] },
    } : null } }] },
    commitList: { nodes: commits.reverse().map((c) => ({ commit: { oid: c.id, abbreviatedOid: c.short_id,
      messageHeadline: c.title, committedDate: c.committed_date, author: { name: c.author_name, user: null },
      parents: { nodes: c.parent_ids.map((oid) => ({ oid })) } } })) },
    labels: { nodes: mr.labels.map((name) => ({ name })) }, assignees: { nodes: mr.assignees.map(actor) },
    reviewRequests: { nodes: mr.reviewers.map((user) => ({ requestedReviewer: actor(user) })) }, reviews: { nodes: reviews },
    ...discussionNodes(iid, mr.sha, discussions), reactions: [], viewerLogin: viewer?.username ?? "",
    viewerIsAuthor: mr.author.id === viewer?.id, viewerReviewRequested: mr.reviewers.some((u) => u.id === viewer?.id),
    viewerReviewState: reviews.some((r) => r.author.login === viewer?.username) ? "APPROVED" : null,
  };
}
