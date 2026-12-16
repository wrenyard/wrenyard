# Bots and routines

Open **Channels** (频道) to talk to a bot. Use **Settings → Bots**
(设置 → 机器人) to choose its projects, enable background work or connect
an external account.

## Where to ask

| Conversation | Use it for |
| --- | --- |
| Project channel | Ask the owner bot about work across a root project and its subprojects. |
| Ticket thread | Discuss a specific change, inspect checks or request another pass. |
| Private chat | Ask a standalone bot a question or give it a recurring assignment. |

Each locally registered root project gets an owner bot. Write directly in
its channel, such as `#aurora`. In a group conversation, mention a bot with
`@` to wake it.

## Permissions

Select a standalone bot or project channel in **Settings → Bots**. Changes
apply on the next tool call. The two switches work independently.

| Setting | Effect |
| --- | --- |
| `projects` | `"*"` grants all projects. A list grants only the named projects and their descendants. `[]` grants none. |
| `agent` | Allow background investigations and verification. Off by default. |
| `message` | Allow messages to other channels or bots. On by default. The bot can still reply in the current conversation when off. |

Without an explicit scope, a standalone bot has access to all projects and
a project owner has access to its own project tree. Select `aurora/api`
instead of `aurora` to limit a bot to one subtree.

Background work runs while you chat. The bot posts the result in the
original conversation. Set the scope before adding a
[Telegram or WeCom connector](self-hosting.md#external-connectors).

## Create a standalone bot

Create `bots/triage/` in the workspace with the two files below. Use
`~/.config/wrenyard/bots/triage/` for a bot that runs on one device only.

`bot.json` limits this bot to Aurora and keeps its replies in the current
conversation.

```json
{
  "projects": ["aurora"],
  "tools": { "agent": false, "message": false }
}
```

`IDENTITY.md` gives the bot a display name and instructions.

```markdown
---
name: Aurora triage
---
Group blocked tickets by cause. Link each ticket and state what would unblock it.
```

The daemon picks up the files automatically. Send a message from the CLI
and read the reply in **Channels**.

```sh
wrenyard agent send triage "Which tickets are blocked?"
```

Add `AGENTS.md` in the bot directory for additional instructions. The bot's
`MEMORY.md` indexes its own notes in `memory/`. Workspace bots share these
files through [workspace sync](self-hosting.md#sync-the-workspace).

## Schedule a routine

Routines run on the device where you create them. To request a daily summary,
create `~/.config/wrenyard/bots/triage/routines/00000001.md`.

```markdown
---
name: Daily triage
intervalMinutes: 1440
state: active
---
Summarize blocked Aurora tickets and identify the next decision for each.
```

Use eight lowercase hexadecimal digits for the filename stem. The interval
can range from one minute to seven days. Set `state: paused` to stop the
schedule without deleting it.

## Plan and review work

Select **Sync** on a Story in the intent tree or run `wrenyard ticket sync <KEY>`.
The Planner checks existing work, records gaps and creates tasks.
Sync ends when the Planner saves its plan. Each task then runs independently.
Run Sync again to reassess the Story after the requirements change.

The ticket bot checks the diff, test results and any requested evidence. It
can request an independent review, send work back to the worker or ask the
project owner to bring a decision to you. The ticket thread keeps the result.
