# Wrenyard Web App

Run `pnpm dev` at the repository root and open the URL printed by the daemon.
The same build serves **Work**, **Projects** and **Channels** on desktop and
mobile. Use the browser's install option to add the PWA.

| Command | Result |
| --- | --- |
| `pnpm --filter @wrenyard/web dev` | Rebuild Web assets on change. |
| `pnpm test apps/web/` | Run Web unit and contract tests. |
| `pnpm build` | Write static assets to `apps/web/out/web/`. |

See [Development](../../docs/development.md) for the isolated runtime and
[Self-hosting](../../docs/guides/self-hosting.md) for HTTPS and remote devices.
