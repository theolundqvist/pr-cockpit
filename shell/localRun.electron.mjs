// Real main/preload smoke without GitHub access or execution of PR code.
// Linux: xvfb-run -a node shell/localRun.electron.mjs [tracked-source-snapshot]
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright";

const require = createRequire(import.meta.url);
const root = path.resolve(process.argv[2] || path.join(import.meta.dirname, ".."));
const data = await mkdtemp(path.join(tmpdir(), "cockpit-local-run-smoke-"));
const server = createServer((request, response) => {
  if (request.url.startsWith("/api/")) {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(request.url.startsWith("/api/settings") ? { theme: "dark" } : {}));
    return;
  }
  response.setHeader("content-type", "text/html");
  response.end("<!doctype html><title>Local runner smoke</title><h1>Local runner smoke</h1>");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
let app;
try {
  // Force a disposable userData path before the real shell evaluates, including
  // on macOS where XDG_CONFIG_HOME alone cannot isolate Electron's profile.
  const userData = path.join(data, "electron");
  await mkdir(userData);
  const bootstrap = path.join(data, "main.cjs");
  await writeFile(bootstrap, `const { app } = require("electron");app.setPath("userData", ${JSON.stringify(userData)});require(${JSON.stringify(path.join(root, "shell/main.js"))});`);
  app = await electron.launch({
    executablePath: require("electron"),
    args: [bootstrap, ...(process.platform === "linux" ? ["--no-sandbox"] : []), `--cockpit-url=${url}`],
    env: { ...process.env, HOME: data, XDG_CONFIG_HOME: path.join(data, "config"), COCKPIT_DATA_DIR: path.join(data, "data"), COCKPIT_MANAGED: "", GH_TOKEN: "", GITHUB_TOKEN: "" },
    timeout: 30_000,
  });
  // firstWindow can be the hidden palette; that frame intentionally has no
  // local-execution permission even though it shares the trusted preload.
  const deadline = Date.now() + 15_000;
  let page;
  while (!(page = app.windows().find((candidate) => candidate.url() === url))) {
    if (Date.now() > deadline) throw new Error("Main Cockpit window did not load");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await page.locator("h1").waitFor();
  const result = await page.evaluate(async () => {
    const api = window.cockpitShell.localRun;
    const before = await api.getSettings();
    const initial = await api.status();
    const enabled = await api.setEnabled(true);
    let rejected = "";
    try { await api.start({ repo: "example/widgets", number: 1, consent: true, followUpdates: false }); }
    catch (error) { rejected = error.message; }
    const disabled = await api.setEnabled(false);
    return { before, initial, enabled, rejected, disabled };
  });
  assert.equal(result.before.enabled, false);
  assert.equal(result.before.configured, false);
  assert.equal(result.initial.state, "stopped");
  assert.equal(result.enabled.enabled, true);
  assert.match(result.rejected, /project folder/);
  assert.equal(result.disabled.enabled, false);
  const palette = app.windows().find((candidate) => candidate.url() === `${url}#/palette`);
  if (palette) {
    const rejected = await palette.evaluate(async () => {
      try { await window.cockpitShell.localRun.getSettings(); return false; }
      catch { return true; }
    });
    assert.equal(rejected, true);
  }
  await app.close();
  app = null;
  console.log("PASS: fresh Electron main/preload IPC, inert default, local opt-in, unconfigured rejection, palette isolation and clean quit");
} finally {
  if (app) await app.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(data, { recursive: true, force: true });
}
