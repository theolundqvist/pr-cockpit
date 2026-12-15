import { GitLabError, gitlabViewer, pages, projectPath, request, type GitLabUser } from "./gitlabClient.ts";
import { mergeRequest, mrPath, type Discussion } from "./gitlabReviews.ts";
import { StalePrHeadError, type PrFileEdit } from "./review.ts";
import type { MergeMethod } from "./mergeMethod.ts";
import type { GitLabDiff } from "./gitlabFiles.ts";

export async function getViewerLogin() {
  const user = await gitlabViewer();
  if (!user) throw new GitLabError("Connect GitLab in Workspace settings to review this merge request.", 401);
  return user.username;
}

export async function postIssueComment(repo: string, iid: number, body: string): Promise<string> {
  const note = await request<{ id: number }>(`${mrPath(repo, iid)}/notes`, { method: "POST", body: { body } });
  return String(note.id);
}

export async function postReviewCommentReply(repo: string, iid: number, rootId: number, body: string) {
  const path = `${mrPath(repo, iid)}/discussions`;
  const discussion = (await pages<Discussion>(path)).find((item) => item.notes[0]?.id === rootId);
  if (!discussion) throw new GitLabError("Discussion no longer exists on this merge request.", 409);
  await request(`${path}/${encodeURIComponent(discussion.id)}/notes`, { method: "POST", body: { body } });
}

export async function setThreadResolved(repo: string, threadId: string, resolved: boolean) {
  const match = /^([1-9]\d*):([a-zA-Z0-9_-]+)$/.exec(threadId);
  if (!match) throw new GitLabError("Invalid GitLab discussion", 400);
  await request(`${mrPath(repo, Number(match[1]))}/discussions/${match[2]}`, { method: "PUT", body: { resolved } });
}

export function resolveReviewThread(repo: string, threadId: string) {
  return setThreadResolved(repo, threadId, true);
}

export async function postInlineComment(repo: string, iid: number, sha: string, comment: {
  path: string; line: number; side: "LEFT" | "RIGHT"; startLine?: number; body: string;
}) {
  if (comment.startLine !== undefined && comment.startLine !== comment.line) throw new GitLabError("Select one changed line on GitLab.", 422);
  const path = mrPath(repo, iid);
  const [mr, diffs] = await Promise.all([mergeRequest(repo, iid), pages<GitLabDiff>(`${path}/diffs`)]);
  const refs = mr.diff_refs;
  if (!refs || refs.head_sha !== sha || mr.sha !== sha) throw new StalePrHeadError();
  const file = diffs.find((file) => file.new_path === comment.path || file.old_path === comment.path);
  if (!file) throw new GitLabError("This file is not in the current GitLab diff.", 409);
  await request(`${path}/discussions`, { method: "POST", body: {
    body: comment.body, position: {
      position_type: "text", base_sha: refs.base_sha, start_sha: refs.start_sha, head_sha: sha,
      old_path: file.old_path, new_path: file.new_path, [comment.side === "LEFT" ? "old_line" : "new_line"]: comment.line,
    },
  } });
}

export async function postReview(repo: string, iid: number, event: string, body: string, sha?: string) {
  if (event === "COMMENT") return void await postIssueComment(repo, iid, body);
  if (event !== "APPROVE") throw new GitLabError("GitLab does not support this review verdict. Leave a comment instead.", 422);
  if (body.trim()) throw new GitLabError("On GitLab, post the comment separately before approving.", 422);
  if (!sha) throw new GitLabError("Reload the merge request before approving.", 409);
  await request(`${mrPath(repo, iid)}/approve`, { method: "POST", body: { sha } });
}

export async function mergePullRequest(repo: string, iid: number, method: MergeMethod, sha?: string) {
  if (!sha) throw new GitLabError("Review the current head before merging.", 409);
  if (method === "rebase") throw new GitLabError("The GitLab project controls the merge strategy.", 422);
  const result = await request<{ state: string; merge_error?: string }>(`${mrPath(repo, iid)}/merge`, {
    method: "PUT", body: { sha, squash: method === "squash" },
  });
  if (result.state !== "merged") throw new GitLabError(result.merge_error || "GitLab has not merged this request. Refresh before retrying.", 409);
}

async function update(repo: string, iid: number, body: object) {
  await request(mrPath(repo, iid), { method: "PUT", body });
}

export const updatePullRequestTitle = (repo: string, iid: number, title: string) => update(repo, iid, { title });
export const updatePullRequestBody = (repo: string, iid: number, description: string) => update(repo, iid, { description });
export const updatePullRequestBase = (repo: string, iid: number, target_branch: string) => update(repo, iid, { target_branch });
export const closePullRequest = (repo: string, iid: number) => update(repo, iid, { state_event: "close" });
export const reopenPullRequest = (repo: string, iid: number) => update(repo, iid, { state_event: "reopen" });
export const addLabels = (repo: string, iid: number, labels: string[]) => update(repo, iid, { add_labels: labels.join(",") });
export const removeLabels = (repo: string, iid: number, labels: string[]) => update(repo, iid, { remove_labels: labels.join(",") });

export async function updatePullRequestBranch(repo: string, iid: number) {
  await request(`${mrPath(repo, iid)}/rebase`, { method: "PUT" });
}

async function setDraft(repo: string, id: string, draft: boolean) {
  const mr = await mergeRequest(repo, Number(id));
  if (mr.draft === draft) return;
  const title = mr.title.replace(/^(?:\[(?:draft|wip)\]|\((?:draft|wip)\)|(?:draft|wip):)\s*/i, "");
  await update(repo, mr.iid, { title: draft ? `Draft: ${title}` : title });
}

export const markPullRequestReadyForReview = (repo: string, id: string) => setDraft(repo, id, false);
export const convertPullRequestToDraft = (repo: string, id: string) => setDraft(repo, id, true);

async function changeUsers(repo: string, iid: number, logins: string[], field: "assignees" | "reviewers", adding: boolean) {
  const mr = await mergeRequest(repo, iid);
  const ids = new Set(mr[field].map((person) => person.id));
  for (const username of logins) {
    const user = mr[field].find((item) => item.username === username)
      ?? (await request<GitLabUser[]>("/users", { query: { username } })).find((item) => item.username === username);
    if (!user) throw new GitLabError(`GitLab user ${username} was not found.`, 404);
    if (adding) ids.add(user.id);
    else ids.delete(user.id);
  }
  await update(repo, iid, { [field === "assignees" ? "assignee_ids" : "reviewer_ids"]: [...ids] });
}

export const addAssignees = (repo: string, iid: number, names: string[]) => changeUsers(repo, iid, names, "assignees", true);
export const removeAssignees = (repo: string, iid: number, names: string[]) => changeUsers(repo, iid, names, "assignees", false);
export const requestReviewers = (repo: string, iid: number, names: string[]) => changeUsers(repo, iid, names, "reviewers", true);
export const removeRequestedReviewers = (repo: string, iid: number, names: string[]) => changeUsers(repo, iid, names, "reviewers", false);

export async function commitPrFileEdit(input: PrFileEdit) {
  const mr = await mergeRequest(input.repo, input.number);
  if (mr.state !== "opened" || mr.sha !== input.expectedHeadOid || !mr.source_project_id) throw new StalePrHeadError();
  if (mr.target_project_id !== mr.source_project_id) throw new GitLabError("Edit fork branches on GitLab.", 403);
  const project = projectPath(input.repo);
  const file = await request<{ last_commit_id: string; commit_id: string }>(`${project}/repository/files/${encodeURIComponent(input.path)}`, { query: { ref: mr.source_branch } });
  if (file.commit_id !== mr.sha || !file.last_commit_id) throw new StalePrHeadError();
  const commit = await request<{ id: string }>(`${project}/repository/commits`, { method: "POST", body: {
    branch: mr.source_branch, commit_message: input.message,
    actions: [{ action: "update", file_path: input.path, content: input.content, last_commit_id: file.last_commit_id }],
  } });
  return { commitOid: commit.id };
}
