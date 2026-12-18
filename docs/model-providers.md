# Model providers

Each execution node has its own endpoint and model choices. For first setup,
run **one** command from the table on that node. `wrenyard init` asks for the
workspace and API key, fetches `<base URL>/models` and lets you pick the default
model by number or ID. Choose a chat model that supports tool calls.

| Provider | CLI example | Base URL | Credential and model choice |
| --- | --- | --- | --- |
| OpenRouter | `wrenyard init --endpoint-url OpenRouter` | `https://openrouter.ai/api/v1` | Enter an OpenRouter key. Keep the full `provider/model` ID from the list. |
| OpenAI | `wrenyard init --endpoint-url OpenAI` | `https://api.openai.com/v1` | Enter an OpenAI API key. Choose a model available to your API project that supports Chat Completions. |
| Anthropic | `wrenyard init --endpoint-url Anthropic` | `https://api.anthropic.com/v1` | Enter an Anthropic key for discovery. See [Anthropic compatibility](#anthropic-compatibility) before running tasks. |
| Ollama | `wrenyard init --endpoint-url Ollama` | `http://localhost:11434/v1` | Start Ollama and pull a tool-capable model first. Pick its installed tag. Local Ollama needs no key. |
| Self-hosted gateway | `wrenyard init --endpoint-url https://models.example.org/v1` | Replace `https://models.example.org/v1` with your Chat API base. | Use the gateway's bearer token and a model ID it advertises. |

For a gateway, expose `GET /models` and OpenAI-compatible `POST /chat/completions`
under the same base URL. For example, `https://models.example.org/v1/models`
can return `{"data":[{"id":"team/code"}]}`. Enter the base ending in `/v1`
and select `team/code`. Wrenyard appends the request paths.

## Connect or change providers in the Web App

1. Open **Settings → Models** (设置 → 模型), choose the node under **节点环境**
   and find **模型端点**. Choose OpenRouter, OpenAI, Ollama or **自定义 OpenAI 兼容端点**
   for a gateway. The Ollama preset uses `http://127.0.0.1:11434/v1` on that node.
2. Check **Base URL** and paste the key alone into **Bearer Token**. Leave it
   blank for local Ollama. **测试连接** fetches the catalog and shows its size.
   Click **保存** to apply the endpoint and refresh the catalog without restarting.
3. Select **默认** and click **保存模型配置**. Check **生效模型** for each role,
   especially if you changed providers. Replace any unavailable overrides.

Once the service is running, use `wrenyard doctor` to check catalog access and
model IDs. A successful catalog request only confirms discovery. Try a
[small task](guides/getting-started.md#submit-a-task) to verify chat and tool calls.

## Anthropic compatibility

The CLI's Anthropic preset probes `/models` with `x-api-key` and
`anthropic-version`. The daemon uses bearer authentication for discovery and
OpenAI-compatible Chat Completions for standard endpoints. For a native
Messages API, use an OpenAI-compatible gateway that translates both requests,
or choose an Anthropic model from OpenRouter with an OpenRouter key. In the
Web App, use the corresponding gateway or OpenRouter preset and credentials.

## HTTPS and key safety

- Use HTTPS for every remote endpoint, including LAN hosts. HTTP is allowed
  only on loopback, such as `localhost`, `127.0.0.1` or `[::1]`. Connect the
  browser to the daemon over HTTPS or local loopback to manage credentials.
- Keep credentials, query strings and fragments out of the base URL. The Web
  App shows **已配置** for a saved token and never displays its value. Leave the
  field empty to reuse it at the same URL. Supply a new key when changing URLs.
- Keep `~/.config/wrenyard/config.json` private and outside Git.
  `WRENYARD_CONFIG_HOME` overrides its directory. For unattended initialization,
  inject `WRENYARD_ENDPOINT_TOKEN` from a secret store and pass `--yes`,
  `--endpoint-url` and `--model` to `wrenyard init`. The wizard saves the key
  in the node's configuration.

## Model roles

| Role | Used for | Inherits from |
| --- | --- | --- |
| `worker` | Coding tasks | `default` |
| `planner` | Story and Epic planning | `default` |
| `bots` | All bots, including ticket and channel bots | `default` |
| `reviewer` | Independent reviews | `bots`, then `default` |

Each role uses one model. Configure quotas and failover at the endpoint.
