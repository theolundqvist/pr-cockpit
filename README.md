# PR Cockpit

**PRs open in about 20 ms**, compared with [1.4 seconds on GitHub](docs/BENCHMARKS.md#open-a-pr) (median).

Review GitHub pull requests on macOS and Linux. Diffs, checks and comments load from a local cache. Reviews and merges go straight to GitHub.

[Install](#install) · [Keyboard shortcuts](REFERENCE.md#shortcuts) · [CLI](REFERENCE.md#cli) · [Website](https://prcockpit.com/)

![Press X to hide five test files and see the one-line fix in a GraphQL pull request](docs/screenshots/landing-hide-tests.gif)

## Install

Run as your regular user, without `sudo`:

```sh
curl -fsSL https://raw.githubusercontent.com/theolundqvist/pr-cockpit/main/scripts/bootstrap | bash
```

[Read the installer](scripts/bootstrap) · [Requirements](REFERENCE.md#setup) · [Updates and removal](REFERENCE.md#updates-and-settings)

Connect GitHub, choose a repository and open a PR. Press <kbd>d</kbd> for the diff, <kbd>x</kbd> to hide tests and generated files, or <kbd>?</kbd> for shortcuts.

## Usage statistics

Usage counts can be linked to your GitHub account. Turn them off in **Settings → Usage** or set `DO_NOT_TRACK=1` before installing. [What’s collected](REFERENCE.md#usage-statistics)

[Error reports](REFERENCE.md#error-reports) are opt-in.

[Reference](REFERENCE.md) · [Contributing](REFERENCE.md#contribute) · [MIT license](LICENSE)
