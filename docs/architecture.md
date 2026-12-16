# Architecture

A Wrenyard daemon runs on each execution device. It owns the ticket queue,
Git worktrees, agent processes and local state. The browser can disconnect
while work continues.

```text
Web App / PWA ---- HTTP + server-sent events ----+
                                                 +-- daemon -- Git, Pi
CLI -------------- local socket or named pipe ---+
```

## From a ticket to a commit

1. A task or bug enters the queue on its assigned device. The Router checks
   dependencies and available capacity, then assigns an isolated Git worktree.
2. A Pi worker makes the change and commits it. The ticket records the
   candidate commit, check results and any requested evidence.
3. The ticket bot reviews the result. It can request a read-only review,
   resume the worker or refer a decision to the project channel owner.
4. The Router serializes integration per project. It rebases the candidate,
   runs the configured checks and fast-forwards the target local branch.

A Story describes an outcome. **Sync** starts one Planner pass over the
requirements and existing work. Saving the plan ends the sync. The tasks it
creates follow the execution path above.

## Conversations

The daemon queues messages and routines per bot. Different bots can run
concurrently. A project scope limits access to tickets and project documents.
Independent `agent` and `message` switches control background investigations
and messages to other conversations. [External connectors](guides/self-hosting.md#external-connectors)
use the receiving bot's permissions.

## Data ownership

| Location | Contents |
| --- | --- |
| Workspace | Tickets, project registrations, documents, instructions, shared bot definitions and memories |
| Project checkout | Source code, Git history and local delivery branches |
| `~/.config/wrenyard/` | Daemon configuration, device bots and routines |
| `~/.local/state/wrenyard/` | Execution records, conversations, attachments, evidence and managed worktrees by default |

Git sync shares workspace files between devices. The Mesh routes browser
requests to the device that owns the data. A public daemon can act as a
gateway for private nodes. The optional directory service in `apps/tracker`
helps nodes discover addresses. See [Self-hosting](guides/self-hosting.md).

## Source map

| Path | Responsibility |
| --- | --- |
| `apps/daemon` | Ticket lifecycle, scheduling, bots, persistence and HTTP service |
| `apps/cli` | Local commands and foreground daemon launcher |
| [`apps/web`](../apps/web/README.md) | Work, Projects, Channels and the PWA |
| `packages/mesh` | Connections and request forwarding |
| [`packages/protocol`](../packages/protocol/README.md) | Shared client and daemon contracts |
| [`packages/session`](../packages/session/session/README.md) | Session timelines, recovery and [JSONL storage](../packages/session/session-jsonl/README.md) |
| `packages/agent/client-pi` | Pi discovery and launch |
