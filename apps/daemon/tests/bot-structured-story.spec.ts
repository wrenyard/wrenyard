import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createAgentToolRunner, type AgentToolContext } from '../lib/daemon/services/bot-agents/tools.mts'
import { humanInputForWake } from '../lib/daemon/services/bot-agents/kernel.mts'
import { enrichmentPrompt } from '../lib/daemon/services/bot-agents/ticket-enrichment.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { projectStoryDescription } from '../lib/core/ticket/authoring.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { fixedBudget } from './resource-fixtures.ts'
import type { ChannelRecord } from '@wrenyard/protocol/channel'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let root: string
let rpc: RpcRouter
let channels: ChannelStore
let bridge: ChannelTicketBridge
let tickets: TicketRouterService
let runtime: PiRuntimeService
let channel: ChannelRecord
let budget: Awaited<ReturnType<typeof fixedBudget>>

const project = 'reports'
const botId = 'reports-bot'
const humanText = '导出报表要带合计'
const criteria = [{ given: '用户打开报表页', when: '用户点击导出', then: '系统生成包含合计的报表' }]
const fields = (suffix = '') => ({
  user_value: `用户可以导出包含合计的报表${suffix}`,
  acceptance_criteria: criteria,
  notes: '仅覆盖当前报表流程。',
})
const config = () => normalizeWrenyardServiceConfig({ workspace: { root }, models: { default: { model: 'test/model' }, bots: { model: 'test/model' } } }, { configDir: root })
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>, context?: unknown) => rpc.invoke(method, params, context) as Promise<MethodResult<M>>

beforeEach(async () => {
  budget = await fixedBudget(1)
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bot-structured-story-')))
  const projectDir = join(root, 'projects', project)
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, `${project}.fmproj`), JSON.stringify({
    name: project,
    description: 'Reports',
    hosts: { [hostname()]: join(root, 'checkout') },
    git: { remote: join(root, 'checkout'), default_branch: 'main' },
  }))
  runtime = new PiRuntimeService({ readConfig: config, resolveExecutable: async () => join(root, 'model.mjs') })
  channels = new ChannelStore({ workspaceRoot: root, stateRoot: join(root, 'state') })
  bridge = new ChannelTicketBridge(root, channels, () => {})
  tickets = new TicketRouterService(root, config, budget, runtime, bridge, undefined, id => id === botId)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, tickets, runtime, config)
  registerChannelHandlers(rpc, channels, bridge)
  await channels.reconcileProjectChannels([project])
  channel = (await channels.getChannelByRootProject(project))!
})

afterEach(async () => {
  await runtime.shutdown()
  await tickets.stop()
  rmSync(root, { recursive: true, force: true })
})

function botContext(channelHumanInput?: string, messageId = 'human-message-1'): AgentToolContext {
  return {
    botId,
    workspaceRoot: root,
    directory: root,
    routinesDir: root,
    channel: { channelId: channel.id, messageId },
    channelHumanInput,
    currentProjectScope: async () => new Set([project]),
    currentPermissions: async () => [],
    refreshIdentity: () => {},
    startTask: async () => ({ taskId: 'test-task', nodeId: 'test-node' }),
    listTasks: () => [],
    cancelTask: async () => ({ cancelled: false }),
    messageScope: () => ({ targets: [] }) as never,
    message: () => {},
  }
}

function structuredCreate(title: string, storyFields = fields()) {
  return { type: 'story' as const, project, title, story_fields: storyFields }
}

describe('Bot structured Story contract', () => {
  it('ST-1 requires story_fields for Bot Story creation and skips pending enrichment', async () => {
    await expect(call('ticket.create', {
      actor: `bot:${botId}`,
      project,
      type: 'story',
      title: '导出报表',
      description: '导出报表需要包含合计。',
    })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })

    const created = await call('ticket.create', structuredCreate('导出报表'))
    expect(created.description).toBe(projectStoryDescription(created.story_fields!))
    expect(created.meta?.enrichment?.status).not.toBe('pending')
  })

  it('ST-2 binds the exact human channel message and protects it from Bot input', async () => {
    const userMessage = await channels.postMessage({ channelId: channel.id, authorKind: 'user', authorId: 'user', text: humanText })
    const wakeText = JSON.stringify({ author: userMessage.authorId, text: userMessage.text, cards: userMessage.cards, attachments: undefined })
    expect(humanInputForWake({ source: 'user', text: wakeText, channel: { channelId: channel.id, messageId: userMessage.id } })).toBe(humanText)
    expect(humanInputForWake({ source: 'external', text: humanText, channel: { channelId: channel.id, messageId: 'external-message-1' } })).toBe(humanText)

    const runner = createAgentToolRunner({ rpc })
    const result = await runner({ name: 'ticket_create', arguments: JSON.stringify(structuredCreate('导出报表')) }, botContext(humanText, userMessage.id))
    expect(result.status).toBe('done')
    const created = JSON.parse(result.result) as { key: string }
    expect((await call('ticket.get', { key: created.key })).human_input).toBe(humanText)

    const overridden = await call('ticket.create', { ...structuredCreate('导出报表二'), actor: `bot:${botId}`, human_input: 'Bot 自己编的原话' }, { channelHumanInput: humanText })
    expect(overridden.human_input).toBe(humanText)

    await expect(call('ticket.create', { ...structuredCreate('导出报表三'), actor: `bot:${botId}`, human_input: 'Bot 自己编的原话' })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
    const nonHuman = await call('ticket.create', { ...structuredCreate('后台整理报表'), actor: `bot:${botId}` })
    expect(nonHuman.human_input).toBeUndefined()
  })

  it('ST-3 projects structured Story proposal changes and applies them on approval', async () => {
    const original = await call('ticket.create', { type: 'story', project, title: '导出报表', story_fields: fields() })
    const nextFields = fields('并显示总数')
    const proposalTicket = await call('ticket.proposal.create', {
      key: original.key,
      actor: `bot:${botId}`,
      changes: { title: '导出含合计报表', story_fields: nextFields },
      summary: '补充报表合计信息',
      impact: ['导出结果显示合计', '便于用户核对总数'],
      reason: '用户需要直接核对报表总数。',
    })
    const proposal = proposalTicket.proposals?.at(-1)
    expect(proposal?.original.description).toBe(original.description)
    expect(proposal?.changes.description).toBe(projectStoryDescription({
      user_value: nextFields.user_value,
      acceptance_criteria: [{ id: 'ac1', ...criteria[0], status: 'pending' }],
      notes: nextFields.notes,
    }))

    await expect(call('ticket.proposal.create', {
      key: original.key,
      actor: `bot:${botId}`,
      changes: { story_fields: nextFields, description: '自由描述不应被接受' },
      summary: '拒绝混合描述',
      impact: ['避免重复维护字段'],
      reason: '结构化字段应当是唯一来源。',
    })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })

    const approved = await call('ticket.proposal.resolve', { key: original.key, proposalId: proposal!.id, decision: 'accept' })
    expect(approved.title).toBe('导出含合计报表')
    expect(approved.story_fields?.user_value).toBe(nextFields.user_value)
    expect(approved.description).toBe(projectStoryDescription(approved.story_fields!))
  })

  it('ST-4 asks Story enrichment to submit complete structured fields', async () => {
    const story = await call('ticket.create', { type: 'story', project, title: '待补全报表', human_input: humanText })
    const ticket = TicketBoard.run(root, true, board => board.view(story.key))
    const prompt = enrichmentPrompt(ticket)
    expect(prompt).toContain('ticket_proposal_create')
    expect(prompt).toContain('story_fields')
    expect(prompt).toContain('用户价值描述')
    expect(prompt).toContain('Given')
    expect(prompt).toContain('When')
    expect(prompt).toContain('Then')
  })
})
