// Shoot the public screenshots from a captured mock snapshot: bun scripts/shoot-snapshot.mjs [--snapshot server/mockData/microsoft-vscode] [--out docs/screenshots]
import { createServer } from "node:net";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright";

const ROOT = resolve(import.meta.dirname, "..");
const THEMES = ["light", "dark"];
// The landing review-queue frame is captured narrow enough that the quick-actions sidecar reflows below the fold.
const QUEUE_VIEWPORT = { width: 976, height: 732 };
// The landing revert frame is cropped around the context menu so the menu spans about a quarter
// of the frame width and the surrounding unified hunk stays visible.
const REVERT_MENU_WIDTH_SHARE = 0.25;
// The app topbar stays fixed while the files page scrolls; capture below it so “All changes” is the first row.
const HIDE_TESTS_TOPBAR_HEIGHT = 48;
const CONTENT_TYPE_BY_EXTENSION = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function parseArgs(argv) {
  const options = { snapshot: "server/mockData/microsoft-vscode", out: "docs/screenshots", viewport: "1600x1200", theme: "both", profile: "public", filter: "" };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, "");
    if (!key || argv[i + 1] === undefined) throw new Error(`missing value for ${argv[i]}`);
    options[key] = argv[i + 1];
  }
  return options;
}
function parseViewport(value) {
  const match = value.match(/^(\d+)x(\d+)$/);
  if (!match) throw new Error(`invalid viewport: ${value}`);
  return { width: Number(match[1]), height: Number(match[2]) };
}


function collectAuthors(detail) {
  const authors = [detail.author];
  for (const review of detail.reviews.nodes) authors.push(review.author);
  for (const comment of detail.comments.nodes) authors.push(comment.author);
  for (const thread of detail.reviewThreads.nodes) {
    for (const comment of thread.comments.nodes) authors.push(comment.author);
  }
  for (const request of detail.reviewRequests.nodes) authors.push(request.requestedReviewer);
  return authors.filter((author) => author?.login && author.avatarUrl);
}

function loadAssets(snapshotDir, snapshot) {
  const asset = (url) => {
    const name = snapshot.assets[url];
    if (!name) return null;
    return {
      body: readFileSync(join(snapshotDir, "blobs", name)),
      contentType: CONTENT_TYPE_BY_EXTENSION[extname(name)] ?? "application/octet-stream",
    };
  };
  const byUrl = new Map();
  const byLogin = new Map();
  for (const url of Object.keys(snapshot.assets)) {
    const resolved = asset(url);
    if (resolved) byUrl.set(url, resolved);
  }
  for (const detail of snapshot.details) {
    for (const author of collectAuthors(detail)) {
      const resolved = asset(author.avatarUrl);
      if (resolved && !byLogin.has(author.login)) byLogin.set(author.login, resolved);
    }
  }
  return { byUrl, byLogin };
}

async function availablePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

const delay = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));

async function waitForServer(server, baseURL) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`server exited with code ${server.exitCode}`);
    try {
      if ((await fetch(`${baseURL}/api/settings`)).ok) return;
    } catch {}
    await delay(75);
  }
  throw new Error("server did not become ready within 15s");
}

async function settle(page, theme) {
  await page.waitForFunction(
    (expectedTheme) => document.documentElement.dataset.theme === expectedTheme && document.fonts.status === "loaded",
    theme,
  );
  await page.waitForFunction(() => [...document.images].every((image) => image.complete && image.naturalWidth > 0));
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

function inspectPng(buffer, viewport) {
  if (buffer.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("screenshot is not a PNG");
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width !== viewport.width || height !== viewport.height) {
    throw new Error(`PNG is ${width}×${height}, expected ${viewport.width}×${viewport.height}`);
  }
  if (buffer.length < 10_000) throw new Error(`PNG appears blank: only ${buffer.length} bytes`);
}

function requireRoles(snapshot) {
  const roles = snapshot.roles;
  for (const name of ["inbox", "conversation", "files", "editing", "history", "palette", "hideTests"]) {
    if (!roles?.[name]) throw new Error(`snapshot is missing ${name} role`);
  }
  const capturedNumbers = new Set(snapshot.details.map((detail) => detail.number));
  for (const name of ["conversation", "files", "editing", "history", "palette", "hideTests"]) {
    if (!capturedNumbers.has(roles[name].number)) throw new Error(`${name} role references uncaptured PR #${roles[name].number}`);
  }
  const editingKey = `${roles.editing.headSha}:${roles.editing.path}`;
  if (!snapshot.fileContents?.[editingKey]) throw new Error(`snapshot is missing editable file ${editingKey}`);
  if (snapshot.history.path !== roles.history.path) throw new Error("history role does not match captured history");
  return roles;
}

function fileBlock(page, path) {
  return page.locator(".diff section.file").filter({ has: page.locator(".file-path", { hasText: path }) }).first();
}

async function openFile(page, path) {
  const treeEntry = page.locator(".tree .file").filter({ hasText: path.split("/").at(-1) }).first();
  await treeEntry.click();
  await fileBlock(page, path).waitFor();
}

async function positionFiles(page) {
  await page.locator(".files-layout").evaluate((layout) => {
    const scroller = layout.closest(".page");
    if (!(scroller instanceof HTMLElement)) throw new Error("files scroll container missing");
    const top = layout.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTo(0, Math.max(0, top - 24));
  });
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)));
}

async function verifyAligned(page, leftSelector, rightSelector, topSelector = leftSelector) {
  const [left, right, top, scroller] = await Promise.all([
    page.locator(leftSelector).first().boundingBox(),
    page.locator(rightSelector).first().boundingBox(),
    page.locator(topSelector).first().boundingBox(),
    page.locator(".page").first().boundingBox(),
  ]);
  if (!left || !right || !top || !scroller) throw new Error(`missing aligned capture columns: ${leftSelector}, ${rightSelector}, ${topSelector}`);
  if (Math.abs(left.y - right.y) > 2) {
    throw new Error(`capture columns are not top-aligned: ${leftSelector} y=${left.y}, ${rightSelector} y=${right.y}`);
  }
  const offset = top.y - scroller.y;
  if (offset > 72) throw new Error(`capture content is not scrolled to the top of the page: offset=${offset}`);
}

async function verifyRightEdgesAligned(page, leftSelector, rightSelector) {
  const [left, right] = await Promise.all([
    page.locator(leftSelector).first().boundingBox(),
    page.locator(rightSelector).first().boundingBox(),
  ]);
  if (!left || !right) throw new Error(`missing capture edges: ${leftSelector}, ${rightSelector}`);
  const leftEdge = left.x + left.width;
  const rightEdge = right.x + right.width;
  if (Math.abs(leftEdge - rightEdge) > 2) {
    throw new Error(`capture edges are not aligned: ${leftSelector} x=${leftEdge}, ${rightSelector} x=${rightEdge}`);
  }
}


function scenariosFor(snapshot, roles, profile, viewport) {
  const repo = snapshot.repo;
  const paletteTitle = snapshot.details.find((detail) => detail.number === roles.palette.number).title;
  const paletteQuery = paletteTitle.split(/\W+/).filter(Boolean).slice(0, 3).join(" ");
  const revertDetail = snapshot.details.find((detail) => detail.number === roles.hideTests.number);
  const threadedPaths = new Set(revertDetail.reviewThreads.nodes.map((thread) => thread.path));
  const revertPath = revertDetail.files.nodes.find((file) => !threadedPaths.has(file.path))?.path;
  if (!revertPath) throw new Error("captured snapshot has no comment-free diff file");
  const scenarios = [
    {
      name: "inbox",
      route: "#/",
      ready: ".inbox-layout .queue-group",
      viewport: profile === "landing" ? QUEUE_VIEWPORT : null,
      verify: async (page) => {
        if (await page.locator(".app-sidebar").isVisible()) throw new Error("inbox sidebar is visible");
        if (profile !== "landing") return;
        const sidecar = await page.locator(".queue-sidecar").boundingBox();
        if (!sidecar) throw new Error("quick actions sidecar is missing");
        if (sidecar.y < QUEUE_VIEWPORT.height) throw new Error("quick actions is still inside the capture");
      },
    },
    {
      name: "conversation",
      route: `#/pr/${repo}/${roles.conversation.number}`,
      ready: ".page .detail",
      verify: (page) => verifyRightEdgesAligned(page, ".pr-head", ".right"),
    },
    {
      name: "files",
      route: `#/pr/${repo}/${roles.files.number}/files`,
      ready: ".files-layout .diff",
      interact: positionFiles,
      verify: (page) => verifyAligned(page, ".tree-pane", ".diff-pane", ".files-toolbar"),
    },
    {
      name: "editing",
      route: `#/pr/${repo}/${roles.editing.number}/files`,
      viewport: profile === "landing" ? { width: 1176, height: 882 } : null,
      ready: ".files-layout .diff",
      interact: async (page) => {
        await openFile(page, roles.editing.path);
        await fileBlock(page, roles.editing.path).locator(".file-edit-btn").click();
        const editor = page.getByLabel(`Edit ${roles.editing.path}`);
        await editor.waitFor();
        await editor.evaluate((content) => {
          const scroller = content.closest(".cm-editor")?.querySelector(".cm-scroller");
          if (!(scroller instanceof HTMLElement)) throw new Error("editor scroller missing");
          scroller.scrollTop = scroller.scrollHeight * 0.93;
          scroller.dispatchEvent(new Event("scroll"));
        });
        const changedLine = page.locator(".cm-line").filter({ hasText: "!Array.isArray(extensionGalleryManifest.resources)" }).first();
        await changedLine.waitFor();
        await changedLine.click();
        await page.keyboard.press("End");
        await page.keyboard.press("Enter");
        const guard = "|| extensionGalleryManifest.resources.length === 0";
        await page.keyboard.type(guard);
        await page.keyboard.press("Home");
        await page.keyboard.press("Shift+End");
        await editor.locator(".cm-line").filter({ hasText: guard }).waitFor();
        await positionFiles(page);
      },
      verify: (page) => verifyAligned(page, ".tree-pane", ".diff-pane", ".files-toolbar"),
    },
    {
      name: "history",
      route: `#/pr/${repo}/${roles.history.number}/history/${encodeURIComponent(roles.history.path)}`,
      ready: ".fh-view .fh-row",
      viewport: profile === "landing" ? { width: 1100, height: 825 } : null,
      interact: async (page) => {
        if (profile !== "landing") return;
        const revision = `#${snapshot.history.commits[0].prNumber}`;
        await page.locator(".fh-row").filter({ hasText: revision }).click();
        await page.locator(".fh-detail-title").getByText(revision, { exact: true }).waitFor();
        await page.locator(".fh-detail .diff .file").first().waitFor();
      },
      verify: (page) => verifyAligned(page, ".fh-rail", ".fh-detail"),
    },
    {
      name: "palette",
      route: "#/",
      ready: ".inbox-layout",
      interact: async (page) => {
        await page.keyboard.press("Meta+K");
        const input = page.locator(".palette-input");
        await input.fill(paletteQuery);
        await page.locator(".palette-result").first().waitFor();
      },
    },
  ];
  if (profile === "landing") {
    scenarios.push(
      {
        name: "agent-prompt",
        route: `#/pr/${repo}/${roles.editing.number}`,
        ready: ".page .detail",
        viewport: { width: 936, height: 702 },
        interact: async (page) => {
          await page.keyboard.press("p");
          await page.getByPlaceholder("What should change?").fill(
            "Check capabilities.extensionQuery too. Add a regression test for an empty resources array.",
          );
        },
      },
      {
        name: "hide-tests",
        route: `#/pr/${repo}/${roles.hideTests.number}/files`,
        ready: ".files-layout .diff",
        viewport: { width: viewport.width, height: viewport.height + HIDE_TESTS_TOPBAR_HEIGHT },
        interact: async (page) => {
          await page.getByRole("button", { name: /All files/ }).waitFor();
          await page.keyboard.press("x");
          await page.getByRole("button", { name: /Hide tests\/generated/ }).waitFor();
          await positionFiles(page);
        },
        verify: (page) => verifyAligned(page, ".tree-pane", ".diff-pane", ".files-toolbar"),
        capture: () => ({
          clip: { x: 0, y: HIDE_TESTS_TOPBAR_HEIGHT, width: viewport.width, height: viewport.height },
          viewport,
        }),
      },
      {
        name: "revert-menu",
        route: `#/pr/${repo}/${roles.hideTests.number}/files`,
        ready: ".files-layout .diff",
        interact: async (page) => {
          await openFile(page, revertPath);
          await positionFiles(page);
          const change = fileBlock(page, revertPath).locator(".line.add[data-new-line]").first();
          await change.click({ button: "right" });
          await page.getByRole("menuitem", { name: "Revert change" }).hover();
        },
        verify: async (page) => {
          await page.getByRole("menuitem", { name: "Revert change" }).evaluate((item) => {
            const pointer = document.createElement("div");
            const rect = item.getBoundingClientRect();
            pointer.setAttribute("aria-hidden", "true");
            pointer.dataset.capturePointer = "";
            pointer.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 34" width="28" height="34"><path d="M2 1.5v25l6.2-5.8 4.6 10.8 5-2.2-4.6-10.6h8.6z" fill="#111" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>';
            Object.assign(pointer.style, {
              position: "fixed",
              left: `${rect.left + rect.width / 2}px`,
              top: `${rect.top + rect.height / 2}px`,
              width: "28px",
              height: "34px",
              zIndex: "2147483647",
              pointerEvents: "none",
            });
            document.body.append(pointer);
          });
          const [menu, pointer] = await Promise.all([
            page.locator(".edit-context-menu").boundingBox(),
            page.locator("[data-capture-pointer]").boundingBox(),
          ]);
          if (!menu) throw new Error("context menu not visible");
          if (!pointer) throw new Error("capture pointer not visible");
          const expectedX = menu.x + menu.width / 2;
          const expectedY = menu.y + menu.height / 2;
          if (Math.abs(pointer.x - expectedX) > 2 || Math.abs(pointer.y - expectedY) > 2) {
            throw new Error(`capture pointer moved away from the menu: menu=${JSON.stringify(menu)} pointer=${JSON.stringify(pointer)}`);
          }
        },
        capture: async (page) => {
          const menu = await page.locator(".edit-context-menu").boundingBox();
          if (!menu) throw new Error("context menu not visible for capture");
          const aspect = viewport.width / viewport.height;
          const width = Math.round(Math.min(viewport.width, menu.width / REVERT_MENU_WIDTH_SHARE));
          const height = Math.round(Math.min(viewport.height, width / aspect));
          const share = menu.width / width;
          if (Math.abs(share - REVERT_MENU_WIDTH_SHARE) > 0.03) throw new Error(`context menu spans ${(share * 100).toFixed(1)}% of the capture width`);
          const x = Math.max(0, Math.min(viewport.width - width, menu.x + menu.width / 2 - width / 2));
          const y = Math.max(0, Math.min(viewport.height - height, menu.y + menu.height / 2 - height / 2));
          return { clip: { x, y, width, height }, viewport: { width, height } };
        },
      },
    );
  }
  return scenarios;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const viewport = parseViewport(options.viewport);
  const themes = options.theme === "both" ? THEMES : [options.theme];
  if (!themes.every((theme) => THEMES.includes(theme))) throw new Error("--theme must be light, dark, or both");
  const snapshotDir = resolve(ROOT, options.snapshot);
  const snapshot = JSON.parse(await readFile(join(snapshotDir, "snapshot.json"), "utf8"));
  const roles = requireRoles(snapshot);
  const assets = loadAssets(snapshotDir, snapshot);
  const filters = options.filter.split(",");
  const scenarios = scenariosFor(snapshot, roles, options.profile, viewport).filter((scenario) => filters.some((filter) => scenario.name.includes(filter)));
  const outDir = resolve(ROOT, options.out);
  const dataDir = await mkdtemp(join(tmpdir(), "pr-cockpit-snapshot-"));
  const port = await availablePort();
  const baseURL = `http://127.0.0.1:${port}`;
  const server = Bun.spawn([process.execPath, "server/main.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      COCKPIT_DATA_DIR: dataDir,
      COCKPIT_PORT: String(port),
      COCKPIT_MOCK: "1",
      COCKPIT_MOCK_DATA: snapshotDir,
      COCKPIT_REPO_ROOTS: "",
      GITHUB_TOKEN: "",
      GH_TOKEN: "",
    },
    stdout: "inherit",
    stderr: "inherit",
  });

  let browser;
  try {
    await waitForServer(server, baseURL);
    const settingsResponse = await fetch(`${baseURL}/api/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hide_sidebar: true,
        hide_tests_default: false,
        theme: "system",
        font_ui: "default",
        font_code: "default",
        font_comments: "default",
        diff_layout: "unified",
      }),
    });
    if (!settingsResponse.ok) throw new Error(`settings update failed: ${settingsResponse.status}`);
    const savedSettings = await (await fetch(`${baseURL}/api/settings`)).json();
    if (savedSettings.hide_sidebar !== true) throw new Error("hide_sidebar was not persisted");

    browser = await chromium.launch({ headless: true });
    await mkdir(outDir, { recursive: true });
    for (const theme of themes) {
      const deviceScaleFactor = options.profile === "landing" ? 2 : 1;
      const context = await browser.newContext({
        viewport,
        deviceScaleFactor,
        colorScheme: theme,
        reducedMotion: "reduce",
      });
      await context.addInitScript(
        (now) => {
          Date.now = () => now;
        },
        Date.parse(snapshot.capturedAt),
      );
      const blockedExternal = new Set();
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.protocol === "data:" || url.protocol === "blob:" || url.origin === baseURL) return route.continue();
        const direct = assets.byUrl.get(url.href);
        const login = url.host === "github.com" ? url.pathname.match(/^\/([^/]+)\.png(?:$|\/)/)?.[1] : null;
        const avatar = login && url.host === "github.com" ? assets.byLogin.get(login) : null;
        const captured = direct ?? avatar;
        if (captured) return route.fulfill({ status: 200, contentType: captured.contentType, body: captured.body });
        blockedExternal.add(url.href);
        return route.abort("blockedbyclient");
      });

      for (const scenario of scenarios) {
        blockedExternal.clear();
        const page = await context.newPage();
        if (scenario.viewport) await page.setViewportSize(scenario.viewport);
        const pageErrors = [];
        page.on("pageerror", (error) => pageErrors.push(error));
        await page.goto(`${baseURL}/${scenario.route}`, { waitUntil: "domcontentloaded" });
        await page.locator(scenario.ready).first().waitFor({ state: "visible", timeout: 15_000 });
        await scenario.interact?.(page);
        await settle(page, theme);
        await scenario.verify?.(page);
        if (blockedExternal.size) {
          throw new Error(`${scenario.name}-${theme}: uncaptured external requests: ${[...blockedExternal].join(", ")}`);
        }
        if (pageErrors.length) throw new AggregateError(pageErrors, `${scenario.name}-${theme}: uncaught browser error`);
        const capture = await scenario.capture?.(page);
        const png = await page.screenshot({ type: "png", animations: "disabled", clip: capture?.clip });
        const expected = capture?.viewport ?? scenario.viewport ?? viewport;
        inspectPng(png, { width: expected.width * deviceScaleFactor, height: expected.height * deviceScaleFactor });
        const output = join(outDir, `${scenario.name}-${theme}.png`);
        await writeFile(output, png);
        console.log(`wrote ${output}`);
        await page.close();
      }
      await context.close();
    }
  } finally {
    await browser?.close();
    if (server.exitCode === null) {
      server.kill("SIGTERM");
      await Promise.race([server.exited, delay(2_000)]);
      if (server.exitCode === null) server.kill("SIGKILL");
    }
    await rm(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.stack ?? error);
  process.exit(1);
});
