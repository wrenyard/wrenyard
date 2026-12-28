import { expect, it } from 'vitest'
import { defineBotAgent, projectBotRole } from '../lib/daemon/services/bot-agents/kernel.mts'
import type { BotPermission } from '@wrenyard/protocol/agent'
import type { BotAgentEntry } from '../lib/daemon/services/bot-agents/config.mts'

// Approved by the bot-on-agent-loop design (2026-11-06).
it('defines a bot agent with the configured tools', () => {
  const tools: BotPermission[] = ['agent', 'message']
  const agent = defineBotAgent(botEntry(tools), [])

  const names = agent.tools.map(tool => tool.name)
  expect(names).toEqual(expect.arrayContaining(['agent', 'message', 'memory', 'routine']))
  expect(agent.tools.find(tool => tool.name === 'message')?.parameters).toMatchObject({
    required: ['text'], additionalProperties: false,
    properties: { text: { type: 'string' }, to: { type: 'string' }, thread: { type: 'string' }, cards: { type: 'array' }, attachments: { type: 'array', items: { type: 'string' } } },
  })
  expect(names.filter(name => name.startsWith('workspace_vcs_'))).toEqual([
    'workspace_vcs_status', 'workspace_vcs_diff', 'workspace_vcs_commit', 'workspace_vcs_push', 'workspace_vcs_pull',
  ])
  expect(names).not.toContain('bash')

})

// Channel ask_question and tiered Bot authority contract.
it('drops the retired proposal guidance of a generated identity and states the Story change policy', () => {
  const retired = '- 和用户讨论 Epic 与 Story 的范围，需要改动 Story 时用 ticket_proposal_create 提交修订提案。'
  const kept = '- 用中文回复。'
  const entry = botEntry(['message'])
  entry.identity = { name: '#reports', body: [projectBotRole('reports').split('\n', 1)[0], '', retired, kept].join('\n') }
  const { system, tools } = defineBotAgent(entry, [], 'reports')
  expect(system).not.toMatch(/ticket_proposal_create|提案/)
  expect(system).toContain(kept)
  expect(system).toContain('「原：…」→「改：…」')
  expect(system).toContain('Only after the user agrees')
  expect(entry.identity.body).toContain(retired)
  expect(projectBotRole('reports')).not.toMatch(/ticket_proposal_create|提案/)
  expect(tools.map(tool => tool.name)).not.toContain('ticket_proposal_create')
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
    config: { primary: false, enabled: true, notifications: true, pinned: false, tools },
    identity: { name: 'Helper', body: '' },
  }
}
