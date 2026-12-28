import { describe, expect, it } from 'vitest'
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  agentBotSummarySchema,
  botAvatarConfigSchema,
  type AgentBotSummary,
  type AgentCreateParams,
  type BotAvatarColor,
  type BotAvatarConfig,
  type BotAvatarShape,
} from '../src/agent/types.ts'

describe('bot themed avatar protocol contract', () => {
  it('exports the 12 built-in avatar shapes and 10 semantic palette colors', () => {
    expect(BOT_AVATAR_SHAPES).toEqual([
      'wren',
      'beak',
      'owl',
      'spark',
      'anvil',
      'compass',
      'prism',
      'orbit',
      'grid',
      'beacon',
      'sprout',
      'quill',
    ])
    expect(BOT_AVATAR_SHAPES).toHaveLength(12)

    expect(BOT_AVATAR_COLORS).toEqual([
      'slate',
      'cobalt',
      'emerald',
      'amber',
      'coral',
      'rose',
      'violet',
      'teal',
      'indigo',
      'sand',
    ])
    expect(BOT_AVATAR_COLORS).toHaveLength(10)
  })

  it('defines strict JSON schemas for botAvatarConfigSchema and optional avatar on agentBotSummarySchema', () => {
    expect(botAvatarConfigSchema).toEqual({
      type: 'object',
      required: ['shape', 'color'],
      additionalProperties: false,
      properties: {
        shape: { type: 'string', enum: BOT_AVATAR_SHAPES },
        color: { type: 'string', enum: BOT_AVATAR_COLORS },
      },
    })

    expect(agentBotSummarySchema.properties.avatar).toBe(botAvatarConfigSchema)
    expect(agentBotSummarySchema.required).not.toContain('avatar')
  })

  it('types AgentBotSummary and AgentCreateParams with optional BotAvatarConfig', () => {
    const shape: BotAvatarShape = 'wren'
    const color: BotAvatarColor = 'slate'
    const avatar: BotAvatarConfig = { shape, color }

    const createParams: AgentCreateParams = {
      id: 'helper',
      name: 'Helper',
      avatar,
    }
    const summary: AgentBotSummary = {
      id: 'helper',
      name: 'Helper',
      avatar,
      enabled: true,
      notifications: true,
      status: 'idle',
      location: 'workspace',
      primary: true,
      pinned: false,
      directory: '/workspace/bots/helper',
      tools: ['memory'],
      queued: 0,
    }

    expect(createParams.avatar).toEqual({ shape: 'wren', color: 'slate' })
    expect(summary.avatar).toEqual({ shape: 'wren', color: 'slate' })
  })
})
