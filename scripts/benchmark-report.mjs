// Renders docs/BENCHMARKS.md from the measured samples in docs/benchmark-results.js.
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCTS = [
  ["cockpit", "PR Cockpit"],
  ["github", "GitHub"],
  ["cursorOrigin", "Cursor Origin"],
];

function percentile(sorted, q) {
  const rank = Math.ceil((q / 100) * sorted.length) - 1;
  return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)];
}

function section(metric, notes) {
  const rows = PRODUCTS.map(([key, name]) => {
    const samples = metric[key].samples;
    if (!samples) return `| ${name} | — | — | — |`;
    const sorted = samples.toSorted((a, b) => a - b);
    return `| ${name} | ${sorted.length} | ${percentile(sorted, 50).toFixed(1)} | ${percentile(sorted, 95).toFixed(1)} |`;
  });
  return [
    `## ${metric.label}`, "", notes, "",
    "| Product | Runs | Median (ms) | p95 (ms) |",
    "| --- | ---: | ---: | ---: |",
    ...rows, "",
  ].join("\n");
}

const source = await readFile(join(ROOT, "docs/benchmark-results.js"), "utf8");
const data = JSON.parse(source.slice(source.indexOf("=") + 1).trim().replace(/;$/, ""));

const document = [
  "# PR Cockpit benchmarks",
  "",
  `${data.measuredAt.slice(0, 10)} · ${data.environment.machine} · ${data.environment.warmups} warmups. Cockpit reads a warm local cache. GitHub uses the network.`,
  "",
  "[All samples and environments](benchmark-results.js) · [Benchmark script](../scripts/benchmark-ui.mjs)",
  "",
  ...data.metrics.map((metric) => section(metric, {
    "pr-open": "From selecting a PR to seeing its details. Cockpit and GitHub opened distinct, previously unopened VS Code PRs. Cursor Origin used a different, private PR.",
    "pr-search": "To first painted result. Cockpit opened its palette with the query; GitHub loaded a repository search URL. Cursor Origin had no equivalent search.",
    "diff-open": "From selecting Files or Changes to seeing the diff.",
  }[metric.id])),
  section(data.renderBenchmark, `${data.renderEnvironment.dataset}. ${data.renderBenchmark.boundary}. Cockpit was remeasured separately on an idle machine after host contention affected the first run.`),
].join("\n");

await writeFile(join(ROOT, "docs/BENCHMARKS.md"), `${document}\n`);
console.log("wrote docs/BENCHMARKS.md");
