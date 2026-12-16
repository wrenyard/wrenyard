# @wrenyard/protocol

This package defines shared TypeScript contracts for the daemon and its
clients. [The root module](src/index.ts) combines feature method maps and
exports the corresponding request and response types. Transport adapters
validate incoming data at runtime.

## Changing a contract

1. Edit the feature's types and method map in `src/`. Shared definitions
   live in [`src/common/`](src/common/).
2. For a new feature, extend `ProtocolMethods` in `src/index.ts` and add any
   public subpath to [`package.json`](package.json).
3. Update the [daemon schemas](../../apps/daemon/lib/protocol/), handlers
   and clients together. Run `pnpm lint` to check their types.

See [Architecture](../../docs/architecture.md) for the application boundaries.
