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

Install Git, Node.js ≥ 24.19, pnpm 11.19 and [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent).
On macOS or Linux, run the following in a terminal.

```sh
git clone https://github.com/wrenyard/wrenyard.git
cd wrenyard
pnpm install --frozen-lockfile
pnpm pack:rsi
export PATH="$PWD/release/rsi/wrenyard:$PATH"
wrenyard daemon run
```

On Windows, use Git for Windows and replace the last two lines with
`.\release\rsi\wrenyard\wrenyard.cmd daemon run` in PowerShell.

Open [127.0.0.1:47821](http://127.0.0.1:47821/). Follow
[Getting started](docs/guides/getting-started.md) to select a workspace,
connect a model endpoint and deliver your first ticket.

For a persistent service, remote access or a second device, see
[Self-hosting](docs/guides/self-hosting.md).

## CLI quick reference

In another terminal, add the launcher directory to `PATH`.
Replace `<KEY>` with a ticket key from the board.

```text
wrenyard doctor                # Check the installation and Pi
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
