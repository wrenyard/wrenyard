# Model providers

Wrenyard uses Pi on each execution node. Sign in on the node that runs your
agents, using the same account and environment as the daemon.

```sh
pi auth login
pi --list-models
wrenyard init
```

For OAuth, you can select a provider directly with `pi auth login openai-codex`
or `pi auth login google-ai-ultra`. For API keys, local models or custom
providers such as Magpie, configure Pi using its provider settings and
`~/.pi/agent/models.json`. Pi keeps credentials in its own profile. If you
set `PI_CODING_AGENT_DIR`, make that directory available to the daemon too.

## Select a model

Choose a tool-capable model by number or ID during `wrenyard init`, or press
Enter to follow Pi's default. This clears any previous Wrenyard default and
leaves other role selections in place. For unattended setup, `wrenyard init --yes`
follows Pi on first use and keeps an existing selection on later runs. To pin
a model, combine the `provider` and `model` columns from `pi --list-models`.
For example, if Pi lists `openai-codex` and `gpt-6.2-sol` on the same row, run

```sh
wrenyard init --yes --model openai-codex/gpt-6.2-sol
```

Use `provider/model` when several providers offer the same model. A Magpie
route named `group/worker` has the full ID `magpie/group/worker`. An existing
`group/worker` selection works when that name is unique.

In **Settings → Models** (设置 → 模型), choose the execution node. Click
**重新检测** after logging in or changing Pi's settings.
Choose models for the roles you want to override and click **保存模型配置**.
A saved model that Pi cannot currently find remains visible as **当前配置**.

| Role | Used for | Inherits from |
| --- | --- | --- |
| `default` | Automatic selection | Pi default |
| `worker` | Coding tasks | `default` |
| `planner` | Story and Epic planning | `default` |
| `bots` | Ticket and channel bots | `default` |
| `reviewer` | Independent reviews | `bots`, then `default` |

Run `wrenyard doctor` to check discovery and saved model IDs, then try a
[small task](guides/getting-started.md#submit-a-task) to verify tool calls.

## Troubleshoot model discovery

If `pi --list-models` fails or returns no models, `wrenyard init` stops before
creating the workspace or changing `config.json`. Sign in with `pi auth login`
or check the provider definitions in `~/.pi/agent/models.json`, then retry
`pi --list-models` and `wrenyard init`.

If `wrenyard doctor` reports unavailable model selections, check the named
roles in **Settings → Models**. Restore the missing provider in Pi or select
a full `provider/model` ID for each affected role. Run `wrenyard doctor` again
to verify the changes.

## Upgrading an existing node

Wrenyard ignores the old `endpoint` field in `config.json` and logs a
warning. Configure the provider in Pi and verify `pi --list-models` on that
node. Wrenyard leaves the old field in the file when you save role settings.
Remove it manually to clear any saved token and stop the warning.
