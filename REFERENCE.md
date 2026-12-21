# PR Cockpit reference

[Install](README.md#install) · [Shortcuts](#shortcuts) · [CLI](#cli) · [Updates](#updates-and-settings) · [Privacy](#usage-statistics)

## Setup

You need Git 2.38+ on macOS or Linux. Linux also needs systemd and the [desktop libraries checked by the installer](scripts/bootstrap). X11 works directly; Wayland uses XWayland and may restrict global shortcuts.

Connect your GitHub CLI (`gh`) account and choose `owner/repo`. **Open** follows PRs involving you. Press `Tab` for **All PRs** or **Recently merged**. You can start reviewing while you wait for an organization owner to approve live updates.

## GitLab

Open **GitLab projects** during setup or in **Settings → General**. Enter a project URL to browse public MRs in **All PRs**, or connect a [personal access token](https://gitlab.com/-/user_settings/personal_access_tokens) and choose a recent project. Use `read_api` to read private projects and discussions, or `api` to write. A GitHub login is not required. **Open** follows MRs you authored, are assigned to or were asked to review. GitLab updates by polling, not the GitHub relay.

Use the full host and namespace, for example `pr-cockpit 'gitlab.com/group/subgroup/project!42'`, or paste a merge request URL in search. The number is the project's MR number, not a global ID. GitHub repositories still use `owner/repo#42`. Both can share one inbox.

Review diffs, history, approvals, discussions and pipelines. Comment on a single changed line, reply, resolve, approve, change labels, reviewers or assignees, edit same-project files, retry failed jobs or merge. Approvals and merges use the reviewed commit. Post a comment separately from an approval. GitLab controls the merge strategy. Use GitLab for fork edits and conflict resolution. GitHub pending reviews, request-changes verdicts, auto-merge and generated-file rules are unavailable on GitLab.

Cockpit stores the token in a private file (mode `0600`) in the server data directory, not in synced settings. Disconnect removes that file, not already cached reviews. For a managed account set `COCKPIT_GITLAB_TOKEN` on the server. One GitLab host is active at a time: set `COCKPIT_GITLAB_HOST` to an HTTPS hostname such as `gitlab.example.org` before starting the server for a self-managed instance. Use a separate data directory for a different user.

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

`listen` exits on a change or an existing blocker. Use `--next-change` to wait past current blockers. With `--ci-only`, if no checks are running but a completed workflow still lacks job-list evidence, the listener requests its jobs once per attempt and waits for the PR summary to confirm the verdict. Use `--run` and `--attempt` to inspect earlier job logs. `--json` gives structured output. A push invalidates a queued merge of the previous head.

## Local storage and live updates

Cockpit caches PRs in SQLite and keeps local Git mirrors. PR details, diffs, file contents and Actions runs expire after 30 days; jobs after 7. The 20 GiB mirror target excludes active and protected checkouts.

The hosted relay delivers change notices and Actions status, not PR bodies or job logs. It doesn't get your GitHub token. GitHub polling covers missed events. [Run your own relay](docs/self-host-relay.md).

**Settings → Usage** shows separate REST and GraphQL budgets. An optional GitHub App adds quota. Review its requested permissions before installation: new Apps request write access to Actions, issues, pull requests and code scanning. Comments, reviews, commits and merges still use your identity.

## Run a PR locally

The desktop app can switch your **existing local project folder** to an approved PR's named branch and launch it there. It is off by default, machine-local, and unavailable in a browser or an older running desktop shell.

1. In **Settings → Workspace**, enable **Run PRs locally** and choose the project folder you normally use.
2. Open a PR from that repository and click **Run locally**.
3. Confirm the folder, branch and PR in the native dialog. Enable **Follow updates** if you want subsequent pushes to update that folder and restart the app automatically.

Your normal console and agents now see that same folder and branch. Cockpit does **not** make a separate clone, reinstall dependencies or force a native rebuild. The project must already have a working development setup. Existing users of the earlier isolated runner are asked for this new permission on their next run; old managed checkouts are preserved, not deleted or copied over the project folder.

The initial version supports pnpm desktop projects with an existing online-development `desktop:staging` script and the required isolation/readiness controls. Setup checks compatibility rather than guessing an online backend or running an arbitrary command. Your normal development tools, package-registry access and backend sign-in must already be available. Reusing the folder does not fix missing or incompatible native binaries; project setup remains under your control.

The runner executes on the computer running the desktop app, not on Cockpit's backend or an agent's workspace. For example, a Mac app connected to a Linux backend switches and launches the **Mac's folder**. Local failures identify the step, tool and exit status, with a curated explanation; raw command output and credentials are not displayed. These failures are separate from GitHub CI or hosted preview-build checks.

Only one local PR runs at a time. **Stop** stops the app and following but leaves the chosen branch checked out for your console. Closing the Cockpit window keeps the runner alive; quitting Cockpit stops it. Restarting Cockpit does not execute PR code automatically. The development app still uses isolated app data and a dedicated local port; it does not take over a process started from your console.

Running a PR executes its code on your computer. Consent is specific to the named folder and same-repository PR; **Follow updates** also permits later pushes to update that folder and execute automatically. Fork PRs are not supported. Online development is not a sandbox: actions affect the chosen development backend.

Branch switches and fast-forwards require a clean working tree. When the folder is already on the exact PR branch and commit, **Run locally** can include your uncommitted edits and labels them as local changes. Cockpit never resets, stashes, cleans, force-switches or overwrites ignored files to continue. Local commits, divergent history, an externally changed branch, changed PR source, a closed PR, or a startup failure stop following with an explanation. Handle your edits in your normal project workflow, then click **Run locally** again; selecting the folder again does not discard or repair them.

Following uses controlled restarts, not signed builds. If an update changes dependencies, native inputs or toolchain configuration, following pauses before applying it instead of installing or rebuilding your working project automatically. Review and prepare that update in your normal project workflow before running again.

UI examples: [PR before](docs/screenshots/local-run-pr-before.png) · [PR running](docs/screenshots/local-run-pr-running.png) · [Settings before](docs/screenshots/local-run-settings-before.png) · [Settings enabled](docs/screenshots/local-run-settings-after.png).

Reproduce the isolated UI checks with `node ui/localRun.browser.mjs` (native IPC simulated). `node shell/localRun.electron.mjs` checks the real desktop bridge without running project code; on headless Linux, use `xvfb-run -a`.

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
