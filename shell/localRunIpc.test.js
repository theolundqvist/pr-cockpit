const { test, expect } = require("bun:test");
const { createTargetResolver, createLocalRunService, registerLocalRunIpc, trustedSender } = require("./localRunIpc");

const oid = "a".repeat(40);
function target(overrides = {}) { return { repo: "example/project", number: 7, headSha: oid, headRef: "feature", headRepo: "example/project", author: "contributor", viewer: "backend-user", state: "OPEN", ...overrides }; }
function metadata() {
  return {
    summary: { ref: "example/project#7", url: "https://github.com/example/project/pull/7", headSha: oid, head: "feature", author: "contributor", state: "OPEN", snapshot: { freshness: "recent", fetchedAt: new Date().toISOString() } },
    detail: { number: 7, url: "https://github.com/example/project/pull/7", headRefOid: oid, headRefName: "feature", headRepository: { nameWithOwner: "example/project" }, author: { login: "contributor" }, viewerLogin: "backend-user", state: "OPEN", localCheckoutPath: "/remote/do-not-execute-here", checkout: "/remote/never-use" },
  };
}
function resolver(data, calls = []) {
  return createTargetResolver("https://cockpit.example.test", async (url, options) => {
    calls.push({ url, options });
    return Response.json(url.includes("/api/agent/") ? data.summary : data.detail);
  });
}

test("remote metadata uses shared fresh reads, verifies source and ignores remote filesystem paths", async () => {
  const calls = [];
  expect(await resolver(metadata(), calls)("example/project", 7)).toEqual(target());
  expect(calls.map((x) => x.url)).toEqual([
    "https://cockpit.example.test/api/agent/pr/example/project/7?format=json&fresh=1&comments=0&body=0",
    "https://cockpit.example.test/api/pr/example/project/7?prefetch=1&view=0",
  ]);
  expect(calls.every((x) => x.options.redirect === "error" && x.options.signal)).toBe(true);
});

test("backend metadata fails closed on stale/outdated/mismatched snapshots and forks", async () => {
  const mutations = [
    (d) => { d.summary.snapshot.freshness = "outdated"; },
    (d) => { d.summary.snapshot.fetchedAt = new Date(Date.now() - 600_000).toISOString(); },
    (d) => { d.summary.snapshot.newerActivityAt = new Date().toISOString(); },
    (d) => { d.summary.snapshot.refreshError = "private raw error"; },
    (d) => { d.detail.headRefOid = "b".repeat(40); },
    (d) => { d.detail.author.login = "someone-else"; },
    (d) => { d.detail.headRepository.nameWithOwner = "fork/project"; },
    (d) => { d.detail.url = "https://git.example.test/example/project/pull/7"; },
    (d) => { d.detail.number = 8; },
    (d) => { d.detail.viewerLogin = null; },
    (d) => { d.detail.state = d.summary.state = "MERGED"; },
  ];
  for (const mutate of mutations) {
    const data = metadata(); mutate(data);
    await expect(resolver(data)("example/project", 7)).rejects.toThrow();
  }
});

test("metadata validation rejects path injection without any backend call", async () => {
  const calls = [];
  await expect(resolver(metadata(), calls)("../project", 7)).rejects.toThrow();
  await expect(resolver(metadata(), calls)("example/project", "7")).rejects.toThrow();
  expect(calls).toHaveLength(0);
});

function sender(url = "https://cockpit.example.test/#/") {
  const mainFrame = { url };
  const contents = { mainFrame, getURL: () => url, isDestroyed: () => false };
  return { sender: contents, senderFrame: mainFrame };
}
test("IPC permits only owned main frames on exact backend origin", () => {
  const event = sender();
  expect(trustedSender(event, "https://cockpit.example.test", () => true)).toBe(true);
  expect(trustedSender({ ...event, senderFrame: { url: event.senderFrame.url } }, "https://cockpit.example.test", () => true)).toBe(false);
  expect(trustedSender(event, "https://cockpit.example.test", () => false)).toBe(false);
  expect(trustedSender(sender("https://other.example.test/"), "https://cockpit.example.test", () => true)).toBe(false);
  expect(trustedSender({ sender: null }, "https://cockpit.example.test", () => true)).toBe(false);
});

function serviceFixture(options = {}) {
  const calls = [];
  const profile = { repo: "example/project", sourcePath: "/developer/checkout", checkoutId: "12345678-1234-4123-a123-123456789abc" };
  let settings = { enabled: false, profile: null };
  const store = {
    read: () => settings,
    settings: () => ({ enabled: settings.enabled, configured: !!settings.profile }),
    save(next) { settings = next; return this.settings(); },
  };
  let runnerOptions;
  let state = { state: "stopped", followUpdates: false };
  const runner = {
    status: () => state,
    start: async (input) => { calls.push(["start", input]); await runnerOptions.resolveTarget(input.repo, input.number); state = { state: "running", ...input, runningOid: oid }; return state; },
    stop: async () => { calls.push(["stop"]); state = { state: "stopped", followUpdates: false }; return state; },
    dispose: async () => { calls.push(["dispose"]); await runner.stop(); },
    sync: async () => { calls.push(["sync"]); return state; },
    setFollow: async (value) => { calls.push(["follow", value]); state = { ...state, followUpdates: value }; return state; },
  };
  const service = createLocalRunService({
    root: "/local/shell/local-run", store,
    createRunner: (opts) => { calls.push(["create", opts.root]); runnerOptions = opts; return runner; },
    pickFolder: async () => { calls.push(["pick"]); return "/developer/checkout"; },
    inspect: async () => profile,
    resolveTarget: async () => { calls.push(["resolve"]); return target(); },
    confirm: async (t, follow) => { calls.push(["confirm", t, follow]); return { accepted: true, followUpdates: false }; },
    ...options,
  });
  return { service, calls, runner, store, profile, runnerOptions: () => runnerOptions,
    setup: async () => { await service.configure(); await service.setEnabled(true); calls.splice(0); } };
}
const start = { repo: "example/project", number: 7, consent: true, followUpdates: false };

test("disabled feature does no background work and never creates a runner on launch", async () => {
  const f = serviceFixture();
  expect(f.service.getSettings()).toEqual({ enabled: false, configured: false });
  expect(f.service.status()).toEqual({ state: "stopped", followUpdates: false });
  await expect(f.service.start(start)).rejects.toThrow("Enable");
  await expect(f.service.sync()).rejects.toThrow("Enable");
  expect(f.calls).toEqual([]);
});

test("native trust binds exact backend target and controls initial follow, independent of renderer", async () => {
  const f = serviceFixture({ confirm: async () => ({ accepted: true, followUpdates: true }) });
  await f.setup();
  const state = await f.service.start(start);
  expect(state.followUpdates).toBe(true);
  expect(f.calls).toContainEqual(["create", "/local/shell/local-run/sessions/12345678-1234-4123-a123-123456789abc"]);
  expect(f.calls.find((c) => c[0] === "start")[1].followUpdates).toBe(true);
  expect(f.runnerOptions().profile.sourcePath).toBe("/developer/checkout");
  expect(typeof f.runnerOptions().validateCheckout).toBe("function");
});

test("native decline starts nothing; renderer may not inject commands, paths or source heads", async () => {
  const f = serviceFixture({ confirm: async () => ({ accepted: false }) });
  await f.setup();
  expect((await f.service.start(start)).state).toBe("stopped");
  expect(f.calls.some((c) => c[0] === "create")).toBe(false);
  await expect(f.service.start({ ...start, command: "echo unsafe" })).rejects.toThrow();
  await expect(f.service.start({ ...start, headSha: oid })).rejects.toThrow();
  await expect(f.service.start({ ...start, consent: false })).rejects.toThrow();
});

test("stop during confirmation prevents all later clone/start work", async () => {
  let finish;
  const f = serviceFixture({ confirm: () => new Promise((resolve) => { finish = resolve; }) });
  await f.setup();
  const pending = f.service.start(start);
  await new Promise((r) => setTimeout(r, 0));
  await f.service.stop();
  finish({ accepted: true, followUpdates: true });
  expect((await pending).state).toBe("stopped");
  expect(f.calls.some((c) => c[0] === "create")).toBe(false);
});

test("changed head after confirmation cannot launch and changed source cannot auto-follow", async () => {
  let resolves = 0;
  const f = serviceFixture({ resolveTarget: async () => target({ headSha: ++resolves === 1 ? oid : "b".repeat(40) }) });
  await f.setup();
  await expect(f.service.start(start)).rejects.toThrow("changed after confirmation");
  let author = "contributor";
  const g = serviceFixture({ resolveTarget: async () => target({ author }) });
  await g.setup(); await g.service.start(start);
  author = "different-author";
  await expect(g.runnerOptions().resolveTarget("example/project", 7)).rejects.toThrow("changed after confirmation");
});

test("enabling follow requires native consent; disabling stops and releases owned processes", async () => {
  let confirmations = 0;
  const f = serviceFixture({ confirm: async (_target, follow) => { confirmations++; return { accepted: true, followUpdates: follow }; } });
  await f.setup();
  await f.service.start(start);
  expect((await f.service.setFollow(true)).followUpdates).toBe(true);
  expect(confirmations).toBe(2);
  await f.service.setFollow(false);
  expect(confirmations).toBe(2);
  expect(await f.service.setEnabled(false)).toEqual({ enabled: false, configured: true });
  expect(f.calls).toContainEqual(["dispose"]);
  expect(f.service.status().state).toBe("stopped");
  await expect(f.service.sync()).rejects.toThrow("Enable");
});

test("IPC never forwards raw exceptions/credentials and removes all handlers", async () => {
  const handlers = new Map();
  const unregister = registerLocalRunIpc({ ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: (name) => handlers.delete(name) }, service: { start: async () => { throw new Error("TOKEN=secret /private/path"); } }, serverOrigin: "https://cockpit.example.test", ownsContents: () => true });
  expect(handlers.size).toBe(8);
  await expect(handlers.get("cockpit:local-run:start")(sender(), start)).rejects.toThrow("Local run could not complete");
  await expect(handlers.get("cockpit:local-run:start")(sender("https://evil.example/"), start)).rejects.toThrow("main Cockpit frame");
  unregister(); expect(handlers.size).toBe(0);
});


test("same active PR start is idempotent and cannot implicitly enable following", async () => {
  const f = serviceFixture();
  await f.setup(); await f.service.start(start);
  f.calls.splice(0);
  expect((await f.service.start({ ...start, followUpdates: true })).followUpdates).toBe(false);
  expect(f.calls).toEqual([]);
});


test("reselecting a project switches to a new independent checkout root without deleting the old one", async () => {
  let generation = 0;
  const f = serviceFixture({ inspect: async () => ({ repo: "example/project", sourcePath: "/developer/checkout", checkoutId: ++generation === 1 ? "12345678-1234-4123-a123-123456789abc" : "87654321-4321-4321-b321-abcdef123456" }) });
  await f.setup(); await f.service.start(start);
  await f.service.configure();
  expect(f.calls).toContainEqual(["dispose"]);
  await f.service.start(start);
  expect(f.calls.filter((c) => c[0] === "create")).toEqual([
    ["create", "/local/shell/local-run/sessions/12345678-1234-4123-a123-123456789abc"],
    ["create", "/local/shell/local-run/sessions/87654321-4321-4321-b321-abcdef123456"],
  ]);
});


test("age-only outdated metadata waits for shared background refresh before trusting current head", async () => {
  const data = metadata();
  let agentReads = 0;
  const waits = [];
  const signals = [];
  const resolve = createTargetResolver("https://cockpit.example.test", async (url, options) => {
    signals.push(options.signal);
    if (!url.includes("/api/agent/")) return Response.json(data.detail);
    if (++agentReads === 1) return Response.json({ ...data.summary, snapshot: { freshness: "outdated", fetchedAt: new Date(Date.now() - 600_000).toISOString() } });
    return Response.json(data.summary);
  }, Date.now, { wait: async (ms) => { waits.push(ms); } });
  expect(await resolve("example/project", 7)).toEqual(target());
  expect(agentReads).toBe(2);
  expect(waits).toEqual([1000]);
  expect(signals.every((signal) => signal === signals[0])).toBe(true);
});

test("age-only metadata retries are bounded and never accept outdated code", async () => {
  const data = metadata();
  data.summary.snapshot = { freshness: "outdated", fetchedAt: new Date(Date.now() - 600_000).toISOString() };
  let reads = 0;
  const waits = [];
  const resolve = createTargetResolver("https://cockpit.example.test", async () => { reads++; return Response.json(data.summary); }, Date.now, { wait: async (ms) => { waits.push(ms); } });
  await expect(resolve("example/project", 7)).rejects.toThrow("has not confirmed");
  expect(reads).toBe(4);
  expect(waits).toEqual([1000, 2000, 4000]);
  reads = 0;
  data.summary.snapshot.refreshError = "outage";
  await expect(resolve("example/project", 7)).rejects.toThrow("has not confirmed");
  expect(reads).toBe(1);
});
