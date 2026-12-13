# Self-host a Cloudflare relay

The [default relay](../relay-server/) streams updates. The optional [Cloudflare Worker](../relay/) stores the last 1,000 change markers in a Durable Object. Cockpit polls it every five seconds and checks each user's GitHub access. It stores neither full PRs nor job logs.

## Deploy

You'll need a Cloudflare account, [Bun](https://bun.sh/) and permission to install a GitHub App.

```sh
git clone https://github.com/theolundqvist/pr-cockpit.git
cd pr-cockpit/relay
bun install
bunx wrangler login
bun run deploy
```

Save the Worker URL. `curl -fsS <worker-url>/health` should return `ok`. Generate a webhook secret, store it with `bunx wrangler secret put WEBHOOK_SECRET` and use the same value below.

## Connect GitHub

[Create a GitHub App](https://github.com/settings/apps/new) under the account that owns the repositories. For an organization use `https://github.com/organizations/ORG/settings/apps/new`.

| Field | Value |
| --- | --- |
| Name | A unique name |
| Homepage | `https://github.com/theolundqvist/pr-cockpit` |
| Webhook | Active, `<worker-url>/github`, matching secret |
| Read-only permissions | Actions, Checks, Commit statuses, Contents, Issues, Metadata, Pull requests |
| Events | Check run, Check suite, Issue comment, Pull request, Pull request review, Pull request review comment, Pull request review thread, Push, Status, Workflow job, Workflow run |

Leave OAuth, callback URLs and device flow off. Choose **Only on this account** unless other accounts need the app. Under **Install App**, select the repositories to track.

## Connect Cockpit

In **Settings → Workspace → Update frequency & live updates**, save the Worker URL **without `/github`** as **Live update relay**. Or set `COCKPIT_RELAY_URL` in `~/.config/pr-cockpit/config`. Each teammate uses their own `gh` login.

Look for **live push** beside each repository. On the next PR update, check **Advanced → Recent deliveries** on GitHub for HTTP `200` and the event time in Cockpit.

| Problem | Check |
| --- | --- |
| `401 bad signature` | Webhook secrets match |
| Polling only | Repository included in the installation; redeliver the installation event |
| Missing jobs | Both workflow events and Actions read permission |
| Missing private PRs | `gh auth status` and repository access |
| Timeout or `5xx` | Worker logs and deployment |

To update, run `git pull --ff-only`, `bun install` and `bun run deploy` from `relay/`. To remove, clear the relay setting, uninstall the GitHub App and delete the Worker.