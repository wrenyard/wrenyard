import { describe, expect, it } from 'vitest'
import {
  BUILTIN_ACP_CLIENT_LABELS,
  formatBareModelName,
  formatModelDisplayName,
  formatModelDisplayParts,
  formatProviderLabel,
  type ModelDisplayCatalog,
} from '../src/model-display.ts'

describe('formatBareModelName', () => {
  it('simplifies GPT, Gemini, and Claude codenames while keeping other models and groups concise', () => {
    // GPT named codename series
    expect(formatBareModelName('gpt-6.3-astra')).toBe('Astra 6.3')
    expect(formatBareModelName('GPT 6.3 Astra')).toBe('Astra 6.3')
    expect(formatBareModelName('gpt-6.2-astra')).toBe('Astra 6.2')
    expect(formatBareModelName('gpt-6.2-sol')).toBe('Sol 6.2')
    expect(formatBareModelName('GPT 6.2 Sol')).toBe('Sol 6.2')
    expect(formatBareModelName('gpt-6.1-terra')).toBe('Terra 6.1')
    expect(formatBareModelName('gpt-6-luna')).toBe('Luna 6')
    expect(formatBareModelName('astra-6.3')).toBe('Astra 6.3')
    expect(formatBareModelName('astra-6-3')).toBe('Astra 6.3')
    // Non-codename GPT models stay intact
    expect(formatBareModelName('gpt-5.4')).toBe('GPT 5.4')
    expect(formatBareModelName('gpt-5-mini')).toBe('GPT 5 Mini')
    expect(formatBareModelName('gpt-oss-120b')).toBe('GPT OSS 120B')

    // Gemini named codename series
    expect(formatBareModelName('gemini-4-neon')).toBe('Neon')
    expect(formatBareModelName('Gemini 4 Neon')).toBe('Neon')
    expect(formatBareModelName('gemini-4-neon@1m')).toBe('Neon')
    expect(formatBareModelName('gemini-helium')).toBe('Helium')
    expect(formatBareModelName('Gemini Helium')).toBe('Helium')
    expect(formatBareModelName('gemini-helium@300k')).toBe('Helium')
    expect(formatBareModelName('gemini-4-carbon')).toBe('Carbon')
    expect(formatBareModelName('gemini-4-carbon@300k')).toBe('Carbon')
    expect(formatBareModelName('gemini-4-hydrogen')).toBe('Hydrogen')
    expect(formatBareModelName('gemini-4-argon')).toBe('Argon')
    // Non-codename Gemini models stay intact
    expect(formatBareModelName('gemini-3-pro')).toBe('Gemini 3 Pro')
    expect(formatBareModelName('gemini-3.5-flash')).toBe('Gemini 3.5 Flash')
    expect(formatBareModelName('gemini-pro-orchestrator')).toBe('Gemini Pro Orchestrator')
    expect(formatBareModelName('gemini-pro-orchestrator-neon')).toBe('Gemini Pro Orchestrator Neon')

    // Claude series
    expect(formatBareModelName('claude-opus-5-6')).toBe('Opus 5.6')
    expect(formatBareModelName('Claude Opus 5.6')).toBe('Opus 5.6')
    expect(formatBareModelName('claude-opus-5-5')).toBe('Opus 5.5')
    expect(formatBareModelName('claude-sonnet-5-6')).toBe('Sonnet 5.6')
    expect(formatBareModelName('claude-sonnet-4-6')).toBe('Sonnet 4.6')
    expect(formatBareModelName('claude-haiku-4-5')).toBe('Haiku 4.5')
    expect(formatBareModelName('claude-fable-5-2')).toBe('Fable 5.2')
    expect(formatBareModelName('claude-3-7-sonnet')).toBe('Sonnet 3.7')

    // Other models & groups
    expect(formatBareModelName('grok-4.7@500k')).toBe('Grok 4.7')
    expect(formatBareModelName('deepseek-r1')).toBe('DeepSeek R1')
    expect(formatBareModelName('deepseek-v41-flash-1017')).toBe('DeepSeek V41 Flash 1017')
    expect(formatBareModelName('o3-mini')).toBe('o3 Mini')
    expect(formatBareModelName('group/worker')).toBe('Worker')
    expect(formatBareModelName('group/bots')).toBe('Bots')
    expect(formatBareModelName('group/planner')).toBe('Planner')
    expect(formatBareModelName('group/reviewer')).toBe('Reviewer')
    expect(formatBareModelName('default')).toBe('默认')
    expect(formatBareModelName('')).toBe('')
  })
})

describe('formatProviderLabel', () => {
  it('humanizes provider names and suppresses Magpie segments', () => {
    expect(formatProviderLabel('anthropic/claude-sonnet-4-6')).toBe('Anthropic')
    expect(formatProviderLabel('openrouter/claude-sonnet-4-6')).toBe('OpenRouter')
    expect(formatProviderLabel('openai-codex/gpt-6.2-sol')).toBe('OpenAI Codex')
    expect(formatProviderLabel('magpie/cursor/gemini-4-hydrogen@1m')).toBe('Cursor')
    expect(formatProviderLabel('magpie/google/models/gemini-4-hydrogen')).toBe('Google')
    expect(formatProviderLabel('magpie/group/astra-6.3')).toBe('Group')
    expect(formatProviderLabel('magpie/astra-6.3')).toBeUndefined()
    expect(formatProviderLabel('gemini-3-pro')).toBeUndefined()
  })
})

describe('formatModelDisplayName', () => {
  it('only declares built-in labels for native ACP clients (agy and opencode)', () => {
    expect(BUILTIN_ACP_CLIENT_LABELS).toEqual({
      agy: 'Antigravity',
      opencode: 'OpenCode',
    })
  })

  it('formats canonical and legacy client models as "客户端 · 简化代号" without exposing acp: or Magpie', () => {
    expect(formatModelDisplayName('agy:gemini-helium')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('agy:gemini-helium:high')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('agy:gemini-4-neon')).toBe('Antigravity · Neon')
    expect(formatModelDisplayName('opencode:anthropic/claude-sonnet-5-6')).toBe('OpenCode · Sonnet 5.6')
    expect(formatModelDisplayName('my-agent:claude-opus-5-6')).toBe('My Agent · Opus 5.6')
    // Legacy acp:<client>/<model> compatibility
    expect(formatModelDisplayName('acp:agy/gemini-helium')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('acp:opencode/anthropic/claude-sonnet-5-5')).toBe('OpenCode · Sonnet 5.5')
    expect(formatModelDisplayName('acp:my-agent/gpt-6.2-astra')).toBe('My Agent · Astra 6.2')
    expect(formatModelDisplayName('acp:agy/gemini-helium')).not.toContain('acp:')
  })

  it('formats canonical and legacy Pi models as "Pi · 简化代号" without exposing Magpie or provider prefixes when unambiguous', () => {
    expect(formatModelDisplayName('pi:magpie/codex/gpt-6.3-astra')).toBe('Pi · Astra 6.3')
    expect(formatModelDisplayName('pi:magpie/codex/gpt-6.2-sol')).toBe('Pi · Sol 6.2')
    expect(formatModelDisplayName('pi:magpie/codex/gpt-6.1-terra')).toBe('Pi · Terra 6.1')
    expect(formatModelDisplayName('pi:magpie/codex/gpt-6-luna')).toBe('Pi · Luna 6')
    expect(formatModelDisplayName('pi:magpie/claude/claude-opus-5-6')).toBe('Pi · Opus 5.6')
    expect(formatModelDisplayName('pi:magpie/astra-6.3')).toBe('Pi · Astra 6.3')
    expect(formatModelDisplayName('pi:magpie/group/astra-6.3')).toBe('Pi · Astra 6.3')
    expect(formatModelDisplayName('pi:openai-codex/gpt-6.2-sol')).toBe('Pi · Sol 6.2')
    expect(formatModelDisplayName('pi:openai-codex/gpt-6.2-sol:high')).toBe('Pi · Sol 6.2')
    expect(formatModelDisplayName('pi:google-ai-ultra/gemini-4-neon')).toBe('Pi · Neon')
    // Legacy unprefixed Pi ids
    expect(formatModelDisplayName('magpie/astra-6.3')).toBe('Pi · Astra 6.3')
    expect(formatModelDisplayName('magpie/group/astra-6.3')).toBe('Pi · Astra 6.3')
    expect(formatModelDisplayName('magpie/group/worker')).toBe('Pi · Worker')
    expect(formatModelDisplayName('openai-codex/gpt-6.2-sol')).toBe('Pi · Sol 6.2')
    expect(formatModelDisplayName('google-ai-ultra/gemini-4-neon')).toBe('Pi · Neon')
    expect(formatModelDisplayName('pi-default')).toBe('Pi · 默认')
    expect(formatModelDisplayName('pi:magpie/group/astra-6.3').toLowerCase()).not.toContain('magpie')
  })

  it('disambiguates same-client collisions by simplified codename with (Provider) or compact context suffix and never exposes Magpie', () => {
    const catalog: ModelDisplayCatalog = {
      acpClients: [
        { id: 'agy', displayName: 'Antigravity', available: true, modelsCount: 2 },
        { id: 'custom', displayName: 'Custom Agent', available: true, modelsCount: 1 },
        { id: 'opencode', displayName: 'OpenCode', available: true, modelsCount: 2 },
      ],
      availableModels: [
        // Two Pi models with the same simplified codename from different providers -> disambiguate both.
        { id: 'pi:anthropic/claude-sonnet-4-6', displayName: 'anthropic/claude-sonnet-4-6', client: 'pi', source: 'pi' },
        { id: 'pi:openrouter/claude-sonnet-4-6', displayName: 'openrouter/claude-sonnet-4-6', client: 'pi', source: 'pi' },
        // Same simplified codename `Hydrogen` across Cursor (@1m) and Google -> disambiguate by Provider (no redundant 1m).
        { id: 'pi:magpie/cursor/gemini-4-hydrogen@1m', displayName: 'magpie/cursor/gemini-4-hydrogen@1m', client: 'pi', source: 'pi' },
        { id: 'pi:magpie/google/models/gemini-4-hydrogen', displayName: 'magpie/google/models/gemini-4-hydrogen', client: 'pi', source: 'pi' },
        // Same client & same provider distinguished only by context window -> retain compact context suffix.
        { id: 'pi:magpie/cursor/gemini-4-carbon@300k', displayName: 'magpie/cursor/gemini-4-carbon@300k', client: 'pi', source: 'pi' },
        { id: 'pi:magpie/cursor/gemini-4-carbon@1m', displayName: 'magpie/cursor/gemini-4-carbon@1m', client: 'pi', source: 'pi' },
        // Unique models carrying context suffixes -> strip redundant @ctx.
        { id: 'pi:magpie/cursor/gemini-4-neon@1m', displayName: 'magpie/cursor/gemini-4-neon@1m', client: 'pi', source: 'pi' },
        { id: 'pi:magpie/cursor/gemini-helium@300k', displayName: 'magpie/cursor/gemini-helium@300k', client: 'pi', source: 'pi' },
        { id: 'pi:magpie/cursor/grok-4.7@500k', displayName: 'magpie/cursor/grok-4.7@500k', client: 'pi', source: 'pi' },
        // Unique Pi model -> NO parentheses.
        { id: 'pi:openai-codex/gpt-6.2-sol', displayName: 'openai-codex/gpt-6.2-sol', client: 'pi', source: 'pi' },
        // Same simplified codename on a different client (custom ACP client / Antigravity) -> NO parentheses.
        { id: 'custom:claude-sonnet-4-6', displayName: 'claude-sonnet-4-6', client: 'custom', source: 'acp' },
        { id: 'agy:gemini-4-neon', displayName: 'Gemini 4 Neon', client: 'agy', source: 'acp' },
        { id: 'agy:gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', client: 'agy', source: 'acp' },
        // Duplicate model names inside OpenCode -> disambiguate with provider.
        { id: 'opencode:anthropic/claude-sonnet-4-6', displayName: 'anthropic/claude-sonnet-4-6', client: 'opencode', source: 'acp' },
        { id: 'opencode:openrouter/claude-sonnet-4-6', displayName: 'openrouter/claude-sonnet-4-6', client: 'opencode', source: 'acp' },
        // Collision involving Magpie and simplified GPT codename -> never expose "Magpie" in parentheses.
        { id: 'pi:magpie/codex/gpt-6.3-astra', displayName: 'magpie/codex/gpt-6.3-astra', client: 'pi', source: 'pi' },
        { id: 'pi:openai/astra-6.3', displayName: 'openai/astra-6.3', client: 'pi', source: 'pi' },
      ],
    }

    expect(formatModelDisplayName('pi:anthropic/claude-sonnet-4-6', catalog)).toBe('Pi · Sonnet 4.6 (Anthropic)')
    expect(formatModelDisplayName('pi:anthropic/claude-sonnet-4-6:high', catalog)).toBe('Pi · Sonnet 4.6 (Anthropic)')
    expect(formatModelDisplayName('pi:openrouter/claude-sonnet-4-6', catalog)).toBe('Pi · Sonnet 4.6 (OpenRouter)')
    expect(formatModelDisplayName('pi:magpie/cursor/gemini-4-hydrogen@1m', catalog)).toBe('Pi · Hydrogen (Cursor)')
    expect(formatModelDisplayName('pi:magpie/google/models/gemini-4-hydrogen', catalog)).toBe('Pi · Hydrogen (Google)')
    expect(formatModelDisplayName('pi:magpie/cursor/gemini-4-carbon@300k', catalog)).toBe('Pi · Carbon 300k')
    expect(formatModelDisplayName('pi:magpie/cursor/gemini-4-carbon@1m', catalog)).toBe('Pi · Carbon 1m')
    expect(formatModelDisplayName('pi:magpie/cursor/gemini-4-neon@1m', catalog)).toBe('Pi · Neon')
    expect(formatModelDisplayName('pi:magpie/cursor/gemini-helium@300k', catalog)).toBe('Pi · Helium')
    expect(formatModelDisplayName('pi:magpie/cursor/grok-4.7@500k', catalog)).toBe('Pi · Grok 4.7')
    expect(formatModelDisplayName('pi:openai-codex/gpt-6.2-sol', catalog)).toBe('Pi · Sol 6.2')
    expect(formatModelDisplayName('custom:claude-sonnet-4-6', catalog)).toBe('Custom Agent · Sonnet 4.6')
    expect(formatModelDisplayName('agy:gemini-4-neon', catalog)).toBe('Antigravity · Neon')
    expect(formatModelDisplayName('agy:gemini-4-hydrogen', catalog)).toBe('Antigravity · Hydrogen')
    expect(formatModelDisplayName('opencode:anthropic/claude-sonnet-4-6', catalog)).toBe('OpenCode · Sonnet 4.6 (Anthropic)')
    expect(formatModelDisplayName('opencode:openrouter/claude-sonnet-4-6', catalog)).toBe('OpenCode · Sonnet 4.6 (OpenRouter)')
    expect(formatModelDisplayName('pi:magpie/codex/gpt-6.3-astra', catalog)).toBe('Pi · Astra 6.3 (Codex)')
    expect(formatModelDisplayName('pi:magpie/codex/gpt-6.3-astra', catalog).toLowerCase()).not.toContain('magpie')
    expect(formatModelDisplayName('pi:openai/astra-6.3', catalog)).toBe('Pi · Astra 6.3 (OpenAI)')

    // Strictly idempotent when catalog options already carry formatted disambiguated & context-suffixed labels.
    const formattedCatalog: ModelDisplayCatalog = {
      acpClients: catalog.acpClients,
      availableModels: catalog.availableModels!.map(option => ({
        ...option,
        displayName: formatModelDisplayName(option.id, catalog),
      })),
    }
    for (const option of catalog.availableModels!) {
      expect(formatModelDisplayName(option.id, formattedCatalog)).toBe(formatModelDisplayName(option.id, catalog))
    }
  })

  it('reuses and simplifies catalog display names while sanitizing legacy slug, acp:, and Magpie strings', () => {
    const catalog: ModelDisplayCatalog = {
      acpClients: [
        { id: 'agy', displayName: 'Antigravity', available: true, modelsCount: 4 },
        { id: 'custom', displayName: 'My Agent', available: true, modelsCount: 1 },
      ],
      availableModels: [
        { id: 'agy:gemini-helium', displayName: 'gemini-helium · Antigravity', source: 'acp' },
        { id: 'agy:gemini-4-neon', displayName: 'Gemini 4 Neon', source: 'acp' },
        { id: 'agy:gemini-ultra', displayName: 'Gemini Helium Ultra', source: 'acp' },
        { id: 'agy:gemini-pro', displayName: 'Antigravity · Gemini Pro', source: 'acp' },
        { id: 'custom:my-model', displayName: 'my-model · My Agent', source: 'acp' },
        { id: 'pi:magpie/group/astra-6.3', displayName: 'magpie/group/astra-6.3', source: 'pi' },
        { id: 'pi:magpie/codex/gpt-6.3-astra', displayName: 'Astra', source: 'pi' },
        { id: 'pi:example/general', displayName: 'General Model', source: 'pi' },
      ],
    }

    expect(formatModelDisplayName('agy:gemini-helium', catalog)).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('acp:agy/gemini-helium', catalog)).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('agy:gemini-4-neon', catalog)).toBe('Antigravity · Neon')
    expect(formatModelDisplayName('agy:gemini-ultra', catalog)).toBe('Antigravity · Helium Ultra')
    expect(formatModelDisplayName('agy:gemini-pro', catalog)).toBe('Antigravity · Gemini Pro')
    expect(formatModelDisplayName('custom:my-model', catalog)).toBe('My Agent · My Model')
    expect(formatModelDisplayName('magpie/group/astra-6.3', catalog)).toBe('Pi · Astra 6.3')
    expect(formatModelDisplayName('pi:magpie/codex/gpt-6.3-astra', catalog)).toBe('Pi · Astra')
    expect(formatModelDisplayName('example/general', catalog)).toBe('Pi · General Model')
  })

  it('is idempotent on already-formatted labels, simplifies legacy long labels, collapses stacked prefixes, and strips Magpie', () => {
    expect(formatModelDisplayName('Antigravity · Helium')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('Antigravity · Gemini Helium')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('Antigravity · Gemini 4 Neon')).toBe('Antigravity · Neon')
    expect(formatModelDisplayName('Pi · GPT 6.3 Astra')).toBe('Pi · Astra 6.3')
    expect(formatModelDisplayName('Pi · Claude Sonnet 4.6 (Anthropic)')).toBe('Pi · Sonnet 4.6 (Anthropic)')
    expect(formatModelDisplayName('Pi · Gemini 4 Hydrogen (Google)')).toBe('Pi · Hydrogen (Google)')
    expect(formatModelDisplayName('Pi · Carbon 300k')).toBe('Pi · Carbon 300k')
    expect(formatModelDisplayName('Pi · Astra 6.3')).toBe('Pi · Astra 6.3')
    expect(formatModelDisplayName('Magpie · Astra 6.3')).toBe('Pi · Astra 6.3')
    // Stacked / duplicate client prefixes
    expect(formatModelDisplayName('Pi · Antigravity · Gemini Helium')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('Pi · Claude Code · Claude Opus 5.5')).toBe('Claude Code · Opus 5.5')
    expect(formatModelDisplayName('Pi · My Agent · My Model')).toBe('My Agent · My Model')
    expect(formatModelDisplayName('Pi · Pi · Astra 6.3')).toBe('Pi · Astra 6.3')
    expect(formatModelDisplayName('Magpie · Antigravity · Gemini Helium')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('Antigravity · Antigravity · Gemini Helium')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('Antigravity · Pi · Antigravity · Gemini Helium')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('Antigravity · Gemini Helium · Antigravity')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('Pi · agy:gemini-helium')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('Pi · acp:agy/gemini-helium')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('gemini-helium · Antigravity')).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('Pi · magpie/group/astra-6.3')).toBe('Pi · Astra 6.3')
    expect(formatModelDisplayParts('agy:gemini-helium')).toEqual({
      client: 'Antigravity',
      model: 'Helium',
      label: 'Antigravity · Helium',
    })
    // Repeated formatting is strictly idempotent across canonical IDs and catalog entries.
    const catalog: ModelDisplayCatalog = {
      acpClients: [{ id: 'agy', displayName: 'Antigravity', available: true, modelsCount: 2 }],
      availableModels: [
        { id: 'agy:gemini-helium', displayName: 'Antigravity · Gemini Helium', client: 'agy', source: 'acp' },
        { id: 'agy:gemini-pro', displayName: 'Pi · Antigravity · Gemini Pro', client: 'agy', source: 'acp' },
        { id: 'agy:gemini-flash', displayName: 'antigravity · Gemini Flash', client: 'agy', source: 'acp' },
        { id: 'pi:example/helium', displayName: 'Antigravity · Gemini Helium', client: 'pi', source: 'pi' },
      ],
    }
    for (const sample of ['agy:gemini-helium', 'agy:gemini-helium:high', 'acp:agy/gemini-helium', 'agy:gemini-pro', 'agy:gemini-flash', 'pi:example/helium']) {
      const once = formatModelDisplayName(sample, catalog)
      expect(formatModelDisplayName(once, catalog)).toBe(once)
      expect(formatModelDisplayName(once)).toBe(once)
    }
    expect(formatModelDisplayName('agy:gemini-helium', catalog)).toBe('Antigravity · Helium')
    expect(formatModelDisplayName('agy:gemini-pro', catalog)).toBe('Antigravity · Gemini Pro')
    expect(formatModelDisplayName('agy:gemini-flash', catalog)).toBe('Antigravity · Gemini Flash')
    expect(formatModelDisplayName('pi:example/helium', catalog)).toBe('Pi · Helium')
    // Client rename in acpClients does not stack the old client label from cached availableModels.
    const renamedCatalog: ModelDisplayCatalog = {
      acpClients: [{ id: 'agy', displayName: 'AGY', available: true, modelsCount: 1 }],
      availableModels: [{ id: 'agy:gemini-helium', displayName: 'Antigravity · Gemini Helium', client: 'agy', source: 'acp' }],
    }
    expect(formatModelDisplayName('agy:gemini-helium', renamedCatalog)).toBe('AGY · Helium')
    expect(formatModelDisplayName('   ')).toBe('')
  })
})
