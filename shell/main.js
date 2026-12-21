const { app, BrowserWindow, shell, Menu, globalShortcut, Tray, nativeTheme, systemPreferences, ipcMain, dialog } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawn, execSync } = require("child_process");
const { windowBoundsForPersistence, windowBoundsForRestore } = require("./windowBounds");
const { finishEditorSession, runEditorSession } = require("./editorLaunch");
const { launchSetupTerminal } = require("./setupLaunch");
const { getNativePalette } = require("./nativePalette");
const { configuredShortcuts, platformPolicy } = require("./platformPolicy");
const { deepLinkHash, externalGithubUrl, protocolAction, protocolArgFromArgv } = require("./protocolArgv");
const { createShellProcessOwnership } = require("./shellProcessOwnership");
const { attachTrackpadNavigation } = require("./trackpadNavigation");
const { createSelectionCapture, createSelectionOpener } = require("./selectedText");
const { createPanelOpenEvent } = require("./panelOpenEvent");
const { recordPerformanceProfile } = require("./profile");
const { createLocalRunService, registerLocalRunIpc } = require("./localRunIpc");
const { createLocalRunShutdown } = require("./localRunShutdown");
const { releaseLinkTarget, releaseMenuRows, releaseTrayTitle, releaseTrayTooltip } = require("./releaseTray");
app.setName("PR Cockpit");
const desktopPolicy = platformPolicy();
if (desktopPolicy.desktopName) app.setDesktopName(desktopPolicy.desktopName);
const shellApiArguments = ["--cockpit-native-palette", "--cockpit-prepare-editor", "--cockpit-local-run"];

// Only scripts/cockpit (the installed app) sets COCKPIT_MANAGED; every other launch is an isolated dev instance.
const isManaged = process.env.COCKPIT_MANAGED === "1";
if (!isManaged) {
  app.setPath("userData", app.getPath("userData") + "-dev");
  console.log("pr-cockpit: dev instance — isolated userData, no protocol/shortcut registration, temp data dir");
}

if (isManaged && process.platform === "darwin") {
  if (process.defaultApp) {
    if (process.argv.length >= 2) app.setAsDefaultProtocolClient("prcockpit", process.execPath, [path.resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient("prcockpit");
  }
}

function cockpitUrlFromArgv(argv) {
  const flag = argv.find((a) => a.startsWith("--cockpit-url="));
  return flag ? flag.slice("--cockpit-url=".length) : null;
}

function modeFromUrl(urlStr) {
  try {
    return /^#\/pr\//.test(new URL(urlStr).hash) ? "detail" : "list";
  } catch {
    return "list";
  }
}

// Do not use Chromium's generic --hidden switch: it prevents a macOS window
// from being shown later. This is an application-only launch instruction.
const startHidden = process.argv.includes("--cockpit-hidden");
const initialUrl = cockpitUrlFromArgv(process.argv) || process.env.COCKPIT_URL || "http://127.0.0.1:4820";
const serverOrigin = new URL(initialUrl).origin;
const paletteUrl = `${serverOrigin}/#/palette`;
const quickGenerateUrl = `${serverOrigin}/#/quick-generate`;
const releaseStatusUrl = `${serverOrigin}/#/release-status`;
const DEFAULT_OPEN_APP = desktopPolicy.shortcuts.openApp;
const DEFAULT_OPEN_PALETTE = desktopPolicy.shortcuts.openPalette;
const QUICK_GENERATE_SHORTCUT = desktopPolicy.shortcuts.quickGenerate;
const RELEASE_STATUS_SHORTCUT = desktopPolicy.shortcuts.releaseStatus;
const RELEASE_STATUS_POLL_MS = 60_000;

const editorPreparations = new Map();
const editorCheckoutPaths = new Map();

function validPrIdentity(repo, number) {
  return typeof repo === "string" && /^[\w.-]+(?:\/[\w.-]+)+$/.test(repo) && !repo.split("/").some((part) => part === "." || part === "..") && Number.isInteger(number) && number > 0;
}

function validEditorHead(headSha) {
  return typeof headSha === "string" && /^[0-9a-f]{40}$/i.test(headSha);
}

function prepareEditorCheckout(repo, number, headSha) {
  const key = `${repo}#${number}@${headSha}`;
  const cached = editorCheckoutPaths.get(key);
  if (cached) return Promise.resolve(cached);
  const active = editorPreparations.get(key);
  if (active) return active;
  const preparation = (async () => {
    const res = await fetch(`${serverOrigin}/api/pr/${repo}/${number}/checkout`);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `checkout materialization failed (${res.status})`);
    if (typeof body.path !== "string" || !path.isAbsolute(body.path)) throw new Error("server returned an invalid checkout path");
    for (const cachedKey of editorCheckoutPaths.keys()) {
      if (cachedKey.startsWith(`${repo}#${number}@`)) editorCheckoutPaths.delete(cachedKey);
    }
    editorCheckoutPaths.set(key, body.path);
    return body.path;
  })();
  editorPreparations.set(key, preparation);
  void preparation.finally(() => editorPreparations.delete(key)).catch(() => {});
  return preparation;
}

function editorTargetInCheckout(checkout, relativePath) {
  const root = fs.realpathSync(checkout);
  const target = fs.realpathSync(path.resolve(root, relativePath));
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (!target.startsWith(prefix)) throw new Error("editor target escapes the checkout");
  return target;
}

const boundsFile = path.join(app.getPath("userData"), "window-bounds.json");
const zoomFile = path.join(app.getPath("userData"), "zoom-level.json");
const panelSizesFile = path.join(app.getPath("userData"), "panel-sizes.json");
const ZOOM_LEVEL_MIN = -8;
const ZOOM_LEVEL_MAX = 8;

function loadZoomLevel() {
  try {
    return JSON.parse(fs.readFileSync(zoomFile, "utf8")).level ?? 0;
  } catch {
    return 0;
  }
}

function saveZoomLevel(level) {
  try {
    fs.writeFileSync(zoomFile, JSON.stringify({ level }));
  } catch (err) {
    console.error("pr-cockpit: failed to save zoom level", err);
  }
}

const dataDir =
  process.env.COCKPIT_DATA_DIR || (isManaged ? path.join(__dirname, "..", "data") : path.join(os.tmpdir(), "pr-cockpit-dev"));

function loadAllBounds() {
  try {
    return JSON.parse(fs.readFileSync(boundsFile, "utf8"));
  } catch {
    return {};
  }
}

function saveModeBounds(mode, bounds) {
  const all = loadAllBounds();
  all[mode] = windowBoundsForPersistence(bounds, perViewSizeEnabled, perViewPositionEnabled);
  try {
    fs.writeFileSync(boundsFile, JSON.stringify(all));
  } catch (err) {
    console.error("pr-cockpit: failed to save window bounds", err);
  }
}

function loadPanelSizes() {
  try {
    return JSON.parse(fs.readFileSync(panelSizesFile, "utf8"));
  } catch {
    return {};
  }
}

function savePanelSize(name, [width, height]) {
  const all = loadPanelSizes();
  all[name] = { width, height };
  try {
    fs.writeFileSync(panelSizesFile, JSON.stringify(all));
  } catch (err) {
    console.error("pr-cockpit: failed to save panel size", err);
  }
}

async function fetchSettings() {
  try {
    const res = await fetch(`${serverOrigin}/api/settings`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

let perViewSizeEnabled = false;
let perViewPositionEnabled = false;
let shellThemePreference = "system";
let win = null;
let paletteWin = null;
// Exists only while Quick Generate is enabled in settings.
let quickGenerateWin = null;
const extraWindows = new Set();

function cockpitWindows() {
  return [win, ...extraWindows].filter((window) => window && !window.isDestroyed());
}

function normalizeThemePreference(value) {
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

function windowBackgroundColor() {
  const isLight = shellThemePreference === "light" || (shellThemePreference === "system" && !nativeTheme.shouldUseDarkColors);
  return isLight ? "#ffffff" : "#171717";
}

function syncWindowBackground() {
  const backgroundColor = windowBackgroundColor();
  for (const window of cockpitWindows()) window.setBackgroundColor(backgroundColor);
  for (const panel of [paletteWin, quickGenerateWin]) {
    if (panel && !panel.isDestroyed()) panel.setBackgroundColor("#00000000");
  }
}

function applyShellSettings(data) {
  if (!data) return;
  perViewSizeEnabled = data.per_view_window_size === true;
  perViewPositionEnabled = data.per_view_window_position === true;
  shellThemePreference = normalizeThemePreference(data.theme);
  nativeTheme.themeSource = shellThemePreference;
  syncWindowBackground();
}

function currentNativePalette() {
  return getNativePalette(systemPreferences);
}

function broadcastNativePalette() {
  const palette = currentNativePalette();
  for (const window of [...cockpitWindows(), paletteWin, quickGenerateWin]) {
    if (palette && window && !window.isDestroyed()) window.webContents.send("cockpit:native-palette-changed", palette);
  }
}

let localRunService = null;
let localRunQuitPending = false;
const localRunShutdown = createLocalRunShutdown({ getService: () => localRunService });

let updating = false;

function quitPrCockpit() {
  app.quit();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let shellProcessOwnership = null;
  if (process.platform === "linux" && isManaged) {
    const release = fs.realpathSync(process.env.COCKPIT_RELEASE_ROOT || "");
    const executable = fs.realpathSync(process.execPath);
    const expectedExecutable = path.join(release, "shell", "node_modules", "electron", "dist", "electron");
    if (executable !== expectedExecutable) throw new Error("Linux shell executable is outside the active immutable release");
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).trim().split(/\s+/);
    const start = fields[19];
    if (!start) throw new Error("Linux shell start time is unavailable");
    shellProcessOwnership = createShellProcessOwnership(fs, dataDir, {
      pid: process.pid,
      start,
      executable,
      release,
    });
    app.on("will-quit", () => shellProcessOwnership.removeOwned());
  }

  let tray = null;
  let currentMode = modeFromUrl(initialUrl);
  let boundsRestoreGeneration = 0;
  let boundsNavigationGeneration = 0;
  let boundsNavigationPending = 0;
  let initialBoundsRestoreComplete = false;
  let boundsSaveTimer = null;
  let isQuitting = false;
  let pendingMainUrl = null;
  const initialProtocolArg = process.platform === "linux" && isManaged ? protocolArgFromArgv(process.argv) : null;
  const initialProtocolAction = initialProtocolArg ? protocolAction(initialProtocolArg) : null;
  let pendingMainShow = initialProtocolAction?.type === "focus-main";
  let mainWindowReadyToShow = false;
  let pendingDeepLink = initialProtocolAction?.type === "open-pr" ? deepLinkHash(initialProtocolArg) : null;
  let mainRetryTimer = null;
  let mainReady = false;
  let pendingFlashMessage = null;
  let mainLoadFailed = false;
  let handingOff = false;
  let zoomLevel = loadZoomLevel();
  // Keep Dock transitions edge-triggered. Repeating app.dock.show() while the
  // launcher, tray, or global shortcut all try to reveal the app makes the
  // tile visibly flash on macOS.
  let dockIconVisible = null;

  // Zoom is one persisted preference, so every cockpit window shows the same scale.
  function applyZoom(level) {
    zoomLevel = Math.max(ZOOM_LEVEL_MIN, Math.min(ZOOM_LEVEL_MAX, level));
    for (const window of [...cockpitWindows(), paletteWin, quickGenerateWin]) {
      if (window && !window.isDestroyed()) window.webContents.zoomLevel = zoomLevel;
    }
    saveZoomLevel(zoomLevel);
  }

  // Full page loads reset webContents.zoomLevel to 0, so callers reapply it on did-finish-load.
  function attachZoomShortcuts(target) {
    target.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || !input.meta || input.control || input.alt) return;
      if (input.key === "=" || input.key === "+") {
        applyZoom(zoomLevel + 1);
        event.preventDefault();
      } else if (input.key === "-") {
        applyZoom(zoomLevel - 1);
        event.preventDefault();
      } else if (input.key === "0") {
        applyZoom(0);
        event.preventDefault();
      }
    });
  }

  // ⌘N opens another view of the same server in this process. It owns no tray,
  // deep link, palette, or per-view bounds state, and ⌘W really closes it.
  function openExtraWindow(hash = null) {
    const focused = BrowserWindow.getFocusedWindow();
    const source = focused && focused !== paletteWin && focused !== quickGenerateWin ? focused : win;
    const anchor = source && !source.isDestroyed() ? source.getBounds() : null;
    const extra = new BrowserWindow({
      width: anchor?.width ?? 1440,
      height: anchor?.height ?? 900,
      x: anchor ? anchor.x + 34 : undefined,
      y: anchor ? anchor.y + 34 : undefined,
      backgroundColor: windowBackgroundColor(),
      ...desktopPolicy.mainWindow,
      webPreferences: { sandbox: true, plugins: true, preload: path.join(__dirname, "preload.js"), additionalArguments: shellApiArguments },
      show: false,
    });
    extraWindows.add(extra);
    attachTrackpadNavigation(extra);
    attachZoomShortcuts(extra);
    extra.once("ready-to-show", () => {
      extra.show();
      extra.focus();
    });
    extra.webContents.on("did-finish-load", () => {
      extra.webContents.zoomLevel = zoomLevel;
    });
    extra.webContents.setWindowOpenHandler(({ url }) => {
      shell.openExternal(externalGithubUrl(url));
      return { action: "deny" };
    });
    extra.on("swipe", (event, direction) => {
      const history = extra.webContents.navigationHistory;
      if (direction === "left" && history.canGoBack()) history.goBack();
      else if (direction === "right" && history.canGoForward()) history.goForward();
    });
    extra.on("closed", () => extraWindows.delete(extra));
    extra.loadURL(hash ? `${serverOrigin}/${hash}` : serverOrigin);
    return extra;
  }


  function showMainWindow() {
    if (!win || win.isDestroyed()) {
      pendingMainShow = true;
      return false;
    }
    if (!mainWindowReadyToShow) {
      // A hidden macOS window may not finish its first frame until a show is
      // requested. Keep the reveal pending so the ready handler focuses it.
      pendingMainShow = true;
      showDockIcon();
      win.show();
      return true;
    }
    pendingMainShow = false;
    if (win.isMinimized()) win.restore();
    showDockIcon();
    win.show();
    win.focus();
    app.focus({ steal: true });
    return true;
  }

  function showDockIcon() {
    if (process.platform !== "darwin" || dockIconVisible === true) return;
    app.setActivationPolicy("regular");
    app.dock.show();
    dockIconVisible = true;
  }

  function hideDockIcon() {
    if (process.platform !== "darwin" || dockIconVisible === false) return;
    app.dock.hide();
    dockIconVisible = false;
  }

  // ⌘W closes the visible surface, but a running app keeps its Dock tile.
  function hideMainWindow() {
    if (!win || win.isDestroyed()) return;
    win.hide();
  }

  function hideAppFromDock() {
    hideMainWindow();
    // extras carry no restorable state and showMainWindow() cannot bring them back, so close them
    for (const extra of [...extraWindows]) extra.close();
    for (const panel of [paletteWin, quickGenerateWin]) {
      if (panel && !panel.isDestroyed()) panel.hide();
    }
    hideDockIcon();
  }

  const hideMenuItem = {
    label: desktopPolicy.menu.hideLabel,
    click: hideAppFromDock,
    ...(desktopPolicy.menu.hideAccelerator ? { accelerator: desktopPolicy.menu.hideAccelerator } : {}),
  };
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: "about" },
          { type: "separator" },
          ...(desktopPolicy.menu.hideRole ? [{ role: "hide" }] : []),
          hideMenuItem,
          { type: "separator" },
          { label: "Quit PR Cockpit", click: quitPrCockpit },
        ],
      },
      {
        label: "File",
        submenu: [{ label: "New Window", accelerator: "CommandOrControl+N", click: () => openExtraWindow() }, { role: "close" }],
      },
      { role: "editMenu" },
      { label: "View", submenu: [
        { role: "reload" }, { role: "forceReload" }, { role: "toggleDevTools" },
        { label: "Record Performance Profile", click: async () => {
          const flash = (message) => win?.webContents.executeJavaScript(`window.cockpitFlash && window.cockpitFlash(${JSON.stringify(message)})`).catch(() => {});
          try {
            flash("Recording performance for 20 seconds…");
            const directory = await recordPerformanceProfile(win, serverOrigin);
            flash("Performance profile saved");
            shell.showItemInFolder(path.join(directory, "summary.md"));
          } catch (error) {
            dialog.showErrorBox("Performance recording failed", String(error));
          }
        } },
      ] },
      { role: "windowMenu" },
    ]),
  );

  if (process.platform === "darwin") {
    const pidFile = path.join(dataDir, "shell.pid");
    function removePidFile() {
      try {
        if (fs.readFileSync(pidFile, "utf8").split("\n")[0].trim() === String(process.pid)) fs.unlinkSync(pidFile);
      } catch {
        // pidfile gone or owned by a newer instance
      }
    }
    app.on("will-quit", removePidFile);
    process.on("SIGWINCH", () => {
      if (!isQuitting) showMainWindow();
    });
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const started = execSync(`ps -o lstart= -p ${process.pid}`).toString().trim();
      fs.writeFileSync(pidFile, `${process.pid}\n${started}\n`);
    } catch (err) {
      console.error("pr-cockpit: failed to write pidfile", err);
    }

    app.on("open-url", (event, url) => {
      event.preventDefault();
      const action = protocolAction(url);
      if (!action) return;
      if (isManaged) {
        if (action.type === "focus-main") showMainWindow();
        else openDeepLink(url);
        return;
      }
      handingOff = true;
      const installedLauncher = path.join(os.homedir(), "Library", "Application Support", "PR Cockpit", "launch");
      const usesInstalledLauncher = !process.env.COCKPIT_LAUNCHER && fs.existsSync(installedLauncher);
      const cockpit =
        process.env.COCKPIT_LAUNCHER || (usesInstalledLauncher ? installedLauncher : path.join(__dirname, "..", "scripts", "cockpit"));
      const env = usesInstalledLauncher
        ? { ...process.env, COCKPIT_ROOT: path.join(__dirname, ".."), COCKPIT_LAUNCHER: cockpit, COCKPIT_NO_BUILD: "1" }
        : process.env;
      const args = action.type === "open-pr" ? [`${action.owner}/${action.repo}#${action.number}`] : [];
      spawn(cockpit, args, { detached: true, stdio: "ignore", env }).unref();
      quitPrCockpit();
    });
  }

  function openDeepLink(url) {
    const hash = deepLinkHash(url);
    if (!hash) return;
    if (win && !win.isDestroyed() && mainReady) {
      clearTimeout(mainRetryTimer);
      win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}`);
      showMainWindow();
    } else {
      pendingDeepLink = hash;
    }
  }


  function flushPendingBoundsSave() {
    if (!boundsSaveTimer) return;
    clearTimeout(boundsSaveTimer);
    boundsSaveTimer = null;
    if ((perViewSizeEnabled || perViewPositionEnabled) && win && !win.isDestroyed()) saveModeBounds(currentMode, win.getBounds());
  }

  async function killServerAndQuit() {
    try {
      await fetch(`${serverOrigin}/api/shutdown`, { method: "POST", signal: AbortSignal.timeout(2000) });
    } catch {
      // server may already be dead
    }
    quitPrCockpit();
  }

  function showUpdateFailed(reason) {
    if (win && !win.isDestroyed()) {
      win.webContents
        .executeJavaScript(`window.cockpitFlash && window.cockpitFlash(${JSON.stringify("Update failed: " + reason)})`)
        .catch(() => {});
    }
  }

  function updateAndRestart() {
    if (updating) return;
    updating = true;
    flushPendingBoundsSave();
    const updateScript = path.join(__dirname, "..", "scripts", "update");
    const child = spawn(updateScript, [], {
      cwd: path.join(__dirname, ".."),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(process.platform === "linux" ? { env: { ...process.env, COCKPIT_UPDATE_GUI: "1" } } : {}),
    });
    let handedOff = false;
    let stdout = "";
    let stderr = "";
    // Quit only once the pull succeeded; a failed pull keeps the app running and surfaces the error.
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (!handedOff && stdout.includes("PULL_OK")) {
        handedOff = true;
        // The updater has staged a complete replacement and owns relaunch from here.
        void localRunShutdown.run().then(() => app.exit(0)).catch(() => {
          // Do not orphan a detached PR process just to finish an update.
          updating = false;
          showUpdateFailed("The local app could not stop. Stop the local run and try updating again.");
        });
      }
    });
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.once("error", (err) => {
      if (handedOff) return;
      console.error("pr-cockpit: failed to spawn update script", err);
      updating = false;
      showUpdateFailed(err.message);
    });
    child.once("exit", (code) => {
      if (handedOff) return;
      updating = false;
      if (code === 0) return;
      const match = stderr.match(/UPDATE_FAILED (.*)/);
      showUpdateFailed(match ? match[1].trim() : "update failed");
    });
    child.unref();
  }

  // Cmd+Q is handled by the custom Hide PR Cockpit menu action. All actual
  // macOS Quit commands (the app menu, Dock, and tray) should still terminate.
  app.on("before-quit", (event) => {
    // Await bounded process-tree shutdown before Electron exits; never adopt an
    // old PID or restart local code when the shell is next opened.
    if (localRunService && !localRunShutdown.finished()) {
      event.preventDefault();
      if (!localRunQuitPending) {
        localRunQuitPending = true;
        void localRunShutdown.run().then(() => app.quit()).catch(() => {
          localRunQuitPending = false;
          isQuitting = false;
          void dialog.showMessageBox({
            type: "error", title: "Local app could not stop",
            message: "Stop the local run and try quitting again.", buttons: ["OK"],
          });
        });
      }
      return;
    }
    isQuitting = true;
    globalShortcut.unregisterAll();
    flushPendingBoundsSave();
  });


  app.on("second-instance", (event, argv) => {
    // launchd may retry its hidden foreground-shell job while another managed
    // instance still owns Electron's lock. That is a background ownership
    // collision, not a request to reveal the UI.
    if (argv.includes("--cockpit-hidden")) return;
    const protocolArg = protocolArgFromArgv(argv);
    if (protocolArg) {
      const action = protocolAction(protocolArg);
      if (action?.type === "focus-main") {
        showMainWindow();
      } else if (action?.type === "open-pr") {
        pendingMainShow = true;
        openDeepLink(protocolArg);
      }
      return;
    }
    const url = cockpitUrlFromArgv(argv);
    if (!win || win.isDestroyed()) {
      if (url) pendingMainUrl = url;
      pendingMainShow = true;
      return;
    }
    if (url && url !== win.webContents.getURL()) {
      clearTimeout(mainRetryTimer);
      win.loadURL(url);
    }
    showMainWindow();
  });

  app.on("activate", () => {
    showMainWindow();
  });

  app.on("window-all-closed", () => {});

  app.whenReady().then(async () => {
    if (handingOff) return;
    if (process.platform === "darwin") {
      if (startHidden) hideDockIcon();
      else showDockIcon();
    }

    const firstUrl = pendingMainUrl || initialUrl;
    currentMode = modeFromUrl(firstUrl);

    win = new BrowserWindow({
      width: 1440,
      height: 900,
      backgroundColor: windowBackgroundColor(),
      ...desktopPolicy.mainWindow,
      webPreferences: { sandbox: true, plugins: true, preload: path.join(__dirname, "preload.js"), additionalArguments: shellApiArguments },
      show: false,
    });

    attachTrackpadNavigation(win);
    win.once("ready-to-show", () => {
      mainWindowReadyToShow = true;
      if (!startHidden || pendingMainShow) showMainWindow();
    });
    // Machine-local configuration and checkout ownership deliberately do not
    // use dataDir, backend checkout APIs, or the backend's filesystem paths.
    localRunService = createLocalRunService({
      root: path.join(app.getPath("userData"), "local-run"),
      serverOrigin,
      createRunner: (options) => require("./localPrRunner").createLocalPrRunner(options),
      pickFolder: async (event) => {
        const parent = BrowserWindow.fromWebContents(event.sender);
        const result = await dialog.showOpenDialog(parent, {
          title: "Choose your project checkout",
          buttonLabel: "Use project",
          properties: ["openDirectory"],
        });
        return result.canceled ? null : result.filePaths[0];
      },
      confirm: async (target, follow, event) => {
        const parent = BrowserWindow.fromWebContents(event.sender);
        const result = await dialog.showMessageBox(parent, {
          type: "warning",
          title: follow ? "Follow this PR locally?" : "Run this PR locally?",
          message: `${target.repo} #${target.number} by @${target.author}`,
          detail: `Run commit ${target.headSha.slice(0, 12)} in a separate checkout on this computer${target.backendHost ? ` using the online backend ${target.backendHost}` : ""}. This executes the PR's code and dependency scripts with your local account's access. Only continue if you trust this author and repository.\n\nFollowing also permits new pushes to this same PR to execute automatically. A changed author or source, a closed PR, or local edits pauses the runner.`,
          buttons: ["Cancel", follow ? "Follow updates" : "Run locally"],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
          checkboxLabel: "Automatically follow new pushes",
          checkboxChecked: follow,
        });
        return { accepted: result.response === 1, followUpdates: result.checkboxChecked };
      },
      onStatus: (state) => {
        for (const window of cockpitWindows()) {
          if (new URL(window.webContents.getURL() || "about:blank").origin === serverOrigin) {
            window.webContents.send("cockpit:local-run:status-changed", state);
          }
        }
      },
    });
    registerLocalRunIpc({
      ipcMain, service: localRunService, serverOrigin,
      ownsContents: (contents) => cockpitWindows().some((window) => window.webContents === contents),
    });

    ipcMain.handle("cockpit:open-editor", async (_event, payload) => {
      const repo = payload?.repo;
      const number = payload?.number;
      const editorTarget = payload?.target;
      const headSha = payload?.headSha;
      if (
        !validPrIdentity(repo, number)
        || !validEditorHead(headSha)
        || !editorTarget
        || typeof editorTarget !== "object"
        || typeof editorTarget.path !== "string"
        || !editorTarget.path
        || (editorTarget.line !== null && (!Number.isInteger(editorTarget.line) || editorTarget.line <= 0))
      ) {
        return { error: "bad editor request" };
      }
      const key = `${repo}#${number}@${headSha}`;
      const preparation = editorPreparations.get(key);
      if (preparation) await preparation.catch(() => {});
      let checkout = editorCheckoutPaths.get(key);
      let target;
      if (checkout) {
        try {
          target = editorTargetInCheckout(checkout, editorTarget.path);
        } catch {
          editorCheckoutPaths.delete(key);
          checkout = null;
        }
      }
      if (!checkout) {
        try {
          const query = `?file=${encodeURIComponent(editorTarget.path)}`;
          const res = await fetch(`${serverOrigin}/api/pr/${repo}/${number}/checkout${query}`);
          const body = await res.json();
          if (!res.ok) return { error: body.error || `checkout materialization failed (${res.status})` };
          if (typeof body.path !== "string" || !path.isAbsolute(body.path)) return { error: "server returned an invalid checkout path" };
          if (typeof body.target !== "string" || !path.isAbsolute(body.target)) return { error: "server returned an invalid editor target" };
          checkout = body.path;
          target = body.target;
          const checkoutPrefix = checkout.endsWith(path.sep) ? checkout : `${checkout}${path.sep}`;
          if (!target.startsWith(checkoutPrefix)) return { error: "editor target escapes the checkout" };
          editorCheckoutPaths.set(key, checkout);
        } catch (err) {
          return { error: `checkout materialization failed: ${err.message}` };
        }
      }
      if (!win || win.isDestroyed()) return { error: "editor launch failed: no cockpit window" };
      return runEditorSession(checkout, target, editorTarget.path, editorTarget.line, win.getBounds());
    });
    ipcMain.handle("cockpit:prepare-editor", async (_event, payload) => {
      const repo = payload?.repo;
      const number = payload?.number;
      const headSha = payload?.headSha;
      if (!validPrIdentity(repo, number) || !validEditorHead(headSha)) return { error: "bad editor request" };
      try {
        await prepareEditorCheckout(repo, number, headSha);
        return { ok: true };
      } catch (err) {
        return { error: `checkout materialization failed: ${err.message}` };
      }
    });
    ipcMain.handle("cockpit:finish-editor", (_event, sessionId) => {
      if (typeof sessionId !== "string" || sessionId.length > 64) return { error: "bad editor session" };
      return finishEditorSession(sessionId);
    });
    ipcMain.handle("cockpit:open-setup", async (_event, action) => {
      if (!win || win.isDestroyed()) return { error: "setup launch failed: no cockpit window" };
      return launchSetupTerminal(action, win.getBounds(), process.env, process.platform, process.env.COCKPIT_REPLICA_SSH_HOST || "");
    });
    ipcMain.handle("cockpit:install-git", async () => {
      if (process.platform !== "darwin") {
        await shell.openExternal("https://git-scm.com/downloads");
        return { ok: true };
      }
      return new Promise((resolve) => {
        const installer = spawn("/usr/bin/xcode-select", ["--install"], { stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        installer.stderr.on("data", (chunk) => (stderr += chunk));
        installer.once("error", (error) => resolve({ error: `Git installer failed: ${error.message}` }));
        installer.once("exit", (code) => resolve(code === 0 ? { ok: true } : { error: stderr.trim() || "Git installer did not open" }));
      });
    });
    ipcMain.handle("cockpit:open-data-folder", async () => {
      const error = await shell.openPath(dataDir);
      return error ? { error } : { ok: true };
    });
    ipcMain.handle("cockpit:native-palette", () => currentNativePalette());
    ipcMain.handle("cockpit:open-window", (_event, hash) => {
      openExtraWindow(typeof hash === "string" && hash.startsWith("#/") ? hash : null);
    });

    // Settings only tune background + per-view bounds; fetch them off the first-paint path and apply on arrival.
    fetchSettings()
      .then((settings) => {
        if (!win || win.isDestroyed() || !settings) return;
        applyShellSettings(settings);
        if (perViewSizeEnabled || perViewPositionEnabled) {
          const stored = loadAllBounds()[currentMode];
          if (stored) win.setBounds(windowBoundsForRestore(win.getBounds(), stored, perViewSizeEnabled, perViewPositionEnabled));
        }
      })
      .finally(() => {
        initialBoundsRestoreComplete = true;
      });

    nativeTheme.on("updated", () => {
      if (shellThemePreference === "system") syncWindowBackground();
      broadcastNativePalette();
    });

    tray = new Tray(path.join(__dirname, "..", "assets", desktopPolicy.trayIcon));
    tray.setToolTip("PR Cockpit");
    const appTrayItems = [
      {
        label: desktopPolicy.menu.showLabel,
        click: showMainWindow,
      },
      { type: "separator" },
      ...(desktopPolicy.menu.canUpdate ? [{ label: desktopPolicy.menu.updateLabel, click: updateAndRestart }] : []),
      ...(desktopPolicy.menu.canStopServer
        ? [
            { label: desktopPolicy.menu.stopServerLabel, click: killServerAndQuit },
            { type: "separator" },
          ]
        : []),
      { label: "Quit PR Cockpit", click: quitPrCockpit },
    ];
    function setTrayMenu(releaseRows) {
      const releaseItems = releaseRows.map((row) => ({
        label: row.label,
        enabled: row.target !== null,
        click: () => openReleaseLink(row.url),
      }));
      tray.setContextMenu(
        Menu.buildFromTemplate(releaseItems.length ? [...releaseItems, { type: "separator" }, ...appTrayItems] : appTrayItems),
      );
    }
    setTrayMenu([]);
    tray.on("click", showMainWindow);
    shellProcessOwnership?.markTrayReady();

    attachZoomShortcuts(win);

    win.webContents.on("did-finish-load", () => {
      win.webContents.zoomLevel = zoomLevel;
      if (mainLoadFailed) {
        mainLoadFailed = false; // Chromium fires did-finish-load for its error page after did-fail-load
        return;
      }
      mainReady = true;
      if (pendingFlashMessage) {
        const message = pendingFlashMessage;
        pendingFlashMessage = null;
        flashRenderer(message);
      }
      if (pendingDeepLink) {
        const hash = pendingDeepLink;
        pendingDeepLink = null;
        win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}`);
        showMainWindow();
      }
    });

    function reloadMain() {
      clearTimeout(mainRetryTimer);
      if (!win || win.isDestroyed()) return;
      mainReady = false;
      win.loadURL(initialUrl);
    }
    win.webContents.on("did-fail-load", (event, errorCode, desc, url, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return; // -3 ERR_ABORTED: a load we superseded, not a real failure
      mainReady = false;
      mainLoadFailed = true;
      mainRetryTimer = setTimeout(reloadMain, 1500);
    });
    win.webContents.on("render-process-gone", reloadMain);

    win.webContents.setWindowOpenHandler(({ url }) => {
      shell.openExternal(externalGithubUrl(url));
      return { action: "deny" };
    });

    win.webContents.on("did-navigate-in-page", async (event, url) => {
      applyShortcuts();
      const navigationGeneration = ++boundsNavigationGeneration;
      const newMode = modeFromUrl(url);
      const prevMode = currentMode;
      const modeChanged = newMode !== prevMode;
      const supersedesPendingNavigation = boundsNavigationPending !== 0;
      let prevBounds = null;
      if (modeChanged) {
        flushPendingBoundsSave();
        prevBounds = win.getBounds();
        currentMode = newMode;
        boundsNavigationPending = navigationGeneration;
      }

      const settings = await fetchSettings();
      if (navigationGeneration !== boundsNavigationGeneration || currentMode !== newMode || win.isDestroyed()) {
        if (boundsNavigationPending === navigationGeneration) boundsNavigationPending = 0;
        return;
      }
      applyShellSettings(settings);
      if (!modeChanged) return;
      if (!perViewSizeEnabled && !perViewPositionEnabled) {
        boundsNavigationPending = 0;
        return;
      }
      if (initialBoundsRestoreComplete && !supersedesPendingNavigation && !boundsRestoreGeneration) {
        saveModeBounds(prevMode, prevBounds);
      }
      const stored = loadAllBounds()[newMode];
      if (!stored) {
        boundsNavigationPending = 0;
        return;
      }
      boundsRestoreGeneration = navigationGeneration;
      try {
        await win.webContents.executeJavaScript(
          "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
        );
      } catch {
        if (boundsRestoreGeneration === navigationGeneration) boundsRestoreGeneration = 0;
        if (boundsNavigationPending === navigationGeneration) boundsNavigationPending = 0;
        return;
      }
      if (navigationGeneration === boundsNavigationGeneration && currentMode === newMode && !win.isDestroyed()) {
        win.setBounds(windowBoundsForRestore(win.getBounds(), stored, perViewSizeEnabled, perViewPositionEnabled));
      }
      if (boundsRestoreGeneration === navigationGeneration) boundsRestoreGeneration = 0;
      if (boundsNavigationPending === navigationGeneration) boundsNavigationPending = 0;
    });

    function scheduleBoundsSave() {
      if (boundsNavigationPending) return;
      clearTimeout(boundsSaveTimer);
      boundsSaveTimer = setTimeout(() => {
        if (!win || win.isDestroyed() || boundsNavigationPending) return;
        saveModeBounds(currentMode, win.getBounds());
      }, 500);
    }
    win.on("resize", () => {
      if (perViewSizeEnabled) scheduleBoundsSave();
    });
    win.on("move", () => {
      if (perViewPositionEnabled) scheduleBoundsSave();
    });

    win.on("close", (e) => {
      if (isQuitting) return;
      e.preventDefault();
      hideMainWindow();
    });

    // Pick up freshly-saved keybinds. Blur is when you'd leave the app to test a global
    // shortcut; the guard inside applyShortcuts makes the settings re-read a no-op unless
    // something changed. Keybind saves publish no settings invalidation, so they lean on blur + navigation.
    win.on("blur", () => applyShortcuts());

    win.on("swipe", (event, direction) => {
      const history = win.webContents.navigationHistory;
      if (direction === "left" && history.canGoBack()) history.goBack();
      else if (direction === "right" && history.canGoForward()) history.goForward();
    });

    win.loadURL(firstUrl);

    // Panels only hide, so their renderer keeps its state between presentations.
    function createPanel({ name, url, width, height, minWidth, minHeight, resizable = false, hasShadow = false, hideOnBlur = true, plugins = false, openEvent, closeHash, onHide = () => {}, onNavigate = () => false }) {
      const baseHash = new URL(url).hash;
      const saved = resizable ? loadPanelSizes()[name] : null;
      const panelWin = new BrowserWindow({
        width: saved?.width ?? width,
        height: saved?.height ?? height,
        minWidth,
        minHeight,
        // nonactivating NSPanel: takes keyboard focus while another app stays active —
        // app.focus({steal:true}) is ignored by modern macOS cooperative activation
        ...desktopPolicy.paletteWindow,
        frame: false,
        resizable,
        alwaysOnTop: true,
        skipTaskbar: true,
        show: false,
        transparent: true,
        hasShadow,
        backgroundColor: "#00000000",
        // Keep panel loads off the main window's potentially saturated HTTP connection pool.
        webPreferences: {
          sandbox: true,
          plugins,
          partition: `cockpit-${name}`,
          preload: path.join(__dirname, "preload.js"),
          additionalArguments: shellApiArguments,
        },
      });
      let ready = false;
      let retryTimer = null;
      let loadFailed = false;
      let loading = false;
      const pendingOpenEvent = createPanelOpenEvent(openEvent);
      let sizeSaveTimer = null;
      if (resizable) {
        panelWin.on("resize", () => {
          clearTimeout(sizeSaveTimer);
          sizeSaveTimer = setTimeout(() => {
            if (!panelWin.isDestroyed()) savePanelSize(name, panelWin.getSize());
          }, 300);
        });
      }
      function load() {
        clearTimeout(retryTimer);
        if (panelWin.isDestroyed() || loading) return;
        ready = false;
        loading = true;
        panelWin.loadURL(url).catch(() => {});
      }
      function hide() {
        pendingOpenEvent.clear();
        onHide();
        if (!panelWin.isDestroyed()) panelWin.hide();
      }
      function present() {
        if (isQuitting || panelWin.isDestroyed() || !ready) return;
        const script = pendingOpenEvent.takeScript();
        if (!script) return;
        panelWin.webContents
          .executeJavaScript(script)
          .catch(() => {});
        panelWin.center();
        panelWin.show();
        panelWin.focus();
        panelWin.webContents.focus();
      }
      function show(detail) {
        if (isQuitting || panelWin.isDestroyed()) return;
        pendingOpenEvent.request(detail);
        if (!ready) {
          load();
          return;
        }
        present();
      }
      load();
      panelWin.webContents.on("did-finish-load", () => {
        loading = false;
        panelWin.webContents.zoomLevel = zoomLevel;
        if (loadFailed) {
          loadFailed = false; // Chromium fires did-finish-load for its own error page after did-fail-load
          return;
        }
        ready = true;
        if (pendingOpenEvent.pending) present();
      });
      panelWin.webContents.on("did-fail-load", (event, errorCode, desc, failedUrl, isMainFrame) => {
        if (!isMainFrame || errorCode === -3) return; // -3 ERR_ABORTED: a load we superseded, not a real failure
        ready = false;
        loading = false;
        loadFailed = true;
        panelWin.hide();
        retryTimer = setTimeout(load, 1500);
      });
      panelWin.webContents.on("render-process-gone", (event, details) => {
        if (isQuitting || panelWin.isDestroyed()) return;
        if (panelWin.isVisible() && !pendingOpenEvent.pending) pendingOpenEvent.request();
        ready = false;
        loading = false;
        panelWin.hide();
        console.error(`pr-cockpit: ${name} renderer gone (${details.reason}, exitCode=${details.exitCode})`);
        load();
      });
      if (hideOnBlur) panelWin.on("blur", hide);
      panelWin.on("close", (e) => {
        if (isQuitting) return;
        e.preventDefault();
        hide();
      });
      panelWin.webContents.on("did-navigate-in-page", (event, navigatedUrl) => {
        const hash = new URL(navigatedUrl).hash;
        if (hash !== closeHash && !onNavigate(hash)) return;
        hide();
        panelWin.webContents.executeJavaScript(`history.replaceState(null, '', ${JSON.stringify(baseHash)})`).catch(() => {});
      });
      return {
        win: panelWin,
        show,
        hide,
        cancelPendingShow() { pendingOpenEvent.clear(); },
        destroy() {
          clearTimeout(retryTimer);
          clearTimeout(sizeSaveTimer);
          if (!panelWin.isDestroyed()) panelWin.destroy();
        },
      };
    }

    const palette = createPanel({
      name: "palette",
      url: paletteUrl,
      width: 680,
      height: 440,
      openEvent: "cockpit:open-palette",
      closeHash: "#/palette/close",
      onNavigate(hash) {
        const go = hash.match(/^#\/palette\/(go|window|github)\/([\w.-]+(?:\/[\w.-]+)+)\/(\d+)$/);
        const route = hash.match(/^#\/palette\/route\/(inbox|actions|settings)$/);
        if (route) {
          const destinations = { inbox: "#/", actions: "#/actions", settings: "#/settings" };
          win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(destinations[route[1]])}`);
          showMainWindow();
          return true;
        }
        if (!go) return false;
        const [, verb, repo, number] = go;
        if (verb === "github") shell.openExternal(repo.split("/").length > 2 ? `https://${repo}/-/merge_requests/${number}` : externalGithubUrl(`https://github.com/${repo}/pull/${number}`));
        else if (verb === "window") openExtraWindow(`#/pr/${repo}/${number}`);
        else {
          win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(`#/pr/${repo}/${number}`)}`);
          showMainWindow();
        }
        return true;
      },
    });
    paletteWin = palette.win;
    const showPalette = palette.show;

    // Quick Generate is opt-in: its panel and shortcut exist only while the setting is on, and
    // turning it off destroys the panel along with any draft in it.
    let quickGeneratePanel = null;
    const selectionOpener = createSelectionOpener({
      getPanel: () => quickGeneratePanel,
      capture: createSelectionCapture(),
      reportFailure(failure, panel) {
        if (panel.win.isDestroyed()) return;
        dialog.showMessageBox(panel.win, {
          type: "warning",
          message: failure.message,
          detail: failure.detail,
          buttons: ["Enter Manually"],
          defaultId: 0,
          cancelId: 0,
        }).catch(() => {});
      },
    });
    function setQuickGenerateEnabled(enabled) {
      if (enabled && !quickGeneratePanel) {
        quickGeneratePanel = createPanel({
          name: "quick generate",
          url: quickGenerateUrl,
          width: 720,
          height: 560,
          minWidth: 480,
          minHeight: 360,
          resizable: true,
          hasShadow: true,
          hideOnBlur: false,
          plugins: true,
          onHide: () => selectionOpener.cancel(),
          openEvent: "cockpit:open-quick-generate",
          closeHash: "#/quick-generate/close",
        });
        quickGenerateWin = quickGeneratePanel.win;
      } else if (!enabled && quickGeneratePanel) {
        selectionOpener.cancel();
        quickGeneratePanel.destroy();
        quickGeneratePanel = null;
        quickGenerateWin = null;
      }
    }

    function showQuickGenerate() {
      void selectionOpener.open();
    }

    // Release status is opt-in: the tray title carries its lights, the tray menu leads with one
    // line per light, and the shortcut opens a non-activating overlay. Run links go to the browser;
    // a release PR link opens that PR in Cockpit.
    let releasePanel = null;
    let releasePoll = null;
    function openReleaseLink(url) {
      const target = releaseLinkTarget(url);
      if (target === "external") {
        shell.openExternal(url);
      } else if (target === "pr") {
        pendingMainShow = true;
        openDeepLink(url);
      }
    }
    async function refreshReleaseTray() {
      let status = null;
      try {
        const res = await fetch(`${serverOrigin}/api/release-status`, { signal: AbortSignal.timeout(20_000) });
        if (res.ok) status = await res.json();
      } catch {}
      // The shared formatter is ESM; import() loads it from this CommonJS shell on every Electron.
      const { releaseRowLabel } = await import("../shared/releaseTime.js");
      if (!releasePanel || tray.isDestroyed()) return;
      tray.setTitle(releaseTrayTitle(status));
      tray.setToolTip(releaseTrayTooltip(status));
      setTrayMenu(releaseMenuRows(status, releaseRowLabel));
    }
    function setReleaseStatusEnabled(enabled) {
      if (enabled && !releasePanel) {
        releasePanel = createPanel({
          name: "release status",
          url: releaseStatusUrl,
          width: 520,
          height: 124,
          openEvent: "cockpit:open-release-status",
          closeHash: "#/release-status/close",
          onNavigate(hash) {
            const open = hash.match(/^#\/release-status\/open\/(.+)$/);
            if (!open) return false;
            openReleaseLink(decodeURIComponent(open[1]));
            return true;
          },
        });
        void refreshReleaseTray();
        releasePoll = setInterval(refreshReleaseTray, RELEASE_STATUS_POLL_MS);
      } else if (!enabled && releasePanel) {
        clearInterval(releasePoll);
        releasePoll = null;
        releasePanel.destroy();
        releasePanel = null;
        if (!tray.isDestroyed()) {
          tray.setTitle("");
          tray.setToolTip("PR Cockpit");
          setTrayMenu([]);
        }
      }
    }
    function showReleaseStatus() {
      void refreshReleaseTray();
      releasePanel?.show();
    }

    function flashRenderer(message) {
      if (!win || win.isDestroyed() || !mainReady) {
        pendingFlashMessage = message;
        return;
      }
      win.webContents
        .executeJavaScript(`window.cockpitFlash && window.cockpitFlash(${JSON.stringify(message)})`)
        .catch(() => {
          pendingFlashMessage = message;
        });
    }

    function registerOrDefault(accelerator, fallback, handler) {
      const register = (candidate) => {
        try {
          return globalShortcut.register(candidate, handler);
        } catch {
          return false;
        }
      };
      if (register(accelerator)) return;
      console.error(`pr-cockpit: failed to register global shortcut ${accelerator}`);
      if (accelerator !== fallback && register(fallback)) {
        flashRenderer(`Couldn't register the shortcut ${accelerator} — falling back to ${fallback}.`);
        return;
      }
      if (accelerator !== fallback) console.error(`pr-cockpit: failed to register fallback global shortcut ${fallback}`);
      flashRenderer(
        accelerator === fallback
          ? `Couldn't register the shortcut ${accelerator} — another app may be using it.`
          : `Couldn't register the shortcuts ${accelerator} or ${fallback} — another app may be using them.`,
      );
    }

    let appliedApp = null;
    let appliedPalette = null;
    let appliedQuickGenerate = false;
    let appliedReleaseStatus = false;

    async function applyShortcuts() {
      const settings = await fetchSettings();
      if (isQuitting) return;
      shellThemePreference = normalizeThemePreference(settings?.theme);
      nativeTheme.themeSource = shellThemePreference;
      syncWindowBackground();
      const releaseStatus = settings ? settings.release_status != null : appliedReleaseStatus;
      setReleaseStatusEnabled(releaseStatus);
      if (!isManaged) return; // dev instance: don't steal the installed app's global shortcuts
      const shortcuts = configuredShortcuts(process.platform, settings);
      const openApp = shortcuts.openApp;
      const openPalette = shortcuts.openPalette;
      // An unreachable server keeps Quick Generate as it was instead of tearing down its draft.
      const quickGenerate = settings ? settings.quick_generate_enabled === true : appliedQuickGenerate;
      if (
        openApp === appliedApp &&
        openPalette === appliedPalette &&
        quickGenerate === appliedQuickGenerate &&
        releaseStatus === appliedReleaseStatus
      ) return;
      appliedApp = openApp;
      appliedPalette = openPalette;
      appliedQuickGenerate = quickGenerate;
      appliedReleaseStatus = releaseStatus;
      globalShortcut.unregisterAll();
      registerOrDefault(openApp, DEFAULT_OPEN_APP, showMainWindow);
      registerOrDefault(openPalette, DEFAULT_OPEN_PALETTE, showPalette);
      setQuickGenerateEnabled(quickGenerate);
      if (quickGenerate) registerOrDefault(QUICK_GENERATE_SHORTCUT, QUICK_GENERATE_SHORTCUT, showQuickGenerate);
      if (releaseStatus) registerOrDefault(RELEASE_STATUS_SHORTCUT, RELEASE_STATUS_SHORTCUT, showReleaseStatus);
    }

    applyShortcuts();
    // Renderers relay the server's settings invalidations, which arrive even while the app is hidden.
    ipcMain.on("cockpit:settings-changed", () => applyShortcuts());
  });
}
