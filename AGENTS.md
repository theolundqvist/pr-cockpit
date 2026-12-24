# PR Cockpit contributor and agent guide

This repository is worked on by humans and coding agents alike. Leave it easier to operate than you found it.

## Layout

- `server/`: the Bun server. GitHub ingestion, SQLite cache, mutation queue, HTTP API.
- `ui/`: the Svelte 5 front end (runes: `$state`, `$derived`, `$props`, `$effect`).
- `shell/`: the Electron shell. It only provides the macOS window, global hotkeys, and `prcockpit://` links.
- `relay/`: the Cloudflare Worker that receives GitHub webhook events and hands them to a cockpit.
- `scripts/`: install, launch, update, and the `pr-cockpit` CLI.

## Working here

- Always work directly on `main` and pull `origin/main` before starting work.
- Commit continuously in small, coherent increments and push every commit immediately to `origin/main`.
- Never create pull requests or feature branches for work in this project. This project-specific workflow overrides generic instructions to open a pull request.
- `bun install` at the repository root, in `ui/`, and in `shell/`.
- `cd ui && bun run dev` for a hot-reloading UI. It proxies `/api` to `127.0.0.1:4820`, so it needs a server on that port. Run scratch previews with the installed UI Vite under Node; root `bunx` downloads unlocked dependencies, and Bun lacks the proxy’s `socket.destroySoon`.
- `bun test server/<file>.test.ts` for a targeted test. Prefer targeted runs over the whole suite while iterating.
- Screenshot harnesses render at `1600x1200`; keep their default viewport and PNG dimension checks aligned.
- PR detail headers and tabs use the standard width; Conversation centers its 816px primary column and adjacent sidebar beneath them, and Files alone expands to full width.
- Agents is a conversation workspace, not a status dashboard: prioritize session discovery and transcript reading; keep history and logs secondary, because repeated badges and competing controls obscure the work.
- Whiteboard scroll zooms at the cursor; Space-drag pans. Seed layouts fit the canvas proportions. Only Arrange refreshes inbox-generated group membership, reflows, and removes empty sections, undoably; custom sections stay personal. Otherwise preserve positions. Show tool keys beside their labels.
- Verify landing-page search queries against live GitHub results; captured PR titles can disappear from the search index while the fixture remains valid.
- Match existing style. Keep the homepage dark and speed-first, with brief subtext and FAQ answers; link to details. Comments explain hidden constraints.
- Pull-request actions follow GitHub semantics: merge green, update neutral, and destructive actions red.
- Ambient status belongs in the OS menu bar, not an in-app strip: dots, one actionable line per environment above the app commands, and a non-activating global overlay. Link production to its open cut PR in Cockpit so the viewer can review it. Show the last confirmed backend release in the viewer’s local time; after one hour its light is red even if checks passed.
- Pins are bookmarks, not merge consent. **Approved for safe merge** is explicit PR-wide permission exposed as `approvedForSafeMerge` in CLI JSON; re-read it before merging, never grant it yourself, and retain all safety checks. Approval survives pushes but ends on revoke, close, or feature disable; replicas use the source's approval state.
- **Marked ready** (`readyForReview` in CLI JSON) is an agent's handoff: run `pr-cockpit mark-ready` only once the PR carries explainer slides, a real-data replay or simulation, benchmarks, a settled review, and a plain-English description that starts from the problem. The mark covers only the head it was set at and ends on push, close, merge, `unmark-ready`, or <kbd>n</kbd> in the app; it is independent of pins and approval.
- **Marked merging** (`markedMerging` in CLI JSON): once Theo approves a PR, run `pr-cockpit mark-merging` so it moves to Merging and he knows it needs no second look. It is display only, grants no merge authority, and is not safe-merge approval. It survives pushes and ends on close, merge, `unmark-merging`, or **Clear merging mark** in the app.
- Cross-group inbox drops change the grouping's source: conventional-commit type or scope via the title mutation queue, or personal manual assignment. Keep draft markers, breaking markers, and the rest of the title intact. Computed status sections are never writable by dragging.
- The opt-in **Merging / Ready / Open by title** grouping (`pr_grouping.mode` `states`) puts Merging (an agent's merging mark, safe-merge approval, or GitHub auto-merge), Ready (marked ready), and Open at the top, with title prefixes (type, then each `/` scope segment) nested inside each; a one-child chain shares one card with a full breadcrumb header and a lone PR below the top joins its parent group. Kitchen, pins, and failed merges show on the row there. Dropping into or out of Merging grants or revokes approval; Ready, the merging mark, and auto-merge are never writable by dragging. Other layouts show a merging-marked PR with a **Merging** row chip. Look and layout changes ship opt-in: never change an existing user's default or saved settings.
- Workflow jobs use commit-check semantics: green check for success, red cross for failure, orange spinner while active, and gray minus when skipped. Logs preserve ANSI colors and open at the bottom. Commit status icons and failing-check rows open Cockpit’s Actions tab at the exact commit and job; its selector covers the full mirror range, not GraphQL’s last 100 commits.
- Operational telemetry belongs on a dedicated Usage page in Settings, not among general controls; it keeps three days of hourly context and forecasts the active GitHub quota window.
- New controls are counted automatically by the UI usage listener; give a control a static `data-event` when its label is built from user data.
- File status lives in the colored leading icon; moved files use a distinct move glyph, never a text badge beside the name.
1: - Agents mutate existing PRs through `pr-cockpit`; use its `--body-file` commands for exact multiline text, never `gh` or direct GitHub APIs.
- Agent reads share a per-PR 60-second GitHub revalidation window, including fresh/listen reads and `--new-since` queries. A newer webhook permits one immediate revalidation of only the part it changed, except that CI-only activity waits until the snapshot is 60 seconds old, or 30 for a listener. Concurrent reads share in-flight work. Each poll compares every inbox and registered PR with GitHub in batches (head, update time, check counts, review decision, merge state) at one point per 35 PRs and rereads only the part that differs, so never refresh an unchanged PR on a timer. Merged and closed PRs with finished checks follow the 30-minute webhook-coverage rule even outside the inbox. Cached responses retain their actual snapshot timestamp and freshness. With REST recording enabled, agent JSON's `quota.hotPrs` ranks personal core calls over the last 60 minutes by PR and dominant source; `quota.identities[].hotPrs` separates installation usage. Markdown and exhausted-quota errors identify the hottest PR for the affected credential.
- Keep examples, fixtures, benchmarks, and docs free of private company, product, repository, host, and infrastructure names; do not perform unrelated hosting or infrastructure work here.
2: COCKPIT_PROXY="build-server"                        # optional Cockpit replica source over SSH
3: # COCKPIT_PROXY="build-server"       # replicate another Cockpit over SSH
- For manual app recordings, launch `/Users/theo/dev/pr-cockpit`; this `pr-cockpit-v3` checkout is the legacy landing worktree.

## Delivery

- Deliver changes directly on `main`, not through pull requests. Commit only owned hunks with every imported new module; smoke boot-path changes from a tracked-source snapshot before pushing, because a shared checkout can hide missing release files.
- New functionality is behaviorally inert and invisible until explicitly enabled, including no background work. Styling is opt-in unless it is minor polish that preserves the default appearance.
- UI changes include before-and-after screenshots showing their effect in the app.
- Deploy UI assets by building to a scratch `--outDir` with the installed Vite under Node, then `cp -rn` its `assets/` into the served `static/assets` before replacing `static/index.html`. Building in the served checkout empties `static/` and deletes hashed chunks an open renderer may still lazy-load; Node builds of the same commit reproduce those hashes, Bun builds do not.

## Restarting the local server

`scripts/cockpit` is the full launcher: it builds if needed, starts the server only when it is down, and opens the Electron shell. Do not use it when the request is specifically to restart only the server.

Server environment:

```sh
COCKPIT_PORT=4820                                  # HTTP port
COCKPIT_DATA_DIR="$HOME/.local/share/pr-cockpit"   # SQLite cache, images, queued actions
COCKPIT_REPOS="owner/repo,owner/other-repo"        # seeds tracked repos on first launch
1: - Agents mutate existing PRs through `pr-cockpit`; use its `--body-file` commands for exact multiline text, never `gh` or direct GitHub APIs.
- Keep examples, fixtures, benchmarks, and docs free of private company, product, repository, host, and infrastructure names; do not perform unrelated hosting or infrastructure work here.
2: COCKPIT_PROXY="build-server"                        # optional Cockpit replica source over SSH
3: # COCKPIT_PROXY="build-server"       # replicate another Cockpit over SSH
COCKPIT_PROXY_PORT=4820                            # Cockpit port on that SSH host
```

`COCKPIT_MANAGED=1` is exported by `scripts/cockpit` and read by the Electron shell, not the server. It marks the installed instance so a dev launch stays isolated from it.

Direct remote URLs keep image requests and caches on that backend. SSH replica mode instead keeps the Bun server, SQLite cache, UI, Electron shell, and image fetches on the Mac. `scripts/cockpit --use-as-proxy HOST` and `pr-cockpit --use-as-proxy HOST ...` tunnel the remote Cockpit API, replicate its inbox state, and disable local GitHub API access. A replica outage must surface as an outage, never fall back to local polling, and local install or quit paths must never shut down the remote server.
Before pushing replica or server-topology changes, verify the installed Electron app, image rendering, and CLI against the intended backend.

Runbook:

The installed backend runs from the `app.pr-cockpit.server` launch agent on macOS and from the `pr-cockpit.service` systemd unit on Linux hosts. Check with `launchctl list | grep cockpit` or `systemctl status pr-cockpit.service`; the separate `app.pr-cockpit` entry is the renderer and must be left alone. Exactly one supervisor owns the port: never start the server as an OMP hub daemon or shell background job on a host that has the unit, because the two crash-loop against each other on `EADDRINUSE` and a unit restart then deploys nothing. Deploy on Linux with `systemctl restart pr-cockpit.service`. `pr-cockpit update` serves only the per-user install; a system unit that runs from its source checkout updates with `scripts/update-pull`, `bun install --production --frozen-lockfile`, then that restart. Never stop its listener with a signal and expect a restart: `Restart=on-failure` treats Bun's clean exit on SIGTERM as deliberate.

1. Launch-agent managed: `launchctl kickstart -k gui/$(id -u)/app.pr-cockpit.server`. This restarts it under launchd with the plist's own environment, which a hand-rolled `bun server/main.ts` will not reproduce. The kickstart call can take a minute, so run it in the background rather than assuming it hung.
2. Not managed (no `launchctl` entry): identify the listener with `lsof -nP -iTCP:<port> -sTCP:LISTEN`, because some agent sandboxes make `pgrep` fail even when the process exists. Stop only that PID with `kill -TERM <pid>`, then start `bun server/main.ts` with the environment above. In an agent terminal, keep the server's exec session alive; a detached `nohup` child from a one-shot tool shell may be cleaned up when that shell exits. The managed backend restarts after failures but not after a deliberate clean shutdown.
3. Verify with `curl -fsS -i http://127.0.0.1:<port>/healthz`. A healthy response is `200` with `root`, `lastPollAt`, and `prCount`. Note that `lastPollAt` is `null` immediately after a restart until the first poll completes.

A restricted sandbox can reject loopback `curl` even while the server is listening, so confirm with a less restricted local check before concluding the server is down. A listening port alone is also not evidence of healthy GitHub ingestion: for an update outage, force `POST /api/refresh`, verify that `lastPollAt` advances, and use `prCount` to confirm the cache is populated as expected.

Startup may log that a GitHub webhook hook already exists. That can break a webhook forwarding subprocess without preventing the Bun server itself from serving `/healthz`. Report the distinction accurately and do not call a restart failed solely because of that warning.

## Running a second instance

Never take over the port or data directory of a cockpit somebody is using. Start your own:

```sh
COCKPIT_PORT=4899 COCKPIT_DATA_DIR=/tmp/pr-cockpit-scratch bun server/main.ts
```

Stop it when you are done. `COCKPIT_MOCK=1` seeds a fixture database instead of talking to GitHub and requires an explicit `COCKPIT_DATA_DIR`. It still fetches real Git mirrors into that directory (gigabytes for a large repo), so for fixture-only UI runs put failing `git` and `gh` first on `PATH`. For captured fixtures, point `COCKPIT_MOCK_DATA` at the directory containing `snapshot.json`; referenced attachment files belong in its `blobs/` directory.

A scratch server on a copy of a real database is not isolated by its port: it starts `gh webhook forward` for each tracked repo, joins the relay, and runs enabled agents. Before starting it, set the copy's `relay_url` to empty, `cockpit_webhooks` to `false`, and `agents` to `[]`, and put a failing `gh` first on `PATH`; cached PRs, diffs (clone `mirrors/` with `cp -cR`), and Actions still serve for UI measurement.

## Known test flakes

`bun test server/` runs the whole directory in one process and two tests flake there regardless of your change: `webhooks.test.ts` "migrates legacy window-keyed registrations" and `updateHandoff.test.ts` "new source launcher finishes an old updater's installation handoff once". Both pass when their file is run alone. Confirm a suspected regression by running the single file before believing the directory run.

## Verifying the installer

`scripts/bootstrap` and `scripts/install` run under `set -euo pipefail`, so a helper ending in `[[ cond ]] || return` propagates the failed test and aborts the whole install with no message. Always write `return 0`.

Walk both install paths before trusting a change: `COCKPIT_BOOTSTRAP_DRY_RUN=1 COCKPIT_HOME=/tmp/some-path scripts/bootstrap` must reach stage `3/3`, and a fake `HOME`/`PATH` fixture covers the legacy migration. A silent exit before the last stage is the signature of the bug above.

`scripts/bootstrap.test.ts` refuses to run as root (the script's first line exits), so every test fails on a root-only host such as the shared agent server whatever the change; run it as a normal user, for example from a Mac checkout. Its PATH stubs make `/usr/bin/env bash` the system bash, so on macOS it also covers bash 3.2.

## Durable lessons

After a task needs non-obvious investigation, repeated failed attempts, or a recovery procedure, capture the lesson before handoff:

- Agent workflow, operational runbooks, and environment traps go here.
- A reproducible code failure gets an automated test instead of a paragraph.
- Record only evidence-backed, reusable guidance. No credentials, no transient PIDs, no diary of one-off failures.
- Run `pr-cockpit profile` before guessing at slowness; use View → Record Performance Profile in the shell to include renderer CPU and long tasks.
- Built-in agent prompts state the user's goal, approval, and Cockpit protocol; inherit global and repository instructions instead of duplicating workflow policy that can drift. Known unrelated CI failures need no rerun or post-merge proof.
- GitHub prerequisite and onboarding flows are server-classified and resolved in-app; never send users to Terminal. Match the landing page: one short headline, no subtitle, flat controls, and only copy needed for the next action; open browser setup automatically and retain the device code as recovery.
- A GraphQL request costs at least one point however little it asks, so put fields and pages for one PR in one document; `rateLimit { cost }` shows when a document reaches two.
- GitHub GraphQL calls are attributed by feature and operation in Settings → General. External-client usage appears only after one complete locally tracked quota window; before then it is unknown, never estimated.
- Conflict cards refresh the mirror and compare the PR head with the current base branch; never use cached base revisions, invent repository-level conflict copy, or offer copy-prompt controls.
- Installed updates replace shell files without changing the running Electron process. Renderer code must tolerate the prior shell response shape until relaunch; optional preload APIs must be gated by capability arguments supplied by the running main process, not by the preload file's version. Verify shell changes in a separate fresh process and never restart the installed renderer.
- The Forgejo host mounts `/run` with `noexec`; invoke migration helpers through `bash` or `python3` rather than executing files there directly.
- Forgejo hides pull requests when `repository.is_mirror` is true even if the unit is enabled. Keep the `mirror` row, clear only `is_mirror`, limit its refspecs to heads and tags, and maintain each native PR's hidden `refs/pull/<N>/head`; create an ordinary fallback branch only for an active fork PR and write both refs as UID/GID `994:984`.
- Before blaming GitHub for a slow refresh or poll, time its SQLite reads on a copy of the real cache. The cache has no `ANALYZE` statistics, so SQLite often prefers an index that satisfies `ORDER BY` over a selective one and walks a whole repository's Actions rows; make the selective index also cover the ordering, and pin join order with `CROSS JOIN` where needed. Benchmark server paths from a `.scratch` script that imports the modules with `COCKPIT_DATA_DIR` on the copy and stubs `fetchMirror`, rather than a full server that starts relay, webhooks, and forwarders.
- Keyed title-index requests must read only their `(repo, number)` keys; loading and sorting the full historical index to resolve a handful of titles adds avoidable event-loop work. The unfiltered index is still needed by global search.
- Background UI preloads warm the first eight inbox rows and prioritize hovered/selected PRs. Their per-PR GETs use `prefetch=1`, which serves only SQLite and local mirror data and answers `204` on a miss; interactive opens alone may reach GitHub. Under live relay or forwarder coverage a stored detail refetches only after a newer webhook for that PR (30-minute safety net).
- Measure the Electron shell as a fresh process: a `.scratch` entry that sets its own `userData` and a remote-debugging port, records `BrowserWindow` events, then requires `shell/main.js`. A Playwright CDP attachment keeps the page visible, so a hidden window never fires `visibilitychange` or throttles timers; measure hide/show behaviour with a session preload that reports over IPC, not over CDP. Chromium runs throttled timers as soon as the window is shown.
- Long authenticated browser benchmarks run one measured process at a time. Retry and discard only transport-failed iterations, checkpoint each complete product sample set under `.scratch`, and publish only after every product reaches the declared successful sample count.
- A phone reaches a hosted cockpit through a mesh VPN whose agent runs on the same host: the Twingate Connector shares the host network namespace, so the Resource keeps address `127.0.0.1` with TCP restricted to the cockpit port, and the alias origin must be added to `COCKPIT_ALLOWED_ORIGINS` or the event socket and every unsafe request return `403`. A new Resource is visible per identity, so `twingate resources` on one host can omit a Resource that another account already reaches; verify from the account that will use it.
- `/rate_limit` can describe a different window from charged responses. Pacing and blocks use charged responses' `rateLimit` and `X-RateLimit-*` headers; `/rate_limit` never clears a block. App installations and the personal account have independent primary budgets: repository reads and maintenance use the App, with logged/countable user fallback only for missing access or permissions, never exhausted App quota. Personal authorship stays on comments, reviews, commits, and merges; preflight/refetch reads do not. Secondary cooldowns stop every identity and API. REST fallback remains enabled by default; its degraded detail may lose thread-resolution and reaction fidelity. REST search has its own 30-request/minute pool; background searches run one at a time and leave 10 for the screen.
- To attribute quota spend, first group the `github_rest_usage` ledger (read-only SQLite) by `source`, `endpoint`, and `pr` over the window: Actions job lists and log downloads, not PR reads, have drained the pool before, and `pr` covers Actions routes through their cached run. For caller stacks, restart the unit with a systemd drop-in whose `ExecStart` adds `bun --preload` of a script that wraps `fetch` and appends each `api.github.com` request's path, status, `X-RateLimit-Resource`, and caller stack to a file; a 304 costs nothing. Remove the drop-in afterwards.
- The installed `pr-cockpit` CLI runs the checkout's `scripts/pr-cockpit` directly, so pulling `main` changes the CLI agents use at once while the server keeps its old code; restart the unit after a pull that touches `server/`. Listeners run the CLI for up to half an hour, so its body stays inside one brace group that bash parses before running; keep new code inside it.
- Never call `flushSync`, directly or through a helper such as PrDetail's `showTimelineThrough`, while an `$effect` runs: the nested flush threw `Cannot read properties of undefined` from keyed each blocks. Queue the scroll or reveal with `queueMicrotask` and re-check that its request is still current.
- Virtualized row indices and scroll corrections use layout pixels; `getBoundingClientRect()` includes the app's scale while `scrollTop` and `clientHeight` do not. Convert between them, and exercise long lists at a non-default General scale so the error cannot hide inside overscan.
- The default mock diff changes only the first lines of each file, so fixture review threads on later lines are not inline in Files and fall back to Conversation; a Files screenshot of a thread moves it onto a changed line with a scenario route, as `inlineFixtureThread` does.
- Sleep leaves remote sockets half-open with no close event, so every long-lived network wait needs its own liveness check or deadline (relay pings, request timeouts, git low-speed limits). Rehearse a wake on a scratch server with `kill -STOP <pid>`, wait past 30 seconds, then `kill -CONT <pid>`: a poll should complete within seconds and the relay should reopen.

Keep entries short and current. When a new procedure supersedes an old one, replace the old instruction rather than leaving conflicting advice.

- Electron smoke tests must select the exact main-window URL, not `firstWindow()` or a same-origin prefix: the hidden palette can arrive first and correctly rejects main-only IPC.
