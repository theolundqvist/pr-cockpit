# PR Cockpit

Review GitHub pull requests on macOS and Linux. **PRs open in about 20 ms** from the local cache, [versus 1.4 seconds on GitHub](docs/BENCHMARKS.md#open-a-pr) (median).

[Install](#install) · [Keyboard shortcuts](REFERENCE.md#shortcuts) · [CLI](REFERENCE.md#cli) · [Website](https://prcockpit.com/)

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

Connect GitHub and pick a repository. Press <kbd>j</kbd> to move down, <kbd>Enter</kbd> to open a PR, <kbd>d</kbd> for the diff and <kbd>x</kbd> to cycle file filters.

## Screenshots

<table>
  <tr>
    <td width="33%"><a href="docs/screenshots/landing-search-poster.png"><img alt="Search palette over the desktop" src="docs/screenshots/landing-search-poster.png"></a><br>Search</td>
    <td width="33%"><a href="docs/screenshots/landing-inbox.png"><img alt="VS Code pull requests grouped by review status" src="docs/screenshots/landing-inbox.png"></a><br>Queue</td>
    <td width="33%"><a href="docs/screenshots/landing-search-detail.png"><img alt="Rust pull request with an illustrated description" src="docs/screenshots/landing-search-detail.png"></a><br>Review</td>
  </tr>
  <tr>
    <td><a href="docs/screenshots/landing-hide-tests-poster.png"><img alt="GraphQL diff with all six files visible" src="docs/screenshots/landing-hide-tests-poster.png"></a><br><a href="docs/screenshots/landing-hide-tests-cockpit.png">Filter</a></td>
    <td valign="bottom"><a href="docs/screenshots/landing-file-history.png"><img alt="An earlier commit and its changes to a VS Code file" src="docs/screenshots/landing-file-history.png"></a><br>History</td>
    <td valign="bottom"><a href="docs/screenshots/landing-revert-menu.png"><img alt="Revert one change or a whole file from the diff" src="docs/screenshots/landing-revert-menu.png"></a><br>Revert</td>
  </tr>
  <tr>
    <td><a href="docs/screenshots/landing-editor.png"><img alt="Adding an empty-array check in the inline editor" src="docs/screenshots/landing-editor.png"></a><br>Edit</td>
    <td><a href="docs/screenshots/landing-agent-prompt.png"><img alt="Asking an agent for a regression test" src="docs/screenshots/landing-agent-prompt.png"></a><br>Agent</td>
    <td valign="bottom"><a href="docs/screenshots/justshowme-gh-img.png"><img alt="JustShowMe and gh-img: from a code change to an inline diagram" src="docs/screenshots/justshowme-gh-img.png"></a><br>Illustrate</td>
  </tr>
</table>

## Usage statistics

Usage counts can be linked to your GitHub account. Turn them off in **Settings → Usage** or set `DO_NOT_TRACK=1` before installing. [What’s collected](REFERENCE.md#usage-statistics)

[Error reports](REFERENCE.md#error-reports) are opt-in.

[Reference](REFERENCE.md) · [Contributing](REFERENCE.md#contribute) · [MIT license](LICENSE)
