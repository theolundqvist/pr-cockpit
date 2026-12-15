import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = resolve(ROOT, "docs/screenshots");
const MANIFEST = resolve(OUTPUT, "landing-assets.json");
const SHOT = { width: 1800, height: 1350 };
// The landing page owns the corner radius and the drop shadow on .shot-shell, so these assets are
// the bare app window: no wallpaper border, nothing baked that a responsive layout would then scale.

const assets = [
  { name: "landing-inbox.png", source: ".scratch/landing-real/inbox-light.png" },
  { name: "landing-editor.png", source: ".scratch/landing-real/editing-light.png" },
  { name: "landing-agent-prompt.png", source: ".scratch/landing-real/agent-prompt-light.png" },
  { name: "landing-file-history.png", source: ".scratch/landing-real/history-light.png" },
  { name: "landing-revert-menu.png", source: ".scratch/landing-real/revert-menu-light.png", width: 1728, height: 1296 },
];

function mime(path) {
  return path.endsWith(".webp") ? "image/webp" : "image/png";
}

async function dataUrl(path) {
  const bytes = await readFile(path);
  return `data:${mime(path)};base64,${bytes.toString("base64")}`;
}

const only = new Set(process.argv.slice(2).flatMap((arg, index, argv) => (argv[index - 1] === "--only" ? arg.split(",") : [])));
const selected = only.size ? assets.filter((asset) => only.has(asset.name)) : assets;
const versions = new Map();
if (only.size !== 0 && selected.length !== only.size) throw new Error(`unknown asset in --only: ${[...only].join(",")}`);

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: SHOT, deviceScaleFactor: 1, colorScheme: "light" });
const entries = new Map(
  JSON.parse(await readFile(MANIFEST, "utf8")).assets.map((entry) => [entry.path, entry]),
);

for (const asset of selected) {
  const source = resolve(ROOT, asset.source);
  const image = await dataUrl(source);
  const { width, height } = asset.width ? asset : SHOT;
  await page.setViewportSize({ width, height });
  await page.setContent(`<!doctype html>
<html><head><meta charset="utf-8"><style>
body{margin:0}
.content{display:block;width:100vw;height:100vh;object-fit:cover}
</style></head><body><img class="content" src="${image}" alt=""></body></html>`, { waitUntil: "load" });
  await page.evaluate(() => Promise.all([...document.images].map((image) => image.decode())));
  const path = resolve(OUTPUT, asset.name);
  const png = await page.screenshot({ path, type: "png", animations: "disabled" });
  versions.set(asset.name, createHash("sha256").update(png).digest("hex").slice(0, 12));
  Object.assign(entries.get(`docs/screenshots/${asset.name}`), { width, height });
  console.log(path);
}

await browser.close();
const indexPath = resolve(ROOT, "docs/index.html");
let index = await readFile(indexPath, "utf8");
for (const [name, version] of versions) {
  const escaped = name.replaceAll(".", "\\.");
  index = index.replaceAll(new RegExp(`screenshots/${escaped}(?:\\?v=[^"'\\s>]+)?`, "g"), `screenshots/${name}?v=${version}`);
}
await writeFile(indexPath, index);
await writeFile(MANIFEST, `${JSON.stringify({ assets: [...entries.values()] }, null, 2)}\n`);
