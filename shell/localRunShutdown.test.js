const { test, expect } = require("bun:test");
const fs = require("fs");
const { createLocalRunShutdown } = require("./localRunShutdown");

test("updater and normal Quit share cleanup, and exit waits for owned runtime disposal", async () => {
  let complete;
  const calls = [];
  const shutdown = createLocalRunShutdown({ getService: () => ({ dispose: () => { calls.push("dispose"); return new Promise((resolve) => { complete = resolve; }); } }) });
  const updater = shutdown.run().then(() => calls.push("exit"));
  const quit = shutdown.run();
  await Promise.resolve();
  expect(calls).toEqual(["dispose"]);
  expect(shutdown.finished()).toBe(false);
  complete();
  await Promise.all([updater, quit]);
  expect(calls).toEqual(["dispose", "exit"]);
  expect(shutdown.finished()).toBe(true);
  await shutdown.run();
  expect(calls).toEqual(["dispose", "exit"]);
});

test("shutdown deadline keeps Electron alive instead of orphaning a hung runtime", async () => {
  let exit = false;
  const shutdown = createLocalRunShutdown({ timeoutMs: 5, getService: () => ({ dispose: () => new Promise(() => {}) }) });
  await expect(shutdown.run().then(() => { exit = true; })).rejects.toThrow("shutdown timed out");
  expect(exit).toBe(false);
  expect(shutdown.finished()).toBe(false);
});

test("failed cleanup blocks exit and may be retried; disabled shell has nothing to stop", async () => {
  let calls = 0;
  const shutdown = createLocalRunShutdown({ getService: () => ({ dispose: async () => { if (++calls === 1) throw new Error("stop failed"); } }) });
  await expect(shutdown.run()).rejects.toThrow("stop failed");
  expect(shutdown.finished()).toBe(false);
  await shutdown.run();
  expect(shutdown.finished()).toBe(true);
  const disabled = createLocalRunShutdown({ getService: () => null });
  await disabled.run();
  expect(disabled.finished()).toBe(true);
});

test("main updater PULL_OK cannot bypass shared local-run shutdown with app.exit", () => {
  const main = fs.readFileSync(require.resolve("./main.js"), "utf8");
  const updater = main.slice(main.indexOf("function updateAndRestart()"), main.indexOf('// Cmd+Q'));
  expect(updater).toContain('stdout.includes("PULL_OK")');
  expect(updater).toContain("localRunShutdown.run().then(() => app.exit(0))");
  expect((main.match(/app\.exit\(/g) || []).length).toBe(1);
  expect(main).toContain("localRunShutdown.run().then(() => app.quit())");
});
