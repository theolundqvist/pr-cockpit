import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("applied mutations remain pending through refresh without becoming retryable", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pr-cockpit-mutation-completion-"));
  const scenario = `
    const db = await import(${JSON.stringify(new URL("./db.ts", import.meta.url).href)});
    const { processMutation, recoverRefreshingMutations } = await import(${JSON.stringify(new URL("./mutations.ts", import.meta.url).href)});
    const { buildFetchHandler } = await import(${JSON.stringify(new URL("./http.ts", import.meta.url).href)});
    const repo = "fixture/cockpit";
    const insert = (number, payload = { kind: "resolve-thread", threadId: "thread-1", resolved: true }) => {
      const id = db.insertMutation({
        repo,
        number,
        kind: payload.kind,
        payload_json: JSON.stringify(payload),
        created_at: new Date().toISOString(),
      });
      return db.listMutationsForPr(repo, number).find((row) => row.id === id);
    };
    const cache = (number, detail) => db.upsertCachedPrDetail({
      repo,
      number,
      head_sha: "a".repeat(40),
      detail_json: JSON.stringify(detail),
      fetched_at: new Date().toISOString(),
    });
    const acceptComment = async (row) => {
      const payload = JSON.parse(row.payload_json);
      row.payload_json = JSON.stringify({ ...payload, commentNodeId: "mock-comment" });
      return false;
    };
    const scheduledRecoveries = [];
    const dependencies = (refreshPr, executeMutation = async () => false) => ({
      executeMutation,
      refreshPr,
      pollOnce: async () => {},
      deleteMutation: db.deleteMutation,
      setMutationRefreshing: db.setMutationRefreshing,
      setMutationState: db.setMutationState,
      scheduleRecovery: (id, retry) => scheduledRecoveries.push({ id, retry }),
    });

    let releaseRefresh;
    const refreshGate = new Promise((resolve) => { releaseRefresh = resolve; });
    const refreshingRow = insert(102);
    const running = processMutation(refreshingRow, dependencies(async () => refreshGate));
    for (let attempt = 0; attempt < 100 && db.listMutationsForPr(repo, 102)[0]?.state !== "refreshing"; attempt++) {
      await Bun.sleep(1);
    }
    if (db.listMutationsForPr(repo, 102)[0]?.state !== "refreshing") {
      throw new Error("mutation did not enter refreshing state");
    }
    const persistedWhileRefreshing = db.listMutationsForPr(repo, 102)[0]?.state;
    const handler = buildFetchHandler(4820);
    const response = await handler(new Request("http://127.0.0.1:4820/api/mutations?repo=fixture%2Fcockpit&number=102"));
    const apiStateWhileRefreshing = (await response.json()).mutations[0]?.state;
    releaseRefresh();
    await running;
    const completedCount = db.listMutationsForPr(repo, 102).length;

    const retryRefreshes = [];
    const retryingRow = insert(110);
    await processMutation(retryingRow, dependencies(async (_repo, _number, _source, scope) => {
      retryRefreshes.push(scope);
      if (retryRefreshes.length === 1) throw new Error("refresh unavailable");
    }));
    const scheduledRetry = scheduledRecoveries.shift();
    await scheduledRetry.retry();
    const retryingCount = db.listMutationsForPr(repo, 110).length;

    const refreshFailureRow = insert(103);
    await processMutation(refreshFailureRow, dependencies(async () => { throw new Error("refresh unavailable"); }));
    const refreshFailure = db.listMutationsForPr(repo, 103)[0];
    // A stale read carries the edit time from before the mutation was queued.
    cache(106, { body: "old body", lastEditedAt: "2026-01-01T00:00:00Z", comments: { nodes: [] } });
    const unconfirmedEditRow = insert(106, { kind: "edit-body", body: "new body" });
    await processMutation(unconfirmedEditRow, dependencies(async () => {}));
    const unconfirmedEdit = db.listMutationsForPr(repo, 106)[0];
    // A later description edit replaced the accepted one, so nothing remains to confirm.
    const supersededEditRow = insert(113, { kind: "edit-body", body: "replaced body" });
    await processMutation(supersededEditRow, dependencies(async () => {
      cache(113, { body: "later body", lastEditedAt: new Date(Date.now() + 1_000).toISOString(), comments: { nodes: [] } });
    }));
    const supersededEditCount = db.listMutationsForPr(repo, 113).length;
    const mergedTaskRow = insert(114, { kind: "edit-body", body: "- [x] Done", tasks: [{ key: "replaced-task", checked: true }] });
    await processMutation(mergedTaskRow, dependencies(async () => {
      cache(114, { state: "MERGED", updatedAt: new Date(Date.now() + 1_000).toISOString(), body: "later body", comments: { nodes: [] } });
    }));
    const mergedTaskCount = db.listMutationsForPr(repo, 114).length;
    cache(112, { body: "body", comments: { nodes: [] }, reviewThreads: { nodes: [{ id: "thread-1", isResolved: false }] } });
    const unconfirmedResolveRow = insert(112);
    await processMutation(unconfirmedResolveRow, dependencies(async () => {}));
    const unconfirmedResolve = db.listMutationsForPr(repo, 112)[0];
    db.db.query(\`INSERT INTO prs (
      repo, number, state, is_draft, title, author, base_ref, head_ref, head_sha,
      updated_at, additions, deletions, changed_files, commit_count, mergeable,
      ci_status, unresolved_count, needs_me_rank, detail_json, fetched_at
    ) VALUES (?, 111, 'MERGED', 0, 'merged PR', 'author', 'main', 'feature', ?, ?, 0, 0, 0, 1,
      'MERGEABLE', 'SUCCESS', 0, 0, ?, ?)\`).run(
      repo, "a".repeat(40), "2026-09-21T20:00:00Z",
      JSON.stringify({ body: "old body", comments: { nodes: [] } }), "2026-09-21T20:00:00Z",
    );
    const freshEditRow = insert(111, { kind: "edit-body", body: "published image" });
    await processMutation(freshEditRow, dependencies(async () => {
      cache(111, { body: "published image", comments: { nodes: [] } });
    }));
    const freshEditCount = db.listMutationsForPr(repo, 111).length;
    db.evictStalePrs(repo, []);
    const publishedBody = JSON.parse(db.getCachedPrDetail(repo, 111).detail_json).body;
    cache(107, { body: "body", comments: { nodes: [] } });
    const confirmedCommentRow = insert(107, { kind: "comment", body: "accepted comment\\r\\n" });
    await processMutation(confirmedCommentRow, dependencies(async () => {
      cache(107, { body: "body", comments: { nodes: [{ id: "mock-comment", body: "accepted comment" }] } });
    }, acceptComment));
    const confirmedCommentCount = db.listMutationsForPr(repo, 107).length;
    cache(108, { body: "body", comments: { nodes: [{ id: "older-comment", body: "duplicate body" }] } });
    const duplicateCommentRow = insert(108, { kind: "comment", body: "duplicate body" });
    await processMutation(duplicateCommentRow, dependencies(async () => {}, acceptComment));
    const duplicateComment = db.listMutationsForPr(repo, 108)[0];

    const interruptedAppliedRow = insert(104);
    db.setMutationState(interruptedAppliedRow.id, "refreshing", null);
    cache(109, { body: "body", comments: { nodes: [{ id: "mock-comment", body: "restart comment" }] } });
    const interruptedCommentRow = insert(109, { kind: "comment", body: "restart comment" });
    await acceptComment(interruptedCommentRow);
    db.setMutationRefreshing(interruptedCommentRow.id, interruptedCommentRow.payload_json);
    insert(105);
    db.setMutationState(insert(115).id, "running", null);
    db.failInterruptedMutations();
    const recovered = [];
    await recoverRefreshingMutations({
      refreshPr: async (_repo, number, _source, scope) => { recovered.push(number + ":" + scope); },
      pollOnce: async () => {},
      deleteMutation: db.deleteMutation,
      setMutationState: db.setMutationState,
      scheduleRecovery: (id, retry) => scheduledRecoveries.push({ id, retry }),
    });
    const unconfirmedAfterRecovery = db.listMutationsForPr(repo, 106).length;
    const interruptedAppliedCount = db.listMutationsForPr(repo, 104).length;
    const interruptedCommentCount = db.listMutationsForPr(repo, 109).length;
    const interruptedPending = db.listMutationsForPr(repo, 105)[0];
    const interruptedRunning = db.listMutationsForPr(repo, 115)[0];

    console.log(JSON.stringify({
      persistedWhileRefreshing,
      apiStateWhileRefreshing,
      completedCount,
      retryingCount,
      retryRefreshes,
      scheduledRetryId: scheduledRetry.id,
      refreshFailure: { state: refreshFailure?.state, error: refreshFailure?.error },
      unconfirmedEdit: { state: unconfirmedEdit?.state, error: unconfirmedEdit?.error },
      supersededEditCount,
      mergedTaskCount,
      unconfirmedResolve: { state: unconfirmedResolve?.state, error: unconfirmedResolve?.error },
      confirmedCommentCount,
      freshEditCount, publishedBody,
      duplicateComment: {
        state: duplicateComment?.state,
        error: duplicateComment?.error,
        commentNodeId: JSON.parse(duplicateComment?.payload_json ?? "{}").commentNodeId,
      },
      interruptedCommentCount,
      unconfirmedAfterRecovery,
      interruptedAppliedCount,
      recovered,
      interruptedPending: { state: interruptedPending?.state, error: interruptedPending?.error },
      interruptedRunning: { state: interruptedRunning?.state, error: interruptedRunning?.error },
    }));
  `;

  try {
    const child = Bun.spawn([Bun.which("bun") ?? "bun", "-e", scenario], {
      env: { ...Bun.env, COCKPIT_DATA_DIR: dataDir, COCKPIT_MOCK: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(stderr);
    const result = JSON.parse(stdout.trim());
    expect(result.persistedWhileRefreshing).toBe("refreshing");
    expect(result.apiStateWhileRefreshing).toBe("pending");
    expect(result.completedCount).toBe(0);
    expect(result.retryingCount).toBe(0);
    // A thread resolution confirms against the review part alone; the full refresh follows once it is confirmed.
    expect(result.retryRefreshes).toEqual(["review", "review", "all"]);
    expect(result.scheduledRetryId).toBeGreaterThan(0);
    expect(result.refreshFailure).toEqual({ state: "refreshing", error: "GitHub accepted resolve-thread, but cache refresh failed: refresh unavailable" });
    expect(result.unconfirmedEdit).toEqual({ state: "refreshing", error: "GitHub accepted edit-body, but cache refresh failed: refreshed cache does not contain the accepted change" });
    expect(result.supersededEditCount).toBe(0);
    expect(result.mergedTaskCount).toBe(0);
    expect(result.unconfirmedResolve).toEqual({ state: "refreshing", error: "GitHub accepted resolve-thread, but cache refresh failed: refreshed cache does not contain the accepted change" });
    expect(result.confirmedCommentCount).toBe(0);
    expect(result.freshEditCount).toBe(0);
    expect(result.publishedBody).toBe("published image");
    expect(result.interruptedAppliedCount).toBe(0);
    expect(result.interruptedCommentCount).toBe(0);
    expect(result.duplicateComment).toEqual({
      state: "refreshing",
      error: "GitHub accepted comment, but cache refresh failed: refreshed cache does not contain the accepted change",
      commentNodeId: "mock-comment",
    });
    // Confirmed review-part writes are followed by a full refresh; unconfirmed ones (112, 108) are not.
    expect(result.recovered).toEqual(["103:review", "103:all", "106:all", "112:review", "108:review", "104:review", "104:all", "109:review", "109:all"]);
    expect(result.unconfirmedAfterRecovery).toBe(1);
    // A write that never started survives a restart; only the one in flight may have reached GitHub.
    expect(result.interruptedPending).toEqual({ state: "pending", error: null });
    expect(result.interruptedRunning).toEqual({ state: "failed", error: "interrupted" });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a confirmation refresh that never settles does not hold later writes", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pr-cockpit-mutation-stall-"));
  const scenario = `
    const db = await import(${JSON.stringify(new URL("./db.ts", import.meta.url).href)});
    const { drainQueue } = await import(${JSON.stringify(new URL("./mutations.ts", import.meta.url).href)});
    const insert = (repo, number) => db.insertMutation({
      repo, number, kind: "resolve-thread", created_at: new Date().toISOString(),
      payload_json: JSON.stringify({ kind: "resolve-thread", threadId: "thread-1", resolved: true }),
    });
    const merge = insert("fixture/merged", 1);
    const label = insert("fixture/other", 2);
    const executed = [];
    const drained = await Promise.race([
      drainQueue({
        executeMutation: async (row) => { executed.push(row.id); return row.id === merge; },
        refreshPr: (repo) => repo === "fixture/merged" ? new Promise(() => {}) : Promise.resolve(),
        pollOnce: async () => {},
        deleteMutation: db.deleteMutation,
        setMutationRefreshing: db.setMutationRefreshing,
        setMutationState: db.setMutationState,
        scheduleRecovery: () => {},
      }, 20).then(() => "drained"),
      // The wait under test is a real timer; this only bounds a regression.
      Bun.sleep(2_000).then(() => "stalled"),
    ]);
    console.log(JSON.stringify({ drained, executed: executed.map((id) => id === merge ? "merge" : "label"), remaining: [merge, label].map((id) => db.getMutation(id)?.state ?? null) }));
  `;

  try {
    const child = Bun.spawn([Bun.which("bun") ?? "bun", "-e", scenario], {
      env: { ...Bun.env, COCKPIT_DATA_DIR: dataDir, COCKPIT_MOCK: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(stderr);
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
      drained: "drained",
      executed: ["merge", "label"],
      remaining: ["refreshing", null],
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a write runs while an earlier write's confirmation is outstanding unless it reads that PR's cache", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pr-cockpit-mutation-lanes-"));
  const scenario = `
    const db = await import(${JSON.stringify(new URL("./db.ts", import.meta.url).href)});
    const { drainQueue } = await import(${JSON.stringify(new URL("./mutations.ts", import.meta.url).href)});
    const insert = (number, payload) => db.insertMutation({
      repo: "fixture/cockpit", number, kind: payload.kind, created_at: new Date().toISOString(), payload_json: JSON.stringify(payload),
    });
    const edit = insert(1, { kind: "edit-body", body: "agent body" });
    const verdict = insert(1, { kind: "review-verdict", event: "APPROVE", body: "" });
    const otherEdit = insert(3, { kind: "edit-body", body: "agent body" });
    const nextEdit = insert(3, { kind: "edit-body", body: "later body" });
    const other = insert(2, { kind: "resolve-thread", threadId: "thread-1", resolved: true });
    const names = { [edit]: "edit", [verdict]: "verdict", [otherEdit]: "otherEdit", [nextEdit]: "nextEdit", [other]: "other" };
    const executed = [];
    // Confirmations on PRs 1 and 3 never settle inside the test; only the confirmation wait would release them.
    void drainQueue({
      executeMutation: async (row) => { executed.push(names[row.id]); return false; },
      refreshPr: (_repo, number) => number === 2 ? Promise.resolve() : new Promise(() => {}),
      pollOnce: async () => {},
      deleteMutation: db.deleteMutation,
      setMutationRefreshing: db.setMutationRefreshing,
      setMutationState: db.setMutationState,
      scheduleRecovery: () => {},
    }, 60_000);
    for (let waited = 0; executed.length < 4 && waited < 2_000; waited += 10) await Bun.sleep(10);
    console.log(JSON.stringify({ executed }));
    process.exit(0);
  `;

  try {
    const child = Bun.spawn([Bun.which("bun") ?? "bun", "-e", scenario], {
      env: { ...Bun.env, COCKPIT_DATA_DIR: dataDir, COCKPIT_MOCK: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(stderr);
    // A verdict reads no cache, so it follows the agent's edit on its PR at once; a second edit reads the first's
    // cache and waits for it, while another PR's write never does.
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({ executed: ["edit", "verdict", "otherEdit", "other"] });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("inbox flags an open PR only while its latest merge attempt has failed", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pr-cockpit-merge-failure-"));
  const scenario = `
    const db = await import(${JSON.stringify(new URL("./db.ts", import.meta.url).href)});
    const { discardMutation, processMutation } = await import(${JSON.stringify(new URL("./mutations.ts", import.meta.url).href)});
    const { buildFetchHandler } = await import(${JSON.stringify(new URL("./http.ts", import.meta.url).href)});
    const repo = "fixture/cockpit";
    for (const number of [201, 202]) {
      db.db.query(\`INSERT INTO prs (
        repo, number, state, is_draft, title, author, base_ref, head_ref, head_sha,
        updated_at, additions, deletions, changed_files, commit_count, mergeable,
        ci_status, unresolved_count, needs_me_rank, detail_json, fetched_at
      ) VALUES (?, ?, 'OPEN', 0, 'open PR', 'author', 'main', 'feature', ?, ?, 0, 0, 0, 1,
        'MERGEABLE', 'SUCCESS', 0, 0, ?, ?)\`).run(
        repo, number, "a".repeat(40), "2026-09-21T20:00:00Z",
        JSON.stringify({ body: "", comments: { nodes: [] } }), "2026-09-21T20:00:00Z",
      );
    }
    const merge = { kind: "merge", force: false, baseRef: "main", method: "squash", source: "default" };
    const insert = (number, payload) => {
      const id = db.insertMutation({ repo, number, kind: payload.kind, payload_json: JSON.stringify(payload), created_at: new Date().toISOString() });
      return db.listMutationsForPr(repo, number).find((row) => row.id === id);
    };
    const fail = (row, message) => processMutation(row, {
      executeMutation: async () => { throw new Error(message); },
      refreshPr: async () => {},
      pollOnce: async () => {},
      deleteMutation: db.deleteMutation,
      setMutationRefreshing: db.setMutationRefreshing,
      setMutationState: db.setMutationState,
    });
    const handler = buildFetchHandler(4820);
    const flags = async () => {
      const { prs } = await (await handler(new Request("http://127.0.0.1:4820/api/inbox"))).json();
      return Object.fromEntries(prs.map((pr) => [pr.number, pr.mergeFailed]));
    };

    const initial = await flags();
    await fail(insert(202, { kind: "update-branch" }), "update refused");
    const first = insert(201, merge);
    await fail(first, "Pull request is not mergeable");
    const afterFailure = await flags();
    const second = insert(201, merge);
    const whileRetrying = await flags();
    await fail(second, "Required status check is failing");
    const afterSecondFailure = await flags();
    const failedMerges = db.listMutationsForPr(repo, 201).map((row) => row.id);
    discardMutation(second.id);
    const afterDiscard = await flags();
    console.log(JSON.stringify({ initial, afterFailure, whileRetrying, afterSecondFailure, failedMerges, secondId: second.id, afterDiscard }));
  `;

  try {
    const child = Bun.spawn([Bun.which("bun") ?? "bun", "-e", scenario], {
      env: { ...Bun.env, COCKPIT_DATA_DIR: dataDir, COCKPIT_MOCK: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(stderr);
    const result = JSON.parse(stdout.trim());
    expect(result.initial).toEqual({ 201: false, 202: false });
    expect(result.afterFailure).toEqual({ 201: true, 202: false });
    expect(result.whileRetrying).toEqual({ 201: false, 202: false });
    expect(result.afterSecondFailure).toEqual({ 201: true, 202: false });
    expect(result.failedMerges).toEqual([result.secondId]);
    expect(result.afterDiscard).toEqual({ 201: false, 202: false });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a failed merge refreshes the PR detail while keeping the merge failure", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pr-cockpit-merge-failure-refresh-"));
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const scenario = `
    const db = await import(${url("./db.ts")});
    const { mockGithub } = await import(${url("./mockGithub.ts")});
    const { pollOnce, refreshPr } = await import(${url("./poller.ts")});
    const { processMutation } = await import(${url("./mutations.ts")});
    const { buildFetchHandler } = await import(${url("./http.ts")});
    const { setRendererInvalidationPublisher } = await import(${url("./rendererInvalidation.ts")});
    const repo = "fixture/cockpit";
    // Seed what a pre-merge refresh stores while GitHub is still computing mergeability; the
    // fixture GitHub then reports #103 as conflicting and #9301 as unknown, so its refresh fails.
    const seed = (number, fixture) => {
      const detail = { ...mockGithub.detail(repo, fixture), number, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };
      db.db.query(\`INSERT INTO prs (
        repo, number, state, is_draft, title, author, base_ref, head_ref, head_sha,
        updated_at, additions, deletions, changed_files, commit_count, mergeable, merge_state_status,
        ci_status, unresolved_count, needs_me_rank, detail_json, fetched_at
      ) VALUES (?, ?, 'OPEN', 0, ?, 'author', 'main', ?, ?, ?, 0, 0, 0, 1, 'UNKNOWN', 'UNKNOWN',
        'SUCCESS', 0, 0, ?, ?)\`).run(
        repo, number, detail.title, detail.headRefName, detail.headRefOid, detail.updatedAt,
        JSON.stringify(detail), "2026-09-21T20:00:00Z",
      );
    };
    for (const number of [101, 102, 103]) seed(number, number);
    seed(9301, 103);
    const merge = { kind: "merge", force: false, baseRef: "main", method: "squash", source: "default" };
    const insert = (number, payload) => {
      const id = db.insertMutation({ repo, number, kind: payload.kind, payload_json: JSON.stringify(payload), created_at: new Date().toISOString() });
      return db.listMutationsForPr(repo, number).find((row) => row.id === id);
    };
    // Only the GitHub write is replaced: it refuses merges and branch updates and accepts assignments.
    const dependencies = {
      executeMutation: async (row) => {
        if (row.kind === "assign") return false;
        throw new Error(row.kind === "merge" ? "Pull Request is not mergeable" : "update refused");
      },
      refreshPr,
      pollOnce,
      deleteMutation: db.deleteMutation,
      setMutationRefreshing: db.setMutationRefreshing,
      setMutationState: db.setMutationState,
    };
    const invalidated = new Set();
    setRendererInvalidationPublisher((event) => { if (event.type === "pr") invalidated.add(event.number); });
    const handler = buildFetchHandler(4820);
    const mergeable = async (number) =>
      (await (await handler(new Request(\`http://127.0.0.1:4820/api/pr/fixture/cockpit/\${number}?prefetch=1\`))).json()).mergeable;
    const mutations = async (number) =>
      (await (await handler(new Request(\`http://127.0.0.1:4820/api/mutations?repo=fixture%2Fcockpit&number=\${number}\`))).json())
        .mutations.map(({ kind, state, error }) => ({ kind, state, error }));

    await processMutation(insert(103, merge), dependencies);
    const conflict = { invalidated: invalidated.has(103), mergeable: await mergeable(103), mutations: await mutations(103) };

    await processMutation(insert(9301, merge), dependencies);
    await processMutation(insert(101, { kind: "assign", logins: ["reviewer-one"] }), dependencies);
    const refreshFailure = { mergeable: await mergeable(9301), mutations: await mutations(9301), nextMutations: await mutations(101) };

    await processMutation(insert(102, { kind: "update-branch" }), dependencies);
    const nonMerge = { invalidated: invalidated.has(102), mergeable: await mergeable(102), mutations: await mutations(102) };
    console.log(JSON.stringify({ conflict, refreshFailure, nonMerge }));
  `;

  try {
    const child = Bun.spawn([Bun.which("bun") ?? "bun", "-e", scenario], {
      env: { ...Bun.env, COCKPIT_DATA_DIR: dataDir, COCKPIT_MOCK: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(stderr);
    const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
    expect(result.conflict).toEqual({
      invalidated: true,
      mergeable: "CONFLICTING",
      mutations: [{ kind: "merge", state: "failed", error: "Error: Pull Request is not mergeable" }],
    });
    // The refresh failure leaves the merge failure in place and the next queued mutation completes.
    expect(result.refreshFailure).toEqual({
      mergeable: "UNKNOWN",
      mutations: [{ kind: "merge", state: "failed", error: "Error: Pull Request is not mergeable" }],
      nextMutations: [],
    });
    expect(result.nonMerge).toEqual({
      invalidated: false,
      mergeable: "UNKNOWN",
      mutations: [{ kind: "update-branch", state: "failed", error: "Error: update refused" }],
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a description checkbox applies to the current GitHub description, not the rendered copy", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pr-cockpit-task-intent-"));
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const report = (cache: string, rows: string[]) => [
    "Checkboxes record approval by each PR's author.",
    "",
    "```md",
    "- [ ] **[FIX]** #101 (@author-one) fenced example",
    "```",
    "",
    ...rows,
    "",
    `<!-- risk-cache:${cache} -->`,
    "",
  ].join("\n");
  // Rendered when the author ticks #101; the report regenerates before the queued write runs.
  const rendered = report("v1 [ ] ünïcødé", ["### Low risk", "- [ ] **[FIX]** #101 (@author-one), *Old reason*", "- [ ] **[FEAT]** #102 (@author-two)", "- [ ] #41-not-a-pr"]);
  const regenerated = report("v2 [ ] 🚀", ["### Medium risk", "- [ ] **[FEAT]** #103 (@author-three)", "- [ ] **[FEAT]** #101 (@author-one), *New reason*", "- [x] **[FEAT]** #102 (@author-two)", "- [ ] #41-not-a-pr"]);
  const scenario = `
    const db = await import(${url("./db.ts")});
    const { seedMockDatabase } = await import(${url("./mockGithub.ts")});
    const { finalizeMutation, processMutation } = await import(${url("./mutations.ts")});
    const { setTasksByKey, taskMarkers } = await import(${url("../shared/taskList.js")});
    const repo = "fixture/cockpit";
    seedMockDatabase(db.db, ${JSON.stringify(dataDir)});
    const setBody = (number, body) => {
      const detail = JSON.parse(db.getPr(repo, number).detail_json);
      db.db.query("UPDATE prs SET detail_json = ? WHERE repo = ? AND number = ?").run(JSON.stringify({ ...detail, body }), repo, number);
    };
    const body = (number) => JSON.parse(db.getPr(repo, number).detail_json).body;
    const tick = async (number, rendered, regenerated, index) => {
      setBody(number, rendered);
      const { key } = taskMarkers(rendered)[index];
      const payload = { kind: "edit-body", body: setTasksByKey(rendered, [{ key, checked: true }]).body, tasks: [{ key, checked: true }] };
      const id = db.insertMutation({ repo, number, kind: "edit-body", payload_json: JSON.stringify(payload), created_at: new Date().toISOString() });
      setBody(number, regenerated);
      await processMutation(db.listMutationsForPr(repo, number).find((row) => row.id === id));
      return { key, body: body(number), mutations: db.listMutationsForPr(repo, number).map(({ state, error }) => ({ state, error })) };
    };
    // GitHub accepted a tick, then the assessment republished with a new cache before the refresh.
    const republished = async (number, published) => {
      const key = "pr:101";
      const payload = { kind: "edit-body", body: setTasksByKey(rendered, [{ key, checked: true }]).body, tasks: [{ key, checked: true }] };
      const id = db.insertMutation({ repo, number, kind: "edit-body", payload_json: JSON.stringify(payload), created_at: new Date().toISOString() });
      const row = db.listMutationsForPr(repo, number).find((candidate) => candidate.id === id);
      db.setMutationRefreshing(id, row.payload_json);
      setBody(number, published);
      await finalizeMutation(row, false, {
        refreshPr: async () => {},
        pollOnce: async () => {},
        deleteMutation: db.deleteMutation,
        setMutationState: db.setMutationState,
        scheduleRecovery: () => {},
      });
      return db.listMutationsForPr(repo, number).map(({ state, error }) => ({ state, error }));
    };
    const rendered = ${JSON.stringify(rendered)};
    const regenerated = ${JSON.stringify(regenerated)};
    const ticked = regenerated.replace("- [ ] **[FEAT]** #101", "- [x] **[FEAT]** #101").replace("v2", "v3");
    console.log(JSON.stringify({
      applied: await tick(101, rendered, regenerated, 0),
      generic: await tick(102, rendered, regenerated, 2),
      missing: await tick(103, rendered, regenerated.replace("**[FEAT]** #101", "**[FEAT]** #104"), 0),
      republishedTicked: await republished(104, ticked),
      republishedUnticked: await republished(105, regenerated),
    }));
  `;

  try {
    const child = Bun.spawn([Bun.which("bun") ?? "bun", "-e", scenario], {
      env: { ...Bun.env, COCKPIT_DATA_DIR: dataDir, COCKPIT_MOCK: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(stderr);
    const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
    // Only #101's marker changes; the new cache, reason, heading and #102's approval survive.
    expect(result.applied).toEqual({
      key: "pr:101",
      body: regenerated.replace("- [ ] **[FEAT]** #101", "- [x] **[FEAT]** #101"),
      mutations: [],
    });
    expect(result.generic).toEqual({
      key: "text:#41-not-a-pr",
      body: regenerated.replace("- [ ] #41-not-a-pr", "- [x] #41-not-a-pr"),
      mutations: [],
    });
    expect(result.missing).toEqual({
      key: "pr:101",
      body: regenerated.replace("**[FEAT]** #101", "**[FEAT]** #104"),
      mutations: [{ state: "failed", error: "Error: Checklist changed on GitHub; discard and reload before ticking again" }],
    });
    // A later publication that keeps the tick confirms it; one that lost it keeps the edit unconfirmed.
    expect(result.republishedTicked).toEqual([]);
    expect(result.republishedUnticked).toEqual([{
      state: "refreshing",
      error: "GitHub accepted edit-body, but cache refresh failed: refreshed cache does not contain the accepted change",
    }]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("checkbox ticks queued during a write share one description update, and later ticks win", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pr-cockpit-task-batch-"));
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const scenario = `
    const db = await import(${url("./db.ts")});
    const { mockGithub, seedMockDatabase } = await import(${url("./mockGithub.ts")});
    const { finalizeMutation, processMutation } = await import(${url("./mutations.ts")});
    const repo = "fixture/cockpit";
    seedMockDatabase(db.db, ${JSON.stringify(dataDir)});
    const checklist = ["Release checklist", "", ...[1, 2, 3, 4, 5].map((step) => "- [ ] Step " + step + " verified")].join("\\n");
    await mockGithub.updatePullRequestBody(repo, 101, checklist);
    const writes = [];
    const write = mockGithub.updatePullRequestBody;
    mockGithub.updatePullRequestBody = (...args) => { writes.push(args[2]); return write(...args); };
    const tick = (step, checked) => db.insertMutation({
      repo, number: 101, kind: "edit-body", created_at: new Date().toISOString(),
      payload_json: JSON.stringify({ kind: "edit-body", body: "preview", tasks: [{ key: "text:Step " + step + " verified", checked }] }),
    });
    const state = () => mockGithub.pullRequestBody(repo, 101).split("\\n").filter((line) => line.startsWith("- [")).map((line) => line[3]).join("");
    const rows = () => db.listMutationsForPr(repo, 101).map(({ id, state }) => ({ id, state }));

    // Four rapid clicks: the first starts writing while the rest queue, including a reversal of the first.
    const first = tick(1, true);
    tick(2, true);
    tick(1, false);
    tick(3, true);
    await processMutation(db.getMutation(first));
    const batched = { writes: writes.length, state: state(), rows: rows() };

    // A tick GitHub accepted but the cache has not confirmed yet is folded into the next write's confirmation.
    const accepted = tick(4, true);
    await write(repo, 101, mockGithub.pullRequestBody(repo, 101).replace("- [ ] Step 4", "- [x] Step 4"));
    const acceptedRow = db.getMutation(accepted);
    db.setMutationRefreshing(accepted, acceptedRow.payload_json);
    const reversal = tick(4, false);
    await processMutation(db.getMutation(reversal));
    await finalizeMutation(acceptedRow, false);
    console.log(JSON.stringify({ batched, superseded: { writes: writes.length, state: state(), rows: rows() } }));
  `;

  try {
    const child = Bun.spawn([Bun.which("bun") ?? "bun", "-e", scenario], {
      env: { ...Bun.env, COCKPIT_DATA_DIR: dataDir, COCKPIT_MOCK: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(stderr);
    const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
    expect(result.batched).toEqual({ writes: 1, state: " xx  ", rows: [] });
    expect(result.superseded).toEqual({ writes: 2, state: " xx  ", rows: [] });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

async function taskRace(checklist: string[], script: string): Promise<Record<string, unknown>> {
  const dataDir = mkdtempSync(join(tmpdir(), "pr-cockpit-task-race-"));
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const scenario = `
    const db = await import(${url("./db.ts")});
    const { mockGithub, seedMockDatabase } = await import(${url("./mockGithub.ts")});
    const { processMutation } = await import(${url("./mutations.ts")});
    const repo = "fixture/cockpit";
    seedMockDatabase(db.db, ${JSON.stringify(dataDir)});
    const write = mockGithub.updatePullRequestBody;
    await write(repo, 101, ${JSON.stringify(checklist.join("\n"))});
    let writes = 0;
    let before = null;
    let after = null;
    mockGithub.updatePullRequestBody = (...args) => {
      if (before) write(repo, 101, before(mockGithub.pullRequestBody(repo, 101)));
      before = null;
      writes++;
      write(...args);
      if (after) write(repo, 101, after(mockGithub.pullRequestBody(repo, 101)));
      after = null;
    };
    const history = mockGithub.pullRequestBodyRevision;
    let reads = [];
    mockGithub.pullRequestBodyRevision = (...args) => {
      const revision = history(...args);
      const rewrite = reads.shift();
      return rewrite ? rewrite(revision) : revision;
    };
    const tick = async (key) => {
      writes = 0;
      const id = db.insertMutation({
        repo, number: 101, kind: "edit-body", created_at: new Date().toISOString(),
        payload_json: JSON.stringify({ kind: "edit-body", body: "preview", tasks: [{ key, checked: true }] }),
      });
      await processMutation(db.getMutation(id));
      const body = mockGithub.pullRequestBody(repo, 101);
      const { error } = db.getMutation(id) ?? {};
      return {
        writes,
        title: body.split("\\n")[0],
        state: body.split("\\n").filter((line) => line.startsWith("- [")).map((line) => line[3]).join(""),
        ...(error ? { error } : {}),
      };
    };
    ${script}
  `;

  try {
    const child = Bun.spawn([Bun.which("bun") ?? "bun", "-e", scenario], {
      env: { ...Bun.env, COCKPIT_DATA_DIR: dataDir, COCKPIT_MOCK: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) throw new Error(stderr);
    return JSON.parse(stdout.trim().split("\n").at(-1)!);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const steps = (count: number) => ["Release checklist", "", ...Array.from({ length: count }, (_, i) => `- [ ] Step ${i + 1} verified`)];

test("a checkbox write keeps description edits that landed between its read and its write", async () => {
  const result = await taskRace(steps(5), `
    // Another author ticks step 2 in the same second as our step 1.
    before = (body) => body.replace("- [ ] Step 2", "- [x] Step 2");
    const concurrentTick = await tick("text:Step 1 verified");
    // A republish rewrites the text and unticks step 1 while our step 3 is in flight.
    before = (body) => body.replace("Release checklist", "Release checklist v2").replace("- [x] Step 1", "- [ ] Step 1");
    const republish = await tick("text:Step 3 verified");
    // A later edit built on ours needs no second write.
    after = (body) => body.replace("- [ ] Step 5", "- [x] Step 5");
    const later = await tick("text:Step 4 verified");
    console.log(JSON.stringify({ concurrentTick, republish, later }));
  `);
  expect(result.concurrentTick).toEqual({ writes: 2, title: "Release checklist", state: "xx   " });
  expect(result.republish).toEqual({ writes: 2, title: "Release checklist v2", state: " xx  " });
  expect(result.later).toEqual({ writes: 1, title: "Release checklist v2", state: " xxxx" });
});

test("a whole-body edit from a stale page changes only the boxes it ticked", async () => {
  const result = await taskRace(["Release checklist", "", "- [ ] #15687 Fix login", "- [ ] #17441 Bump parser", "- [ ] #17913 Retry uploads"], `
    const loaded = mockGithub.pullRequestBody(repo, 101);
    await write(repo, 101, loaded.replace("- [ ] #15687", "- [x] #15687"));
    before = () => loaded.replace("- [ ] #17441", "- [x] #17441");
    const staleBeforeOurs = await tick("pr:17913");

    await write(repo, 101, loaded);
    after = () => loaded.replace("- [ ] #17441", "- [x] #17441");
    const staleAfterOurs = await tick("pr:15687");
    console.log(JSON.stringify({ staleBeforeOurs, staleAfterOurs }));
  `);
  expect(result.staleBeforeOurs).toEqual({ writes: 2, title: "Release checklist", state: "xxx" });
  expect(result.staleAfterOurs).toEqual({ writes: 2, title: "Release checklist", state: "xx " });
});

test("a checkbox write waits for GitHub's edit history to record it and the edit it overwrote", async () => {
  const result = await taskRace(steps(8), `
    const lagging = (revision) => ({ ...revision, edits: revision.edits.slice(2), totalEdits: revision.totalEdits - 2 });
    before = (body) => body.replace("- [ ] Step 2", "- [x] Step 2");
    reads = [null, lagging];
    const unrecorded = await tick("text:Step 1 verified");

    const overwrittenWithout = (fields) => (revision) => ({ ...revision, edits: revision.edits.map((edit, i) => (i === 1 ? { ...edit, ...fields } : edit)) });
    before = (body) => body.replace("- [ ] Step 3", "- [x] Step 3");
    reads = [null, overwrittenWithout({ body: null }), overwrittenWithout({ body: null })];
    const nullDiff = await tick("text:Step 4 verified");

    before = (body) => body.replace("- [ ] Step 5", "- [x] Step 5");
    reads = [null, overwrittenWithout({ body: null, deletedAt: "2026-11-16T16:12:19Z" })];
    const deleted = await tick("text:Step 6 verified");

    before = (body) => body.replace("- [ ] Step 7", "- [x] Step 7");
    reads = [null, lagging, lagging, lagging, lagging];
    const neverRecorded = await tick("text:Step 8 verified");
    console.log(JSON.stringify({ unrecorded, nullDiff, deleted, neverRecorded }));
  `);
  expect(result.unrecorded).toEqual({ writes: 2, title: "Release checklist", state: "xx      " });
  expect(result.nullDiff).toEqual({ writes: 2, title: "Release checklist", state: "xxxx    " });
  expect(result.deleted).toEqual({
    writes: 1,
    title: "Release checklist",
    state: "xxxx x  ",
    error: "Error: A hidden description edit overlapped the checkbox write; reload and check the checklist",
  });
  expect(result.neverRecorded).toEqual({
    writes: 1,
    title: "Release checklist",
    state: "xxxx x x",
    error: "Error: GitHub has not recorded the checkbox write in the description history; reload and check the checklist",
  });
});
