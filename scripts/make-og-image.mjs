// Renders docs/og.png, the 1200x630 card unfurled by Slack, X, iMessage, and Discord.
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const browser = await chromium.launch();
const landing = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 3 });
await landing.goto(`file://${resolve(ROOT, "docs/index.html")}`, { waitUntil: "load" });
const card = landing.locator("#benchmark-grid .benchmark-card").first();
await card.waitFor();
const shot = await card.screenshot({ omitBackground: true });
const shotUrl = `data:image/png;base64,${shot.toString("base64")}`;
const icon = await readFile(resolve(ROOT, "docs/assets/icon.png"));
const review = await readFile(resolve(ROOT, ".github/review-still.webp"));

const html = `<!doctype html><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  body {
    width: 1200px; height: 630px; overflow: hidden; padding-left: 60px;
    display: flex; align-items: center; gap: 48px;
    background: radial-gradient(ellipse at 86% 45%, #452633, transparent 56%), #101011;
    color: #f4f4f1; font-family: "SF Pro Display", -apple-system, Inter, sans-serif;
  }
  main { flex: 0 0 445px; }
  header { display: flex; align-items: center; gap: 12px; font-size: 30px; letter-spacing: -0.035em; font-weight: 600; }
  header img { width: 58px; margin-left: -6px; }
  h1 { margin: 22px 0 36px; font-size: 66px; line-height: 1.03; letter-spacing: -0.055em; font-weight: 600; }
  main > img { display: block; width: 410px; }
  aside img { display: block; width: 600px; border-radius: 20px; box-shadow: 0 20px 60px #0008; }
</style>
<main>
  <header><img src="data:image/png;base64,${icon.toString("base64")}">PR Cockpit</header>
  <h1>GitHub PRs at<br>local speed.</h1>
  <img src="${shotUrl}">
</main>
<aside><img src="data:image/webp;base64,${review.toString("base64")}"></aside>`;

const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
await page.setContent(html, { waitUntil: "load" });
await page.screenshot({ path: resolve(ROOT, "docs/og.png") });
await browser.close();
console.log("wrote docs/og.png");
