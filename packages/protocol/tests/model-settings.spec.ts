import { describe, expect, expectTypeOf, it } from 'vitest'
import type { ReasoningEffort } from '@wrenyard/models'
import {
  ACP_MODEL_SLOTS,
  MODEL_CONFIG_SLOTS,
  MODEL_SLOT_CLIENT_CAPABILITY,
  PI_CLIENT_ID,
  formatCanonicalModelId,
  isAcpModel,
  isDefaultModelId,
  isPiModel,
  normalizeModelId,
  parseModelId,
  slotAllowsAcp,
  slotAllowsClient,
  slotAllowsModel,
  type AcpClientStatus,
  type AvailableModelOption,
  type ModelConfigSlot,
  type ModelSettingsMethods,
  type ModelSettingsSnapshot,
} from '../src/model-settings.ts'

// Single-model settings decision (2026-12-12).
it('exposes one model choice for each of the five slots on config.models.set', () => {
  type SetModels = ModelSettingsMethods['config.models.set']
  type Input = NonNullable<SetModels['params']['models'][ModelConfigSlot]>
  type Effective = NonNullable<SetModels['result']['effective'][ModelConfigSlot]>

  expect(MODEL_CONFIG_SLOTS).toEqual(['default', 'worker', 'reviewer', 'planner', 'bots'])
  expectTypeOf<keyof Input>().toEqualTypeOf<'model' | 'reasoningEffort' | 'vision' | 'fallbacks'>()
  expectTypeOf<keyof Effective>().toEqualTypeOf<'source' | 'primary'>()
  expectTypeOf<keyof Effective['primary']>().toEqualTypeOf<keyof Input>()
})

describe('unified canonical model identifier parsing and normalization', () => {
  it('parses canonical client:<provider/model>[:thinking-level] identifiers', () => {
    expect(parseModelId('pi:openai-codex/gpt-6.2-sol')).toEqual({
      client: 'pi',
      model: 'openai-codex/gpt-6.2-sol',
      provider: 'openai-codex',
      modelName: 'gpt-6.2-sol',
      baseId: 'pi:openai-codex/gpt-6.2-sol',
      id: 'pi:openai-codex/gpt-6.2-sol',
    })
    expect(parseModelId('pi:openai-codex/gpt-6.2-sol:high')).toEqual({
      client: 'pi',
      model: 'openai-codex/gpt-6.2-sol',
      provider: 'openai-codex',
      modelName: 'gpt-6.2-sol',
      thinkingLevel: 'high',
      baseId: 'pi:openai-codex/gpt-6.2-sol',
      id: 'pi:openai-codex/gpt-6.2-sol:high',
    })
    expect(parseModelId('pi:openai-codex/gpt-6.2-sol:off')).toEqual({
      client: 'pi',
      model: 'openai-codex/gpt-6.2-sol',
      provider: 'openai-codex',
      modelName: 'gpt-6.2-sol',
      thinkingLevel: 'none',
      baseId: 'pi:openai-codex/gpt-6.2-sol',
      id: 'pi:openai-codex/gpt-6.2-sol:none',
    })
    expect(parseModelId('agy:gemini-3-pro')).toEqual({
      client: 'agy',
      model: 'gemini-3-pro',
      modelName: 'gemini-3-pro',
      baseId: 'agy:gemini-3-pro',
      id: 'agy:gemini-3-pro',
    })
    expect(parseModelId('opencode:anthropic/claude-opus-5-5:xhigh')).toEqual({
      client: 'opencode',
      model: 'anthropic/claude-opus-5-5',
      provider: 'anthropic',
      modelName: 'claude-opus-5-5',
      thinkingLevel: 'xhigh',
      baseId: 'opencode:anthropic/claude-opus-5-5',
      id: 'opencode:anthropic/claude-opus-5-5:xhigh',
    })
    // Non-thinking colons inside model tags (e.g. Ollama tags) stay intact.
    expect(parseModelId('pi:ollama/llama3:8b')).toEqual({
      client: 'pi',
      model: 'ollama/llama3:8b',
      provider: 'ollama',
      modelName: 'llama3:8b',
      baseId: 'pi:ollama/llama3:8b',
      id: 'pi:ollama/llama3:8b',
    })
    expect(parseModelId('pi:ollama/llama3:8b:medium')).toEqual({
      client: 'pi',
      model: 'ollama/llama3:8b',
      provider: 'ollama',
      modelName: 'llama3:8b',
      thinkingLevel: 'medium',
      baseId: 'pi:ollama/llama3:8b',
      id: 'pi:ollama/llama3:8b:medium',
    })
    // Out-of-band `:default` sentinel is NOT a public thinking-level suffix.
    expect(parseModelId('pi:openai-codex/gpt-6.2-sol:default')).toEqual({
      client: 'pi',
      model: 'openai-codex/gpt-6.2-sol:default',
      provider: 'openai-codex',
      modelName: 'gpt-6.2-sol:default',
      baseId: 'pi:openai-codex/gpt-6.2-sol:default',
      id: 'pi:openai-codex/gpt-6.2-sol:default',
    })
    expect(parseModelId('agy:gemini-3-pro:default')).toEqual({
      client: 'agy',
      model: 'gemini-3-pro:default',
      modelName: 'gemini-3-pro:default',
      baseId: 'agy:gemini-3-pro:default',
      id: 'agy:gemini-3-pro:default',
    })
    expect(parseModelId('acp:agy/gemini-3-pro:default')).toEqual({
      client: 'agy',
      model: 'gemini-3-pro:default',
      modelName: 'gemini-3-pro:default',
      baseId: 'agy:gemini-3-pro:default',
      id: 'agy:gemini-3-pro:default',
    })
    expect(parseModelId('pi-default:default')).toBeUndefined()
    expect(() => formatCanonicalModelId('pi', 'openai-codex/gpt-6.2-sol', 'default')).toThrow()
  })

  it('normalizes historical unprefixed Pi IDs and legacy acp:<client>/<model> IDs without exposing acp:', () => {
    expect(normalizeModelId('openai-codex/gpt-6.2-sol')).toBe('pi:openai-codex/gpt-6.2-sol')
    expect(normalizeModelId('magpie/group/worker')).toBe('pi:magpie/group/worker')
    expect(normalizeModelId('openai-codex/gpt-6.2-sol:high')).toBe('pi:openai-codex/gpt-6.2-sol:high')
    expect(normalizeModelId('acp:agy/gemini-helium')).toBe('agy:gemini-helium')
    expect(normalizeModelId('acp:opencode/anthropic/claude-opus-5-5')).toBe('opencode:anthropic/claude-opus-5-5')
    expect(normalizeModelId('acp:codex/gpt-6.2-astra:high')).toBe('codex:gpt-6.2-astra:high')
    expect(formatCanonicalModelId('AGY', 'gemini-3-pro', 'high')).toBe('agy:gemini-3-pro:high')
    expect(formatCanonicalModelId('pi', 'openai-codex/gpt-6.2-sol')).toBe('pi:openai-codex/gpt-6.2-sol')
  })

  it('rejects blank and malformed model identifiers', () => {
    for (const invalid of ['', '   ', ':model', 'pi:', 'agy:', 'acp:', 'acp:agy', 'acp:/x', 'acp:agy/', 'acp:acp/x', 'pi::high', 'pi:a/b:', 'pi:/a', 'pi:a/', 'pi:a//b', 'pi:a b']) {
      expect(parseModelId(invalid), `expected ${JSON.stringify(invalid)} to be rejected`).toBeUndefined()
      expect(normalizeModelId(invalid)).toBeUndefined()
    }
  })

  it('identifies ambiguous default model ids while allowing explicit provider/default model names', () => {
    for (const ambiguous of ['default', 'pi-default', 'pi:default', 'agy:default', 'codex:default:high', 'acp:agy/default', 'acp:opencode/default']) {
      expect(isDefaultModelId(ambiguous), `expected ${ambiguous} to be ambiguous default`).toBe(true)
    }
    for (const explicit of ['pi:example/default', 'example/default', 'pi:openai-codex/gpt-6.2-sol', 'agy:gemini-3-pro', 'pi:openai-codex/gpt-6.2-sol:default']) {
      expect(isDefaultModelId(explicit), `expected ${explicit} to NOT be ambiguous default`).toBe(false)
    }
  })
})

describe('role capability matrix and catalog types', () => {
  it('enforces client capabilities per slot and classifies pi vs non-pi models accurately', () => {
    expect(PI_CLIENT_ID).toBe('pi')
    expect(ACP_MODEL_SLOTS).toEqual(['worker', 'reviewer'])
    expect(MODEL_SLOT_CLIENT_CAPABILITY).toEqual({
      default: 'pi-only',
      worker: 'all',
      reviewer: 'all',
      planner: 'pi-only',
      bots: 'pi-only',
    })

    expect(isPiModel('pi:openai-codex/gpt-6.2-sol')).toBe(true)
    expect(isPiModel('magpie/group/worker')).toBe(true)
    expect(isPiModel('agy:gemini-3-pro')).toBe(false)
    expect(isPiModel('acp:agy/gemini-3-pro')).toBe(false)

    expect(isAcpModel('agy:gemini-3-pro')).toBe(true)
    expect(isAcpModel('codex:gpt-6.2-astra:high')).toBe(true)
    expect(isAcpModel('acp:agy/gemini-3-pro')).toBe(true)
    expect(isAcpModel('pi:magpie/group/worker')).toBe(false)
    expect(isAcpModel('magpie/group/worker')).toBe(false)

    for (const slot of MODEL_CONFIG_SLOTS) {
      const allowsNonPi = slot === 'worker' || slot === 'reviewer'
      expect(slotAllowsAcp(slot)).toBe(allowsNonPi)
      expect(slotAllowsClient(slot, 'pi')).toBe(true)
      expect(slotAllowsClient(slot, 'agy')).toBe(allowsNonPi)
      expect(slotAllowsClient(slot, 'claude')).toBe(allowsNonPi)
      expect(slotAllowsClient(slot, 'custom')).toBe(allowsNonPi)
      expect(slotAllowsClient(slot, 'acp')).toBe(false)
      expect(slotAllowsModel(slot, 'pi:openai-codex/gpt-6.2-sol')).toBe(true)
      expect(slotAllowsModel(slot, 'openai-codex/gpt-6.2-sol')).toBe(true)
      expect(slotAllowsModel(slot, 'agy:gemini-3-pro')).toBe(allowsNonPi)
      expect(slotAllowsModel(slot, 'acp:agy/gemini-3-pro')).toBe(allowsNonPi)
    }

    expectTypeOf<NonNullable<ModelSettingsSnapshot['acpClients']>[number]>().toEqualTypeOf<AcpClientStatus>()
    expectTypeOf<AvailableModelOption['source']>().toEqualTypeOf<'pi' | 'acp' | undefined>()
    expectTypeOf<AvailableModelOption['reasoningEfforts']>().toEqualTypeOf<ReasoningEffort[] | undefined>()
    expectTypeOf<ModelSettingsSnapshot['refreshing']>().toEqualTypeOf<boolean | undefined>()
  })
})
