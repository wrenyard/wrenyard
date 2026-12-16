# Development

Use Node.js ≥ 24.19, pnpm 11.19 and Git. Install Pi on `PATH` to run agents.
From the repository root, start an isolated daemon and Web build watcher.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the URL printed by the daemon. Each checkout has its own IPC endpoint
and keeps development config, state and workspace files in `.wrenyard/`.
Set `WRENYARD_WEB_PORT=0` to pick an available port.

## Edit and test

Reload the browser after a Web rebuild. Daemon and shared package changes
trigger a type check and restart when the daemon is idle. For a one-time Web
build, run `pnpm build`. Output goes to `apps/web/out/web/`.

```sh
pnpm test apps/web/    # Focus on one app or pass a test file
pnpm test              # Unit and contract tests
pnpm test:e2e          # Process tests
pnpm lint              # oxlint and TypeScript
pnpm check             # Privacy, metadata, licensing, architecture and versions
```

`pnpm run ci --dry-run` lists affected packages and planned checks.
`pnpm run ci` runs lint, check and the unit and contract tests of the affected
packages. Add `--e2e` to run their process tests as well. Use the full command
name because `pnpm ci` invokes pnpm's built-in installer.

## Test tiers

| Files | Command | Scope |
|---|---|---|
| `*.spec.ts`, `*.spec.tsx` | `pnpm test` | In-process unit and contract tests. No child processes (`git`, `node`, Pi, `ffmpeg`, shells), no polling of real servers. Fake clocks for timeouts and retries. |
| `*.e2e.ts`, `*.e2e.tsx` | `pnpm test:e2e` | Tests that start real processes: Git repositories and worktrees, the `wrenyard` command, daemons, scripted Pi executables, media tools and real network loops. |

`pnpm run ci` skips the process tests. The nightly release
(`tools/publish-main.mjs`) runs both tiers in full before it publishes. When a
file mixes both kinds, keep the in-process cases in `name.spec.ts` and move the
process cases to `name.e2e.ts`.

For deployment, see [Self-hosting](guides/self-hosting.md). For standalone
executables, see [Signing](release/signing.md).
