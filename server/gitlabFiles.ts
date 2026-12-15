import { GitLabError, pages, projectPath, request } from "./gitlabClient.ts";
import type { FileContents, FileHistoryCommit, FileHistoryDiff } from "./review.ts";

export interface GitLabCommit {
  id: string;
  short_id: string;
  title: string;
  parent_ids: string[];
  committed_date: string;
  author_name: string;
}

export interface GitLabDiff {
  old_path: string;
  new_path: string;
  new_file: boolean;
  renamed_file: boolean;
  deleted_file: boolean;
  collapsed?: boolean;
  too_large?: boolean;
  a_mode: string;
  b_mode: string;
  diff: string;
}

export function fileStats(file: GitLabDiff) {
  let additions = 0;
  let deletions = 0;
  for (const line of file.diff.split("\n")) {
    if (line.startsWith("+")) additions++;
    if (line.startsWith("-")) deletions++;
  }
  return { path: file.new_path, additions, deletions };
}

function filePatch(file: GitLabDiff): string {
  if (file.collapsed || file.too_large) throw new GitLabError("GitLab omitted part of this diff. Open the full change on GitLab.", 422);
  const from = `a/${file.old_path}`;
  const to = `b/${file.new_path}`;
  const header = [`diff --git ${from} ${to}`];
  if (file.new_file) header.push(`new file mode ${file.b_mode}`);
  if (file.deleted_file) header.push(`deleted file mode ${file.a_mode}`);
  if (file.renamed_file) header.push(`rename from ${file.old_path}`, `rename to ${file.new_path}`);
  if (file.diff) {
    header.push(`--- ${file.new_file ? "/dev/null" : from}`, `+++ ${file.deleted_file ? "/dev/null" : to}`, file.diff.replace(/\n$/, ""));
  }
  return header.join("\n") + "\n";
}

export async function fetchDiff(repo: string, number: number, base?: string, head?: string, straight = false): Promise<string> {
  const project = projectPath(repo);
  if (!base || !head) return request(`${project}/merge_requests/${number}/raw_diffs`, { text: true });
  const compare = await request<{ compare_timeout: boolean; diffs: GitLabDiff[] }>(`${project}/repository/compare`, {
    query: { from: base, to: head, straight: String(straight) },
  });
  if (compare.compare_timeout) throw new GitLabError("GitLab could not finish comparing these commits.", 422);
  return compare.diffs.map(filePatch).join("");
}

export async function fetchFileContents(repo: string, path: string, sha: string): Promise<FileContents> {
  const file = await request<{ content: string; size: number }>(`${projectPath(repo)}/repository/files/${encodeURIComponent(path)}`, { query: { ref: sha } });
  if (file.size > 1_000_000) return { tooLarge: true };
  return { content: Buffer.from(file.content, "base64").toString("utf8") };
}

export async function fetchFileHistory(repo: string, path: string, base: string): Promise<FileHistoryCommit[]> {
  const commits = await pages<GitLabCommit>(`${projectPath(repo)}/repository/commits`, { path, ref_name: base }, 1);
  return commits.map((c) => ({ sha: c.id, subject: c.title, author: c.author_name, date: c.committed_date, prNumber: null }));
}

export async function fetchFileHistoryDiff(repo: string, sha: string, path: string): Promise<FileHistoryDiff | null> {
  const files = await pages<GitLabDiff>(`${projectPath(repo)}/repository/commits/${sha}/diff`);
  const file = files.find((f) => f.new_path === path || f.old_path === path);
  if (!file) return null;
  const { additions, deletions } = fileStats(file);
  return {
    patch: file.diff || undefined, additions, deletions, previous_filename: file.renamed_file ? file.old_path : null,
    status: file.new_file ? "added" : file.deleted_file ? "removed" : file.renamed_file ? "renamed" : "modified",
  };
}
