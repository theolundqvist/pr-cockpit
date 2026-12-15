import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The account, database, mutation queue and transport belong to one process per installation.
test("GitLab account, nested MR, pipeline, discussions and guarded writes", async () => {
  if (process.env.COCKPIT_GITLAB_JOURNEY === "1") return journey();
  const dir = mkdtempSync(join(tmpdir(), "cockpit-gitlab-"));
  try {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { ...process.env, COCKPIT_DATA_DIR: dir, COCKPIT_GITLAB_JOURNEY: "1", COCKPIT_MOCK: "", COCKPIT_REPLICA_SSH_HOST: "", COCKPIT_SENTRY_DSN: "" },
      stdout: "pipe", stderr: "pipe",
    });
    const [exit, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    expect(exit, out + err).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function journey() {
  const repo = "gitlab.com/group/2024/service";
  const project = "/api/v4/projects/group%2F2024%2Fservice";
  const path = `${project}/merge_requests/17`;
  const token = crypto.randomUUID();
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const checks = "c".repeat(40);
  const author = { id: 8, username: "author" };
  const reviewer = { id: 9, username: "reviewer" };
  const date = "2026-01-03T11:00:00Z";
  const pipeline = { id: 91, iid: 10, project_id: 33, sha: checks, status: "failed", web_url: `https://${repo}/-/pipelines/91`, created_at: date, updated_at: date, ref: "refs/merge-requests/17/merge", source: "merge_request_event" };
  const mr = {
    id: 1278, iid: 17, title: "Change name", state: "opened", draft: false, sha: head, source_branch: "change", target_branch: "main",
    created_at: date, updated_at: date, author, detailed_merge_status: "mergeable", source_project_id: 33, target_project_id: 33,
    diff_refs: { base_sha: base, start_sha: base, head_sha: head }, head_pipeline: pipeline, assignees: [], reviewers: [reviewer], labels: ["bug"],
  };
  const file = { old_path: "old.txt", new_path: "new.txt", renamed_file: true, diff: "@@ -1 +1 @@\n-old\n+new\n" };
  const note = { id: 123, body: "Check the name", created_at: date, author, resolvable: true, resolved: false, position: { new_line: 1, new_path: file.new_path, head_sha: head } };
  const writes: { url: string; body: unknown }[] = [];
  let retried = false;
  let merged = false;
  const unexpected: string[] = [];
  globalThis.fetch = Object.assign(async (input: string | Request | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = url.pathname;
    if (url.origin !== "https://gitlab.com" || new Headers(init?.headers).get("private-token") !== token || init?.redirect !== "error" || url.href.includes(token)) {
      unexpected.push(key);
      throw new Error("Unexpected transport");
    }
    if (init?.method) {
      writes.push({ url: key, body: init.body ? JSON.parse(String(init.body)) : null });
      if (key === `${path}/merge`) return Response.json({ state: merged ? "merged" : "opened" });
      if (key === `${project}/pipelines/91/retry`) retried = true;
      return Response.json({ id: 5 });
    }
    if (key === "/api/v4/user") return Response.json(reviewer);
    if (key === "/api/v4/projects") return Response.json([{ path_with_namespace: "group/2024/service", last_activity_at: date, visibility: "private" }]);
    if (key === path) return Response.json(mr);
    if (key === `${project}/merge_requests`) return Response.json([mr]);
    if (key === `${path}/discussions`) return Response.json([{ id: "discussion", notes: [note] }]);
    if (key === `${path}/approvals`) return Response.json({ approvals_left: 1, approved_by: [] });
    if (key === `${path}/diffs`) return Response.json([file]);
    if (key === `${path}/commits`) return Response.json([{ id: head, short_id: head.slice(0, 7), title: mr.title, committed_date: date, author_name: "Author", parent_ids: [base] }]);
    if (key === `${project}/repository/compare` && url.searchParams.get("to") === head) return Response.json({ diffs: [file] });
    if (key === `${project}/pipelines` && url.searchParams.get("sha") === checks) return Response.json([pipeline]);
    if (key === `${project}/pipelines/91`) return Response.json({ ...pipeline, status: "running", updated_at: "2026-01-03T11:01:00Z" });
    if (key === `${project}/pipelines/91/jobs`) {
      const first = url.searchParams.get("page") === "1";
      const job = { id: first ? 1 : retried ? 3 : 2, pipeline, stage: "check", name: first ? "lint" : "tests", status: first ? "success" : retried ? "running" : "failed", web_url: `https://${repo}/-/jobs/2` };
      return Response.json([job], { headers: { "x-next-page": first ? "2" : "" } });
    }
    if (key === `${project}/jobs/2/trace`) return new Response("one failed assertion");
    unexpected.push(key);
    throw new Error(`Unexpected GitLab request: ${key}`);
  }, { preconnect: fetch.preconnect });

  // Only the child can open SQLite and load providers, after installing the isolated transport.
  const { buildFetchHandler } = await import("./http.ts");
  const { listRunJobsForRun, latestWorkflowRunAttempt, setSetting } = await import("./db.ts");
  const { writesFor, fetchJobLog, fetchPrDetail } = await import("./providers.ts");
  const { searchOpenPrs } = await import("./gitlabReviews.ts");
  setSetting("repos", repo);
  const handler = buildFetchHandler(4820);
  const call = (path: string, method = "GET", body?: object) => handler(new Request(`http://127.0.0.1:4820/api/${path}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) }));
  const account = await call("gitlab/account", "POST", { token });
  expect(await account.json()).toEqual({ login: reviewer.username, host: "gitlab.com", managed: false });
  expect(statSync(join(process.env.COCKPIT_DATA_DIR!, "gitlab-gitlab.com.token")).mode & 0o777).toBe(0o600);
  expect(await (await call("onboarding/repos?provider=gitlab")).json()).toMatchObject([{ nameWithOwner: repo }]);
  expect((await searchOpenPrs(repo)).map((row) => row.number)).toEqual([17]);
  const detail = await call(`pr/${repo}/17?view=0`);
  expect(await detail.json()).toMatchObject({ number: 17, headRefOid: head, checksHeadOid: checks, viewerReviewRequested: true, reviewThreads: { nodes: [{ id: "17:discussion", line: 1 }] } });
  expect(await (await call(`pr/${repo}/17/diff`)).text()).toContain("rename to new.txt");
  const cold = await call(`pr/${repo}/17/actions`);
  expect(await cold.json()).toMatchObject({ headSha: checks, runs: [{ id: 91 }], jobs: expect.arrayContaining([expect.objectContaining({ id: 2 })]) });
  expect(latestWorkflowRunAttempt(repo, 91)?.head_sha).toBe(checks);
  expect(listRunJobsForRun(repo, 91, 1).map((job) => job.job_id).sort()).toEqual([1, 2]);
  expect(await fetchJobLog(repo, 2)).toBe("one failed assertion");
  expect((await call(`actions/runs/${repo}/91/rerun-failed-jobs`, "POST")).status).toBe(200);
  expect(latestWorkflowRunAttempt(repo, 91)?.status).toBe("in_progress");
  expect(listRunJobsForRun(repo, 91, 1).map((job) => job.job_id).sort()).toEqual([1, 3]);
  const remote = writesFor(repo);
  const comment = { path: file.new_path, body: "Use a clearer name", line: 1, side: "RIGHT" as const };
  await expect(remote.postInlineComment(repo, 17, base, comment)).rejects.toThrow("head changed");
  await remote.postInlineComment(repo, 17, head, comment);
  expect(writes.at(-1)).toMatchObject({ url: `${path}/discussions`, body: { position: { old_path: "old.txt", new_path: "new.txt", new_line: 1, head_sha: head } } });
  await remote.postReviewCommentReply(repo, 17, note.id, "Good idea");
  expect(writes.at(-1)?.url).toBe(`${path}/discussions/discussion/notes`);
  await remote.setThreadResolved(repo, "17:discussion", true);
  expect(writes.at(-1)?.body).toEqual({ resolved: true });
  await remote.postReview(repo, 17, "APPROVE", "", head);
  expect(writes.at(-1)).toEqual({ url: `${path}/approve`, body: { sha: head } });
  await expect(remote.mergePullRequest(repo, 17, "merge")).rejects.toThrow("current head");
  await expect(remote.mergePullRequest(repo, 17, "merge", head)).rejects.toThrow("has not merged");
  merged = true;
  await remote.mergePullRequest(repo, 17, "squash", head);
  expect(writes.at(-1)).toEqual({ url: `${path}/merge`, body: { sha: head, squash: true } });
  await expect(fetchPrDetail("other.example/group/service", 17)).rejects.toThrow("gitlab.com");
  expect(await (await call("gitlab/account", "DELETE")).json()).toMatchObject({ login: null });
  await expect(remote.postIssueComment(repo, 17, "disconnected")).rejects.toThrow("Connect GitLab");
  expect(unexpected).toEqual([]);
}
