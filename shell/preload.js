const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("cockpitShell", {
  trackpadNavigationSupported: process.platform === "darwin",
  onTrackpadNavigationPhase: (callback) => {
    const listener = (_event, phase) => {
      if (["begin", "end", "cancel"].includes(phase)) callback(phase);
    };
    ipcRenderer.on("cockpit:trackpad-phase", listener);
    return () => ipcRenderer.removeListener("cockpit:trackpad-phase", listener);
  },
  openEditor: (repo, number, target, headSha) => ipcRenderer.invoke("cockpit:open-editor", { repo, number, target, headSha }),
  ...(process.argv.includes("--cockpit-prepare-editor") ? {
    prepareEditor: (repo, number, headSha) => ipcRenderer.invoke("cockpit:prepare-editor", { repo, number, headSha }),
  } : {}),
  ...(process.argv.includes("--cockpit-local-run") ? {
    localRun: {
      getSettings: () => ipcRenderer.invoke("cockpit:local-run:getSettings"),
      configure: () => ipcRenderer.invoke("cockpit:local-run:configure"),
      setEnabled: (enabled) => ipcRenderer.invoke("cockpit:local-run:setEnabled", enabled),
      status: () => ipcRenderer.invoke("cockpit:local-run:status"),
      start: (input) => ipcRenderer.invoke("cockpit:local-run:start", input),
      stop: () => ipcRenderer.invoke("cockpit:local-run:stop"),
      setFollow: (follow) => ipcRenderer.invoke("cockpit:local-run:setFollow", follow),
      sync: () => ipcRenderer.invoke("cockpit:local-run:sync"),
      onStatus: (callback) => {
        const listener = (_event, status) => callback(status);
        ipcRenderer.on("cockpit:local-run:status-changed", listener);
        return () => ipcRenderer.removeListener("cockpit:local-run:status-changed", listener);
      },
    },
  } : {}),
  finishEditor: (sessionId) => ipcRenderer.invoke("cockpit:finish-editor", sessionId),
  openSetup: (action) => ipcRenderer.invoke("cockpit:open-setup", action),
  installGit: () => ipcRenderer.invoke("cockpit:install-git"),
  openDataFolder: () => ipcRenderer.invoke("cockpit:open-data-folder"),
  openWindow: (hash) => ipcRenderer.invoke("cockpit:open-window", hash),
  refreshSettings: () => ipcRenderer.send("cockpit:settings-changed"),
  ...(process.argv.includes("--cockpit-native-palette") ? {
    getNativePalette: () => ipcRenderer.invoke("cockpit:native-palette"),
  } : {}),
  onNativePaletteChanged: (callback) => {
    const listener = (_event, palette) => callback(palette);
    ipcRenderer.on("cockpit:native-palette-changed", listener);
    return () => ipcRenderer.removeListener("cockpit:native-palette-changed", listener);
  },
});
