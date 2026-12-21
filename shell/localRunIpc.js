const path = require("path");
const { createLocalRunProfileStore, inspectLocalRunProject, validateCheckoutProfile, setupError } = require("./localRunProfile");

const CHANNEL = "cockpit:local-run:";
const stopped = () => ({ state: "stopped", followUpdates: false });

function validIdentity(repo, number) {
  return typeof repo === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)
    && !repo.split("/").some((part) => part === "." || part === "..") && Number.isSafeInteger(number) && number > 0;
}

function trustedSender(event, serverOrigin, ownsContents) {
  try {
    return !!event.sender && !event.sender.isDestroyed() && ownsContents(event.sender)
      && event.senderFrame === event.sender.mainFrame
      && new URL(event.senderFrame.url).origin === serverOrigin
      && new URL(event.sender.getURL()).origin === serverOrigin;
  } catch { return false; }
}

function waitForRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, ms);
    function cancel() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function createTargetResolver(serverOrigin, fetchImpl = fetch, now = Date.now, { wait = waitForRetry } = {}) {
  const origin = new URL(serverOrigin).origin;
  async function read(route, signal) {
    let response;
    try {
      response = await fetchImpl(`${origin}${route}`, { signal, redirect: "error" });
      if (!response.ok) throw new Error();
      return await response.json();
    } catch {
      throw setupError("Could not verify this PR with Cockpit. Check the connection, refresh the PR, and try again.");
    }
  }
  return async (repo, number) => {
    if (!validIdentity(repo, number)) throw setupError("Choose a valid GitHub pull request.");
    // The agent read shares the existing 60-second revalidation window and
    // reports actual cache freshness. The cached detail supplies source + viewer,
    // never a checkout path on the (possibly remote) Cockpit machine.
    const signal = AbortSignal.timeout(25_000);
    let summary;
    for (let attempt = 0; attempt < 4; attempt++) {
      summary = await read(`/api/agent/pr/${repo}/${number}?format=json&fresh=1&comments=0&body=0`, signal);
      const snapshot = summary.snapshot;
      const age = now() - Date.parse(snapshot?.fetchedAt);
      if (snapshot?.freshness === "recent" && !snapshot.newerActivityAt && !snapshot.refreshError
        && Number.isFinite(age) && age >= -5_000 && age <= 5 * 60_000) break;
      // Age-only agent reads refresh in the background, even with fresh=1.
      // Join their result with bounded cached reads; never treat old code as
      // current or bypass the shared per-PR GitHub revalidation window.
      if (attempt === 3 || snapshot?.freshness !== "outdated" || snapshot.newerActivityAt || snapshot.refreshError
        || !Number.isFinite(age) || age <= 5 * 60_000) {
        throw setupError("Cockpit has not confirmed the current PR head. Refresh the PR and try again once its connection recovers.");
      }
      try { await wait(1000 * (2 ** attempt), signal); }
      catch { throw setupError("Cockpit has not confirmed the current PR head. Refresh the PR and try again once its connection recovers."); }
    }
    const detail = await read(`/api/pr/${repo}/${number}?prefetch=1&view=0`, signal);
    const expectedUrl = `https://github.com/${repo}/pull/${number}`.toLowerCase();
    if (summary.ref?.toLowerCase() !== `${repo}#${number}`.toLowerCase()
      || detail.number !== number || detail.url?.toLowerCase() !== expectedUrl || summary.url?.toLowerCase() !== expectedUrl
      || !/^[0-9a-f]{40}$/i.test(detail.headRefOid || "")
      || summary.headSha !== detail.headRefOid || summary.head !== detail.headRefName
      || summary.state !== detail.state || summary.author !== detail.author?.login
      || typeof detail.author?.login !== "string" || !/^[\w-]+$/.test(detail.author.login)
      || typeof detail.viewerLogin !== "string" || !detail.viewerLogin
      || typeof detail.headRefName !== "string" || !detail.headRefName
      || detail.headRepository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase()) {
      throw setupError("The PR source could not be verified. Only same-repository GitHub PRs are supported; refresh and try again.");
    }
    if (detail.state !== "OPEN") throw setupError("This PR is closed or merged. Choose an open PR to run locally.");
    return {
      repo, number, headSha: detail.headRefOid, headRef: detail.headRefName,
      headRepo: detail.headRepository.nameWithOwner, author: detail.author.login,
      viewer: detail.viewerLogin, state: detail.state,
    };
  };
}

// Only the main process supplies the folder and verified PR metadata. Keeping
// this native dialog contract here makes the exact consent independently testable.
function localRunConfirmation(target, follow) {
  return {
    type: "warning",
    title: follow ? "Follow this PR locally?" : "Run this PR in your project folder?",
    message: `${target.repo} #${target.number} by @${target.author}`,
    detail: `Use your existing project folder:\n${target.sourcePath}\n\nSwitch it to branch "${target.headRef}" at commit ${target.headSha.slice(0, 12)} and run desktop:staging${target.backendHost ? ` using the online backend ${target.backendHost}` : ""}. This is your normal working folder, not a separate checkout. Its dependencies and local configuration are reused; Cockpit will not install dependencies or rebuild native modules. App data and the development port remain isolated.\n\nLocal edits block switching or advancing the branch. If this folder is already on this branch and commit, it can run with your edits intact. This executes the PR's code with your local account's access. Only continue if you trust this author and repository.\n\nFollowing also permits new pushes to advance this branch and execute automatically. A changed author or source, a closed PR, local edits, an external branch switch, or changed dependency or native setup pauses following.`,
    buttons: ["Cancel", follow ? "Follow updates" : "Run in project folder"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    checkboxLabel: "Automatically follow new pushes",
    checkboxChecked: follow,
  };
}

function createLocalRunService(options) {
  const { root, createRunner, pickFolder, confirm } = options;
  const store = options.store || createLocalRunProfileStore(root);
  const inspect = options.inspect || inspectLocalRunProject;
  const resolveTarget = options.resolveTarget || createTargetResolver(options.serverOrigin, options.fetch);
  let runner = null;
  let epoch = 0;
  let busy = false;
  let approval = null;
  let initialHead = null;
  let disposed = false;
  const status = () => runner?.status() || stopped();
  const settings = () => ({ ...store.settings(), launchMode: "project" });
  const broadcast = (value) => options.onStatus?.(value);
  const requireEnabled = () => {
    if (disposed || !store.read().enabled) throw setupError("Enable Local PR run in Settings on this computer first.");
    if (!store.read().profile) throw setupError("Choose your project folder in Local PR run settings first.");
  };
  function sameSource(target) {
    return approval && target.repo.toLowerCase() === approval.repo.toLowerCase() && target.number === approval.number
      && target.author.toLowerCase() === approval.author.toLowerCase()
      && target.headRepo.toLowerCase() === approval.headRepo.toLowerCase() && target.headRef === approval.headRef;
  }
  async function approvedTarget(repo, number) {
    const target = await resolveTarget(repo, number);
    if (!sameSource(target) || (initialHead && target.headSha !== initialHead)) {
      throw setupError("The PR changed after confirmation. Stop and start again to review its current source.");
    }
    initialHead = null;
    return target;
  }
  async function releaseRunner() {
    const old = runner;
    if (old) await old.dispose();
    if (runner === old) runner = null;
    approval = null;
    initialHead = null;
  }
  return {
    getSettings: settings,
    status,
    async configure(context) {
      if (busy) throw setupError("Another local run action is still in progress.");
      busy = true;
      const token = ++epoch;
      try {
        const source = await pickFolder(context);
        if (!source || token !== epoch || disposed) return settings();
        const profile = await inspect(source, { root });
        if (token !== epoch || disposed) return settings();
        await releaseRunner();
        if (token !== epoch || disposed) return settings();
        store.save({ enabled: store.read().enabled, profile });
        broadcast(stopped());
        return settings();
      } finally { busy = false; }
    },
    async setEnabled(enabled) {
      if (typeof enabled !== "boolean") throw setupError("Choose whether local run is enabled.");
      if (disposed) throw setupError("Cockpit is closing.");
      store.save({ ...store.read(), enabled });
      if (!enabled) {
        ++epoch;
        await releaseRunner();
      }
      broadcast(status());
      return settings();
    },
    async start(input, context) {
      if (!input || Object.keys(input).some((key) => !["repo", "number", "consent", "followUpdates"].includes(key))
        || !validIdentity(input.repo, input.number) || input.consent !== true || typeof input.followUpdates !== "boolean") {
        throw setupError("Choose a PR and confirm local execution before starting.");
      }
      requireEnabled();
      const active = status();
      if (active.repo?.toLowerCase() === input.repo.toLowerCase() && active.number === input.number
        && ["syncing", "installing", "starting", "running"].includes(active.state)) return active;
      if (busy) throw setupError("Another local run action is still in progress.");
      if (store.read().profile.repo.toLowerCase() !== input.repo.toLowerCase()) throw setupError("Choose this repository's project folder in Local PR run settings first.");
      busy = true;
      const token = ++epoch;
      try {
        const target = await resolveTarget(input.repo, input.number);
        if (token !== epoch || disposed) return status();
        const profile = store.read().profile;
        const consent = await confirm({ ...target, backendHost: profile.backendHost, sourcePath: profile.sourcePath, checkoutMode: "project" }, false, context);
        if (consent.accepted !== true || token !== epoch || disposed) return status();
        requireEnabled();
        await releaseRunner();
        if (token !== epoch || disposed) return status();
        // Old profiles keep their original folder and isolation settings. The
        // native dialog above is the only permission to change checkout mode.
        const projectProfile = { ...profile, checkoutMode: "project" };
        store.save({ ...store.read(), profile: projectProfile });
        approval = target;
        initialHead = target.headSha;
        runner = createRunner({ root: path.join(root, "sessions", store.read().profile.checkoutId), profile: store.read().profile, resolveTarget: approvedTarget, onStatus: broadcast, validateCheckout: validateCheckoutProfile });
        // Do not keep a dialog/action lock during a potentially long install:
        // Stop and disabling the feature must immediately fence pending work.
        return await runner.start({ repo: input.repo, number: input.number, followUpdates: consent.followUpdates === true, consent: true });
      } finally { busy = false; }
    },
    async stop() {
      ++epoch;
      const value = runner ? await runner.stop() : stopped();
      broadcast(value);
      return value;
    },
    async setFollow(value, context) {
      if (typeof value !== "boolean") throw setupError("Choose whether to follow updates.");
      requireEnabled();
      if (!runner) throw setupError("Start a PR locally before following updates.");
      if (value && !runner.status().followUpdates) {
        if (busy) throw setupError("Another local run action is still in progress.");
        busy = true;
        const token = ++epoch;
        try {
          const state = runner.status();
          const target = await resolveTarget(state.repo, state.number);
          if (token !== epoch || disposed) return status();
          if (!sameSource(target)) throw setupError("The PR source changed. Stop and start again to review it.");
          const profile = store.read().profile;
          const consent = await confirm({ ...target, backendHost: profile.backendHost, sourcePath: profile.sourcePath, checkoutMode: "project" }, true, context);
          if (consent.accepted !== true || consent.followUpdates !== true || token !== epoch || disposed) return status();
          return await runner.setFollow(true);
        } finally { busy = false; }
      }
      if (!value) ++epoch;
      return runner.setFollow(value);
    },
    async sync() {
      requireEnabled();
      return runner ? runner.sync() : stopped();
    },
    async dispose() {
      disposed = true;
      ++epoch;
      await releaseRunner();
    },
  };
}

function registerLocalRunIpc({ ipcMain, service, serverOrigin, ownsContents }) {
  const methods = ["getSettings", "configure", "setEnabled", "status", "start", "stop", "setFollow", "sync"];
  for (const method of methods) {
    ipcMain.handle(CHANNEL + method, async (event, payload) => {
      if (!trustedSender(event, serverOrigin, ownsContents)) throw new Error("Local run is available only in the main Cockpit frame.");
      try {
        return method === "configure" ? await service.configure(event) : await service[method](payload, event);
      } catch (error) {
        // Git, package scripts, paths and backend errors can contain credentials.
        // Only our curated setup/validation messages may cross the bridge.
        throw new Error(error.localRunSafe ? error.message : "Local run could not complete. Check local setup and try again.");
      }
    });
  }
  return () => { for (const method of methods) ipcMain.removeHandler(CHANNEL + method); };
}

module.exports = { localRunConfirmation, createLocalRunService, createTargetResolver, registerLocalRunIpc, trustedSender };
