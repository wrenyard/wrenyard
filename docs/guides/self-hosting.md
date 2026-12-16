# Self-hosting Wrenyard

Run `wrenyard daemon run` on the machine that holds your repositories.
The daemon serves the Web App and runs tickets. Add Git sync to share the
workspace and a gateway to reach machines behind a firewall.

```text
Browser / PWA <--> Local daemon / Gateway <--> Shared Git workspace
                            |
                            +---- Multi-device Mesh ---- Private daemon
```

## Prerequisites

- Node.js ≥ 24.19, pnpm 11.19 and Git. On Windows, install Git for Windows
  for Bash and POSIX-style checks.
- [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) on
  `PATH` and a [model endpoint](../model-providers.md) for agent runs.
- Optional `ffmpeg` and `ffprobe` for image and video review.

## Single-node setup

From a clone of [Wrenyard](https://github.com/wrenyard/wrenyard), build
on the target platform. Keep `release/rsi/wrenyard/` and `release/rsi/web/`
together when moving the installation.

```sh
pnpm install --frozen-lockfile
pnpm pack:rsi
export PATH="$PWD/release/rsi/wrenyard:$PATH"
```

On Windows, add `release\rsi\wrenyard` to `Path` and use `wrenyard.cmd`.
The launcher uses the host's Node.js and Pi installations.

Create a workspace directory separate from your project checkouts. Save
`config.json` in `~/.config/wrenyard/` or `%USERPROFILE%\.config\wrenyard\`
on Windows. Replace the example path, model ID and credentials.

```json
{
  "workspace": { "root": "/srv/workspace" },
  "endpoint": { "url": "https://models.example.org/v1", "token": "<endpoint-token>" },
  "models": { "default": { "model": "provider/model" } }
}
```

Keep this file outside Git. Merge the sections below into the same file
and restart the daemon after editing it.

```sh
wrenyard daemon run
```

Open [127.0.0.1:47821](http://127.0.0.1:47821/). To keep the daemon running,
stop the foreground instance and have your service manager run the same
command as the checkout owner. Use the absolute launcher path and include
Node.js, Pi and Git in the service's `PATH`.

| Platform | Service settings |
| --- | --- |
| macOS | Create a `launchd` LaunchAgent with `ProgramArguments` set to the launcher, `daemon`, `run` and `KeepAlive` enabled. |
| Linux | Use a `systemd` user service with `ExecStart=/opt/wrenyard/wrenyard daemon run` and `Restart=on-failure`. |
| Windows | In Task Scheduler, run `wrenyard.cmd` with arguments `daemon run` at logon. Disable the task time limit. |

### Register a repository

Save `projects/aurora/aurora.wyproj` in the workspace. Use the machine's
`hostname` as the key in `hosts` and the Git checkout root as its value.
Add one mapping per execution device.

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
automation:
  ci:
    - name: Unit tests
      command: pnpm test
```

`worktree.pool` sets the number of reusable worktrees (1–16).
`worktree.prewarm` lists Git-ignored cache directories relative to the checkout.
Prewarming requires a shared copy-on-write volume. Set `router.worktreeRoot`
to an absolute path on the checkout volume if needed.

Replace `pnpm test` with the project's CI command. Wrenyard runs these checks
before integrating into local `main`. See [Getting started](getting-started.md)
to run a ticket.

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

## Allow a hosted Web App to connect to this machine

By default, only the local Web App can call the loopback API from a browser.
To allow a trusted HTTPS site, add its exact origin to `web.allowedOrigins`
and set `web.loopbackToken` in `config.json` to a separate random secret
of at least 32 visible ASCII characters. Generate one with `openssl rand -hex 32`.
Restart the daemon and add `http://127.0.0.1:47821` with that token under
**Settings → Connection** in the hosted app. The browser stores the token
for that site and sends it as a Bearer credential. Only grant this access
to a site you trust to control the daemon. Remove `web.loopbackToken` and
restart the daemon to disable cross-origin loopback access.

## Remote access with Cloudflare Tunnel and Access

For a single origin, serve the Web App and API together at `node-a.example.org`.
For separate origins, publish `release/rsi/web/` at `https://app.example.org`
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

`pnpm pack:rsi` writes `latest.json` and `wrenyard-<version>.tar.gz` to
`release/rsi-dist/`. Serve both from the same trusted HTTPS directory.
For each update, set `WRENYARD_SUITE_VERSION` to a higher patch version
before building. The archive contains the daemon and CLI. Serve the Web App
separately.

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
wrenyard workspace sync --json
```

- If Pi is missing, check the service account's `PATH`.
- Check `selfUpdate` in daemon status for the running version and update phase.
- With sync enabled, expect `synced` or `up_to_date`. On failure, read `reason`
  and check the workspace branch, `origin` and Git credentials.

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
