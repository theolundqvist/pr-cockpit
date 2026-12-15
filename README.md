# PR Cockpit

Review GitHub pull requests and [GitLab merge requests](REFERENCE.md#gitlab) on macOS and Linux. **GitHub PRs open in about 20 ms** from the local cache, [versus 1.4 seconds on GitHub](docs/BENCHMARKS.md#open-a-pr) (median).

[Install](#install) · [Features](#features) · [Agents](#ask-an-agent-for-a-fix) · [Keyboard shortcuts](REFERENCE.md#shortcuts) · [CLI](REFERENCE.md#cli) · [Website](https://prcockpit.com/)

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset=".github/review-still.webp">
  <img src=".github/review.webp" alt="Search for brain, open Rust’s f16b pull request, enlarge the bit diagram and follow the diff to F16B → Size::from_bits(16).">
</picture>

[Rust’s f16b pull request](https://github.com/rust-lang/rust/pull/160859), with a [diagram](server/mockData/rust-lang-rust/blobs/61221715629472e1.png) added for this demo.

## Install

Run as your regular user, without `sudo`:

```sh
curl -fsSL https://raw.githubusercontent.com/theolundqvist/pr-cockpit/main/scripts/bootstrap | bash
```

[Read the installer](scripts/bootstrap) · [Requirements](REFERENCE.md#setup) · [Updates and removal](REFERENCE.md#updates-and-settings)

Connect GitHub or open **GitLab projects** and choose a repository. Press <kbd>j</kbd> to move down, <kbd>Enter</kbd> to open a PR, <kbd>d</kbd> for the diff and <kbd>x</kbd> to cycle file filters.

## Features

[Group and filter](#group-and-filter-prs) · [GitHub Actions](#github-actions) · [Revert or edit](#revert-one-change-or-edit-inline) · [Agents](#ask-an-agent-for-a-fix) · [History](#file-history) · [Merge analytics](#merge-analytics)

### Group and filter PRs

In **Filters**, switch **Grouping** between **Feature area** and **PR type**. A PR titled `fix(router): stop recognition and preloading after navigation abort` moves from **router** to **Fixes**. Press <kbd>/</kbd> to search within the filtered queue.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/landing-queue-poster.webp">
  <img src=".github/queue.webp" alt="The same Vue and Angular PRs grouped by reactivity and router, then by features and fixes.">
</picture>

### GitHub Actions

Open **Actions** to see cached runs and logs immediately. Filter by **Failed**, pick a run and jump to the failing step. You can rerun just the failed jobs.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/landing-actions-poster.webp">
  <img src=".github/actions.webp" alt="Opening a failed GraphQL workflow, reading the ESLint errors and retrying the failed job.">
</picture>

### Revert one change or edit inline

Right-click a changed line and choose **Revert change** to preview the reverse patch. Here we discard it and use **Edit here** instead. Review the new guard, then **Commit to PR**.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/landing-editing-poster.webp">
  <img src=".github/editing.webp" alt="Previewing the removal of one change, then adding an empty-array check in the same diff.">
</picture>

### Ask an agent for a fix

Press <kbd>p</kbd> on a PR to ask your agent for a change. For failing checks and merge conflicts, you can send the details directly from the PR. Review the resulting diff in Cockpit.

![Asking for a regression test for an empty resources array](docs/screenshots/landing-agent-prompt.png)

Agents can also [wait for new review comments](https://prcockpit.com/#cli-flow) with `pr-cockpit listen` instead of polling GitHub.

### File history

Click **History** above a file’s diff and pick an earlier commit to see what it changed.

![A previous commit selected next to its changes to a VS Code file](docs/screenshots/landing-file-history.png)

### Merge analytics

In **Settings → Analytics**, pick a repository, base branch and date range. Hover over a square to see which PRs an author merged that day.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/landing-analytics-poster.webp">
  <img src=".github/analytics.webp" alt="Exploring 30 days of GraphQL merges, from one author’s five PRs on a single day to the overall trend.">
</picture>

The demos use public PRs in an offline copy of Cockpit. No changes were pushed to the featured projects.

## Screenshots

[Search](docs/screenshots/landing-search-poster.png) · [Queue](docs/screenshots/landing-inbox.png) · [PR details](docs/screenshots/landing-search-detail.png) · [All files](docs/screenshots/landing-hide-tests-poster.png) · [Tests hidden](docs/screenshots/landing-hide-tests-cockpit.png) · [Editor](docs/screenshots/landing-editor.png) · [Illustrated PR](docs/screenshots/justshowme-gh-img.png)

## Usage statistics

Usage counts can be linked to your GitHub account. Turn them off in **Settings → Usage** or set `DO_NOT_TRACK=1` before installing. [What’s collected](REFERENCE.md#usage-statistics)

[Error reports](REFERENCE.md#error-reports) are opt-in.

[Reference](REFERENCE.md) · [Contributing](REFERENCE.md#contribute) · [MIT license](LICENSE)
