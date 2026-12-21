const { afterEach, expect, test } = require("bun:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createLocalPrRunner } = require("./localPrRunner");
const { LocalRunBlocked } = require("./localPrCheckout");

const cleanups = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const source = await fs.mkdtemp(path.join(os.tmpdir(), "cockpit-working-project-"));
  cleanups.push(() => fs.rm(source, { recursive: true, force: true }));
  await fs.writeFile(path.join(source, "package.json"), JSON.stringify({ scripts: { "desktop:staging": "fixture", "native:rebuild": "fixture" } }));
  await fs.writeFile(path.join(source, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  await fs.mkdir(path.join(source, "node_modules"));
  await fs.writeFile(path.join(source, "node_modules", "existing-native-build"), "keep");
  let target = { repo: "example/project", number: 7, headSha: "a".repeat(40), headRef: "feature/settings", headRepo: "example/project", author: "developer", state: "OPEN" };
  const preparations = [];
  const invocations = [];
  const active = [];
  let localEdits = false;
  let activeFailure;
  let prepareFailure;
  let beforePrepare = async () => {};
  const children = new Set();
  function terminate(child) { if (!child.settled) { child.settled = true; child.resolve({ failure: new Error("fixture stopped") }); } children.delete(child); }
  const processes = {
    async run(command, args) { invocations.push({ command, args }); throw new Error("No setup commands permitted in working checkout"); },
    launch(command, args, options) {
      invocations.push({ command, args, options });
      let resolve;
      const exited = new Promise((done) => { resolve = done; });
      const child = { settled: false, exited, resolve };
      children.add(child); return child;
    },
    terminate,
    async stop() { for (const child of children) terminate(child); },
  };
  const checkout = {
    async prepare(input) {
      preparations.push(input); await beforePrepare(input);
      if (prepareFailure) throw prepareFailure;
      // Even if a mismatched adapter asks for setup, project mode must never
      // install or force-build into the developer's chosen working folder.
      return { path: source, branch: input.headRef, includesLocalChanges: localEdits, needsInstall: true, needsNativeRebuild: true,
        installed() { throw new Error("Unexpected install"); }, rebuilt() { throw new Error("Unexpected rebuild"); } };
    },
    async assertActive(input) { active.push(input); if (activeFailure) throw activeFailure; return { includesLocalChanges: localEdits }; },
  };
  const runner = createLocalPrRunner({ root: path.join(source, "unused-managed"),
    profile: { checkoutMode: "project", sourcePath: source, repo: "example/project", packageManager: "pnpm", script: "desktop:staging", nativeRebuildScript: "native:rebuild", readinessUrl: "http://127.0.0.1:48331/", env: {} },
    checkout, processes, resolveTarget: async () => target, validateCheckout: async (_profile, dir) => expect(dir).toBe(source),
    checkPort: async () => true, probeReady: async () => true });
  cleanups.push(() => runner.dispose());
  return { source, runner, preparations, invocations, active,
    start: () => runner.start({ repo: target.repo, number: target.number, consent: true, followUpdates: true }),
    edit: (value) => { localEdits = value; }, advance: () => { target = { ...target, headSha: "b".repeat(40) }; },
    changeBranch: () => { activeFailure = new LocalRunBlocked("Your project branch changed. Following stopped."); },
    blockSetup: () => { prepareFailure = new LocalRunBlocked("This update changes the project setup. Update it in your normal project workflow before running again."); },
    beforePrepare: (fn) => { beforePrepare = fn; },
  };
}

test("launches normal staging command in existing folder without clone/install/native setup", async () => {
  const f = await fixture();
  const result = await f.start();
  expect(result.state).toBe("running");
  expect(result.checkoutMode).toBe("project");
  expect(result.branch).toBe("feature/settings");
  expect(f.preparations[0].headRef).toBe("feature/settings");
  expect(f.preparations[0].follow).toBe(false);
  expect(f.invocations).toHaveLength(1);
  expect(f.invocations[0].args).toEqual(["--config.enable-pre-post-scripts=false", "run", "desktop:staging"]);
  expect(f.invocations[0].options.cwd).toBe(f.source);
  expect(await fs.readFile(path.join(f.source, "node_modules/existing-native-build"), "utf8")).toBe("keep");
});

test("marks local edits honestly and passes follow semantics without setup commands", async () => {
  const f = await fixture(); f.edit(true);
  expect((await f.start()).includesLocalChanges).toBe(true);
  expect((await f.runner.sync()).includesLocalChanges).toBe(true);
  expect(f.active.length).toBeGreaterThanOrEqual(2);
  f.edit(false); f.advance();
  const result = await f.runner.sync();
  expect(result.state).toBe("running"); expect(result.includesLocalChanges).toBe(false);
  expect(f.preparations[1].follow).toBe(true);
  expect(f.invocations).toHaveLength(2);
});

test("notices external branch changes even without a new remote head and never switches back", async () => {
  const f = await fixture(); await f.start(); f.changeBranch();
  const result = await f.runner.sync();
  expect(result.state).toBe("blocked"); expect(result.followUpdates).toBe(false);
  expect(f.preparations).toHaveLength(1); expect(f.invocations).toHaveLength(1);
});

test("setup-changing follow pauses instead of installing or rebuilding the working checkout", async () => {
  const f = await fixture(); await f.start(); f.advance(); f.blockSetup();
  const result = await f.runner.sync();
  expect(result.state).toBe("blocked"); expect(result.message).toContain("normal project workflow");
  expect(f.invocations).toHaveLength(1);
});

test("Stop fences a pending working-folder preparation from launching later", async () => {
  const f = await fixture();
  let release, entered;
  const waiting = new Promise((resolve) => { entered = resolve; });
  f.beforePrepare(async () => { entered(); await new Promise((resolve) => { release = resolve; }); });
  const starting = f.start(); await waiting;
  const stopping = f.runner.stop(); release();
  await Promise.all([starting, stopping]);
  expect(f.runner.status().state).toBe("stopped"); expect(f.invocations).toHaveLength(0);
});

// The shared folder can be changed by an agent while native confirmation or
// Cockpit metadata waits; the last check must be close to the launch itself.
test("rechecks the chosen branch after preparation and before launching", async () => {
  const f = await fixture();
  f.beforePrepare(async () => f.changeBranch());
  const result = await f.start();
  expect(result.state).toBe("blocked"); expect(f.invocations).toHaveLength(0);
});
