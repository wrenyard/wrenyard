import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { workspaceHash } from '@wrenyard/paths'
import type { ChannelRecord } from '@wrenyard/protocol/channel'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts'
import type { CreateInput } from '../lib/core/ticket/types.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

// Source: project Bot owns Epic and Story spec, section 3.5. Script only the nondeterministic Pi turn.
const project = 'reports'
const owner = 'bot:reports-bot'
const criterion = (then: string) => ({ given: '用户已有导出任务', when: '用户查看结果', then })
let root: string, rpc: RpcRouter, kernel: BotAgentKernel, channels: ChannelStore, channel: ChannelRecord
let bridge: ChannelTicketBridge, tickets: TicketRouterService, runtime: AgentExecutor
let createKernel: () => BotAgentKernel
let launches: AgentRunSpec[], failures: string[]
let respond: (spec: AgentRunSpec) => string | Promise<string>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'story-ac-bot-'))
  const stateRoot = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  await mkdir(join(root, 'projects', project), { recursive: true })
  await writeFile(join(root, 'projects', project, `${project}.wyproj`), JSON.stringify({ name: project, description: project, hosts: { [hostname()]: root } }))
  const config = normalizeWrenyardServiceConfig({ workspace: { root }, models: { default: { model: 'bot-model' } } }, { configDir: root })
  runtime = new AgentExecutor({ readConfig: () => config })
  launches = []
  failures = []
  respond = () => '已核对。'
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    launches.push(spec)
    const text = await respond(spec)
    options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: text })
    const model = 'bot-model'
    return { runId: spec.meta.runId, pid: 0, model, subscribe: () => () => {}, cancel: async () => {},
      result: Promise.resolve({ status: 'completed' as const, finalText: text, exitCode: 0, model, reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false }) }
  })
  rpc = new RpcRouter()
  channels = new ChannelStore({ workspaceRoot: root, stateRoot })
  createKernel = () => createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir: join(root, 'bots'), deviceBotsDir: join(root, 'device'),
    stateDir: join(stateRoot, 'bots'), channels, rpc, piRuntime: runtime, log: (level, message) => { if (level === 'error') failures.push(message) } })
  kernel = createKernel()
  bridge = new ChannelTicketBridge(root, channels, error => { throw error })
  bridge.wakeStoryAcVerification = (...args) => kernel.wakeStoryAcVerification(...args)
  tickets = new TicketRouterService(root, () => config, await fixedBudget(), runtime, bridge, undefined, id => kernel.hasBot(id))
  registerTicketHandlers(rpc, tickets, runtime, () => config)
  registerProjectHandlers(rpc, { workspaceRoot: root })
  registerChannelHandlers(rpc, channels, bridge)
  await channels.reconcileProjectChannels([project])
  channel = (await channels.getChannelByRootProject(project))!
  await kernel.ensureProjectBot(project)
  await kernel.start()
})

afterEach(async () => {
  await tickets.stop()
  await kernel.stop()
  await runtime.shutdown()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

const board = <T,>(action: (store: TicketBoard) => T) => TicketBoard.run(root, false, action)
const view = (key: string) => TicketBoard.readLatest(root, store => store.view(key))
const criteria = async (key: string) => (await view(key)).story_fields!.acceptance_criteria

function createStory(input: Partial<CreateInput> = {}, status: 'in_progress' | 'done' = 'in_progress') {
  return board(store => {
    const { key } = store.create({ type: 'story', project, title: '自动核验导出结果', ...input,
      story_fields: { user_value: '用户可以确认导出结果', acceptance_criteria: [criterion('系统显示完整结果'), criterion('系统显示导出时间')] } })
    return store.move(key, status, 'local')
  })
}

function createTask(parent: string, story_ac_ids?: string[], input: Partial<CreateInput> = {}) {
  return board(store => store.create({ type: 'task', project, title: '完成导出实现', parent, ...(story_ac_ids && { story_ac_ids }), ...input }))
}

async function complete(key: string) {
  await rpc.invoke('ticket.transition', { key, to: 'in_progress' })
  const delivered = board(store => recordMerge(store, key))
  await tickets.engine.verifyStoryAc?.(delivered)
  return delivered
}

async function idle() {
  await expect.poll(() => kernel.busy).toBe(false)
  expect(failures).toEqual([])
}

async function callTool(spec: AgentRunSpec, name: string, args: object) {
  const response = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
    body: JSON.stringify({ id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }) })
  const body = await response.text()
  if (!response.ok) throw new Error(body)
  return JSON.parse(body)
}

it('ST-3 wakes the root project Bot to mark the linked criterion with preloaded ticket tools', async () => {
  const story = createStory()
  const task = createTask(story.key, ['ac1'])
  createTask(story.key, ['ac2'])
  respond = async spec => {
    // No load_tools call: the read and write groups are already active.
    expect(await callTool(spec, 'ticket_show', { key: task.key })).toMatchObject({ key: task.key, status: 'done', story_ac_ids: ['ac1'] })
    expect(await callTool(spec, 'ticket_attachments_list', { key: task.key })).toMatchObject({ key: task.key })
    await callTool(spec, 'ticket_ac_mark', { key: story.key, id: 'ac1', status: 'passed', note: '交付摘要与证据证明结果完整' })
    return 'ac1 已通过。'
  }
  await complete(task.key)
  await idle()

  expect(launches).toHaveLength(1)
  expect(launches[0].meta.owner?.kind).toBe('bot-wake')
  expect(launches[0].prompt).toContain(`[story.ac_verify] Execution ticket ${task.key} is done.`)
  expect(launches[0].prompt).toContain(`on Story ${story.key}: ac1.`)
  const [first, second] = await criteria(story.key)
  expect(first).toMatchObject({ ...criterion('系统显示完整结果'), status: 'passed', checked_by: owner, note: '交付摘要与证据证明结果完整' })
  expect(second.status ?? 'pending').toBe('pending')
  expect((await view(story.key)).status).toBe('in_progress')
  // Silent background verification never echoes finalText to the project channel.
  expect((await channels.listMessages({ channelId: channel.id })).messages.filter(message => message.authorKind === 'bot')).toEqual([])
  // The Story has no conversation of its own.
  expect(existsSync(join(root, 'state', 'ticket-chats', workspaceHash(root), story.key))).toBe(false)
})

it('ST-3 wakes once per completion, also after a restart, and again after rework is completed', async () => {
  const story = createStory()
  const task = createTask(story.key, ['ac1'])
  const done = await complete(task.key)
  await idle()
  expect(launches).toHaveLength(1)

  expect(await bridge.verifyStoryAc(done)).toBe(true)
  await kernel.stop()
  kernel = createKernel()
  await kernel.ensureProjectBot(project)
  await kernel.start()
  expect(await bridge.verifyStoryAc(done)).toBe(true)
  await idle()
  expect(launches).toHaveLength(1)

  await rpc.invoke('ticket.reopen', { key: task.key, reason: '补充导出时间' })
  await complete(task.key)
  await idle()
  // Reopening the execution ticket also wakes its own ticket Bot, which is unrelated to the check.
  expect(launches.filter(spec => spec.prompt.includes('[story.ac_verify]'))).toHaveLength(2)
  expect(launches.filter(spec => spec.meta.owner?.kind === 'ticket-bot' && spec.env?.WRENYARD_TICKET_KEY !== task.key)).toEqual([])
})

it('ST-3 does not wake for unlinked work with open siblings, abandoned, unbound or already closed work', async () => {
  const story = createStory()
  createTask(story.key)
  await complete(createTask(story.key).key)
  const abandoned = createTask(story.key, ['ac1'])
  await rpc.invoke('ticket.close', { key: abandoned.key, resolution: 'duplicate', reason: '重复工作' })
  const unbound = createStory({ project: null })
  await complete(createTask(unbound.key, ['ac1'], { project: null }).key)
  const closed = createStory({}, 'done')
  await complete(createTask(closed.key, ['ac1']).key)
  await idle()
  expect(launches).toEqual([])
  expect(existsSync(join(root, 'state', 'ticket-chats', workspaceHash(root), unbound.key))).toBe(false)
})

it('ST-3 executes silently without echoing Bot text to threads or the main channel while allowing auto-close', async () => {
  const post = (text: string) => channels.postMessage({ channelId: channel.id, authorKind: 'system', authorId: 'system', text })
  const planning = await post('开始拆单'), source = await post('讨论导出')
  const from = { sourceChannelId: channel.id, sourceThreadId: source.id }
  const singleAcStory = (input: Partial<CreateInput> = {}) => board(store => {
    const { key } = store.create({
      type: 'story',
      project,
      title: '静默核验导出结果',
      ...input,
      story_fields: { user_value: '用户可以确认导出结果', acceptance_criteria: [criterion('系统显示完整结果')] },
    })
    return store.move(key, 'in_progress', 'local')
  })
  const planned = singleAcStory(from), discussed = singleAcStory(from), plain = singleAcStory(), foreign = singleAcStory(from)
  board(store => {
    store.bindSyncThread([planned.key], channel.id, planning.id)
    // Recorded on another device: this channel has no such message.
    store.bindSyncThread([foreign.key], channel.id, 'missing-thread')
  })
  for (const story of [planned, discussed, plain, foreign]) {
    respond = async spec => {
      await callTool(spec, 'ticket_ac_mark', { key: story.key, id: 'ac1', status: 'passed', note: '证据充分' })
      return `已核对 ${story.key}`
    }
    await complete(createTask(story.key, ['ac1']).key)
    await idle()
    expect((await view(story.key)).status).toBe('done')
  }
  const replies = async (threadRootId: string) => (await channels.listThread({ channelId: channel.id, threadRootId })).replies
    .filter(message => message.authorKind === 'bot')
  expect(await replies(planning.id)).toEqual([])
  expect(await replies(source.id)).toEqual([])
  expect((await channels.listMessages({ channelId: channel.id })).messages.filter(message => message.authorKind === 'bot')).toEqual([])
})

it('ST-3 allows explicit message tool calls for decision cards and channel notices without echoing finalText', async () => {
  const source = await channels.postMessage({ channelId: channel.id, authorKind: 'system', authorId: 'system', text: '讨论导出验收' })
  const story = createStory({ sourceChannelId: channel.id, sourceThreadId: source.id })
  const task = createTask(story.key, ['ac1'])
  respond = async spec => {
    await callTool(spec, 'message', {
      text: '交付证据与预期存在歧义，请确认是否接受 ac1。',
      cards: [{
        kind: 'decision',
        ticketKey: story.key,
        prompt: '是否接受 ac1？',
        options: [{ id: 'accept', label: '接受' }, { id: 'rework', label: '返工' }],
      }],
    })
    return '已发送决策卡等待确认。'
  }
  await complete(task.key)
  await idle()

  const threadReplies = (await channels.listThread({ channelId: channel.id, threadRootId: source.id })).replies
    .filter(message => message.authorKind === 'bot')
  expect(threadReplies).toHaveLength(1)
  expect(threadReplies[0]).toMatchObject({
    text: '交付证据与预期存在歧义，请确认是否接受 ac1。',
    cards: [expect.objectContaining({ kind: 'decision', ticketKey: story.key, prompt: '是否接受 ac1？' })],
  })
  expect(await channels.pendingDecision(channel, story.key)).toMatchObject({
    threadRootId: source.id,
    card: expect.objectContaining({ ticketKey: story.key, prompt: '是否接受 ac1？' }),
  })
  expect((await channels.listMessages({ channelId: channel.id })).messages.filter(message => message.authorKind === 'bot')).toEqual([])

  // Explicit non-decision channel message also works when called intentionally, still without echoing finalText.
  const plainStory = createStory()
  const plainTask = createTask(plainStory.key, ['ac1'])
  respond = async spec => {
    await callTool(spec, 'message', { to: `#${project}`, text: '主动通知：发现导出异常。' })
    return '静默尾注不应回显。'
  }
  await complete(plainTask.key)
  await idle()
  expect((await channels.listMessages({ channelId: channel.id })).messages.filter(message => message.authorKind === 'bot').map(m => m.text))
    .toEqual(['主动通知：发现导出异常。'])
})

it('ST-3 waits until all non-cancelled sibling tasks linked to the same AC are done before waking', async () => {
  const story = board(store => {
    const { key } = store.create({
      type: 'story',
      project,
      title: '多子单共享 AC 核验',
      story_fields: { user_value: '用户可以确认导出结果', acceptance_criteria: [criterion('系统显示完整结果')] },
    })
    return store.move(key, 'in_progress', 'local')
  })
  const first = createTask(story.key, ['ac1'], { title: '实现导出前半部分' })
  const second = createTask(story.key, ['ac1'], { title: '实现导出后半部分' })
  const cancelled = createTask(story.key, ['ac1'], { title: '已取消方案' })
  board(store => store.move(cancelled.key, 'cancelled', 'local', '改用新方案'))

  await complete(first.key)
  await idle()
  expect(launches).toEqual([])
  expect((await view(story.key)).status).toBe('in_progress')

  respond = async spec => {
    await callTool(spec, 'ticket_ac_mark', { key: story.key, id: 'ac1', status: 'passed', note: '全部子单齐套且证据完整' })
    return '已静默核验通过。'
  }
  await complete(second.key)
  await idle()

  expect(launches).toHaveLength(1)
  expect(launches[0].prompt).toContain(`[story.ac_verify] Execution ticket ${second.key} is done.`)
  expect(launches[0].prompt).toContain(`on Story ${story.key}: ac1.`)
  expect((await view(story.key)).status).toBe('done')
  expect((await channels.listMessages({ channelId: channel.id })).messages.filter(message => message.authorKind === 'bot')).toEqual([])
})

it('ST-4 keeps the automatic check on the ticket panel, silent in background, and delegates closure to the system', async () => {
  const story = createStory()
  await complete(createTask(story.key, ['ac1', 'ac2']).key)
  await idle()
  const { prompt, systemPrompt } = launches[0]
  expect(prompt).toContain(`${story.key}: ac1, ac2.`)
  expect(prompt).toContain('Judge from the ticket panel only')
  for (const tool of ['ticket_show', 'ticket_changes', 'ticket_diff', 'ticket_attachments_list', 'ticket_attachments_view', 'ticket_chat_read', 'ticket_ac_mark']) {
    expect(prompt).toContain(tool)
  }
  expect(prompt).toContain('only when every non-cancelled execution ticket linked to that criterion is done')
  expect(prompt).toContain('Never start agent (the background read-only Reviewer) to read the codebase or rerun tests')
  expect(prompt).toContain('The system automatically closes the Story')
  expect(prompt).toContain('never automatically closes an Epic')
  expect(prompt).toContain('Do not manually close, edit or cancel the Story')
  expect(prompt).not.toContain('Reply with one sentence')
  expect(prompt).toContain('runs silently in the background')
  expect(prompt).toContain('do not call message to report routine verification results')
  expect(prompt).toContain('decision card')
  expect(systemPrompt).toContain('Your final text stays private.')
})

const chats = () => join(root, 'state', 'ticket-chats', workspaceHash(root))

/** The discussion a Story Bot left behind: a journal, an interrupted turn, a queued trigger and a review that is still due. */
async function writeOldDiscussion(key: string) {
  const dir = join(chats(), key), review = `reviewer-${'a'.repeat(32)}`
  const createdAt = '2026-12-01T00:00:00.000Z', message = { id: 'old', role: 'user', text: '旧消息', createdAt }
  const paused = { reason: 'upstream_paused', paused_at: createdAt, resume_after: '2999-01-01T00:00:00.000Z' }
  await mkdir(join(dir, 'reviews'), { recursive: true })
  await writeFile(join(chats(), `${key}.jsonl`), `${JSON.stringify(message)}\n`)
  await writeFile(join(dir, 'triggers.jsonl'), `${JSON.stringify({ trigger: { id: 'old', kind: 'human.message', message }, resetWorkerBudget: true })}\n`)
  await writeFile(join(dir, 'bot.json'), JSON.stringify({ key, generation: 1, sessionDir: 'pi', sectionHashes: {}, rounds: { worker: 0, reviewer: 0 },
    turn: { id: 'old-turn', triggers: ['old'], factPack: 0, paused } }))
  await writeFile(join(dir, 'reviews', `${review}.json`), JSON.stringify({ turn: 'old-turn', focus: 'code', question: '检查', factPack: 0, cwd: root }))
}

async function chatFiles() {
  const entries = await readdir(chats(), { recursive: true, withFileTypes: true }).catch(() => [])
  const files = entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()
  return Object.fromEntries(await Promise.all(files.map(async file => [file, await readFile(file, 'utf8')])))
}

// Source: project Bot owns Epic and Story spec, section 3.2.
it.each(['story', 'epic'] as const)('ST-1 has no discussion for a %s and leaves its earlier files unread and unchanged', async type => {
  const plan = (title: string) => type === 'story' ? createStory({ title }) : board(store => store.create({ type, project, title }))
  const { key } = plan('已有对话'), fresh = plan('没有对话')
  await writeOldDiscussion(key)
  const before = await chatFiles()
  expect(Object.keys(before)).toHaveLength(4)
  const chat = tickets.chat!
  const refused = { data: { code: 'invalid_argument' }, message: expect.stringContaining('非执行单不支持单据讨论串') }

  for (const target of [key, fresh.key]) {
    await expect(rpc.invoke('ticket.chat.list', { key: target })).rejects.toMatchObject(refused)
    await expect(rpc.invoke('ticket.chat.send', { key: target, message: '进展如何？' })).rejects.toMatchObject(refused)
    await expect(rpc.invoke('ticket.rework', { key: target, text: '重新检查' })).rejects.toMatchObject({ data: { code: 'invalid_transition' } })
    const address = { kind: 'ticket' as const, key: target }
    await chat.receiveMessage(await view(target), { id: 'message', address, text: '补充合计' }, '#reports')
    await chat.receiveHumanMessage(target, 'reply', '补充合计')
    await chat.ticketChanged(target, 'changed', 'ticket.updated', { description: '补充合计' })
  }
  await chat.reconcile()
  expect(chat.hasActiveStages).toBe(false)
  expect(await rpc.invoke('ticket.get', { key })).not.toHaveProperty('upstream_paused')

  respond = async spec => {
    await expect(callTool(spec, 'message', { to: `#${key}`, text: '补充合计' })).rejects.toThrow('has no ticket channel')
    return '已在频道答复。'
  }
  await rpc.invoke('channel.message.post', { channelId: channel.id, authorKind: 'user', authorId: 'user', text: '转达给规划单' })
  await idle()
  expect(launches.map(spec => spec.meta.owner?.kind)).toEqual(['bot-wake'])
  expect(await chatFiles()).toEqual(before)
  expect((await readdir(chats())).sort()).toEqual([key, `${key}.jsonl`])
})

it('ST-1 still wakes the ticket Bot of an execution ticket', async () => {
  const task = createTask(createStory().key)
  respond = () => '正在处理。'
  await expect(rpc.invoke('ticket.chat.send', { key: task.key, message: '进展如何？' })).resolves.toMatchObject({ text: '正在处理。' })
  expect(launches.map(spec => spec.meta.owner)).toEqual([{ kind: 'ticket-bot', ref: task.key }])
  expect(await rpc.invoke('ticket.chat.list', { key: task.key })).toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ text: '进展如何？' })]) })
})
