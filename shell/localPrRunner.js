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
  env.PATH = [...new Set([...(source.PATH || "").split(path.delimiter).filter((entry) => path.isAbsolute(entry)), ...(source.HOME ? [path.join(source.HOME, ".bun/bin"), path.join(source.HOME, ".local/share/pnpm"), path.join(source.HOME, "Library/pnpm"), path.join(source.HOME, "google-cloud-sdk/bin")] : []), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])].join(path.delimiter);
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

const failureStages = {
  checkout: "Checkout preparation", clone: "Repository clone", fetch: "Pull request fetch",
  install: "Dependency installation", native: "Native rebuild", launch: "App launch",
};
const failureTools = new Set(["git", "pnpm", "bun", "node", "npm", "corepack", "python3", "make", "clang", "gcloud"]);
const failureSignals = new Set(["SIGTERM", "SIGKILL", "SIGABRT", "SIGSEGV", "SIGILL", "SIGBUS", "SIGINT", "SIGHUP", "SIGPIPE"]);
const diagnosticBytes = 8192;
function diagnosticTail(previous, data) {
  const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
  // Copy the tail so a small view cannot retain a much larger output buffer.
  if (chunk.length >= diagnosticBytes) return Buffer.from(chunk.subarray(-diagnosticBytes));
  return Buffer.concat([previous.subarray(Math.max(0, previous.length + chunk.length - diagnosticBytes)), chunk]);
}
function commandFailure({ command, tool, stage, errorCode, code, signal, stdout = "", stderr = "", reason }) {
  // Every displayed word comes from this allowlist, never command arguments,
  // paths, environment or script output. The bounded tails are classifier-only.
  const label = Object.hasOwn(failureStages, stage) ? failureStages[stage] : "Local command";
  const toolLabel = failureTools.has(tool) ? tool : failureTools.has(command) ? command : "local tool";
  const exit = errorCode ? (["ENOENT", "EACCES", "ENOEXEC", "EPERM"].includes(errorCode) ? errorCode : "could not start")
    : signal ? (failureSignals.has(signal) ? signal : "terminated by signal")
    : Number.isInteger(code) ? `exit ${code}` : "exit unavailable";
  const text = `${stdout}\n${stderr}`.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  const nativeTools = process.platform === "darwin" ? "macOS Command Line Tools" : "native build tools";
  let cause = "Check this project's local setup and try again.";
  if (reason === "overflow") cause = "A local command produced too much output to verify safely. Choose the project folder again in Settings or check this project's setup.";
  else if (reason === "timeout") cause = "The command exceeded its time limit. Check the project's local setup and required services, then try again.";
  else if (errorCode === "ENOENT" || /command (?:not found|[\"'][^\n]{1,160}[\"'] not found)|(?:^|\n)[^\n]{0,200}: [^\n:]{1,80}: not found|spawn[^\n]{0,160}ENOENT|env:[^\n]{0,160}No such file or directory|ERR_PNPM_NO_SCRIPT/i.test(text)) {
    const missingTool = [...failureTools].find((name) => new RegExp(`(?:^|[\\s/"'])${name}(?:["']?\\s*:\\s*(?:(?:command )?not found|No such file or directory)|["']? not found)|spawn ${name} ENOENT`, "im").test(text));
    cause = missingTool ? `The required ${missingTool} tool is unavailable to this script. Install it or make it available to Cockpit, then try again.`
      : "A required local tool or package script is missing. Check the project's pnpm, Bun, Node and script prerequisites, then try again.";
  } else if (errorCode === "EACCES" || errorCode === "EPERM" || /EACCES|EPERM|operation not permitted/i.test(text)) {
    cause = "Local file or tool permissions prevented this step. Check access to the project and its toolchain, then try again.";
  } else if (/terminal prompts disabled|could not read (?:Username|Password)|permission denied \(publickey\)/i.test(text) || (toolLabel === "git" && /authentication failed|could not read from remote repository|repository not found/i.test(text))) {
    cause = "Git authentication or repository access is required. Sign in to Git for this repository on this computer, then try again; this runner cannot prompt for credentials.";
  } else if (/permission denied/i.test(text)) {
    cause = "Local file or tool permissions prevented this step. Check access to the project and its toolchain, then try again.";
  } else if (/ERR_PNPM_FETCH_(?:401|403)|\b(?:401|403|E401|E403|ENEEDAUTH)\b|unauthori[sz]ed|authentication|credential|not logged in|forbidden/i.test(text)) {
    cause = "Local authentication or package access is required. Complete this project's local registry or service sign-in, then try again.";
  } else if (/ERR_PNPM_(?:OUTDATED_LOCKFILE|FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE|LOCKFILE_BREAKING_CHANGE|NO_LOCKFILE)|cannot install with [\"']?frozen.lockfile|lockfile[^\n]{0,100}(?:outdated|not up.to.date|incompatible)/i.test(text)) {
    cause = "The frozen dependency lockfile is missing, outdated or incompatible. Update and commit it with the project's required pnpm version before retrying; frozen installs remain enabled.";
  } else if (/ERR_PNPM_(?:UNSUPPORTED_ENGINE|BAD_PM_VERSION)|EBADENGINE|unsupported engine|incompatible with[^\n]{0,100}(?:node|pnpm)|requires? (?:a )?(?:Node\.js|Node|pnpm) version|packageManager[^\n]{0,100}(?:version|configured)/i.test(text)) {
    cause = "The local Node or pnpm version does not match this project. Install its declared toolchain versions, then try again.";
  } else if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EAI_AGAIN|network|could not resolve host|connection timed out|unable to (?:access|resolve host)|certificate|SELF_SIGNED_CERT/i.test(text)) {
    cause = "A required service could not be reached or its connection could not be verified. Check your connection, VPN and trusted certificates, then try again.";
  } else if (/node-gyp|gyp ERR!|xcode-select: error|xcrun: error|command line tools|No Xcode|CMake Error|clang: error|fatal error:[^\n]{0,100}file not found|NODE_MODULE_VERSION|incompatible architecture|mach-o[^\n]{0,100}wrong architecture/i.test(text)) {
    cause = `A native dependency could not build or load. Check the project's native prerequisites, ${nativeTools} and Node architecture, then rebuild and try again.`;
  } else if (/EADDRINUSE|address already in use/i.test(text)) {
    cause = "A required local port is already in use. Stop the conflicting app or choose the project again in Settings.";
  } else if (/MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)/i.test(text)) {
    cause = "A required app dependency could not be loaded. Check the project's dependency installation and build steps, then try again.";
  } else if (/couldn.t find remote ref|not our ref/i.test(text)) {
    cause = "The requested pull request revision is unavailable from the repository. Refresh the pull request and try again.";
  } else if (stage === "native") {
    cause = `The project's native rebuild did not complete. Check its native prerequisites and ${nativeTools}, then try again.`;
  } else if (stage === "launch") {
    cause = "The desktop app stopped before it could keep running. Check the project's launch prerequisites and local service setup, then try again.";
  }
  const error = new Error(`${label} failed (${toolLabel}, ${exit}). ${cause}`);
  error.localRunSafe = true;
  return error;
}
// Track only children created in this process; never persist or adopt a PID.
// A process group outlives its leader, so teardown retains the group until its
// descendants are gone rather than treating the shell's exit as a full stop.
function createOwnedProcesses({ env = minimalEnvironment(), killGraceMs = 1500, maxOutputBytes = 16 * 1024 * 1024, spawnProcess = spawn } = {}) {
  const children = new Set();
  function launch(command, args, { cwd, signal, extraEnv = {}, capture = false, stage, tool } = {}) {
    signal?.throwIfAborted();
    const child = spawnProcess(command, args, { cwd, env: { ...env, ...extraEnv }, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "";
    let outputBytes = 0;
    let outputExceeded = false;
    let diagnosticStdout = Buffer.alloc(0);
    let diagnosticStderr = Buffer.alloc(0);
    let errorCode = null;
    let settled = false;
    let resolveExit;
    const exited = new Promise((resolve) => { resolveExit = resolve; });
    const record = { child, exited, get settled() { return settled; }, get stdout() { return output; }, stopping: null };
    children.add(record);
    child.stdout?.on("data", (data) => {
      if (!settled) diagnosticStdout = diagnosticTail(diagnosticStdout, data);
      if (!capture || outputExceeded) return;
      outputBytes += data.length;
      if (outputBytes > maxOutputBytes) {
        outputExceeded = true;
        void terminate(record);
      } else output += data.toString();
    });
    // Raw scripts and tool errors can contain credentials. Do not send them to
    // renderer logs or persist them; status messages describe the failed phase.
    child.stderr?.on("data", (data) => { if (!settled) diagnosticStderr = diagnosticTail(diagnosticStderr, data); });
    function finish(code, exitSignal) {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cancel);
      const failure = commandFailure({ command, tool, stage, errorCode, code, signal: exitSignal, stdout: diagnosticStdout.toString(), stderr: diagnosticStderr.toString(), reason: outputExceeded ? "overflow" : undefined });
      resolveExit({ code: code ?? -1, signal: exitSignal, stdout: output, failure, outputExceeded });
      diagnosticStdout = Buffer.alloc(0);
      diagnosticStderr = Buffer.alloc(0);
    }
    child.once("error", (error) => { errorCode = error.code; finish(-1); });
    child.once("exit", (code, exitSignal) => {
      // Captured commands must drain stdout before their result can be trusted.
      // Kill lingering descendants now so inherited pipes cannot delay close.
      if (capture) void terminate(record);
      else finish(code, exitSignal);
    });
    child.once("close", (code, exitSignal) => finish(code, exitSignal));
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
    let timedOut = false;
    const deadline = setTimeout(() => { timedOut = true; void terminate(record); }, options.timeoutMs ?? 15 * 60_000);
    try {
      const result = await record.exited;
      options.signal?.throwIfAborted();
      if (result.outputExceeded) throw result.failure;
      if (timedOut) throw commandFailure({ command, tool: options.tool, stage: options.stage, code: result.code, signal: result.signal, reason: "timeout" });
      if (!(options.allowedCodes || [0]).includes(result.code)) throw result.failure;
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
  if (profile.checkoutMode !== undefined && profile.checkoutMode !== "project") throw new LocalRunBlocked("Choose the project again in Settings to confirm its local launch mode.");
  if (profile.checkoutMode === "project" && !path.isAbsolute(profile.sourcePath || "")) throw new LocalRunBlocked("Choose your existing project folder in Settings first.");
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
  const usesProject = profile?.checkoutMode === "project";
  const checkouts = checkout || (usesProject
    ? require("./localProjectCheckout").createProjectCheckout({ sourcePath: profile.sourcePath, run: processes.run })
    : createLocalPrCheckout({ root, run: processes.run }));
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
  async function runTarget(target, id, signal, follow = false) {
    fence(id, signal);
    if (runtime) { await processes.terminate(runtime); runtime = null; }
    fence(id, signal);
    publish({ state: "syncing", targetOid: target.headSha, runningOid: undefined, message: usesProject ? "Switching your project to the PR branch…" : "Preparing an independent local checkout…" });
    const prepared = await checkouts.prepare({ repo: target.repo, number: target.number, headSha: target.headSha, headRef: target.headRef, signal, follow });
    fence(id, signal);
    await validateCheckout(profile, prepared.path);
    fence(id, signal);
    if (usesProject) publish({ checkoutMode: "project", branch: target.headRef, includesLocalChanges: prepared.includesLocalChanges === true });
    const manifest = JSON.parse(await fs.readFile(path.join(prepared.path, "package.json"), "utf8"));
    if (typeof manifest.scripts?.[profile.script] !== "string") throw new LocalRunBlocked("This revision no longer has the approved desktop:staging script.");
    await fs.access(path.join(prepared.path, "pnpm-lock.yaml"));
    const commandOptions = { cwd: prepared.path, signal, tool: "pnpm" };
    // The chosen working folder uses the developer's existing setup, like a
    // normal console launch. Never reinstall or rebuild it behind their back.
    if (!usesProject && prepared.needsInstall) {
      publish({ state: "installing", message: "Installing frozen dependencies for this revision…" });
      // This checkout never commits: do not install repository hooks while
      // preparing dependencies. Git operations also disable hooks explicitly.
      await processes.run("pnpm", ["install", "--frozen-lockfile"], { ...commandOptions, stage: "install", extraEnv: { HUSKY: "0" } });
      fence(id, signal);
      await prepared.installed();
    }
    // Native source/toolchain changes need a rebuild, ordinary UI pushes do not.
    if (!usesProject && profile.nativeRebuildScript === "native:rebuild" && (prepared.needsInstall || prepared.needsNativeRebuild)) {
      publish({ state: "installing", message: "Preparing native dependencies for this revision…" });
      if (typeof manifest.scripts?.[profile.nativeRebuildScript] !== "string") throw new LocalRunBlocked("This revision no longer has the approved native rebuild script.");
      await processes.run("pnpm", ["--config.enable-pre-post-scripts=false", "run", profile.nativeRebuildScript], { ...commandOptions, stage: "native" });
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
    if (usesProject) {
      // Metadata/readiness checks can take seconds. An agent or a console may
      // have switched this shared folder since preparation; never launch the
      // wrong branch while reporting the approved head.
      const active = await checkouts.assertActive?.({ repo: target.repo, number: target.number, headSha: target.headSha, headRef: target.headRef, signal });
      fence(id, signal);
      await validateCheckout(profile, prepared.path);
      fence(id, signal);
      publish({ includesLocalChanges: active?.includesLocalChanges ?? prepared.includesLocalChanges === true });
    }
    publish({ state: "starting", message: "Starting the native app and waiting for its local development server…" });
    const child = processes.launch("pnpm", ["--config.enable-pre-post-scripts=false", "run", profile.script], { ...commandOptions, stage: "launch", extraEnv: profile.env || {} });
    runtime = child;
    const deadline = Date.now() + readyTimeoutMs;
    while (true) {
      fence(id, signal);
      if (child.settled) throw (await child.exited).failure;
      if (await probeReady(profile.readinessUrl, signal)) break;
      if (Date.now() >= deadline) {
        const error = new Error("App launch did not become ready (pnpm is still running). Check the project's local development server and launch prerequisites, then try again.");
        error.localRunSafe = true;
        throw error;
      }
      await delay(200, signal);
    }
    fence(id, signal);
    if (child.settled) throw (await child.exited).failure;
    if (usesProject && checkouts.assertActive) {
      const active = await checkouts.assertActive({ repo: target.repo, number: target.number, headSha: target.headSha, headRef: target.headRef, signal });
      fence(id, signal);
      if (child.settled) throw (await child.exited).failure;
      publish({ includesLocalChanges: active?.includesLocalChanges === true });
    }
    publish({ state: "running", runningOid: target.headSha, targetOid: target.headSha, message: usesProject
      ? "Running from your project folder against the configured online backend."
      : "Native app is running against the configured online backend." });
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
      state = { state: "syncing", repo: input.repo, number: input.number, followUpdates: input.followUpdates, ...(usesProject ? { checkoutMode: "project" } : {}) };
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
        if (usesProject && checkouts.assertActive) {
          const active = await checkouts.assertActive({ repo: state.repo, number: state.number, headSha: state.runningOid, headRef: consentTarget.headRef, signal });
          fence(id, signal);
          if (!state.followUpdates) return snapshot();
          publish({ includesLocalChanges: active?.includesLocalChanges === true });
        }
        if (target.headSha !== state.runningOid) await runTarget(target, id, signal, true);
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
