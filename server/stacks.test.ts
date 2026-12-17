import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const server = new URL("./", import.meta.url);
const moduleUrl = (path: string) => JSON.stringify(new URL(path, server).href);

test("GitHub stacks are looked up, linked, and merged only at their reviewed heads", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pr-cockpit-stacks-"));
  const scenario = String.raw`
    const db = await import(${moduleUrl("./db.ts")});
    const { awaitStackMerge, linkStack, lookupStack, planStackMerge, startStackMerge } = await import(${moduleUrl("./stacks.ts")});
    const { enqueueMutation } = await import(${moduleUrl("./mutations.ts")});
    const { buildFetchHandler } = await import(${moduleUrl("./http.ts")});
    const repo = "fixture/app";
    const sha = (letter) => letter.repeat(40);
    const layer = (position, number, head, base, changes = {}) => ({
      position,
      pullRequest: {
        number, title: "Layer " + position, url: "https://github.com/fixture/app/pull/" + number, state: "OPEN", isDraft: false,
        headRefName: "layer-" + position, headRefOid: sha(head), baseRefName: base, mergeStateStatus: "CLEAN",
        isInMergeQueue: false, isMergeQueueEnabled: false, ...changes,
      },
    });
    const stackOf = (number, layers) => ({ number, baseRefName: "main", entries: { totalCount: layers.length, nodes: layers } });
    const clean = () => stackOf(900, [layer(1, 101, "a", "main"), layer(2, 102, "b", "layer-1"), layer(3, 103, "c", "layer-2"), layer(4, 104, "d", "layer-3")]);
    const reviewed = { stack: 900, baseRef: "main", method: "squash", layers: [{ number: 101, headSha: sha("a") }, { number: 102, headSha: sha("b") }, { number: 103, headSha: sha("c") }] };

    const github = { stacks: {}, submit: null, results: [], calls: [] };
    const everyPr = (stack) => { for (const number of [101, 102, 103, 104, 105, 106]) github.stacks[number] = stack; };
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(String(init.body)) : null;
      if (url.pathname === "/user") return Response.json({ login: "viewer", id: 1 });
      if (url.pathname === "/graphql" && body.query.includes("stack {")) {
        github.calls.push("QUERY stack");
        const repository = {};
        for (const [, alias, number] of body.query.matchAll(/(pr\d+): pullRequest\(number: (\d+)\)/g)) repository[alias] = { stack: github.stacks[number] ?? null };
        return Response.json({ data: { repository } });
      }
      github.calls.push(method + " " + url.pathname + (body ? " " + JSON.stringify(body) : ""));
      if (method === "PUT" && url.pathname.endsWith("/merge-async")) return github.submit();
      if (method === "GET" && url.pathname.includes("/merge-async/")) return github.results.shift()();
      if (method === "POST" && url.pathname.includes("/stacks")) return Response.json({}, { status: 201 });
      return Response.json({ message: "unexpected request" }, { status: 500 });
    };
    const writes = () => github.calls.filter((call) => !call.startsWith("QUERY") && !call.startsWith("GET"));
    const reset = (stack = clean()) => { everyPr(stack); github.calls = []; github.results = []; github.submit = () => Response.json({ status: "pending", details: { message: "Merge request enqueued.", uuid: "uuid-1", merge_method: "squash", merge_action: "default", expected_head_sha: sha("c") } }, { status: 202 }); };
    const refusal = async (work) => { try { await work(); return null; } catch (error) { return error.message; } };
    const changed = (edit) => { const stack = clean(); edit(stack.entries.nodes); stack.entries.totalCount = stack.entries.nodes.length; return stack; };
    const out = {};

    reset();
    const { stack } = await lookupStack(repo, 103, "agent read");
    await lookupStack(repo, 101, "agent read");
    out.sharedLookupReads = github.calls.length;
    await lookupStack(repo, 101, "agent read", true);
    out.freshLookupReads = github.calls.length;
    out.gitlab = (await lookupStack("gitlab.com/group/app", 1, "agent read")).stack;
    out.readsAfterGitlab = github.calls.length;
    out.view = { number: stack.number, url: stack.url, baseRef: stack.baseRef, mergeQueue: stack.mergeQueue, third: stack.layers[2] };
    out.plan = planStackMerge(stack, 103);
    out.plan.layers = out.plan.layers.map((entry) => entry.number);

    out.refusals = {};
    const tampered = {
      lowerHeadMoved: changed((nodes) => { nodes[0].pullRequest.headRefOid = sha("e"); }),
      chosenHeadMoved: changed((nodes) => { nodes[2].pullRequest.headRefOid = sha("e"); }),
      layerInserted: changed((nodes) => { nodes.splice(1, 0, layer(2, 105, "f", "layer-1")); }),
      layerMerged: changed((nodes) => { nodes[0].pullRequest.state = "MERGED"; }),
      otherStack: { ...clean(), number: 901 },
      otherBase: { ...clean(), baseRefName: "release" },
      lowerDraft: changed((nodes) => { nodes[1].pullRequest.isDraft = true; }),
      lowerClosed: changed((nodes) => { nodes[0].pullRequest.state = "CLOSED"; }),
      chosenMerged: changed((nodes) => { for (const node of nodes.slice(0, 3)) node.pullRequest.state = "MERGED"; }),
      unstacked: null,
    };
    for (const [name, state] of Object.entries(tampered)) {
      reset(state);
      out.refusals[name] = { error: await refusal(() => startStackMerge(repo, 103, reviewed)), writes: writes() };
    }

    reset();
    out.accepted = { uuid: await startStackMerge(repo, 103, reviewed), writes: writes() };
    reset();
    out.override = { uuid: await startStackMerge(repo, 103, { ...reviewed, bypassRules: true }), writes: writes() };
    reset(changed((nodes) => { nodes[0].pullRequest.isMergeQueueEnabled = true; }));
    github.submit = () => Response.json({ status: "enqueued", details: { message: "Pull request was added to the merge queue." } });
    out.queued = { uuid: await startStackMerge(repo, 103, reviewed), writes: writes() };
    reset(changed((nodes) => { nodes[0].pullRequest.state = "MERGED"; nodes[0].pullRequest.isMergeQueueEnabled = true; }));
    github.submit = () => Response.json({ status: "enqueued", details: { message: "Pull request was added to the merge queue." } });
    out.queuedAfterBottomMerged = (await startStackMerge(repo, 103, { ...reviewed, layers: reviewed.layers.slice(1) }), writes());
    reset(changed((nodes) => { nodes[0].pullRequest.state = "MERGED"; }));
    out.afterBottomMerged = {
      uuid: await startStackMerge(repo, 103, { ...reviewed, layers: reviewed.layers.slice(1) }),
      writes: writes(),
    };

    const existing = (details) => () => Response.json({ status: "pending", details: { message: "exists", uuid: "uuid-0", merge_action: "default", ...details } }, { status: 409 });
    reset();
    github.submit = existing({ merge_method: "squash", expected_head_sha: sha("c") });
    out.adopted = await startStackMerge(repo, 103, reviewed);
    github.submit = existing({ merge_method: "squash", expected_head_sha: sha("e") });
    out.otherHeadRunning = await refusal(() => startStackMerge(repo, 103, reviewed));
    github.submit = existing({ merge_method: "rebase", expected_head_sha: sha("c") });
    out.otherMethodRunning = await refusal(() => startStackMerge(repo, 103, reviewed));
    github.submit = () => Response.json({ status: "failed", details: { message: "Pull request is a draft." } }, { status: 400 });
    out.notReady = await refusal(() => startStackMerge(repo, 103, reviewed));
    reset(changed((nodes) => { nodes[1].pullRequest.mergeStateStatus = "BLOCKED"; }));
    github.results = [() => Response.json({ status: "failed", details: { message: "Repository rule violations found." } })];
    const blockedUuid = await startStackMerge(repo, 103, reviewed);
    out.blockedByRules = { error: await refusal(() => awaitStackMerge(repo, 103, blockedUuid, () => true)), writes: writes() };
    reset();
    github.submit = () => Response.json({ message: "Not Found" }, { status: 404 });
    out.unavailable = { error: await refusal(() => startStackMerge(repo, 103, reviewed)), writes: writes() };

    const result = (status, message, code = 200) => () => Response.json(status ? { status, details: { message, uuid: "uuid-1" } } : { message }, { status: code });
    reset();
    github.results = [result("pending", "Merge request is in progress."), result("merged", "Pull request was merged.")];
    await awaitStackMerge(repo, 103, "uuid-1", () => true);
    out.polls = [...github.calls];
    github.results = [result("failed", "Merge conflict: the pull request could not be merged.")];
    out.conflict = await refusal(() => awaitStackMerge(repo, 103, "uuid-1", () => true));
    github.results = [result(null, "Not Found", 404)];
    out.expired = await refusal(() => awaitStackMerge(repo, 103, "uuid-1", () => true));

    out.links = {};
    const link = async (name, stacks, pullRequests) => {
      github.stacks = stacks;
      github.calls = [];
      out.links[name] = { error: await refusal(() => linkStack(repo, pullRequests)), writes: writes() };
    };
    const pair = stackOf(900, [layer(1, 101, "a", "main"), layer(2, 102, "b", "layer-1")]);
    await link("create", {}, [101, 102, 103]);
    await link("extend", { 101: pair, 102: pair }, [101, 102, 103, 104]);
    await link("current", { 101: pair, 102: pair }, [101, 102]);
    await link("reorder", { 101: pair, 102: pair }, [102, 101, 103]);
    await link("shorten", { 101: pair, 102: pair }, [102, 103]);
    await link("twoStacks", { 101: pair, 102: pair, 103: stackOf(901, [layer(1, 103, "c", "main"), layer(2, 104, "d", "layer-3")]) }, [101, 102, 103]);

    const enqueue = (number, payload) => refusal(() => enqueueMutation({ repo, number, payload }));
    out.queue = {
      force: await enqueue(103, { kind: "stack-merge", ...reviewed, force: true }),
      missingHead: await enqueue(103, { kind: "stack-merge", ...reviewed, layers: [{ number: 103 }] }),
      wrongLayer: await enqueue(102, { kind: "stack-merge", ...reviewed }),
      linkNotBottom: await enqueue(102, { kind: "stack-link", pullRequests: [101, 102] }),
      linkOne: await enqueue(101, { kind: "stack-link", pullRequests: [101] }),
      gitlab: await refusal(() => enqueueMutation({ repo: "gitlab.com/group/app", number: 103, payload: { kind: "stack-merge", ...reviewed } })),
    };

    const handler = buildFetchHandler(4820);
    const cli = (path, payload) => handler(new Request("http://127.0.0.1:4820/api/agent/pr/fixture/app/" + path, payload === undefined ? {} : {
      method: "POST",
      headers: { "content-type": "application/json", "x-pr-cockpit-cli": "1" },
      body: JSON.stringify({ payload }),
    }));
    const cache = (number, head) => db.upsertCachedPrDetail({ repo, number, head_sha: sha(head), detail_json: "{}", fetched_at: new Date().toISOString() });
    const settled = async (response) => {
      const { id } = await response.json();
      for (let waited = 0; ; waited += 20) {
        const row = db.listMutationsForPr(repo, 103).find((candidate) => candidate.id === id);
        if (!row) return { state: "completed" };
        if (row.state === "failed" || waited > 30_000) {
          db.deleteMutation(id);
          return { state: row.state, error: row.error, request: JSON.parse(row.payload_json).request ?? null };
        }
        await Bun.sleep(20);
      }
    };
    reset();
    cache(103, "c");
    out.unreadLayer = await (await cli("103/mutations", { kind: "stack-merge" })).json();
    cache(101, "a");
    cache(102, "f");
    out.forced = await (await cli("103/mutations", { kind: "stack-merge", force: true })).json();
    github.results = [result("merged", "Pull request was merged.")];
    const staleReview = await cli("103/mutations", { kind: "stack-merge" });
    out.staleReview = staleReview.status;
    out.staleReviewOutcome = { ...await settled(staleReview), writes: writes() };
    cache(102, "b");
    github.results = [result("pending", "Merge request is in progress."), result("failed", "Required status check is expected.")];
    const reviewedMerge = await cli("103/mutations", { kind: "stack-merge", method: "rebase" });
    out.reviewed = reviewedMerge.status;
    out.reviewedOutcome = { ...await settled(reviewedMerge), writes: writes() };
    reset();
    out.read = await (await cli("102/stack?format=json")).json();
    out.read = { position: out.read.stack.position, size: out.read.stack.size, mergeThrough: out.read.stack.mergeThrough };
    out.markdown = await (await cli("102/stack")).text();
    console.log(JSON.stringify(out));
  `;
  try {
    const child = Bun.spawn([process.execPath, "-e", scenario], {
      env: { ...Bun.env, COCKPIT_DATA_DIR: dataDir, HOME: dataDir, XDG_CONFIG_HOME: dataDir, COCKPIT_GH_BIN: "/bin/echo", COCKPIT_MOCK: "", COCKPIT_MOCK_DATA: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (exitCode !== 0) throw new Error(stderr);
    const out = JSON.parse(stdout.trim().split("\n").at(-1)!);
    const sha = (letter: string) => letter.repeat(40);
    const direct = (method: string) => `PUT /repos/fixture/app/pulls/103/merge-async ${JSON.stringify({ merge_action: "default", sha: sha("c"), merge_method: method })}`;
    const queue = `PUT /repos/fixture/app/pulls/103/merge-async ${JSON.stringify({ merge_action: "default", sha: sha("c") })}`;

    expect([out.sharedLookupReads, out.freshLookupReads, out.gitlab, out.readsAfterGitlab]).toEqual([1, 2, null, 2]);
    expect(out.view).toEqual({
      number: 900, url: "https://github.com/fixture/app/stack/900", baseRef: "main", mergeQueue: false,
      third: {
        position: 3, number: 103, title: "Layer 3", url: "https://github.com/fixture/app/pull/103", state: "OPEN", draft: false,
        headRef: "layer-3", headSha: sha("c"), baseRef: "layer-2", mergeState: "CLEAN", queued: false,
      },
    });
    expect(out.plan).toEqual({ layers: [101, 102, 103], blocker: null });

    expect(out.refusals).toEqual({
      lowerHeadMoved: { error: "#101 head moved from aaaaaaa to eeeeeee; review the new head before merging", writes: [] },
      chosenHeadMoved: { error: "#103 head moved from ccccccc to eeeeeee; review the new head before merging", writes: [] },
      layerInserted: { error: "The stack below #103 changed; review it again before merging", writes: [] },
      layerMerged: { error: "The stack below #103 changed; review it again before merging", writes: [] },
      otherStack: { error: "The stack below #103 changed; review it again before merging", writes: [] },
      otherBase: { error: "The stack below #103 changed; review it again before merging", writes: [] },
      lowerDraft: { error: "#102 is a draft", writes: [] },
      lowerClosed: { error: "#101 is closed", writes: [] },
      chosenMerged: { error: "#103 is already merged", writes: [] },
      unstacked: { error: "#103 is not in a GitHub stack", writes: [] },
    });

    expect(out.accepted).toEqual({ uuid: "uuid-1", writes: [direct("squash")] });
    expect(out.override).toEqual({ uuid: "uuid-1", writes: [`PUT /repos/fixture/app/pulls/103/merge-async ${JSON.stringify({ merge_action: "default", sha: sha("c"), bypass_rules: true, merge_method: "squash" })}`] });
    expect(out.queued).toEqual({ uuid: null, writes: [queue] });
    expect(out.queuedAfterBottomMerged).toEqual([queue]);
    expect(out.afterBottomMerged).toEqual({ uuid: "uuid-1", writes: [direct("squash")] });
    expect(out.adopted).toBe("uuid-0");
    expect(out.otherHeadRunning).toBe("GitHub is already running a merge request with other options for this stack");
    expect(out.otherMethodRunning).toBe(out.otherHeadRunning);
    expect(out.notReady).toBe("GitHub did not merge the stack: Pull request is a draft.");
    expect(out.blockedByRules).toEqual({ error: "GitHub did not merge the stack: Repository rule violations found.", writes: [direct("squash")] });
    expect(out.unavailable.error).toContain("merge-async failed: 404");
    expect(out.unavailable.writes).toEqual([direct("squash")]);
    expect(out.polls).toEqual(Array(2).fill("GET /repos/fixture/app/pulls/103/merge-async/uuid-1"));
    expect(out.conflict).toBe("GitHub did not merge the stack: Merge conflict: the pull request could not be merged.");
    expect(out.expired).toBe("GitHub no longer has this stack merge request");

    expect(out.links).toEqual({
      create: { error: null, writes: [`POST /repos/fixture/app/stacks ${JSON.stringify({ pull_requests: [101, 102, 103] })}`] },
      extend: { error: null, writes: [`POST /repos/fixture/app/stacks/900/add ${JSON.stringify({ pull_requests: [103, 104] })}`] },
      current: { error: null, writes: [] },
      reorder: { error: "Stack #900 is #101, #102; list those first, then the pull requests to add on top", writes: [] },
      shorten: { error: "Stack #900 is #101, #102; list those first, then the pull requests to add on top", writes: [] },
      twoStacks: { error: "These pull requests are in stacks #900 and #901; a link extends one stack", writes: [] },
    });

    expect(out.queue).toEqual({
      force: "a stack merge cannot bypass merge requirements",
      missingHead: "a stack merge requires the stack, its base, a method, and the reviewed head of every layer",
      wrongLayer: "a stack merge is filed on the layer it merges through",
      linkNotBottom: "a stack link is filed on its bottom pull request",
      linkOne: "linking a stack requires two or more distinct pull request numbers, bottom to top",
      gitlab: "Stacks require a GitHub repository.",
    });

    expect(out.unreadLayer).toEqual({ error: "Read fixture/app#101 in Cockpit before merging its stack" });
    expect(out.forced).toEqual({ error: "a stack merge cannot bypass merge requirements" });
    expect(out.staleReview).toBe(201);
    expect(out.staleReviewOutcome).toEqual({
      state: "failed", error: "Error: #102 head moved from fffffff to bbbbbbb; review the new head before merging", request: null, writes: [],
    });
    expect(out.reviewed).toBe(201);
    expect(out.reviewedOutcome).toEqual({
      state: "failed", error: "GitHub did not merge the stack: Required status check is expected.", request: { uuid: "uuid-1" }, writes: [direct("rebase")],
    });
    expect(out.read).toEqual({
      position: 2, size: 4,
      mergeThrough: { layers: [{ number: 101, headSha: sha("a") }, { number: 102, headSha: sha("b") }], method: "squash", blocker: null },
    });
    expect(out.markdown).toBe([
      "# Stack #900 into main",
      "https://github.com/fixture/app/stack/900",
      "",
      "1. #101 · OPEN CLEAN · layer-1 aaaaaaa · Layer 1",
      "2. #102 (this PR) · OPEN CLEAN · layer-2 bbbbbbb · Layer 2",
      "3. #103 · OPEN CLEAN · layer-3 ccccccc · Layer 3",
      "4. #104 · OPEN CLEAN · layer-4 ddddddd · Layer 4",
      "",
      "Merging through #102 lands #101, #102 in main via squash, or nothing if GitHub rejects any layer",
      "",
    ].join("\n"));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 60_000);
