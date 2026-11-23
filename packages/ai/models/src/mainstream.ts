/**
 * Canonical model ids currently open for product use.
 * Older and niche registered identities stay in the model registry; providers
 * may adopt this list, then overlay channel-specific offerings.
 */
export const MAINSTREAM_MODEL_IDS = [
  'deepseek-v4.1-flash',
  // Distinct native-only OpenCode free identity; not an alias of the paid row.
  'deepseek-v4.1-flash-free',
  'deepseek-v4-pro',
  'hunyuan-hy3',
  'hunyuan-hy4',
  'kimi-k3.1-pro',
  'kimi-k3',
  'kimi-k2.8',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'gpt-6-astra',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-sol',
  'gpt-6-luna',
  'glm-5.4',
  'glm-5.3',
  'glm-5.3-flash',
  'minimax-m3.1-flash',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-opus-5',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'grok-4.7',
  'muse-spark-1.3',
  'gemini-3.8-flash',
  'gemini-4-argon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'doubao-seed-2-0-lite',
  'qwen3.8-max',
  'mimo-v2.6-pro',
  'mimo-v2.6-flash',
  'mimo-v2.6-pro-ultraspeed',
  // OpenRouter free selection verified 2026-10-15.
  'nemotron-3-ultra',
  'nemotron-3.5-lightning',
  'nemotron-3-super-120b-a12b',
  'swe-2',
] as const;

export type MainstreamModelId = (typeof MAINSTREAM_MODEL_IDS)[number];

const MAINSTREAM_MODEL_ID_SET: ReadonlySet<string> = new Set(MAINSTREAM_MODEL_IDS);

export function isMainstreamModelId(id: string): boolean {
  return MAINSTREAM_MODEL_ID_SET.has(id);
}
