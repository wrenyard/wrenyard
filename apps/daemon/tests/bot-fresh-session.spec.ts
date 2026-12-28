// Independent Bot Harness spec, section 6. Only the Pi execution boundary is scripted.
import type { ChannelMessage } from '@wrenyard/protocol/channel'
import type { RoutineRecord } from '@wrenyard/protocol/routine'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { buildPiArgs } from '../lib/daemon/execution/drivers/pi/pi-args.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { createScheduler, type Scheduler } from '../lib/daemon/services/scheduler.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerRoutineHandlers } from '../lib/server/handlers/routine.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let root: string, rpc: RpcRouter, channels: ChannelStore, kernel: BotAgentKernel, scheduler: Scheduler
let launches: AgentRunSpec[], errors: string[]
let beforeReply: (spec: AgentRunSpec) => void | Promise<void>
const ipc = { transport: 'ipc' }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bot-fresh-session-'))
  const stateRoot = join(root, 'state')
  const workspaceBotsDir = join(root, 'bots')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  await mkdir(workspaceBotsDir)
  await createBotDirectory(join(workspaceBotsDir, 'helper'), { name: 'Helper', body: '' }, true)
  await createBotDirectory(join(workspaceBotsDir, 'other'), { name: 'Other', body: '' })
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root }, models: { default: { model: 'fixture/bot' } } }, { configDir: root })
  const runtime = new AgentExecutor({ readConfig })
  launches = []
  errors = []
  beforeReply = () => {}
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    launches.push(spec)
    await beforeReply(spec)
    const replyText = `Reply to ${current(spec)}`
    // Echo the current input so the next wake can prove the actual reply was read from its ledger.
    options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: replyText })
    const model = 'fixture/bot'
    return { runId: spec.meta.runId, pid: 0, model, subscribe: () => () => {}, cancel: async () => {},
      result: Promise.resolve({ status: 'completed' as const, finalText: replyText, exitCode: 0, model, reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false }) }
  })
  channels = new ChannelStore({ workspaceRoot: root, stateRoot })
  rpc = new RpcRouter()
  kernel = createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir, deviceBotsDir: join(root, 'device'), stateDir: join(stateRoot, 'bots'),
    piRuntime: runtime, rpc, channels, log: (level, text) => { if (level === 'error') errors.push(text) } })
  scheduler = createScheduler({ statePath: join(stateRoot, 'routines.json'), workspaceRoot: root, wake: kernel.wakeRoutine, busy: kernel.routineBusy })
  registerProjectHandlers(rpc, { workspaceRoot: root })
  registerChannelHandlers(rpc, channels)
  registerAgentHandlers(rpc, { kernel })
  registerRoutineHandlers(rpc, { scheduler })
  await scheduler.prepare()
  await kernel.start()
})

afterEach(async () => {
  scheduler?.stop()
  await scheduler?.flush()
  await kernel?.stop()
  await rm(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

const current = ({ prompt }: AgentRunSpec) => {
  const marker = '\nCurrent message: '
  const start = prompt.indexOf(marker)
  return start === -1 ? prompt : prompt.slice(start + marker.length)
}
const history = ({ prompt }: AgentRunSpec): { text: string }[] => {
  const json = prompt.split('\n').find(line => line.startsWith('Recent messages: '))?.slice('Recent messages: '.length)
  return json ? JSON.parse(json) : []
}
const latest = () => launches.at(-1)!

async function idle() {
  await expect.poll(() => scheduler.ticking || kernel.busy || kernel.list().some(bot => bot.queued)).toBe(false)
  expect(errors).toEqual([])
}

function post(channelId: string, text: string, authorKind: 'user' | 'system' = 'user', threadRootId?: string) {
  return rpc.invoke(threadRootId ? 'channel.thread.reply' : 'channel.message.post', {
    channelId, text, authorKind, authorId: authorKind, ...(threadRootId && { threadRootId }),
  }) as Promise<{ message: ChannelMessage }>
}

async function routine(botId: string, prompt: string) {
  const { routine } = await rpc.invoke('routine.create', { botId, prompt, intervalMinutes: 60 }, ipc) as { routine: RoutineRecord }
  await rpc.invoke('routine.run', { id: routine.id }, ipc)
  await idle()
  return latest()
}

it('starts fresh channel and thread turns with their own prior messages even after activity in other conversations', async () => {
  const main = await channels.createChannel({ name: 'planning', ownerBotId: 'helper' })
  const other = await channels.createChannel({ name: 'design', ownerBotId: 'helper' })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  beforeReply = spec => current(spec).includes('Keep the blue label') ? held : undefined
  const { message: first } = await post(main.id, 'Keep the blue label')
  try {
    await expect.poll(() => launches.length).toBe(1)
    await post(other.id, 'Unrelated decision')
    await post(main.id, 'Which label did we choose?')
  } finally { release() }
  await idle()
  const firstLaunch = launches[0]
  expect(history(latest()).map(message => message.text)).toEqual(['Keep the blue label', expect.stringContaining('Reply to')])
  expect(latest().session?.storageDir).not.toBe(firstLaunch.session?.storageDir)
  expect(latest().prompt).not.toContain('Unrelated decision')
  await post(main.id, 'Discuss the label placement', 'user', first.id)
  await idle()
  await post(main.id, 'Confirm placement', 'user', first.id)
  await idle()
  expect(history(latest()).map(message => message.text)).toEqual(['Keep the blue label', 'Discuss the label placement', expect.stringContaining('Reply to')])
  expect(latest().prompt).not.toContain('Which label did we choose?')
  expect(new Set(launches.map(spec => spec.session?.storageDir)).size).toBe(launches.length)
  for (const spec of launches) expect(buildPiArgs({ spec, candidate: { model: 'fixture/bot', reasoningEffort: 'default' }, prompt: spec.prompt, systemPrompt: spec.systemPrompt, sessionDir: spec.session?.storageDir })).not.toContain('--continue')
})

it('reads private and group ledgers separately and gives each routine the history of its destination', async () => {
  await rpc.invoke('agent.wake', { id: 'helper', text: 'Private label' }, ipc)
  await idle()
  const first = latest()
  await rpc.invoke('agent.wake', { id: 'other', text: 'Other bot private label' }, ipc)
  await idle()
  await rpc.invoke('agent.group.send', { text: '@helper Group label' }, ipc)
  await idle()
  expect(history(latest())).toEqual([])
  await rpc.invoke('agent.group.send', { text: '@helper Group follow-up' }, ipc)
  await idle()
  expect(history(latest()).map(message => message.text)).toEqual(['@helper Group label', 'Reply to [wake:user] @helper Group label'])
  await rpc.invoke('agent.wake', { id: 'helper', text: 'What did we discuss privately?' }, ipc)
  await idle()
  expect(history(latest()).map(message => message.text)).toEqual(['Private label', 'Reply to [wake:user] Private label'])
  expect(latest().session?.storageDir).not.toBe(first.session?.storageDir)
  const named = await routine('helper', 'Review the private label')
  expect(current(named)).toMatch(/\[wake:routine .*\] Review the private label/)
  expect(history(named).map(message => message.text)).toEqual([
    'Private label', 'Reply to [wake:user] Private label', 'What did we discuss privately?', 'Reply to [wake:user] What did we discuss privately?',
  ])

  await channels.reconcileProjectChannels(['reports'])
  await kernel.ensureProjectBot('reports')
  const project = (await channels.getChannelByRootProject('reports'))!
  const { message: main } = await post(project.id, 'Main report decision', 'system')
  await post(project.id, 'Thread-only report details', 'system', main.id)
  const scheduled = await routine(project.ownerBotId, 'Review the project report')
  expect(current(scheduled)).toMatch(/\[wake:routine .*\] Review the project report/)
  expect(history(scheduled).map(message => message.text)).toEqual(['Main report decision'])
})

it.each([{ size: 5, retained: 11 }, { size: 3_900, retained: 3 }, { size: 3_900, retained: 0, oversizedRoot: true }])(
  'keeps whole history messages within both limits (%j)', async ({ size, retained, oversizedRoot }) => {
    const { id } = await channels.createChannel({ name: 'review', ownerBotId: 'helper' })
    const rootText = oversizedRoot ? 'R'.repeat(20_000) : 'Keep this thread root'
    const { message: thread } = await post(id, rootText, 'system')
    const older = Array.from({ length: 30 }, (_, index) => `${index + 1}: ${'x'.repeat(size)}`)
    for (const text of older) await post(id, text, 'system', thread.id)
    const input = 'Current input ' + 'y'.repeat(17_000)
    await post(id, input, 'user', thread.id)
    await idle()
    const spec = latest()
    const expected = retained ? older.slice(-retained) : []
    expect(history(spec).map(message => message.text)).toEqual([rootText, ...expected])
    expect(spec.prompt).toContain(`\nOmitted ${older.length - retained} older messages.\n`)
    expect(JSON.parse(current(spec))).toMatchObject({ text: input })
    if (!oversizedRoot) expect(JSON.stringify(history(spec)).length).toBeLessThanOrEqual(16_000)
  },
)
