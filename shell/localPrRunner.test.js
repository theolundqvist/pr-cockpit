const { afterEach, describe, expect, test } = require("bun:test");
const fs = require("node:fs/promises");
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { createLocalPrCheckout } = require("./localPrCheckout");
const { createLocalPrRunner, createOwnedProcesses, minimalEnvironment } = require("./localPrRunner");

const cleanups = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function git(cwd, ...args) {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (!result.success) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}
function sandbox() {
  const root = mkdtempSync(path.join(os.tmpdir(), "cockpit-local-run-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function until(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!await predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for fixture");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
function sourceFixture(root) {
  const source = path.join(root, "developer"); mkdirSync(source);
  git(source, "init", "-b", "main");
  git(source, "config", "user.name", "Fixture Developer");
  git(source, "config", "user.email", "developer@example.test");
  writeFileSync(path.join(source, "package.json"), JSON.stringify({ scripts: { "desktop:staging": "fixture", "native:rebuild": "fixture" } }));
  writeFileSync(path.join(source, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  writeFileSync(path.join(source, ".gitignore"), "node_modules/\nout/\n.env\n");
  writeFileSync(path.join(source, "app.txt"), "initial\n");
  git(source, "add", "."); git(source, "commit", "-m", "initial");
  const initial = git(source, "rev-parse", "HEAD");
  git(source, "update-ref", "refs/pull/7/head", initial);
  function commit(file = "app.txt", value = "updated\n") {
    writeFileSync(path.join(source, file), value);
    git(source, "add", file); git(source, "commit", "-m", "fixture update");
    const oid = git(source, "rev-parse", "HEAD");
    git(source, "update-ref", "refs/pull/7/head", oid);
    return oid;
  }
  return { source, initial, commit };
}
function checkoutFixture(root, source, processes) {
  // File transport is strictly test-only. Production fetch accepts GitHub HTTPS.
  const run = (command, args, options) => processes.run(command, args.map((arg) => arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg), options);
  return createLocalPrCheckout({ root: path.join(root, "managed"), run, cloneUrl: () => source });
}
function target(headSha, extra = {}) {
  return { repo: "example/project", number: 7, headSha, headRef: "feature", headRepo: "example/project", author: "developer", viewer: "shared-backend-viewer", state: "open", ...extra };
}
async function fixture(options = {}) {
  const root = sandbox();
  const source = sourceFixture(root);
  const control = path.join(root, "control"); mkdirSync(control);
  const script = path.join(root, "package-tool.cjs");
  writeFileSync(script, `
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const control=process.env.FIXTURE_CONTROL;
const args=process.argv.slice(2);
const mark=(name)=>fs.appendFileSync(path.join(control,name),'x');
if(args.includes('install')){
  mark('installs');
  if(fs.existsSync(path.join(control,'fail-install'))){fs.unlinkSync(path.join(control,'fail-install'));console.error('401 private-registry-token=secret-value');process.exit(1);}
  if(fs.existsSync(path.join(control,'hold-install')))setInterval(()=>{},1000);
  else fs.mkdirSync('node_modules',{recursive:true});
}else if(args.includes('native:rebuild')){mark('rebuilds');}
else {
  mark('starts');
  if(fs.existsSync(path.join(control,'spawn-descendant'))){
    const child=require('node:child_process').spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:'ignore'});
    fs.writeFileSync(path.join(control,'descendant-pid'),String(child.pid));child.unref();
    setInterval(()=>{if(fs.existsSync(path.join(control,'exit-leader')))process.exit(0)},20);
  }
  if(fs.existsSync(path.join(control,'fail-start')))process.exit(1);
  if(fs.existsSync(path.join(control,'hold-start')))setInterval(()=>{},1000);
  else { const server=http.createServer((req,res)=>{res.end('ready')});server.listen(Number(process.env.FIXTURE_PORT),'127.0.0.1'); }
}
`);
  const owned = createOwnedProcesses({ env: { ...minimalEnvironment(), FIXTURE_CONTROL: control }, killGraceMs: 80 });
  const invocation = (command, args) => command === "pnpm" ? [process.execPath, [script, ...args]] : [command, args];
  const processes = {
    ...owned,
    run: (command, args, config) => owned.run(...invocation(command, args), config),
    launch: (command, args, config) => owned.launch(...invocation(command, args), config),
  };
  const checkout = checkoutFixture(root, source.source, processes);
  const port = await unusedPort();
  const profile = { repo: "example/project", sourcePath: source.source, packageManager: "pnpm", script: "desktop:staging", nativeRebuildScript: "native:rebuild", readinessUrl: `http://127.0.0.1:${port}/`, env: { FIXTURE_PORT: String(port) } };
  let current = target(source.initial);
  let reads = 0;
  const states = [];
  const runner = createLocalPrRunner({ root: path.join(root, "managed"), profile, checkout, processes, resolveTarget: async () => { reads++; return current; }, onStatus: (state) => states.push(state), pollMs: 60_000, readyTimeoutMs: 500, ...options });
  cleanups.push(() => runner.dispose());
  const managed = path.join(root, "managed/checkouts/example/project/7/source");
  return { ...source, root, control, managed, runner, processes, profile, states, checkout,
    setTarget: (value) => { current = value; }, reads: () => reads,
    start: (followUpdates = true) => runner.start({ repo: "example/project", number: 7, followUpdates, consent: true }),
    count: (name) => existsSync(path.join(control, name)) ? readFileSync(path.join(control, name), "utf8").length : 0,
    flag: (name) => writeFileSync(path.join(control, name), "1"),
  };
}

describe("independent local PR checkout", () => {
  test("runs verified exact commit without touching source; ordinary pushes avoid reinstall/rebuild", async () => {
    const f = await fixture();
    const originalStatus = git(f.source, "status", "--porcelain");
    expect((await f.start()).state).toBe("running");
    expect(git(f.managed, "rev-parse", "HEAD")).toBe(f.initial);
    expect(git(f.source, "status", "--porcelain")).toBe(originalStatus);
    expect(existsSync(path.join(f.managed, ".git/objects/info/alternates"))).toBe(false);
  });

  test("follows linear pushes with no dependency work on ordinary UI changes", async () => {
    const f = await fixture();
    await f.start();
    const next = f.commit(); f.setTarget(target(next));
    const result = await f.runner.sync();
    expect(result.state).toBe("running"); expect(result.runningOid).toBe(next);
    expect(f.count("installs")).toBe(1); expect(f.count("rebuilds")).toBe(1); expect(f.count("starts")).toBe(2);
    const nativeDir = path.join(f.source, "desktop/native"); mkdirSync(nativeDir, { recursive: true });
    const native = f.commit("desktop/native/addon.cc", "native source\n"); f.setTarget(target(native));
    await f.runner.sync();
    expect(f.count("installs")).toBe(1); expect(f.count("rebuilds")).toBe(2);
    const toolchain = f.commit(".node-version", "24\n"); f.setTarget(target(toolchain));
    await f.runner.sync();
    expect(f.count("installs")).toBe(2); expect(f.count("rebuilds")).toBe(3);
  });

  test.each(["tracked", "untracked", "ignored", "local commit"])("blocks %s edits and preserves developer data", async (kind) => {
    const f = await fixture(); await f.start();
    if (kind === "tracked") writeFileSync(path.join(f.managed, "app.txt"), "personal edit\n");
    if (kind === "untracked") writeFileSync(path.join(f.managed, "personal.txt"), "personal edit\n");
    if (kind === "ignored") writeFileSync(path.join(f.managed, ".env"), "PRIVATE_VALUE=kept\n");
    if (kind === "local commit") {
      git(f.managed, "config", "user.name", "Fixture Developer"); git(f.managed, "config", "user.email", "developer@example.test");
      writeFileSync(path.join(f.managed, "app.txt"), "local commit\n"); git(f.managed, "add", "."); git(f.managed, "commit", "-m", "local work");
    }
    const before = git(f.managed, "rev-parse", "HEAD");
    const next = f.commit(); f.setTarget(target(next));
    const result = await f.runner.sync();
    expect(result.state).toBe("blocked"); expect(result.followUpdates).toBe(false);
    expect(git(f.managed, "rev-parse", "HEAD")).toBe(before);
    expect(f.count("starts")).toBe(1);
    if (kind === "ignored") expect(readFileSync(path.join(f.managed, ".env"), "utf8")).toBe("PRIVATE_VALUE=kept\n");
  });

  test("allows only known ignored generated outputs and leaves them intact on an update", async () => {
    const f = await fixture();
    const ignore = readFileSync(path.join(f.source, ".gitignore"), "utf8") + "desktop/native/*/build/\n*.tsbuildinfo\n*.config.*.timestamp-*\ndesktop/electron.vite.config.*.mjs\ndesktop/src/renderer/src/router.ts\n";
    f.setTarget(target(f.commit(".gitignore", ignore))); await f.start();
    const generated = ["desktop/native/addon/build/Release/addon.node", "desktop/tsconfig.tsbuildinfo", "desktop/vite.config.ts.timestamp-123.mjs", "desktop/electron.vite.config.123.mjs", "desktop/src/renderer/src/router.ts"];
    for (const relative of generated) { mkdirSync(path.dirname(path.join(f.managed, relative)), { recursive: true }); writeFileSync(path.join(f.managed, relative), "generated"); }
    f.setTarget(target(f.commit()));
    expect((await f.runner.sync()).state).toBe("running");
    for (const relative of generated) expect(readFileSync(path.join(f.managed, relative), "utf8")).toBe("generated");
  });

  test("blocks force-push without resetting existing checkout", async () => {
    const f = await fixture(); await f.start();
    git(f.source, "checkout", "--orphan", "rewritten"); git(f.source, "add", "."); git(f.source, "commit", "-m", "unrelated history");
    const next = git(f.source, "rev-parse", "HEAD"); git(f.source, "update-ref", "refs/pull/7/head", next); f.setTarget(target(next));
    const result = await f.runner.sync();
    expect(result.state).toBe("blocked"); expect(result.message).toContain("force-pushed");
    expect(git(f.managed, "rev-parse", "HEAD")).toBe(f.initial);
  });

  test.each(["symlink", "gitfile", "worktree", "common-dir"])("rejects redirected Git metadata (%s) before touching the developer checkout", async (kind) => {
    const f = await fixture(); await f.start();
    const next = f.commit(); f.setTarget(target(next));
    if (kind === "symlink" || kind === "gitfile") {
      await fs.rename(path.join(f.managed, ".git"), path.join(f.root, "original-git"));
      if (kind === "symlink") await fs.symlink(path.join(f.source, ".git"), path.join(f.managed, ".git"), "dir");
      else writeFileSync(path.join(f.managed, ".git"), `gitdir: ${path.join(f.source, ".git")}\n`);
    } else if (kind === "worktree") git(f.managed, "config", "core.worktree", f.source);
    else writeFileSync(path.join(f.managed, ".git/commondir"), path.join(f.source, ".git") + "\n");
    const sourceHead = git(f.source, "rev-parse", "HEAD");
    const sourceStatus = git(f.source, "status", "--porcelain");
    const result = await f.runner.sync();
    expect(result.state).toBe("blocked"); expect(result.message).toContain("Settings");
    expect(git(f.source, "rev-parse", "HEAD")).toBe(sourceHead);
    expect(git(f.source, "status", "--porcelain")).toBe(sourceStatus);
    expect(f.count("starts")).toBe(1);
  });

  test("initial fetch failure permits explicit retry instead of marooning an incomplete checkout", async () => {
    const f = await fixture(); git(f.source, "update-ref", "-d", "refs/pull/7/head");
    expect((await f.start()).state).toBe("failed");
    expect(existsSync(f.managed)).toBe(false);
    git(f.source, "update-ref", "refs/pull/7/head", f.initial);
    expect((await f.start()).state).toBe("running");
  });
});

describe("local execution consent and lifecycle", () => {
  test("is inert until explicit start, rejects absent consent and forks", async () => {
    const f = await fixture();
    await f.runner.sync(); expect(f.reads()).toBe(0); expect(f.count("starts")).toBe(0);
    await expect(f.runner.start({ repo: "example/project", number: 7, followUpdates: true })).rejects.toThrow("consent");
    f.setTarget(target(f.initial, { headRepo: "fork/project" }));
    expect((await f.start()).state).toBe("blocked"); expect(existsSync(f.managed)).toBe(false);
  });

  test.each([{ author: "someone-else" }, { headRepo: "fork/project" }, { headRef: "different-source" }, { state: "closed" }, { state: "merged" }])("pauses on changed source or closed PR %j", async (change) => {
    const f = await fixture(); await f.start(); f.setTarget(target(f.initial, change));
    expect((await f.runner.sync()).state).toBe("blocked"); expect(f.count("starts")).toBe(1);
  });

  test("does not follow without consent; stop fences an unresolved target lookup", async () => {
    const f = await fixture(); await f.start(false);
    const before = f.reads(); f.setTarget(target(f.commit()));
    await f.runner.sync(); expect(f.reads()).toBe(before); expect(f.count("starts")).toBe(1);
    await f.runner.stop();
    let release;
    const blocked = await fixture({ resolveTarget: () => new Promise((resolve) => { release = resolve; }) });
    const start = blocked.start(); await until(() => !!release);
    expect((await blocked.runner.stop()).state).toBe("stopped");
    release(target(blocked.initial)); await start;
    expect(blocked.count("starts")).toBe(0); expect(existsSync(blocked.managed)).toBe(false);
  });

  test.each(["install", "start"])("stop cancels %s and no late process can launch", async (phase) => {
    const f = await fixture(); f.flag(`hold-${phase}`);
    const starting = f.start(); await until(() => f.count(phase === "install" ? "installs" : "starts") > 0);
    expect((await f.runner.stop()).state).toBe("stopped"); await starting;
    expect(f.runner.status().state).toBe("stopped");
    if (phase === "install") expect(f.count("starts")).toBe(0);
    await fs.unlink(path.join(f.control, `hold-${phase}`));
    expect((await f.start()).state).toBe("running");
  });

  test("stop during clone kills the owned command, removes unpublished clone, and permits retry", async () => {
    const root = sandbox(); const source = sourceFixture(root);
    const processes = createOwnedProcesses({ killGraceMs: 80 }); cleanups.push(() => processes.stop());
    const started = path.join(root, "clone-started");
    let holdClone = true;
    const checkout = createLocalPrCheckout({ root: path.join(root, "managed"), cloneUrl: () => source.source,
      run: (command, args, options) => {
        if (holdClone && args.includes("clone")) return processes.run(process.execPath, ["-e", `require('node:fs').writeFileSync(${JSON.stringify(started)},'started');setInterval(()=>{},1000)`], options);
        return processes.run(command, args.map((arg) => arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg), options);
      },
    });
    const signal = new AbortController();
    const preparation = checkout.prepare({ repo: "example/project", number: 7, headSha: source.initial, signal: signal.signal });
    // Attach before abort so the rejected preparation is never unhandled.
    const observed = preparation.then(() => ({ ok: true }), (error) => ({ error }));
    await until(() => existsSync(started)); signal.abort();
    expect((await observed).error).toBeDefined();
    const directory = path.join(root, "managed/checkouts/example/project/7");
    expect(await fs.readdir(directory)).toEqual([]);
    holdClone = false;
    const result = await checkout.prepare({ repo: "example/project", number: 7, headSha: source.initial, signal: new AbortController().signal });
    expect(git(result.path, "rev-parse", "HEAD")).toBe(source.initial);
  });

  test("revoking follow during a new revision's install cancels that launch", async () => {
    const f = await fixture(); await f.start(); f.flag("hold-install");
    const pkg = JSON.parse(readFileSync(path.join(f.source, "package.json"), "utf8")); pkg.version = "2.0.0";
    f.setTarget(target(f.commit("package.json", JSON.stringify(pkg))));
    const syncing = f.runner.sync(); await until(() => f.count("installs") === 2);
    expect((await f.runner.setFollow(false)).state).toBe("stopped"); await syncing;
    expect(f.count("starts")).toBe(1); expect(f.runner.status().followUpdates).toBe(false);
  });

  test("checks PR closure again after install before launching any app", async () => {
    let reads = 0;
    const f = await fixture({ resolveTarget: async () => target(f.initial, { state: ++reads > 1 ? "closed" : "open" }) });
    expect((await f.start()).state).toBe("blocked"); expect(f.count("installs")).toBe(1); expect(f.count("starts")).toBe(0);
  });

  test("failed dependency install retries even after checkout SHA advances, without leaking logs", async () => {
    const f = await fixture(); f.flag("fail-install");
    const failure = await f.start();
    expect(failure.state).toBe("failed"); expect(failure.message).toContain("authentication");
    expect(JSON.stringify(f.states)).not.toContain("secret-value");
    expect((await f.start()).state).toBe("running"); expect(f.count("installs")).toBe(2);
  });

  test("duplicate Start is coalesced and readiness requires a real responsive local server", async () => {
    const f = await fixture(); const first = f.start(); const second = f.start();
    expect(first).toBe(second); expect((await first).state).toBe("running");
    await f.start(); expect(f.count("starts")).toBe(1);
    await f.runner.stop(); f.flag("hold-start");
    expect((await f.start()).state).toBe("failed");
  });

  test("does not mistake an unrelated occupied port for readiness", async () => {
    const f = await fixture();
    const server = net.createServer();
    await new Promise((resolve) => server.listen(Number(new URL(f.profile.readinessUrl).port), "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const state = await f.start();
    expect(state.state).toBe("blocked"); expect(state.message).toContain("port"); expect(f.count("starts")).toBe(0);
  });

  test("natural app leader exit kills its remaining descendants instead of orphaning them", async () => {
    const f = await fixture(); f.flag("spawn-descendant"); await f.start();
    const pid = Number(readFileSync(path.join(f.control, "descendant-pid"), "utf8"));
    f.flag("exit-leader"); await until(() => f.runner.status().state === "failed");
    await until(async () => {
      try {
        process.kill(pid, 0);
        const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
        return /\) Z /.test(stat);
      } catch { return true; }
    });
    expect(f.runner.status().followUpdates).toBe(false);
  });

  test("does not pass inherited tokens, git config or node injections to PR subprocesses", () => {
    const env = minimalEnvironment({ PATH: "/bin:.:relative", HOME: "/tmp/home", GH_TOKEN: "private", AWS_SECRET_ACCESS_KEY: "private", NODE_OPTIONS: "--require=/tmp/injection.js", GIT_CONFIG_GLOBAL: "/tmp/injection" });
    expect(env.GH_TOKEN).toBeUndefined(); expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined(); expect(env.NODE_OPTIONS).toBeUndefined(); expect(env.GIT_CONFIG_GLOBAL).toBeUndefined();
    expect(env.PATH.split(path.delimiter)).not.toContain("."); expect(env.PATH).toContain("/tmp/home/.bun/bin");
  });

  test("fails closed rather than trusting truncated command output", async () => {
    const owned = createOwnedProcesses({ killGraceMs: 80, maxOutputBytes: 1024 }); cleanups.push(() => owned.stop());
    await expect(owned.run(process.execPath, ["-e", "process.stdout.write('x'.repeat(2048))"])).rejects.toThrow("too much output");
    const result = await owned.run(process.execPath, ["-e", "process.stdout.write('complete output')"]);
    expect(result.stdout).toBe("complete output");
  });

  test("owned process groups terminate descendants even after leader exits", async () => {
    const root = sandbox(); const pidFile = path.join(root, "pid");
    const owned = createOwnedProcesses({ killGraceMs: 80 }); cleanups.push(() => owned.stop());
    const child = owned.launch(process.execPath, ["-e", `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));child.unref();`]);
    await child.exited;
    const pid = Number(readFileSync(pidFile, "utf8"));
    await owned.terminate(child);
    await until(async () => {
      try {
        process.kill(pid, 0);
        // Linux reports reparented zombies until the container's init reaps them.
        const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
        return /\) Z /.test(stat);
      } catch { return true; }
    });
  });
});
