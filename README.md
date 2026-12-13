# PR Cockpit

Review GitHub pull requests on macOS and Linux. **PRs open in about 20 ms** from the local cache, [versus 1.4 seconds on GitHub](docs/BENCHMARKS.md#open-a-pr) (median).

[Install](#install) · [Keyboard shortcuts](REFERENCE.md#shortcuts) · [CLI](REFERENCE.md#cli) · [Website](https://prcockpit.com/)

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset=".github/review-still.webp">
  <img src=".github/review.webp" alt="PR Cockpit: open a pull request, switch to Files and fold three tests to see the one-character fix in an audio loop.">
</picture>

## Install

Run as your regular user, without `sudo`:

```sh
curl -fsSL https://raw.githubusercontent.com/theolundqvist/pr-cockpit/main/scripts/bootstrap | bash
```

[Read the installer](scripts/bootstrap) · [Requirements](REFERENCE.md#setup) · [Updates and removal](REFERENCE.md#updates-and-settings)

Connect GitHub and pick a repository. Press <kbd>j</kbd> to move down, <kbd>Enter</kbd> to open a PR, <kbd>d</kbd> for the diff and <kbd>x</kbd> to cycle file filters.

## Usage statistics

Usage counts can be linked to your GitHub account. Turn them off in **Settings → Usage** or set `DO_NOT_TRACK=1` before installing. [What’s collected](REFERENCE.md#usage-statistics)

[Error reports](REFERENCE.md#error-reports) are opt-in.

[Reference](REFERENCE.md) · [Contributing](REFERENCE.md#contribute) · [MIT license](LICENSE)
