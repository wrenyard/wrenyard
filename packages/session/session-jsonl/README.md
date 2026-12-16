# @wrenyard/session-jsonl

`createJsonlPersistence({ stateRoot, workspaceRoot })` provides durable
storage for [Wrenyard sessions](../session/README.md). Each workspace has a
directory under `<stateRoot>/session/<sha256(workspaceRoot)>/`.

| File | Contents |
| --- | --- |
| `sessions/<sessionId>.jsonl` | Append-only event log with one event per line |
| `index.json` | Derived session summaries reconciled at startup |

Each session has one writer. The adapter flushes appends to disk and discards
an incomplete final line before appending again. A malformed complete line
raises `SessionCorruptedError`.
