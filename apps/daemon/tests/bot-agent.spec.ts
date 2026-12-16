import { expect, it } from 'vitest'
import { defineBotAgent } from '../lib/daemon/services/bot-agents/kernel.mts'
import type { BotPermission } from '@wrenyard/protocol/agent'
import type { BotAgentEntry } from '../lib/daemon/services/bot-agents/config.mts'

// Approved by the bot-on-agent-loop design (2026-11-06).
it('defines a bot agent with the configured tools', () => {
  const tools: BotPermission[] = ['agent', 'message']
  const agent = defineBotAgent(botEntry(tools), [])

  const names = agent.tools.map(tool => tool.name)
  expect(names).toEqual(expect.arrayContaining(['agent', 'message', 'memory', 'routine']))
  expect(agent.tools.find(tool => tool.name === 'message')?.parameters).toMatchObject({
    required: ['to'], additionalProperties: false,
    properties: { to: { type: 'string' }, thread: { type: 'string' }, attachments: { type: 'array', items: { type: 'string' } } },
  })
  expect(names.filter(name => name.startsWith('workspace_vcs_'))).toEqual([
    'workspace_vcs_status', 'workspace_vcs_diff', 'workspace_vcs_commit', 'workspace_vcs_push', 'workspace_vcs_pull',
  ])
  expect(names).not.toContain('bash')

})

function botEntry(tools: BotPermission[]): BotAgentEntry {
  return {
    id: 'helper',
    location: 'workspace',
    directory: '/workspace/bots/helper',
    configPath: '/workspace/bots/helper/bot.json',
    identityPath: '/workspace/bots/helper/IDENTITY.md',
    memoryDir: '/workspace/bots/helper/memory',
    routinesDir: '/config/bots/helper/routines',
    primary: false,
    warnings: [],
    change: { config: '', identity: '', agents: '', memory: '', routines: '' },
    signature: '',
    configText: '',
    identityText: '',
    agentsText: '',
    config: { primary: false, enabled: true, tools },
    identity: { name: 'Helper', body: '' },
  }
}
