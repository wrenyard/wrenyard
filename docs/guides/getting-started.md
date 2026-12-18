# Getting started

[Install Wrenyard](../../README.md#install-from-source) on the machine that
holds your code. Pick a trusted Git checkout with at least one commit and a
clean local branch. A local repository works without a remote. For a disposable
example, use the `aurora` repository in the [quick start](../../README.md#quick-start).

Choose **Web** or **CLI** below. Both save your settings on the daemon host.
If you already ran the quick start, skip to [checking delivery](#check-delivery).

## Web setup in three steps

Run `wrenyard daemon install` once to start the user service. For a temporary
session, run `wrenyard daemon run` and leave that terminal open. Open
[127.0.0.1:47821](http://127.0.0.1:47821/) and find **开始使用 Wrenyard** in
**Work** (工作) or **Projects** (项目). Return to the checklist after each step.

1. **Choose a workspace** (选择或初始化工作区). Create an empty folder outside
   your code checkout or use an existing workspace. Enter its absolute path on
   the daemon host and click **保存并切换** while the daemon is idle. This folder
   holds tickets, instructions and project registrations across repositories.
   Agents make code changes in separate Git worktrees.
2. **Connect a model endpoint** (连接模型端点). In **Settings → Models**
   (设置 → 模型), select the execution node and a [provider](../model-providers.md).
   Check the Base URL and enter the Bearer Token. Click **测试连接** to fetch
   the catalog, then **保存** to save the endpoint. Under **默认**, select a
   chat model with tool support and click **保存模型配置**. Check **生效模型**.
3. **Add your first Git project** (添加第一个 Git 项目). Enter the absolute
   path to the repository root on that node. Review the project name, existing
   local branch and suggested CI commands. Wrenyard runs these commands before
   merging. Enter one per line or leave the field empty to skip project CI.
   Click **确认添加**. For later repositories, use **项目 → 添加项目**.

Run `wrenyard doctor` to check readiness. On the completed checklist, click
**创建你的第一张任务单**, select your project and keep **Task** (任务). Ask for
a small change you want to keep. For the empty `aurora` repository, enter
“Create README.md with just the heading # Aurora.” Click **提交** and
[check delivery](#check-delivery).

## CLI setup

In a terminal on the host, run `wrenyard init`. The wizard checks Node.js,
Git and Pi. Accept `~/wrenyard-workspace` or choose another directory outside
your repository. The wizard creates the workspace, prompts for a provider and
key, then lists models. Choose a tool-capable chat model by number or ID.

From the checkout you want agents to change, run the following commands.

```sh
wrenyard project add
wrenyard daemon install
wrenyard doctor
wrenyard project list
```

`wrenyard project add` defaults to the current checkout. You can also pass
a path. It detects the host, branch, CI commands and cache directories.
To override detection when registering a project with a `test` script, use
`wrenyard project add . --branch main --ci "pnpm test"` in place of the
first command. Repeat `--ci` for additional checks.

### Submit a task

This example assumes the empty `aurora` repository. For an existing project,
replace `aurora` and describe a change you want. A task queues immediately.

```sh
wrenyard ticket create --project aurora --type task --title "Create the project README" --description "Create README.md with just the heading # Aurora."
wrenyard ticket board --project aurora
```

## Check delivery

Open the ticket in **Work** (工作) to inspect the diff and checks. Use
`wrenyard ticket show <KEY>` with the returned key to see the delivery branch.
After acceptance, Wrenyard rebases the change and fast-forwards the local
branch. When the ticket reaches `done`, run `git show --stat main` in the
checkout, substituting the target branch for `main`.

To choose a different existing local branch, add `--deliver-to <branch>`
when creating the ticket. The target locks once work starts or a worktree
is assigned. If the ticket stays queued, check the [service and resource
limits](self-hosting.md#verification-and-troubleshooting).

## Advanced reference

The wizard writes `workspace.root`, `endpoint` and `models.default` to
`~/.config/wrenyard/config.json`. Keep this file private and outside Git.
Project registration writes `projects/<name>/<name>.wyproj` in the workspace
and creates `projects/<name>/AGENTS.md` for project instructions.

For manual changes, `hosts` maps each hostname to a checkout root and
`git.default_branch` names the local target. Keep the `git` block even without
a remote. See [project settings](self-hosting.md#project-settings) for cache
and CI options. Verify the result with `wrenyard project describe <name>`.
