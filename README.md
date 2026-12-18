<div align="center">

<img src="apps/web/web-public/icon-192.png" width="96" alt="" />

# Wrenyard

**A local-first workbench for running AI coding agents from tickets.**

[Start the daemon](#quick-start) on your machine and give it a ticket with acceptance checks.
Close the browser while the agent works, then review the diff and test results from your phone.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A524.19-green.svg)](package.json)

[中文](README.zh-CN.md) · [Documentation](docs/README.md) · [Self-hosting](docs/guides/self-hosting.md)

</div>

## What it does

- **Run tickets in isolated Git worktrees.** Set `worktree.pool` to reuse
  checkouts and list caches in `worktree.prewarm` to clone them on
  copy-on-write filesystems. Accepted changes land on a local branch.
- **Follow work in the Web App or installed PWA.** Track tickets in **Work**,
  browse repositories in **Projects** and talk to bots in **Channels**.
  All three views adapt to desktop and mobile screens.
- **Connect your devices.** The self-hosted Mesh prefers a local connection,
  then LAN, direct HTTPS and finally a gateway. One daemon manages Git sync
  for each workspace checkout. Run `wrenyard workspace sync` to sync now.
- **Limit each bot to the projects it needs.** Enable background work
  (`agent`) and cross-channel messaging (`message`) independently. Telegram
  and WeCom connectors use the same bot permissions.

## Quick start

### Install from source

Use Node.js ≥ 24.19 with npm, pnpm 11.19 and Git with a commit identity.
On Windows, use Git for Windows and PowerShell. Keep at least **20 GB free**
on the disk that holds Wrenyard's state.

```sh
npm install -g @earendil-works/pi-coding-agent
git clone https://github.com/wrenyard/wrenyard.git
cd wrenyard
pnpm install --frozen-lockfile
pnpm build
npm link
```

`pnpm build` builds the Web App. `npm link` puts `wrenyard` alongside other
global npm commands. Keep the clone and its dependencies in place.

### Five minutes to your first ticket

1. **Set up the workspace and model.** Run `wrenyard init`. Accept
   `~/wrenyard-workspace` for tickets and instructions. Keep it separate from
   your code. Choose a [provider](docs/model-providers.md),
   enter your key when prompted and pick a chat model that supports tool calls.
   For local Ollama, start the server and pull a model first.
2. **Register a project and start the service.** Try a local repository
   with no remote. From the Wrenyard clone, make sure `../aurora` is unused.

   ```sh
   git init -b main ../aurora
   git -C ../aurora commit --allow-empty -m "Initial commit"
   wrenyard project add ../aurora
   wrenyard daemon install
   wrenyard doctor
   ```

3. **Submit a task.** Once `doctor` confirms the daemon, project and model
   are ready, run the following commands.

   ```sh
   wrenyard ticket create --project aurora --type task --title "Create the project README" --description "Create README.md with just the heading # Aurora."
   wrenyard ticket board --project aurora
   ```

Open [Work](http://127.0.0.1:47821/) (工作) to follow the ticket. When it
reaches `done`, run `git -C ../aurora show main:README.md` to see `# Aurora`.
The service runs in the background. Completion time depends on the model.

Prefer the [three-step Web setup](docs/guides/getting-started.md)? Start there
after installation. For service management, queued tasks and remote access,
see [Self-hosting](docs/guides/self-hosting.md).

## CLI quick reference

Replace `<KEY>` with a ticket key from the board.

```text
wrenyard doctor                # Check service, disk, projects, Pi and models
wrenyard daemon status         # Inspect the running daemon
wrenyard project list          # List projects on this device
wrenyard ticket board          # Show the ticket board
wrenyard ticket show <KEY>     # Inspect a ticket and its delivery target
wrenyard router status         # Check scheduling and active work
wrenyard workspace sync        # Sync workspace files with Git
```

## Documentation

- [Bots and routines](docs/guides/bots.md) · [Model endpoint](docs/model-providers.md)
- [Architecture](docs/architecture.md) · [Development](docs/development.md)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
