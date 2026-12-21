// Isolated full-app regression + screenshots: node ui/localRun.browser.mjs
// Native IPC is simulated; no project code or real GitHub credentials are used.
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { chromium } from "playwright";
import { createServer } from "./node_modules/vite/dist/node/index.js";

const root = resolve(import.meta.dirname, "..");
const out = resolve(root, ".scratch/project-run-screenshots");
const scratch = await mkdtemp(join(tmpdir(), "cockpit-local-run-ui-"));
const port = await new Promise((done) => {
  const server = createNetServer();
  server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => done(port)); });
});
await mkdir(out, { recursive: true });
await mkdir(join(scratch, "bin"));
for (const name of ["git", "gh"]) await writeFile(join(scratch, "bin", name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
const backend = spawn("bun", ["server/main.ts"], {
  cwd: root,
  env: { ...process.env, PATH: `${scratch}/bin:${process.env.PATH}`, COCKPIT_MOCK: "1", COCKPIT_MOCK_DATA: "", COCKPIT_PORT: String(port), COCKPIT_DATA_DIR: join(scratch, "data"), COCKPIT_REPOS: "fixture/cockpit", COCKPIT_REPO_ROOTS: "", COCKPIT_PROXY: "", GH_TOKEN: "", GITHUB_TOKEN: "" },
  stdio: ["ignore", "pipe", "pipe"],
});
let backendLog = "";
backend.stdout.on("data", (value) => backendLog += value);
backend.stderr.on("data", (value) => backendLog += value);
let vite, browser;
const errors = [];
try {
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/settings`)).ok) break; } catch {}
    if (attempt > 100 || backend.exitCode !== null) throw new Error(`Scratch backend failed: ${backendLog}`);
    await new Promise((done) => setTimeout(done, 100));
  }
  vite = await createServer({ root: resolve(root, "ui"), server: { host: "127.0.0.1", port: 0, proxy: { "/api": { target: `http://127.0.0.1:${port}`, ws: true } } } });
  await vite.listen();
  const base = `http://127.0.0.1:${vite.httpServer.address().port}`;
  browser = await chromium.launch({ headless: true });

  async function pageFor({ capability = true, enabled = true, configured = true, launchMode = "project", initial = null } = {}) {
    const context = await browser.newContext({ viewport: { width: 1600, height: 1200 }, colorScheme: "light" });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("https://**", (route) => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#ddd"/></svg>' }));
    await page.route(/\/api\/pr\/fixture\/cockpit\/(101|102)$/, async (route) => {
      const response = await route.fetch();
      const detail = await response.json();
      await route.fulfill({ response, json: { ...detail, headRepository: { nameWithOwner: "fixture/cockpit" }, viewerIsAuthor: false } });
    });
    await page.addInitScript(({ capability, enabled, configured, launchMode, initial }) => {
      localStorage.setItem("cockpit:hide-sidebar", "true");
      const calls = [];
      const listeners = new Set();
      let settings = { enabled, configured, ...(launchMode ? { launchMode } : {}), projectName: configured ? "Example desktop" : undefined };
      let state = initial || { state: "stopped", followUpdates: false };
      let delayedStart;
      window.localRunFixture = {
        calls, holdStart: false, rejectFollow: false, rejectConfigure: false,
        emit(next) { state = { ...state, ...next }; for (const listener of listeners) listener({ ...state }); },
        finishStart() { delayedStart?.({ state: "running", repo: "fixture/cockpit", number: 101, followUpdates: true }); },
        subscriberCount() { return listeners.size; },
        externalSettings(next) { settings = { ...settings, ...next }; window.localRunFixture.emit({ state: "stopped", followUpdates: false }); },
      };
      if (!capability) return;
      window.cockpitShell = { localRun: {
        async getSettings() { calls.push(["getSettings"]); return { ...settings }; },
        async setEnabled(enabled) { calls.push(["setEnabled", enabled]); settings.enabled = enabled; return { ...settings }; },
        async configure() { calls.push(["configure"]); if (window.localRunFixture.rejectConfigure) throw new Error("Error invoking remote method 'cockpit:local-run:configure': Error: Choose the top-level project checkout folder."); settings.configured = true; settings.projectName = "Example desktop"; return { ...settings }; },
        async status() { calls.push(["status"]); return { ...state }; },
        onStatus(listener) { calls.push(["onStatus"]); listeners.add(listener); return () => listeners.delete(listener); },
        async start(options) {
          calls.push(["start", options]);
          // Simulates native consent; the renderer never supplies command/cwd/env.
          if (window.localRunFixture.holdStart) return new Promise((done) => { delayedStart = done; });
          window.localRunFixture.emit({ state: launchMode === "project" ? "syncing" : "installing", ...(launchMode === "project" ? { checkoutMode: "project", branch: `fixture/pr-${options.number}` } : {}), repo: options.repo, number: options.number, followUpdates: options.followUpdates });
          return { ...state };
        },
        async stop() { calls.push(["stop"]); window.localRunFixture.emit({ state: "stopped", followUpdates: false }); return { ...state }; },
        async setFollow(enabled) { calls.push(["setFollow", enabled]); if (window.localRunFixture.rejectFollow) throw new Error("Error invoking remote method 'cockpit:local-run:setFollow': Error: Refresh the PR and try again."); window.localRunFixture.emit({ followUpdates: enabled }); return { ...state }; },
      } };
    }, { capability, enabled, configured, launchMode, initial });
    return page;
  }
  async function openPr(page) {
    await page.goto(`${base}/#/pr/fixture/cockpit/101`);
    await page.locator(".pr-head").waitFor();
    await page.waitForFunction(() => document.fonts.status === "loaded");
  }
  async function screenshot(page, name) {
    const png = await page.screenshot({ path: join(out, `${name}.png`) });
    assert.equal(png.readUInt32BE(16), 1600);
    assert.equal(png.readUInt32BE(20), 1200);
  }
  async function hasCount(locator, count) { assert.equal(await locator.count(), count); }

  const before = await pageFor({ capability: false });
  await openPr(before);
  await hasCount(before.getByRole("region", { name: "Local PR run" }), 0);
  await screenshot(before, "pr-unavailable");
  await before.goto(`${base}/#/settings/general`);
  await before.getByText("Group review queue by", { exact: true }).waitFor();
  await hasCount(before.getByText("Run PRs locally", { exact: false }), 0);
  await screenshot(before, "settings-unavailable");
  await before.context().close();

  const disabled = await pageFor({ enabled: false });
  await openPr(disabled);
  await disabled.waitForFunction(() => window.localRunFixture.calls.length > 0);
  assert.deepEqual(await disabled.evaluate(() => window.localRunFixture.calls.map(([name]) => name)), ["getSettings"]);
  await hasCount(disabled.getByRole("region", { name: "Local PR run" }), 0);
  await disabled.context().close();

  const page = await pageFor();
  await openPr(page);
  await page.getByRole("button", { name: "Run locally", exact: true }).waitFor();
  await screenshot(page, "pr-after");
  await page.getByRole("button", { name: "Run locally", exact: true }).click();
  await page.getByText("Syncing PR…", { exact: true }).waitFor();
  await page.getByText("Using your chosen project folder. Local edits block branch changes.", { exact: true }).waitFor();
  await hasCount(page.getByText("Installing dependencies…", { exact: true }), 0);
  await hasCount(page.locator(".local-run").getByText(/separate checkout|untouched|start fresh/), 0);
  assert.deepEqual(await page.evaluate(() => window.localRunFixture.calls.find(([name]) => name === "start")[1]), { repo: "fixture/cockpit", number: 101, followUpdates: false, consent: true });
  await screenshot(page, "pr-syncing");
  await page.evaluate(() => window.localRunFixture.emit({ state: "running", runningOid: "a".repeat(40) }));
  await page.getByText("Running locally", { exact: true }).waitFor();
  assert.equal(await page.getByRole("checkbox", { name: "Follow updates" }).isChecked(), false);
  await page.getByRole("checkbox", { name: "Follow updates" }).check();
  await page.waitForFunction(() => window.localRunFixture.calls.some(([name, value]) => name === "setFollow" && value === true));
  await page.locator(".local-run").getByText("fixture/pr-101", { exact: true }).waitFor();
  await hasCount(page.getByText("Local edits detected in your project folder.", { exact: true }), 0);
  await screenshot(page, "pr-running");
  await page.evaluate(() => window.localRunFixture.emit({ includesLocalChanges: true }));
  await page.getByText("Local edits detected in your project folder.", { exact: true }).waitFor();
  await screenshot(page, "pr-local-edits");
  await page.evaluate(() => window.localRunFixture.emit({ includesLocalChanges: false }));
  await page.getByText("Local edits detected in your project folder.", { exact: true }).waitFor({ state: "hidden" });
  await page.getByRole("checkbox", { name: "Follow updates" }).uncheck();
  await page.evaluate(() => window.localRunFixture.rejectFollow = true);
  await page.getByRole("checkbox", { name: "Follow updates" }).click();
  await page.getByRole("alert").filter({ hasText: "Refresh the PR and try again." }).waitFor();
  assert.equal(await page.getByRole("checkbox", { name: "Follow updates" }).isChecked(), false);
  await page.evaluate(() => window.localRunFixture.emit({ state: "blocked", message: "The local checkout has uncommitted changes. Move those changes before trying again." }));
  await page.getByText("Needs attention", { exact: true }).waitFor();
  await hasCount(page.locator(".local-run").getByRole("link", { name: "Settings", exact: true }), 0);
  await hasCount(page.locator(".local-run").getByText(/separate checkout|untouched|start fresh|Choose your project again/), 0);
  await hasCount(page.getByText("Local edits detected in your project folder.", { exact: true }), 0);
  await screenshot(page, "pr-blocked");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await page.getByRole("button", { name: "Run locally", exact: true }).waitFor();

  // Stop must remain usable while a delayed start/consent request is outstanding.
  await page.evaluate(() => window.localRunFixture.holdStart = true);
  await page.getByRole("button", { name: "Run locally", exact: true }).click();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await page.evaluate(() => window.localRunFixture.finishStart());
  await page.getByRole("button", { name: "Run locally", exact: true }).waitFor();
  await hasCount(page.getByText("Running locally", { exact: true }), 0);
  await page.goto(`${base}/#/settings/general`);
  await page.getByRole("checkbox", { name: "Run PRs locally", exact: false }).waitFor();
  await page.waitForFunction(() => window.localRunFixture.subscriberCount() === 0);
  await page.getByText("Use your chosen project folder on this computer and switch to the PR’s named branch. Local edits block switching or updating.", { exact: true }).waitFor();
  await page.getByText("Runs desktop:staging with your existing dependencies. Turning this off stops the local run.", { exact: true }).waitFor();
  await hasCount(page.locator(".local-settings").getByRole("combobox"), 0);
  await hasCount(page.locator(".local-settings").getByRole("radio"), 0);
  await hasCount(page.locator(".local-settings").getByText(/separate|untouched/), 0);
  await screenshot(page, "settings-after");
  await page.getByRole("checkbox", { name: "Run PRs locally", exact: false }).uncheck();
  await hasCount(page.getByRole("button", { name: "Change folder…" }), 0);
  await page.context().close();

  const setup = await pageFor({ configured: false });
  await openPr(setup);
  await setup.getByRole("link", { name: "Set up local runs" }).click();
  await setup.getByText("Choose the checkout you use in Terminal, with a desktop:staging script. Nothing runs until you confirm on a PR.", { exact: true }).waitFor();
  await setup.evaluate(() => window.localRunFixture.rejectConfigure = true);
  await setup.getByRole("button", { name: "Choose folder…" }).click();
  await setup.getByRole("alert").filter({ hasText: "Choose the top-level project checkout folder." }).waitFor();
  await setup.evaluate(() => window.localRunFixture.rejectConfigure = false);
  await setup.getByRole("button", { name: "Choose folder…" }).click();
  await setup.getByText("Example desktop", { exact: true }).waitFor();
  await setup.context().close();

  // Installed renderer must retain correct wording for a still-running older shell.
  const legacy = await pageFor({ launchMode: null });
  await openPr(legacy);
  await legacy.getByText("Desktop development · this device", { exact: true }).waitFor();
  await legacy.getByRole("button", { name: "Run locally", exact: true }).click();
  await legacy.getByText("Installing dependencies…", { exact: true }).waitFor();
  await legacy.evaluate(() => window.localRunFixture.emit({ state: "starting" }));
  await legacy.getByText("Preparing a separate checkout. Your working folder stays untouched.", { exact: true }).waitFor();
  await legacy.evaluate(() => window.localRunFixture.emit({ state: "running", runningOid: "b".repeat(40) }));
  await legacy.getByText("Running locally", { exact: true }).waitFor();
  await hasCount(legacy.locator(".local-run .branch"), 0);
  await hasCount(legacy.getByText("Local edits detected in your project folder.", { exact: true }), 0);
  await legacy.evaluate(() => window.localRunFixture.emit({ state: "blocked", message: "The local checkout has uncommitted changes." }));
  await legacy.getByText("Choose your project again in Settings to start fresh; existing files are kept.", { exact: true }).waitFor();
  assert.equal(await legacy.locator(".local-run").getByRole("link", { name: "Settings", exact: true }).getAttribute("href"), "#/settings/general");
  await legacy.goto(`${base}/#/settings/general`);
  await legacy.getByText("Launch trusted PRs in a separate desktop development checkout. Your working folder stays untouched.", { exact: true }).waitFor();
  await hasCount(legacy.locator(".local-settings").getByText(/switch to the PR/), 0);
  await legacy.context().close();

  const other = await pageFor({ initial: { state: "running", repo: "example/desktop", number: 42, followUpdates: false } });
  await openPr(other);
  await other.getByRole("link", { name: "example/desktop #42" }).waitFor();
  await hasCount(other.getByRole("button", { name: "Run locally", exact: true }), 0);
  await other.getByRole("button", { name: "Stop", exact: true }).click();
  await other.getByRole("button", { name: "Run locally", exact: true }).waitFor();
  await other.context().close();

  const crossWindow = await pageFor();
  await openPr(crossWindow);
  await crossWindow.getByRole("button", { name: "Run locally", exact: true }).waitFor();
  await crossWindow.evaluate(() => window.localRunFixture.externalSettings({ enabled: false }));
  await crossWindow.getByRole("region", { name: "Local PR run" }).waitFor({ state: "hidden" });
  assert.equal(await crossWindow.evaluate(() => window.localRunFixture.subscriberCount()), 0);
  // SPA navigation reuses PrDetail: disabled must stay hidden, without re-subscribing.
  await crossWindow.evaluate(() => location.hash = "#/pr/fixture/cockpit/102");
  await crossWindow.getByText("Pull request #102", { exact: true }).waitFor();
  await hasCount(crossWindow.getByRole("region", { name: "Local PR run" }), 0);
  assert.equal(await crossWindow.evaluate(() => window.localRunFixture.subscriberCount()), 0);
  await crossWindow.evaluate(() => location.hash = "#/settings/general");
  const enabledToggle = crossWindow.getByRole("checkbox", { name: "Run PRs locally", exact: false });
  await enabledToggle.waitFor();
  assert.equal(await enabledToggle.isChecked(), false);
  await crossWindow.evaluate(() => {
    window.localRunFixture.externalSettings({ enabled: true, projectName: "Another desktop" });
    window.dispatchEvent(new Event("focus"));
  });
  await crossWindow.getByText("Another desktop", { exact: true }).waitFor();
  assert.equal(await enabledToggle.isChecked(), true);
  await crossWindow.evaluate(() => {
    window.localRunFixture.externalSettings({ enabled: false });
    window.dispatchEvent(new Event("focus"));
  });
  await crossWindow.getByText("Another desktop", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await enabledToggle.isChecked(), false);
  await crossWindow.context().close();

  const navigation = await pageFor({ initial: { state: "running", repo: "fixture/cockpit", number: 101, followUpdates: true } });
  await openPr(navigation);
  await navigation.getByText("Running locally", { exact: true }).waitFor();
  await navigation.evaluate(() => location.hash = "#/pr/fixture/cockpit/102");
  await navigation.getByRole("link", { name: "fixture/cockpit #101" }).waitFor();
  await hasCount(navigation.getByRole("checkbox", { name: "Follow updates" }), 0);
  await navigation.getByRole("button", { name: "Stop", exact: true }).click();
  await navigation.getByRole("button", { name: "Run locally", exact: true }).click();
  await navigation.waitForFunction(() => window.localRunFixture.calls.some(([name, value]) => name === "start" && value.number === 102));
  await navigation.context().close();

  assert.deepEqual(errors, [], "No renderer exceptions");
  console.log(`Local run browser checks passed. Screenshots: ${out}`);
} finally {
  await browser?.close();
  await vite?.close();
  backend.kill("SIGTERM");
  await new Promise((done) => { if (backend.exitCode !== null) done(); else backend.once("exit", done); });
  await rm(scratch, { recursive: true, force: true });
}
