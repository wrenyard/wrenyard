# Getting started

Deliver a first change to a local Git branch. You'll need a repository with
at least one commit and a model endpoint that Pi can use.

[Start the daemon](../../README.md#quick-start), open
[127.0.0.1:47821](http://127.0.0.1:47821/) and keep a second terminal open
for the CLI. Run the commands on the machine that holds the checkout.

## 1. Choose a workspace

The workspace holds tickets, project registrations and shared instructions.
Keep it separate from the code you want Wrenyard to change.

In **Settings → Sessions → Workspace** (设置 → 会话 → 工作区), enter an existing
directory on the daemon host. Save while the daemon is idle.

For a new workspace, create the directory and set `workspace.root` in
`~/.config/wrenyard/config.json`. Use an absolute path. The example below
uses `/srv/workspace`.

Put shared instructions in `AGENTS.md` at the workspace root. To give agents
persistent notes, link to files in `memories/` from `MEMORY.md`.

## 2. Connect a model endpoint

Merge these fields into `config.json`, keeping your workspace path. Replace
the URL, bearer token and model ID with values from your endpoint.

```json
{
  "workspace": { "root": "/srv/workspace" },
  "endpoint": {
    "url": "https://models.example.org/v1",
    "token": "<endpoint-token>"
  },
  "models": { "default": { "model": "provider/model" } }
}
```

Restart `wrenyard daemon run` after editing the file. In **Settings → Models**
(设置 → 模型), confirm that the default model appears for each role. See
[Model endpoint](../model-providers.md) to choose different models by role.

## 3. Register a project

Create `projects/aurora/aurora.wyproj` under the workspace root. Replace
`node-a` with the output of `hostname`, `/srv/aurora` with the absolute path
to your Git checkout and `main` with an existing local branch.

```yaml
name: aurora
description: Billing service
git:
  default_branch: main
hosts:
  node-a: /srv/aurora
```

The `git` block enables worktrees even for a repository without a remote.
Put project-specific instructions in `projects/aurora/AGENTS.md`.

```sh
wrenyard project list
wrenyard project describe aurora
```

Check that the reported path points to the repository root. If the project
is missing, check the host mapping and make sure the filename matches `name`.

## 4. Deliver a ticket

Choose a small change you want to keep. A task enters the queue immediately.

```sh
wrenyard ticket create --project aurora --type task \
  --title "Document how to run the tests" \
  --description "Add the verified test command and its prerequisites to README.md."
wrenyard ticket board --project aurora
```

Open the returned ticket in **Work** (工作) to follow the worker, read the
diff and see check results. `wrenyard ticket show <KEY>` shows the target
branch. After acceptance, Wrenyard rebases the change and fast-forwards
local `main`. Publishing the branch is a separate Git operation.

To deliver elsewhere, add `--deliver-to <branch>` when creating the ticket.
The branch must exist on the execution device. Keep its checkout clean.
The target locks when work starts or a worktree is assigned.
