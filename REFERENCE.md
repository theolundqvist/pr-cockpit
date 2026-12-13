# PR Cockpit reference

[Install](README.md#install) · [Shortcuts](#shortcuts) · [CLI](#cli) · [Updates](#updates-and-settings) · [Privacy](#usage-statistics)

## Setup

You need Git 2.38+ on macOS or Linux. Linux also needs systemd and the [desktop libraries checked by the installer](scripts/bootstrap). X11 works directly; Wayland uses XWayland and may restrict global shortcuts.

Connect your GitHub CLI (`gh`) account and choose `owner/repo`. **Open** follows PRs involving you. Press `Tab` for **All PRs** or **Recently merged**. You can start reviewing while you wait for an organization owner to approve live updates.

## Shortcuts

| In the queue | Action |
| --- | --- |
| `j` / `k` | Next / previous PR |
| `Enter` / `Esc` | Open / go back |
| `r` | Filter repositories. `Shift+Enter` keeps just one. |
| `h` | Set a reminder. New activity can bring the PR back early. |
| `?` | All shortcuts for the current view |

| In a PR | Action |
| --- | --- |
| `d` | Switch between conversation and files |
| `x` | Cycle all files, hide tests/generated, or show only those files |
| `c` / `r` | Comment / reply |
| `h` / `e` | View file history / edit the file and commit to the PR |
| `p` | Open the PR in your configured agent |
| `m` | Merge |

## Search

From another app, press `⌥⌘K` on macOS or `Super+Alt+K` on Linux X11. Search by title or number. `#51` puts the exact match first. Arrow keys select a result; `Enter` opens it.

Link directly to a PR with `prcockpit://pr/owner/repo/123`. Append `/files` for the diff.

## Review queue

For the layout in the demo, choose **Merging / Ready / Open by title** under grouping. **Merging** includes PRs marked merging, approved for safe merge or set to auto-merge on GitHub. **Ready** is an explicit handoff, not a CI result.

In **Settings → Workspace**:

- **Pending reviews** saves inline comments as a GitHub draft for batch submission.
- **Rename and move PRs between groups** can change titles on GitHub. Manual groups are local.
- **Approve PRs for safe merge** grants permission through later fixes and base updates until revoked. Pinning does not. Arming auto-merge delegates the merge to an agent.

## CLI

Set up the app first. The CLI uses the same local server.

```sh
pr-cockpit owner/repo#123                    # checks, reviews and threads
pr-cockpit owner/repo#123 --diff
pr-cockpit owner/repo#123 --file src/app.ts
pr-cockpit owner/repo#123 --jobs
pr-cockpit owner/repo#123 --logs             # failed or cancelled jobs
pr-cockpit listen owner/repo#123 --ci-only
pr-cockpit --help
```

`listen` exits on a change or an existing blocker. Use `--next-change` to wait past current blockers. Use `--run` and `--attempt` to inspect earlier job logs. `--json` gives structured output. A push invalidates a queued merge of the previous head.

## Local storage and live updates

Cockpit caches PRs in SQLite and keeps local Git mirrors. PR details, diffs, file contents and Actions runs expire after 30 days; jobs after 7. The 20 GiB mirror target excludes active and protected checkouts.

The hosted relay delivers change notices and Actions status, not PR bodies or job logs. It doesn't get your GitHub token. GitHub polling covers missed events. [Run your own relay](docs/self-host-relay.md).

**Settings → Usage** shows separate REST and GraphQL budgets. An optional GitHub App adds quota. Review its requested permissions before installation: new Apps request write access to Actions, issues, pull requests and code scanning. Comments, reviews, commits and merges still use your identity.

## Updates and settings

`pr-cockpit update` installs the latest `main`. `pr-cockpit status` identifies the server. To diagnose slowness, use **View → Record Performance Profile** or `pr-cockpit profile --seconds 20` for just the server.

Shell overrides go in `~/.config/pr-cockpit/config` (Linux respects `XDG_CONFIG_HOME`). Set `COCKPIT_REPOS` to a comma-separated repo list, `COCKPIT_DEFAULT_REPO` for bare PR numbers or `COCKPIT_PORT` to change the default `4820`.

On Linux, `$HOME/.pr-cockpit/scripts/uninstall` removes a default installation. Add `--purge` to delete local data too.

## Usage statistics

**Not anonymous.** Turn off **Settings → Usage**, or set `DO_NOT_TRACK=1` or `COCKPIT_USAGE_STATS=0` before installing and in the server environment.

- The relay can link a random install ID to your GitHub login and account ID. About once a minute it receives screen, control, shortcut, setup, CLI and action names, outcomes, counts, times, random run IDs, app version and OS. No PR text, typed input, repo names in events, paths, branch names or tokens.
- No usage events go out with the relay off. Replicas report through their source. Daily counts last 180 days; active days, 400. Separately, live-update session logs retain login, session count and repositories for 89 days.
- The installer reports start, completion or failed stage. The website counts visits, referrals, OS, clicks and installer copies per tab without cookies. It honors Do Not Track and Global Privacy Control.

## Error reports

Off by default. **Settings → Usage → Send error reports** sends server errors and stacks to [Sentry](server/sentry.ts), plus the failed stage and redacted log tail for install or update failures. Messages may include repo names or paths. An empty `COCKPIT_SENTRY_DSN` keeps reports off.

## Contribute

[Report an issue](https://github.com/theolundqvist/pr-cockpit/issues) without private data. For pull requests, [read the contribution rules](AGENTS.md), keep new features opt-in and include before-and-after screenshots.
