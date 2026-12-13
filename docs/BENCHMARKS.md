# PR Cockpit benchmarks

2026-08-21 · Apple M4 Max · 3 warmups. Cockpit reads a warm local cache. GitHub uses the network.

[All samples and environments](benchmark-results.js) · [Benchmark script](../scripts/benchmark-ui.mjs)

## Open a PR

From selecting a PR to seeing its details. Cockpit and GitHub opened distinct, previously unopened VS Code PRs. Cursor Origin used a different, private PR.

| Product | Runs | Median (ms) | p95 (ms) |
| --- | ---: | ---: | ---: |
| PR Cockpit | 12 | 19.8 | 42.0 |
| GitHub | 12 | 1421.3 | 2022.0 |
| Cursor Origin | 12 | 1166.8 | 1502.7 |

## Search PRs

To first painted result. Cockpit opened its palette with the query; GitHub loaded a repository search URL. Cursor Origin had no equivalent search.

| Product | Runs | Median (ms) | p95 (ms) |
| --- | ---: | ---: | ---: |
| PR Cockpit | 12 | 49.1 | 74.0 |
| GitHub | 12 | 839.2 | 994.6 |
| Cursor Origin | — | — | — |

## Open a diff

From selecting Files or Changes to seeing the diff.

| Product | Runs | Median (ms) | p95 (ms) |
| --- | ---: | ---: | ---: |
| PR Cockpit | 12 | 41.1 | 86.4 |
| GitHub | 12 | 1486.6 | 2345.3 |
| Cursor Origin | 12 | 794.3 | 1245.2 |

## Open a huge PR

Private benchmark repository; representative large pull request with 1,879 changed files, 125,659 changed lines (108,995 added, 16,664 removed), and about 360 comments. Pull-request list row to painted detail: title, first conversation body, no loading indicator. Cockpit was remeasured separately on an idle machine after host contention affected the first run.

| Product | Runs | Median (ms) | p95 (ms) |
| --- | ---: | ---: | ---: |
| PR Cockpit | 30 | 81.5 | 111.8 |
| GitHub | 100 | 3380.7 | 4879.6 |
| Cursor Origin | 100 | 1738.0 | 3702.4 |

