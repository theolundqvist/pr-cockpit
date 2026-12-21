const fs = require("node:fs/promises");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { createLocalPrCheckout, LocalRunBlocked, validIdentity, validOid } = require("./localPrCheckout");

function minimalEnvironment(source = process.env) {
  const env = {};
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "SHELL", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "SSH_AUTH_SOCK", "SystemRoot", "COMSPEC"]) {
    if (source[key]) env[key] = source[key];
  }
  // Inherited NODE_OPTIONS, Electron switches, Git overrides and tokens must not
  // silently become privileges of the PR. Auth stays in local credential stores.
  env.PATH = [...new Set([...(source.PATH || "").split(path.delimiter).filter((entry) => path.isAbsolute(entry)), ...(source.HOME ? [path.join(source.HOME, ".bun/bin"), path.join(source.HOME, ".local/share/pnpm"), path.join(source.HOME, "google-cloud-sdk/bin")] : []), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])].join(path.delimiter);
  return { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
}
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(finish, ms);
    function finish() { signal?.removeEventListener("abort", cancel); resolve(); }
    function cancel() { clearTimeout(timer); signal.removeEventListener("abort", cancel); reject(signal.reason); }
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

// Track only children created in this process; never persist or adopt a PID.
// A process group outlives its leader, so teardown retains the group until its
// descendants are gone rather than treating the shell's exit as a full stop.
function commandFailure(errorCode, stderr) {
  const error = new Error("The local command failed. Check this project's setup and try again.");
  if (errorCode === "ENOENT") error.message = "A required local tool is missing. Install the project's pnpm, Bun and Git toolchain, then try again.";
  else if (/401|403|unauthorized|authentication|credential|permission denied|not logged in/i.test(stderr)) error.message = "Local authentication or package access is required. Complete this project's local setup, then try again.";
  else if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network|could not resolve host|connection timed out/i.test(stderr)) error.message = "A required service could not be reached. Check your connection and try again.";
  error.localRunSafe = true;
  return error;
}
function createOwnedProcesses({ env = minimalEnvironment(), killGraceMs = 1500, maxOutputBytes = 16 * 1024 * 1024, spawnProcess = spawn } = {}) {
  const children = new Set();
  function launch(command, args, { cwd, signal, extraEnv = {}, capture = false } = {}) {
    signal?.throwIfAborted();
    const child = spawnProcess(command, args, { cwd, env: { ...env, ...extraEnv }, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "";
    let outputBytes = 0;
    let outputExceeded = false;
    let stderr = "";
    let errorCode = null;
    let settled = false;
    let resolveExit;
    const exited = new Promise((resolve) => { resolveExit = resolve; });
    const record = { child, exited, get settled() { return settled; }, get stdout() { return output; }, stopping: null };
    children.add(record);
    child.stdout?.on("data", (data) => {
      if (!capture || outputExceeded) return;
      outputBytes += data.length;
      if (outputBytes > maxOutputBytes) {
        outputExceeded = true;
        void terminate(record);
      } else output += data.toString();
    });
    // Raw scripts and tool errors can contain credentials. Do not send them to
    // renderer logs or persist them; status messages describe the failed phase.
    child.stderr?.on("data", (data) => { stderr = (stderr + data.toString()).slice(-8192); });
    function finish(code) {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cancel);
      const failure = commandFailure(errorCode, stderr);
      if (outputExceeded) failure.message = "A local command produced too much output to verify safely. Choose the project folder again in Settings or check this project's setup.";
      resolveExit({ code: code ?? -1, stdout: output, failure, outputExceeded });
      stderr = "";
    }
    child.once("error", (error) => { errorCode = error.code; finish(-1); });
    child.once("exit", (code) => {
      // Captured commands must drain stdout before their result can be trusted.
      // Kill lingering descendants now so inherited pipes cannot delay close.
      if (capture) void terminate(record);
      else finish(code);
    });
    child.once("close", (code) => finish(code));
    function cancel() { void terminate(record); }
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    return record;
  }
  function groupSignal(record, signal) {
    if (!record.child.pid) return false;
    try {
      if (process.platform === "win32") {
        if (signal !== 0) record.child.kill(signal);
        return !record.settled;
      }
      process.kill(-record.child.pid, signal);
      return true;
    } catch (error) { if (error.code === "ESRCH") return false; throw error; }
  }
  function terminate(record) {
    if (record.stopping) return record.stopping;
    record.stopping = (async () => {
      if (process.platform === "win32" && record.child.pid && !record.settled) {
        // taskkill is an OS utility, not a renderer-provided command.
        await new Promise((resolve) => {
          const killer = spawn("taskkill", ["/pid", String(record.child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          killer.once("error", resolve); killer.once("close", resolve);
        });
      } else if (groupSignal(record, "SIGTERM")) {
        const deadline = Date.now() + killGraceMs;
        while (Date.now() < deadline && groupSignal(record, 0)) await delay(25);
        if (groupSignal(record, 0)) groupSignal(record, "SIGKILL");
      }
      await Promise.race([record.exited, delay(1000)]);
      children.delete(record);
    })();
    return record.stopping;
  }
  async function run(command, args, options = {}) {
    const record = launch(command, args, { ...options, capture: true });
    const deadline = setTimeout(() => { void terminate(record); }, options.timeoutMs ?? 15 * 60_000);
    try {
      const result = await record.exited;
      options.signal?.throwIfAborted();
      if (result.outputExceeded || !(options.allowedCodes || [0]).includes(result.code)) throw result.failure;
      return result;
    } finally { clearTimeout(deadline); await terminate(record); }
  }
  return { launch, run, terminate, stop: () => Promise.all([...children].map(terminate)) };
}

function validateTarget(target, repo, number, consentTarget) {
  if (!target || target.repo !== repo || target.number !== number || !validOid(target.headSha)) throw new LocalRunBlocked("The current pull request could not be verified.");
  if (String(target.state).toLowerCase() !== "open") throw new LocalRunBlocked("This pull request is closed or merged. Local following has stopped.");
  if (typeof target.author !== "string" || !target.author) throw new LocalRunBlocked("The pull request author could not be verified.");
  if (typeof target.headRepo !== "string" || target.headRepo.toLowerCase() !== repo.toLowerCase()) throw new LocalRunBlocked("Fork pull requests cannot run locally.");
  if (consentTarget && ["author", "headRepo", "headRef"].some((key) => target[key] !== consentTarget[key])) throw new LocalRunBlocked("The pull request's author or source changed. Following is paused.");
  return target;
}
function validateProfile(profile) {
  if (!profile || profile.script !== "desktop:staging" || profile.packageManager !== "pnpm") throw new LocalRunBlocked("Choose a project with an approved desktop:staging script and pnpm lockfile in Settings.");
  let url;
  try { url = new URL(profile.readinessUrl); } catch { /* classified below */ }
  if (!url || url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || !url.port || url.username || url.password) throw new LocalRunBlocked("Choose the project again in Settings to configure its isolated development server.");
}
async function portAvailable(url, signal) {
  signal.throwIfAborted();
  const target = new URL(url);
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ host: target.hostname.replace(/^\[|\]$/g, ""), port: Number(target.port), exclusive: true }, () => server.close(() => resolve(true)));
  });
}
async function probe(url, signal) {
  try {
    const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]), redirect: "manual" });
    await response.body?.cancel();
    return response.ok;
  } catch { signal.throwIfAborted(); return false; }
}

function createLocalPrRunner({ root, profile, resolveTarget, onStatus = () => {}, validateCheckout = async () => {}, processes = createOwnedProcesses(), checkout, probeReady = probe, checkPort = portAvailable, pollMs = 60_000, readyTimeoutMs = 120_000 }) {
  const checkouts = checkout || createLocalPrCheckout({ root, run: processes.run });
  let state = { state: "stopped", followUpdates: false };
  let generation = 0;
  let controller = null;
  let serial = Promise.resolve();
  let poll = null;
  let runtime = null;
  let consentTarget = null;
  let syncPending = null;
  let startPending = null;
  let requested = null;
  let disposed = false;
  const snapshot = () => ({ ...state });
  function publish(patch) { state = { ...state, ...patch }; onStatus(snapshot()); }
  function clearPoll() { clearTimeout(poll); poll = null; }
  function enqueue(work) { const result = serial.then(work); serial = result.catch(() => {}); return result; }
  function schedule() {
    clearPoll();
    if (!disposed && state.state === "running" && state.followUpdates) {
      poll = setTimeout(() => { void sync(); }, pollMs);
      poll.unref?.();
    }
  }
  function fence(id, signal) { signal.throwIfAborted(); if (id !== generation || disposed) throw new Error("Cancelled"); }
  async function boundedTarget(repo, number, signal) {
    let timer;
    let cancel;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Target read timed out")), 30_000);
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
    });
    try { signal.throwIfAborted(); return await Promise.race([resolveTarget(repo, number), timeout]); }
    finally { clearTimeout(timer); signal.removeEventListener("abort", cancel); }
  }
  async function blockOrFail(error, id, signal) {
    await processes.stop();
    runtime = null;
    if (signal.aborted || id !== generation || disposed) return;
    clearPoll();
    const phase = state.state;
    publish({ state: error instanceof LocalRunBlocked ? "blocked" : "failed", followUpdates: false,
      message: (error instanceof LocalRunBlocked || error.localRunSafe === true) ? error.message : `Local run could not finish ${phase}. Check the project's local setup and try again.`, runningOid: undefined });
  }
  async function runTarget(target, id, signal) {
    fence(id, signal);
    if (runtime) { await processes.terminate(runtime); runtime = null; }
    fence(id, signal);
    publish({ state: "syncing", targetOid: target.headSha, runningOid: undefined, message: "Preparing an independent local checkout…" });
    const prepared = await checkouts.prepare({ repo: target.repo, number: target.number, headSha: target.headSha, signal });
    fence(id, signal);
    await validateCheckout(profile, prepared.path);
    fence(id, signal);
    const manifest = JSON.parse(await fs.readFile(path.join(prepared.path, "package.json"), "utf8"));
    if (typeof manifest.scripts?.[profile.script] !== "string") throw new LocalRunBlocked("This revision no longer has the approved desktop:staging script.");
    await fs.access(path.join(prepared.path, "pnpm-lock.yaml"));
    const commandOptions = { cwd: prepared.path, signal };
    if (prepared.needsInstall) {
      publish({ state: "installing", message: "Installing frozen dependencies for this revision…" });
      await processes.run("pnpm", ["install", "--frozen-lockfile"], commandOptions);
      fence(id, signal);
      await prepared.installed();
    }
    // Native source/toolchain changes need a rebuild, ordinary UI pushes do not.
    if (profile.nativeRebuildScript === "native:rebuild" && (prepared.needsInstall || prepared.needsNativeRebuild)) {
      publish({ state: "installing", message: "Preparing native dependencies for this revision…" });
      if (typeof manifest.scripts?.[profile.nativeRebuildScript] !== "string") throw new LocalRunBlocked("This revision no longer has the approved native rebuild script.");
      await processes.run("pnpm", ["--config.enable-pre-post-scripts=false", "run", profile.nativeRebuildScript], commandOptions);
      fence(id, signal);
      await prepared.rebuilt();
    }
    // A long dependency install must not launch code after ownership/PR closure
    // changed, nor pretend a previously consented head is the latest revision.
    const latest = validateTarget(await boundedTarget(target.repo, target.number, signal), target.repo, target.number, consentTarget);
    fence(id, signal);
    if (latest.headSha !== target.headSha) throw new LocalRunBlocked("The pull request changed while preparing. Run locally again to review the latest revision.");
    if (!(await checkPort(profile.readinessUrl, signal))) throw new LocalRunBlocked("The selected local development port is already in use. Stop that app or choose the project again.");
    fence(id, signal);
    publish({ state: "starting", message: "Starting the native app and waiting for its local development server…" });
    const child = processes.launch("pnpm", ["--config.enable-pre-post-scripts=false", "run", profile.script], { ...commandOptions, extraEnv: profile.env || {} });
    runtime = child;
    const deadline = Date.now() + readyTimeoutMs;
    while (true) {
      fence(id, signal);
      if (child.settled) throw (await child.exited).failure;
      if (await probeReady(profile.readinessUrl, signal)) break;
      if (Date.now() >= deadline) throw new Error("Local server did not become ready");
      await delay(200, signal);
    }
    fence(id, signal);
    if (child.settled) throw (await child.exited).failure;
    publish({ state: "running", runningOid: target.headSha, targetOid: target.headSha, message: "Native app is running against the configured online backend." });
    void child.exited.then(() => {
      if (runtime !== child || id !== generation || signal.aborted || state.state !== "running") return;
      return enqueue(async () => {
        if (runtime === child && id === generation && !signal.aborted) await blockOrFail((await child.exited).failure, id, signal);
      });
    });
    schedule();
  }
  function start(input = {}) {
    if (disposed) return Promise.resolve(snapshot());
    if (input.consent !== true || !validIdentity(input.repo, input.number) || typeof input.followUpdates !== "boolean") return Promise.reject(new Error("Explicit local execution consent is required."));
    if (requested?.repo === input.repo && requested?.number === input.number && startPending) return startPending;
    if (state.repo === input.repo && state.number === input.number && state.state === "running") return Promise.resolve(snapshot());
    const id = ++generation;
    requested = { repo: input.repo, number: input.number };
    clearPoll(); controller?.abort();
    const current = new AbortController(); controller = current;
    startPending = enqueue(async () => {
      await processes.stop(); runtime = null;
      if (id !== generation || disposed) return snapshot();
      state = { state: "syncing", repo: input.repo, number: input.number, followUpdates: input.followUpdates };
      publish({ message: "Verifying your pull request…" });
      try {
        validateProfile(profile);
        if (profile.repo.toLowerCase() !== input.repo.toLowerCase()) throw new LocalRunBlocked("Choose this repository's local project in Settings first.");
        const target = validateTarget(await boundedTarget(input.repo, input.number, current.signal), input.repo, input.number);
        fence(id, current.signal);
        consentTarget = { ...target };
        await runTarget(target, id, current.signal);
      } catch (error) { await blockOrFail(error, id, current.signal); }
      return snapshot();
    }).finally(() => { if (id === generation) { startPending = null; requested = null; } });
    return startPending;
  }
  function stop() {
    const id = ++generation;
    requested = null; startPending = null;
    clearPoll(); controller?.abort();
    // Kill in-flight clone/install/start immediately, before waiting for its job.
    const stopping = processes.stop();
    return enqueue(async () => {
      await stopping;
      if (id === generation) { runtime = null; consentTarget = null; state = { state: "stopped", followUpdates: false }; publish({}); }
      return snapshot();
    });
  }
  function sync() {
    if (syncPending) return syncPending;
    if (state.state !== "running" || !state.followUpdates || disposed) return Promise.resolve(snapshot());
    const id = generation;
    const signal = controller.signal;
    clearPoll();
    syncPending = enqueue(async () => {
      if (id !== generation || !state.followUpdates || disposed) return snapshot();
      try {
        const target = validateTarget(await boundedTarget(state.repo, state.number, signal), state.repo, state.number, consentTarget);
        fence(id, signal);
        if (!state.followUpdates) return snapshot();
        if (target.headSha !== state.runningOid) await runTarget(target, id, signal);
      } catch (error) { await blockOrFail(error, id, signal); }
      schedule();
      return snapshot();
    }).finally(() => { syncPending = null; });
    return syncPending;
  }
  function setFollow(enabled) {
    if (typeof enabled !== "boolean") return Promise.reject(new Error("Follow updates must be a boolean."));
    if (!enabled && state.followUpdates && ["syncing", "installing", "starting"].includes(state.state)) return stop();
    if (state.state !== "running") return Promise.resolve(snapshot());
    publish({ followUpdates: enabled }); schedule();
    return Promise.resolve(snapshot());
  }
  async function dispose() { disposed = true; await stop(); clearPoll(); }
  return { start, stop, setFollow, sync, status: snapshot, dispose };
}
module.exports = { createLocalPrRunner, createOwnedProcesses, minimalEnvironment, validateTarget };
