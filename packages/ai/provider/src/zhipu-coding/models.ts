import { defineProvider, model, openAI, anthropic, REASONING_LOW_HIGH_MAX } from '../base/model-defaults.ts';

export const definition = defineProvider({
  modelProtocols: ['openai_chat', 'anthropic_messages'],
  id: 'zhipu-coding', displayName: 'Zhipu Coding', credentialResolver: 'managed', defaultModel: 'glm-5.4', quotaProvider: 'zhipu-coding',
  models: [
    model('glm-5.4', 1_000_000, 131_072, undefined, REASONING_LOW_HIGH_MAX),
    model('glm-5.3', 1_048_576, 32_768, undefined, REASONING_LOW_HIGH_MAX),
    model('glm-5.3-flash', 1_048_576, 32_768, undefined, REASONING_LOW_HIGH_MAX),
  ],
  protocols: [openAI('https://open.bigmodel.cn/api/coding/paas/v4/chat/completions'), anthropic('https://open.bigmodel.cn/api/anthropic/v1/messages')],
  // GLM often answers in plain text when a tool call is forced, so selection
  // must never route a forced tool choice here.
  supportsForcedToolChoice: false,
  convertReasoningEffort: (_modelId, effort, protocol) => {
    if (protocol === 'openai_responses') return { reasoning: { effort } };
    if (protocol === 'anthropic_messages') return { thinking: { type: 'enabled' }, output_config: { effort } };
    return { reasoning_effort: effort };
  },
  description: '智谱 GLM 5.4 / 5.3 系列编程模型与订阅额度。',
  setupHint: '输入 GLM Coding API Key；Key 仅写入本机 Wrenyard runtime。',
});
