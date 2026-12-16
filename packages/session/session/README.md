# @wrenyard/session

`SessionManager` coordinates turns, recovery and access to a session's
append-only event timeline. Use `createSessionManager` with a driver for
execution and a persistence adapter for storage.

- `Timeline` assigns sequence numbers to committed events. Readers can page
  through them or project a view that hides superseded events.
- `repairInterruptedTail` closes unfinished work after an interruption.
  `buildForkSeed` prepares a new session from an existing timeline.
- `SessionDriverPort` and `SessionPersistencePort` separate the session
  lifecycle from execution and I/O. Use `MemorySessionPersistence` for
  in-memory sessions or [JSONL storage](../session-jsonl/README.md) on disk.

See [the package exports](src/index.ts) for the interfaces and helpers.
