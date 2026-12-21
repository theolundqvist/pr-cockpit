const { expect, test } = require("bun:test");
const fs = require("fs");
const vm = require("vm");

function bridge(argv) {
  let exposed;
  const calls = [];
  const listeners = new Map();
  vm.runInNewContext(fs.readFileSync(require.resolve("./preload.js"), "utf8"), {
    process: { argv, platform: "darwin" },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { exposed = value; } },
      ipcRenderer: { invoke: (...args) => { calls.push(args); return Promise.resolve(); }, on: (name, fn) => listeners.set(name, fn), removeListener: (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); } },
    }),
  });
  return { exposed, calls, listeners };
}

test("updated preload does not invoke APIs absent from an older running shell", () => {
  const { exposed, calls } = bridge([]);
  expect(exposed.getNativePalette).toBeUndefined();
  expect(exposed.prepareEditor).toBeUndefined();
  expect(exposed.localRun).toBeUndefined();
  expect(calls).toEqual([]);
});

test("current shell advertises optional IPC handlers to its preload", async () => {
  const { exposed, calls } = bridge(["--cockpit-native-palette", "--cockpit-prepare-editor"]);
  await exposed.getNativePalette();
  await exposed.prepareEditor("owner/repo", 1, "abc");
  expect(calls).toEqual([
    ["cockpit:native-palette"],
    ["cockpit:prepare-editor", { repo: "owner/repo", number: 1, headSha: "abc" }],
  ]);
});


test("local runner bridge is capability gated and offers no command/path/env surface", async () => {
  const { exposed, calls, listeners } = bridge(["--cockpit-local-run"]);
  expect(Object.keys(exposed.localRun).sort()).toEqual(["configure", "getSettings", "onStatus", "setEnabled", "setFollow", "start", "status", "stop", "sync"]);
  await exposed.localRun.getSettings();
  await exposed.localRun.configure();
  await exposed.localRun.setEnabled(true);
  const input = { repo: "example/project", number: 7, consent: true, followUpdates: false };
  await exposed.localRun.start(input);
  await exposed.localRun.setFollow(false);
  await exposed.localRun.sync();
  await exposed.localRun.stop();
  expect(calls).toEqual([
    ["cockpit:local-run:getSettings"], ["cockpit:local-run:configure"], ["cockpit:local-run:setEnabled", true],
    ["cockpit:local-run:start", input], ["cockpit:local-run:setFollow", false], ["cockpit:local-run:sync"], ["cockpit:local-run:stop"],
  ]);
  const received = [];
  const unsubscribe = exposed.localRun.onStatus((value) => received.push(value));
  listeners.get("cockpit:local-run:status-changed")({}, { state: "running" });
  expect(received).toEqual([{ state: "running" }]);
  unsubscribe();
  expect(listeners.size).toBe(0);
});
