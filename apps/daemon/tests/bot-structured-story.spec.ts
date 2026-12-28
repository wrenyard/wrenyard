import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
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
let runtime: AgentExecutor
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
  runtime = new AgentExecutor({ readConfig: config, resolveExecutable: async () => join(root, 'model.mjs') })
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
    if (typeof result.result !== 'string') throw new Error('Expected ticket JSON')
    const created = JSON.parse(result.result) as { key: string }
    expect((await call('ticket.get', { key: created.key })).human_input).toBe(humanText)

    const overridden = await call('ticket.create', { ...structuredCreate('导出报表二'), actor: `bot:${botId}`, human_input: 'Bot 自己编的原话' }, { channelHumanInput: humanText })
    expect(overridden.human_input).toBe(humanText)

    await expect(call('ticket.create', { ...structuredCreate('导出报表三'), actor: `bot:${botId}`, human_input: 'Bot 自己编的原话' })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
    const nonHuman = await call('ticket.create', { ...structuredCreate('后台整理报表'), actor: `bot:${botId}` })
    expect(nonHuman.human_input).toBeUndefined()
  })

  it('asks Story enrichment to write complete structured fields', async () => {
    const story = await call('ticket.create', { type: 'story', project, title: '待补全报表', human_input: humanText })
    const ticket = TicketBoard.run(root, true, board => board.view(story.key))
    const prompt = enrichmentPrompt(ticket)
    expect(prompt).toContain('Call ticket_update once')
    expect(prompt).toContain('story_fields')
    expect(prompt).toContain('用户价值描述')
    expect(prompt).toContain('Given')
    expect(prompt).toContain('When')
    expect(prompt).toContain('Then')
  })
})

// Channel ask_question and tiered Bot authority contract.
describe('Story requirement edits', () => {
  const owner = `bot:${botId}`
  const stored = (key: string) => readFileSync(join(root, 'tickets', `${key}.json`), 'utf8')
  const tool = (name: string, args: object, context: Partial<AgentToolContext> = {}) =>
    createAgentToolRunner({ rpc })({ name, arguments: JSON.stringify(args) }, { ...botContext(), ...context })

  it('ST-1 applies the project channel Bot edits to a backlog Story at once without a card', async () => {
    const { key, human_input } = await call('ticket.create', { ...structuredCreate('导出报表'), human_input: humanText })
    const next = { user_value: '用户可以核对报表合计', acceptance_criteria: [{ ...criteria[0], then: '系统生成带合计行的报表' }] }
    expect(await tool('ticket_update', { key, title: '导出含合计报表', story_fields: next })).toMatchObject({ status: 'done' })
    const test = { id: 'SUM', feature: '导出', rule: '合计', example: '末行显示合计', kind: 'example', status: 'pending' }
    expect(await tool('ticket_spec', { key, specs: { add: [test] } })).toMatchObject({ status: 'done' })

    const ticket = await call('ticket.get', { key })
    expect(ticket).toMatchObject({ title: '导出含合计报表', status: 'backlog', human_input, story_fields: next, spec_tests: [test] })
    expect(ticket.description).toBe(projectStoryDescription(ticket.story_fields!))
    expect(ticket.history.find(entry => entry.field === 'title')).toMatchObject({ actor: owner })
    expect(ticket).not.toHaveProperty('proposals')
    expect(ticket.needsHumanDecision).toBeFalsy()
    expect((await call('channel.message.list', { channelId: channel.id })).messages).toEqual([])
  })

  it('ST-2 refuses protected content, other Bots and ticket Bots without changing the ticket', async () => {
    const backlog = await call('ticket.create', { ...structuredCreate('导出报表'), human_input: humanText })
    const other = await call('ticket.create', structuredCreate('旧版导出'))
    const epic = await call('ticket.create', { type: 'epic', project, title: '报表计划' })
    const started = await call('ticket.create', structuredCreate('导出明细'))
    const closed = await call('ticket.create', structuredCreate('导出周报'))
    TicketBoard.run(root, false, board => {
      board.move(started.key, 'in_progress', 'local')
      board.move(closed.key, 'cancelled', 'local', '不再需要')
    })
    const keys = [backlog.key, epic.key, started.key, closed.key]
    const before = keys.map(stored)
    const refused = async (key: string, actor: string, patch: object, code: string) =>
      expect(rpc.invoke('ticket.update', { key, actor, ...patch }), `${actor} ${JSON.stringify(patch)}`).rejects.toMatchObject({ data: { code } })

    for (const patch of [{ title: '改名' }, { story_fields: fields('改') }]) {
      await refused(started.key, owner, patch, 'story_immutable')
      await refused(closed.key, owner, patch, 'story_immutable')
      for (const actor of ['bot:payments-bot', 'bot:helper', `story-bot:${backlog.key}`, 'ticket-bot', `planner:${backlog.key}`, 'worker:12345678', botId]) {
        await refused(backlog.key, actor, patch, 'forbidden_actor')
      }
    }
    await refused(epic.key, owner, { title: '改名' }, 'epic_requires_human')
    for (const patch of [{ human_input: '改写原话' }, { supersedes: other.key }, { description: '自由描述' }, { parent: epic.key }, { type: 'task' }]) {
      await refused(backlog.key, owner, patch, 'forbidden_actor')
      await refused(backlog.key, owner, { title: '改名', ...patch }, 'forbidden_actor')
    }
    expect(await tool('ticket_update', { key: started.key, title: '改名' })).toMatchObject({ status: 'failed', result: expect.stringContaining('supersedes') })
    expect(keys.map(stored)).toEqual(before)
  })

  it('ST-3 completes a Story from its original words in one write', async () => {
    bridge.wakeEnrichment = async () => true
    const { key, meta } = await call('ticket.create', { type: 'story', project, human_input: humanText })
    expect(meta?.enrichment?.status).toBe('pending')
    const enrichment = { key, requestedAt: meta!.enrichment!.requested_at, deadline: Date.now() + 10_000 }
    for (const partial of [{ title: '导出含合计的报表' }, { story_fields: fields() }, { title: '导出含合计的报表', story_fields: fields(), human_input: '改写' }]) {
      expect(await tool('ticket_update', { key, ...partial }, { enrichment })).toMatchObject({ status: 'failed' })
    }
    expect(await tool('ticket_update', { key, title: '导出含合计的报表', story_fields: fields() }, { enrichment })).toMatchObject({ status: 'done' })

    const ticket = await call('ticket.get', { key })
    expect(ticket).toMatchObject({ title: '导出含合计的报表', human_input: humanText, story_fields: { user_value: fields().user_value },
      meta: { enrichment: { status: 'done', bot_id: botId } } })
    expect(ticket.description).toBe(projectStoryDescription(ticket.story_fields!))
    expect(ticket).not.toHaveProperty('proposals')
    expect((await call('channel.message.list', { channelId: channel.id })).messages).toEqual([])
  })
})
