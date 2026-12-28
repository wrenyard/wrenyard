# Self-hosting Wrenyard

Install the daemon as a user service on the machine that holds your
repositories. It serves the Web App and runs tickets even when you close
the browser. Git sync and remote access are optional.

```text
Browser / PWA <--> Local daemon / Gateway <--> Shared Git workspace
                            |
                            +---- Multi-device Mesh ---- Private daemon
```

## Prerequisites

- Node.js ≥ 24.19, pnpm 11.19 and Git. On Windows, install Git for Windows
  for Bash and POSIX-style checks.
- [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) on
  `PATH` and a [provider configured in Pi](../model-providers.md) for agent runs.
- At least **20 GB free** on the volume containing the state directory
  (by default `~/.local/state/wrenyard/`). Below this threshold Wrenyard
  pauses new tasks. Leave extra room for worktrees and build caches.
- Optional `ffmpeg` and `ffprobe` for image and video review.

## Single-node setup

[Install from source](../../README.md#install-from-source) on the target
machine. Keep the clone in place. Sign in as the checkout owner and use a
terminal where `node`, `git`, `pi` and `wrenyard` are on `PATH`.

For a fresh installation, run the following from the Git project you want
to work on. The wizard creates a separate workspace and connects your model.
Skip setup steps you already completed. If you tried `wrenyard daemon run`,
stop that foreground instance with Ctrl+C before installing the service.

```sh
wrenyard init
wrenyard project add .
wrenyard daemon install
wrenyard doctor
```

`wrenyard daemon install` captures the tool paths, starts the user service
and checks local IPC. Use `--config path` consistently for a custom config.
Once `doctor` passes, open [127.0.0.1:47821](http://127.0.0.1:47821/) and
[submit a task](getting-started.md#submit-a-task). If a check fails, start with
the reported **Fix** and the [troubleshooting guide](#verification-and-troubleshooting).

| Platform | User service |
| --- | --- |
| macOS | `~/Library/LaunchAgents/com.wrenyard.daemon.plist` with KeepAlive and logs in `~/.local/state/wrenyard/logs/` |
| Linux | `~/.config/systemd/user/wrenyard.service` managed by the user's systemd session |
| Windows | A Wrenyard Daemon logon task for the current user with no time limit |

Run `wrenyard daemon uninstall` to stop the service and remove its definition.
This keeps the configuration, logs and workspace. If you move the installation,
uninstall the service and install it again.

### Environment variables

The daemon loads your user environment once at startup. Project checks, ticket
tests, acceptance commands and workers all use it. **Restart the service after
you change a shell profile or a system variable.**

| | macOS and Linux | Windows |
| --- | --- | --- |
| Source | Your login shell (`$SHELL -l -i`) | Machine and User variables. User values override Machine values |
| `PATH` | Login shell order, followed by any other directories the service already had | Machine then User directories, followed by any other directories the service already had |
| Other variables | Added only if the service does not already set them | Refreshed, except session values such as `USERNAME`, `USERPROFILE` and `TEMP` |

`WRENYARD_*` and `PI_*` variables are never read from your user environment.
Set them in the service definition instead. The daemon skips loading when
`HOME` (`USERPROFILE` on Windows) differs from the account's home directory.

Loading has a five-second limit. If it times out or fails, for example because
your shell does not support `-l -i -c`, the daemon logs a warning without
variable values and starts with the environment it already has.

## Advanced configuration

For the optional features below, merge the JSON snippets into
`~/.config/wrenyard/config.json` (`%USERPROFILE%\.config\wrenyard\config.json`
on Windows). Keep credentials outside Git. Restart the service through your
platform's service manager after manual edits.

### Project settings

`wrenyard project add` creates `projects/<name>/<name>.wyproj` in the workspace.
To share the project across devices, add a `hosts` entry per device using its
`hostname` and absolute checkout root. This example also sets a worktree pool
and a test command.

```yaml
name: aurora
description: Billing service
git:
  default_branch: main
hosts:
  node-a: /srv/aurora
worktree:
  pool: 2
  prewarm:
    - build/cache
env:
  AURORA_ROOT: ${worktree}
  AURORA_MODE: test
delivery:
  checks:
    - name: Unit tests
      command: pnpm test
```

`worktree.pool` sets the number of reusable worktrees (1–16).
`worktree.prewarm` lists Git-ignored cache directories relative to the checkout.
Prewarming requires a shared copy-on-write volume. Set `router.worktreeRoot`
to an absolute path on the checkout volume if needed.

`delivery.checks` lists shell commands that must pass before ticket changes
are integrated into the target local Git branch. Each check requires a
`command` and can include a display `name`. Use `checks: []` for no project
checks. Delivery never pushes to a remote. See [Getting started](getting-started.md)
to run a ticket.

Move existing `automation.ci` lists to `delivery.checks` without changing the
entries. Wrenyard warns when it reads the old key and uses it only when the
`delivery` section is absent.

`env` sets variables for delivery checks, ticket spec tests, acceptance commands and
coding workers, so commands need no `export`. Child projects inherit the `env`
of their parents and can override individual names. Project values override the
daemon's own environment, including `PATH`.

| Placeholder | Expands to |
| --- | --- |
| `${worktree}`, `${WRENYARD_WORKTREE_DIR}` | The worktree running the command |
| `${checkout}` | The project's checkout on this device |
| `${workspace}` | The workspace root |

Placeholders resolve to absolute paths for the project being run, even in values
inherited from a parent. Any other `${...}` stays as written. Names starting
with `WRENYARD_` or `PI_`, in any letter case, are reserved. Wrenyard ignores
reserved or invalid entries and logs the project file and name, not the value.

### Sync the workspace

Clone a private Git workspace with an existing branch on `origin` on each
device. Point `workspace.root` at each local clone. Give the service account
noninteractive Git access and a commit identity, then enable sync.

```json
{ "workspaceSync": { "enabled": true } }
```

Let one daemon own Git operations for each workspace checkout. It commits
workspace files such as tickets, project definitions, instructions and bot
profiles, integrates changes from `origin` and pushes the workspace branch.
Project code stays in its own repository. The default interval is five minutes.
Run `wrenyard workspace sync` for an immediate round.

## Remote access with Cloudflare Tunnel and Access

For a single origin, serve the Web App and API together at `node-a.example.org`.
For separate origins, publish `apps/web/out/web/` from `pnpm build` at `https://app.example.org`
and use `https://node-a.example.org` for the daemon.

1. Create a Cloudflare Access self-hosted application for `node-a.example.org`.
   Allow only the users who should control this daemon. Copy the team domain
   and the application's audience (AUD) tag.
2. Route the hostname through Cloudflare Tunnel to `http://127.0.0.1:47821`.
   Preserve the public `Host` header.
3. Set `web.allowedOrigins` to the exact HTTPS origins in use, without paths
   or trailing slashes. Set `web.cfAccess` so the daemon verifies Access tokens.

```json
{
  "web": {
    "allowedOrigins": ["https://app.example.org", "https://node-a.example.org"],
    "cfAccess": {
      "teamDomain": "example.cloudflareaccess.com",
      "aud": "<application-audience>"
    }
  }
}
```

**For cross-origin requests, configure `cors_headers` on the Access application.**
Browsers send the `OPTIONS` preflight without the Access cookie. Without this
setting, Access can return **403** before `POST /api/rpc` reaches the daemon.

```json
{
  "cors_headers": {
    "allowed_origins": ["https://app.example.org"],
    "allow_credentials": true,
    "allowed_methods": ["GET", "HEAD", "POST", "DELETE", "OPTIONS"],
    "allowed_headers": ["content-type", "authorization", "range"]
  }
}
```

Sign in at `https://node-a.example.org/` and check that `/api/health` returns
JSON. In the separately hosted Web App, add `https://node-a.example.org`
under **Settings → Connection** (设置 → 连接 → 自定义节点).

## Multi-device Mesh

Generate a random secret of at least 32 characters, for example with
`openssl rand -hex 32`. Use the same `nodes.meshToken` on every device.
Keep the `web` configuration above on the gateway. Private nodes also need
`web.cfAccess` with the gateway application's audience and the Web App origin
in `web.allowedOrigins` to accept forwarded requests.

On the gateway, set `nodes.publicUrl` to its tunnel origin.

```json
{
  "envName": "node-a",
  "nodes": {
    "meshToken": "<replace-with-the-shared-random-secret>",
    "publicUrl": "https://node-a.example.org"
  }
}
```

Create a separate, path-specific Access **Bypass** policy for
`node-a.example.org/_mesh/connect` only. Nodes authenticate this WebSocket
with the Mesh credential. Keep browser and API routes behind Access.

On a private node, use `nodes.seeds` to open an outbound connection.

```json
{
  "envName": "node-b",
  "nodes": {
    "meshToken": "<replace-with-the-shared-random-secret>",
    "seeds": ["https://node-a.example.org"]
  }
}
```

Check **Settings → Connection** for each node's route and version. The Web
App selects `local → lan → direct → mesh` in order of availability. Use
`--env node-b` on `wrenyard ticket create` to select the execution device.

### Automatic updates for managed nodes

This option requires a versioned node archive and a service manager that
runs the managed launcher. The source installation above runs directly from
your checkout. For managed nodes, serve `latest.json` and the matching
`wrenyard-<version>.tar.gz` from the same trusted HTTPS directory. Increase
the version for each update. The archive contains the daemon and CLI. Serve
the Web App separately.

Extract the archive into `<install-root>/versions/<version>/`, using the
exact version from the manifest. Stop the existing daemon and add the
manifest URL to `config.json`.

```json
{ "update": { "manifestUrl": "https://releases.example.org/latest.json" } }
```

Run `node "<install-root>/versions/<version>/wrenyard/cli.mjs" daemon run`
once to create the launchers. For subsequent starts, have your service manager
run `wrenyard daemon run` using the launcher in `<install-root>`.

The daemon verifies each new archive, pauses work and switches versions.
The CLI restarts the daemon and rolls back if it exits with an error within
60 seconds. Tickets resume automatically. A single node can disconnect briefly.
For zero downtime at the gateway, connect private nodes to two gateways
and update one at a time. Verify the second route before switching.

## External connectors

In **Settings → Bots**, select a bot and limit `projects` to the intended
repositories. Turn off `agent` to disable background investigations and
`message` to keep replies in the current chat. See [Bot permissions](bots.md#permissions).

Choose **Add external connection** (添加外部连接). Enter a Telegram **Bot Token**
from BotFather or a WeCom smart bot's **Bot ID** and **Secret**. Add allowed
platform user IDs before enabling the connection. An empty member list lets
any sender wake the bot. Credentials stay on this device.

Save, wait for **Connected** (已连接) and send a direct message from an allowed
account. The reply goes to that chat. **Channels** shows a read-only copy.

## Verification and troubleshooting

```sh
wrenyard doctor
wrenyard daemon status --json
wrenyard router status
```

### Service and first ticket

- **Service unavailable.** Check `daemon.running`, `ipc.ok` and `web.url` in
  daemon status. Check the LaunchAgent logs on macOS, `journalctl --user -u
  wrenyard.service` on Linux or the logon task's last run result on Windows.
  If only the Web App is missing, run `pnpm build` in the installation clone
  and check that port 47821 is free for the daemon.
- **Missing Pi or Git.** Run `pi --version` and `git --version` as the service
  user. If you changed `PATH`, restart the service and check the daemon log for
  a [user environment](#environment-variables) warning.
- **Workspace or project unavailable.** Check the workspace permissions and
  `wrenyard project list`. Register an unlisted checkout with `wrenyard project add .`
  from its root. For a shared project, check this device's `hosts` entry.
- **Model check fails.** Run `pi --list-models` as the daemon user. For an
  empty list, run `pi auth login` or check [Pi's provider settings](../model-providers.md).
  Click **重新检测** under **设置 → 模型** and check each role's selection.
- **Task stays queued.** Look for **已暂停启动新任务** in **Work** (工作).
  When `admission.zone` is `brake`, read `admission.reason`. For `disk`, run
  `wrenyard storage preview` to review cleanup candidates. Free space on the
  **State disk** reported by `doctor` until at least **20 GB** is available.
  For `cpu`, `memory` or `swap`, reduce other workloads. New tasks resume
  automatically when pressure clears. Check `wrenyard doctor` again.

### Mesh and workspace sync

1. Run `wrenyard doctor` on each device. Check its local `/api/health` and
   compare `envName` and `version` with the nodes under **设置 → 连接**.
   For duplicate names, match the first eight characters of `nodeId`.
2. If a node is missing, verify the shared `nodes.meshToken`, the gateway's
   HTTPS `nodes.publicUrl` and the private node's `nodes.seeds`. Check that
   the tunnel supports WebSocket upgrades at `/_mesh/connect` and that only
   this path bypasses Access.
3. If a node is reachable but its tickets are out of date, check `workspaceSync`
   in daemon status. With sync enabled, `wrenyard workspace sync --json` starts
   a sync, including a push. Expect `synced` or `up_to_date`. On failure, read
   `reason` and check the workspace branch, `origin` and Git credentials.

### Cross-origin access

Test the cross-origin preflight without a login cookie.

```sh
curl -i -X OPTIONS https://node-a.example.org/api/rpc \
  -H 'Origin: https://app.example.org' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,authorization,range'
```

Expect a 2xx response with `Access-Control-Allow-Origin: https://app.example.org`,
`Access-Control-Allow-Credentials: true`, `POST` in the allowed methods and
all three requested headers. A login redirect or 403 points to the Access
application's CORS settings. If preflight passes but the API returns 401,
check the Access session, team domain and AUD on the gateway and target.
