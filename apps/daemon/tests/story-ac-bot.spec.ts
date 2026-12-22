import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resolveWrenyardStateRoot, workspaceHash } from '@wrenyard/paths'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import { PiRuntimeService, type PiLaunchSpec } from '../lib/daemon/execution/pi-runtime-service.mts'
import type { TicketChatService } from '../lib/daemon/services/ticket-chat-service.mts'
import { TicketChannel } from '../lib/daemon/services/ticket-channel.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'

const call = <M extends WrenyardMethod>(rpc: RpcRouter, method: M, params: MethodParams<M>) =>
  rpc.invoke(method, params) as Promise<MethodResult<M>>

const acceptance = {
  user_value: '用户可以确认导出结果',
  acceptance_criteria: [{ given: '用户已有导出任务', when: '用户查看结果', then: '系统显示完整结果' }],
}

interface Harness {
  root: string
  workspace: string
  rpc: RpcRouter
  runtime: PiRuntimeService
  tickets: TicketRouterService
  chat: TicketChatService
}

async function createHarness(options: {
  respond?: (spec: PiLaunchSpec, callTool: (name: string, args: object) => Promise<Response>) => Promise<void>
  mockDispatch?: boolean
} = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'story-ac-bot-'))
  const workspace = join(root, 'workspace')
  const state = join(root, 'state')
  await mkdir(workspace)
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { default: { model: 'fixture/bot' } } }, { configDir: root })
  const runtime = new PiRuntimeService({ readConfig })
  let callId = 0
  vi.spyOn(runtime, 'launch').mockImplementation(async (spec, launchOptions) => {
    const callTool = (name: string, args: object) => fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, {
      method: 'POST',
      headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
      body: JSON.stringify({ id: `call-${++callId}`, name, arguments: JSON.stringify(args) }),
    })
    await options.respond?.(spec, callTool)
    launchOptions?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0,
      record: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '核验完成' }] } } })
    return { runId: spec.runId, pid: 0, model: 'fixture/bot', subscribe: () => () => {}, kill: async () => {},
      wait: async () => ({ exitCode: 0, model: 'fixture/bot', reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false }) }
  })
  const tickets = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
  const rpc = new RpcRouter()
  registerTicketHandlers(rpc, tickets, runtime, readConfig)
  const chat = tickets.chat!
  if (options.mockDispatch) {
    const internals = chat as unknown as { dispatch: (...args: unknown[]) => void }
    vi.spyOn(internals, 'dispatch').mockImplementation(() => {})
  }
  return { root, workspace, rpc, runtime, tickets, chat }
}

async function closeHarness(harness: Harness) {
  await harness.chat.stop()
  await harness.tickets.stop()
  await harness.runtime.shutdown()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(harness.root, { recursive: true, force: true })
}

async function createStory(rpc: RpcRouter, status: 'backlog' | 'in_progress' | 'done' = 'in_progress') {
  const story = await call(rpc, 'ticket.create', { type: 'story', title: '自动核验导出结果', story_fields: acceptance }) as TicketView
  if (status === 'in_progress') return call(rpc, 'ticket.transition', { key: story.key, to: 'in_progress' })
  if (status === 'done') return call(rpc, 'ticket.transition', { key: story.key, to: 'done' })
  return story
}

async function createTask(rpc: RpcRouter, parent?: string, storyAcIds?: string[]) {
  return call(rpc, 'ticket.create', { type: 'task', title: '完成导出实现', ...(parent && { parent }), ...(storyAcIds && { story_ac_ids: storyAcIds }) }) as Promise<TicketView>
}

async function completeTask(rpc: RpcRouter, task: TicketView) {
  await call(rpc, 'ticket.transition', { key: task.key, to: 'in_progress' })
  return call(rpc, 'ticket.transition', { key: task.key, to: 'done' }) as Promise<TicketView>
}

function storyChannel(workspace: string, key: string) {
  return new TicketChannel(join(resolveWrenyardStateRoot(), 'ticket-chats', workspaceHash(workspace), key), key)
}

it('ST-1 enqueues one idempotent Story verification trigger after linked task completion', async () => {
  const harness = await createHarness({ mockDispatch: true })
  try {
    const story = await createStory(harness.rpc)
    const linked = await createTask(harness.rpc, story.key, ['ac1'])
    const storyTaskDone = vi.spyOn(harness.chat, 'storyTaskDone')
    const done = await completeTask(harness.rpc, linked)
    expect(storyTaskDone).toHaveBeenCalled()
    const channel = storyChannel(harness.workspace, story.key)
    let pending = await channel.pending()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ kind: 'story.task_done', taskKey: linked.key, text: expect.stringContaining(linked.key) })

    await harness.chat.storyTaskDone(done)
    pending = await channel.pending()
    expect(pending).toHaveLength(1)

    const unlinked = await createTask(harness.rpc, story.key)
    await completeTask(harness.rpc, unlinked)
    expect(await channel.pending()).toHaveLength(1)

    const finishedStory = await createStory(harness.rpc, 'done')
    const finishedChild = await createTask(harness.rpc, finishedStory.key, ['ac1'])
    await completeTask(harness.rpc, finishedChild)
    expect(await storyChannel(harness.workspace, finishedStory.key).pending()).toEqual([])
  } finally {
    await closeHarness(harness)
  }
})

it('ST-2 lets the Story Bot mark an AC and keeps execution ticket tools separate', async () => {
  let storyKey = ''
  let storyToolResult = ''
  let executionTools: readonly string[] | undefined
  const harness = await createHarness({
    respond: async (spec, callTool) => {
      const key = spec.env?.WRENYARD_TICKET_KEY
      if (key === storyKey) storyToolResult = await (await callTool('ticket_story_ac_mark', { id: 'ac1', status: 'passed', note: '交付摘要与证据证明结果完整' })).text()
      else executionTools = spec.bot?.tools
    },
  })
  try {
    const story = await createStory(harness.rpc)
    storyKey = story.key
    const before = story.story_fields!.acceptance_criteria[0]!
    const linked = await createTask(harness.rpc, story.key, ['ac1'])
    await completeTask(harness.rpc, linked)
    await expect.poll(async () => (await call(harness.rpc, 'ticket.get', { key: story.key }) as TicketView).story_fields?.acceptance_criteria[0]?.status).toBe('passed')

    const after = await call(harness.rpc, 'ticket.get', { key: story.key }) as TicketView
    const criterion = after.story_fields!.acceptance_criteria[0]!
    expect(criterion).toMatchObject({ status: 'passed', checked_by: `story-bot:${story.key}`, note: '交付摘要与证据证明结果完整' })
    expect(criterion).toMatchObject({ given: before.given, when: before.when, then: before.then })
    expect(after.description).toContain('- [x] **AC1**')
    expect(storyToolResult).not.toContain('story_ac_unmet')

    const execution = await createTask(harness.rpc)
    await call(harness.rpc, 'ticket.chat.send', { key: execution.key, message: '读取当前单据' })
    expect(executionTools).toBeDefined()
    expect(executionTools).not.toContain('ticket_story_ac_mark')
  } finally {
    await closeHarness(harness)
  }
})

it('ST-2 returns story_ac_unmet when a linked task is still open', async () => {
  let storyKey = ''
  let toolResult = ''
  const harness = await createHarness({
    respond: async (spec, callTool) => {
      if (spec.env?.WRENYARD_TICKET_KEY === storyKey) toolResult = await (await callTool('ticket_story_ac_mark', { id: 'ac1', status: 'passed', note: '尝试核验' })).text()
    },
  })
  try {
    const story = await createStory(harness.rpc)
    storyKey = story.key
    const open = await createTask(harness.rpc, story.key, ['ac1'])
    await call(harness.rpc, 'ticket.transition', { key: open.key, to: 'in_progress' })
    const completed = await createTask(harness.rpc, story.key, ['ac1'])
    await completeTask(harness.rpc, completed)
    await expect.poll(() => toolResult).toContain('story_ac_unmet')
  } finally {
    await closeHarness(harness)
  }
})

it('ST-3 constrains Story verification prompts and exposes child acceptance ids', async () => {
  let storyKey = ''
  let system = ''
  let inspect = ''
  const harness = await createHarness({
    respond: async (spec, callTool) => {
      if (spec.env?.WRENYARD_TICKET_KEY !== storyKey) return
      system = spec.bot?.system ?? ''
      inspect = await (await callTool('ticket_inspect', {})).text()
    },
  })
  try {
    const story = await createStory(harness.rpc)
    storyKey = story.key
    const linked = await createTask(harness.rpc, story.key, ['ac1'])
    await completeTask(harness.rpc, linked)
    await expect.poll(() => system).toContain('Mark an acceptance criterion passed only when every non-cancelled task linked to it is done')
    expect(system).toContain('delivery summary plus evidence prove its expected Then result')
    expect(system).toContain('Never change Given, When or Then')
    expect(system).toContain('never close the Story')
    expect(inspect).toContain('"story_tasks"')
    expect(inspect).toContain(`"key":"${linked.key}"`)
    expect(inspect).toContain('"story_ac_ids":["ac1"]')
  } finally {
    await closeHarness(harness)
  }
})

it('ST-1 covers a completion event for an already done Story without enqueueing', async () => {
  const harness = await createHarness({ mockDispatch: true })
  try {
    const story = await createStory(harness.rpc, 'done')
    const child = await createTask(harness.rpc, story.key, ['ac1'])
    const done = await completeTask(harness.rpc, child)
    const channel = storyChannel(harness.workspace, story.key)
    await harness.chat.storyTaskDone(done)
    expect(await channel.pending()).toEqual([])
  } finally {
    await closeHarness(harness)
  }
})
