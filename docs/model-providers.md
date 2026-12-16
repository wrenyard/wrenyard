# Model endpoint

Wrenyard reads the model catalog from `<base URL>/models`. Set the Chat API
base URL, bearer token and one model ID from that catalog in
`~/.config/wrenyard/config.json`. `WRENYARD_CONFIG_HOME` overrides the directory.

```json
{
  "endpoint": {
    "url": "https://models.example.org/v1",
    "token": "<endpoint-token>"
  },
  "models": {
    "default": { "model": "provider/model" },
    "worker": { "model": "provider/code-model", "reasoningEffort": "high" }
  }
}
```

Restart the daemon after editing the file. Open **Settings → Models**
(设置 → 模型) to check or override the effective model for each role.

| Role | Used for | Inherits from |
| --- | --- | --- |
| `worker` | Coding tasks | `default` |
| `planner` | Story and Epic planning | `default` |
| `bots` | All bots, including ticket and channel bots | `default` |
| `reviewer` | Independent reviews | `bots`, then `default` |

Each role uses one model. Configure provider credentials, quotas and failover
at the endpoint.
