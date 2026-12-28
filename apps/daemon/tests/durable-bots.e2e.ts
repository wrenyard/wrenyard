import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WrenyardIpcClient } from '@wrenyard/control'
import { workspaceHash } from '@wrenyard/paths'
import type { ChannelMessage, ChannelRecord } from '@wrenyard/protocol/channel'
import type { RoutineRecord } from '@wrenyard/protocol/routine'
import type { TicketChatListResult } from '@wrenyard/protocol/workspace'
import type { LedgerEvent } from '@wrenyard/protocol/session'
import type { TicketSessionRef, TicketView } from '../lib/core/ticket/types.mts'
import { RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { ToolEffects } from '../lib/daemon/execution/tool-effects.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { processAlive } from './fake-pi.ts'
import { resourceFixtureEnv } from './resource-fixtures.ts'

// Full durable execution spec, DUR_3a–DUR_3e. Only Pi and host resource samples are scripted.
const PI = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const args = process.argv.slice(2)
if (args[0] === '--list-models') process.exit(0)
const arg = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
const prompt = args.at(-1)
if (args.includes('--no-session')) {
  fs.appendFileSync(path.join(process.env.TEST_BOT_ROOT, 'pi-calls.jsonl'), JSON.stringify({ prompt, args, pid: process.pid }) + '\n')
  console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Missing totals.' }], stopReason: 'stop' } }))
  process.exit(0)
}
const dir = arg('--session-dir') || process.env.PI_CODING_AGENT_SESSION_DIR
const resume = arg('--session')
fs.mkdirSync(dir, { recursive: true })
const selected = fs.readdirSync(dir).filter(name => name.endsWith(resume ? '_' + resume + '.jsonl' : '.jsonl')).sort().at(-1)
const continued = resume || args.includes('--continue') ? selected : undefined
const id = continued ? continued.split('_').at(-1).slice(0, -6) : 'pi-' + process.pid
const timestamp = new Date().toISOString()
const file = path.join(dir, continued || timestamp + '_' + id + '.jsonl')
const history = continued ? fs.readFileSync(file, 'utf8') : ''
const emit = record => console.log(JSON.stringify(record))
const save = record => fs.appendFileSync(file, JSON.stringify(record) + '\n')
let leaf = history.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).at(-1)?.id ?? null
// Pi saves a completed message to its session before it reports the message.
function saveMessage(role, content, extra = {}) {
  const data = { role, content, timestamp: Date.now(), ...extra }
  const id = require('node:crypto').randomBytes(4).toString('hex')
  save({ type: 'message', id, parentId: leaf, timestamp, message: data })
  leaf = id
  return data
}
const message = (role, content, extra) => emit({ type: 'message_end', message: saveMessage(role, content, extra) })
const text = value => [{ type: 'text', text: value }]
if (!continued) save({ type: 'session', version: 3, id, timestamp, cwd: process.cwd() })
emit({ type: 'session', id, timestamp })
emit({ type: 'turn_start' })
fs.appendFileSync(path.join(process.env.TEST_BOT_ROOT, 'pi-calls.jsonl'), JSON.stringify({ id, file, prompt, args, pid: process.pid }) + '\n')
message('user', text(prompt))
const wait = () => setInterval(() => {}, 1000)
const tool = async (id, name, args) => {
  const response = await fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST', headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id, name, arguments: JSON.stringify(args) }) })
  return { status: response.status, text: await response.text() }
}
async function run() {
  const mode = process.env.TEST_PI_MODE
  if (mode === 'hold') return wait()
  // Wrenyard stopped after Pi saved its answer and before Pi reported it or any result file was written.
  if (mode === 'saved') { saveMessage('assistant', text('Saved before the stop'), { stopReason: 'stop' }); return wait() }
  if (mode === 'create' || (mode === 'replay' && prompt.includes('Current message:') && prompt.includes('File one ticket'))) {
    const toolsExtension = args.find((value, index) => index > 0 && args[index - 1] === '--extension' && value.endsWith('tools.mjs'))
    const { default: register } = await import(pathToFileURL(toolsExtension).href)
    const tools = new Map()
    const allowed = arg('--tools').split(',')
    let active = allowed
    let start
    register({ registerTool: tool => tools.set(tool.name, tool), on: (event, handler) => { if (event === 'session_start') start = handler },
      getActiveTools: () => active, setActiveTools: names => { active = names.filter(name => allowed.includes(name)) } })
    start()
    if (mode === 'create') {
      await tools.get('load_tools').execute('load-ticket-tools', { groups: ['ticket_write'] })
      const call = { type: 'toolCall', id: 'create-ticket', name: 'ticket_create', arguments: { title: 'Export the report', project: 'reports' } }
      message('assistant', [call], { stopReason: 'toolUse' })
      await tools.get(call.name).execute(call.id, call.arguments).catch(() => {})
      return wait()
    }
    if (!active.includes('ticket_create')) throw new Error('The recovered wake lost its loaded tools')
    const result = await tool('create-ticket', 'ticket_create', { title: 'Do not create this duplicate', project: 'reports' })
    fs.writeFileSync(path.join(process.env.TEST_BOT_ROOT, 'tool-response.json'), JSON.stringify(result))
  }
  message('assistant', text('The request was processed.'), { stopReason: 'stop' })
  emit({ type: 'turn_end' })
  emit({ type: 'agent_end', messages: [] })
}
run().catch(error => { console.error(error); process.exitCode = 1 })
`

interface Invocation { id: string; file: string; prompt: string; args: string[]; pid: number }
interface StoredWake { id: string; inflight?: { run_id: string; started_at: string; finished?: true } }

let root: string, workspace: string, state: string, config: string, socket: string, kernel: string, registry: RunRegistry
const children = new Map<ChildProcess, Promise<unknown[]>>()

function readJson<T>(path: string): T { return JSON.parse(readFileSync(path, 'utf8')) }
function records<T>(path: string): T[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
}
const calls = () => records<Invocation>(join(root, 'pi-calls.jsonl'))
const queue = (botId = 'reports-bot') => readJson<{ bots: Record<string, { queue: StoredWake[] }> }>(kernel).bots[botId]?.queue ?? []

async function rpc<T>(method: string, params: object = {}): Promise<T> {
  const client = new WrenyardIpcClient({ path: socket })
  try { return await client.request<T>(method, params) } finally { client.close() }
}

async function daemon(mode: string, checkpoint?: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./durable-bot-crash-fixture.mts', import.meta.url)), '--config', config], {
    env: { ...process.env, ...resourceFixtureEnv, HOME: root, USERPROFILE: root, WRENYARD_CONFIG_HOME: root, WRENYARD_CONFIG: config,
      WRENYARD_WEB_PORT: '0', WRENYARD_WORKSPACE: workspace, WRENYARD_IPC_PATH: socket, WRENYARD_MIN_FREE_DISK_BYTES: '0',
      WRENYARD_STATE_HOME: state, PI_CODING_AGENT_DIR: join(root, 'pi-agent'), WRENYARD_SCOPE: undefined, WRENYARD_AGENT_ACTOR: undefined,
      WRENYARD_PI_BIN: join(root, 'pi'), TEST_BOT_ROOT: root, TEST_PI_MODE: mode, TEST_BOT_CHECKPOINT: checkpoint },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let log = ''
  child.stderr?.on('data', chunk => { log = (log + chunk).slice(-5000) })
  const closed = once(child, 'close')
  children.set(child, closed)
  expect((await Promise.race([once(child, 'message'), closed]))[0], log).toBe('ready')
  return child
}

async function stop(child: ChildProcess, signal: 'SIGKILL' | 'SIGTERM' = 'SIGKILL') {
  child.kill(signal)
  expect(await children.get(child)).toEqual(signal === 'SIGKILL' ? [null, signal] : [0, null])
}

async function channel() {
  const { channels } = await rpc<{ channels: ChannelRecord[] }>('channel.list')
  return channels.find(item => item.rootProject === 'reports')!
}

async function post(channelId: string, text: string, threadRootId?: string) {
  const { message } = await rpc<{ message: ChannelMessage }>(threadRootId ? 'channel.thread.reply' : 'channel.message.post', {
    channelId, authorKind: 'user', authorId: 'user', text, ...(threadRootId && { threadRootId }),
  })
  return message
}

const create = (title: string, type = 'task', project?: string) => rpc<TicketView>('ticket.create', { title, type, project, status: 'todo' })
const runsDir = () => join(state, 'bot-agents', createHash('sha256').update(workspace).digest('hex'), 'runs')
const runFiles = () => readdirSync(runsDir(), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => basename(entry.name)).sort()
const botReplies = async (channelId: string, threadRootId: string) =>
  (await rpc<{ replies: ChannelMessage[] }>('channel.thread.list', { channelId, threadRootId })).replies.filter(message => message.authorKind === 'bot').map(message => message.text)
const tickets = () => rpc<TicketView[]>('ticket.list', { type: ['task'] })

beforeEach(() => {
  vi.stubEnv('WRENYARD_SCOPE', undefined)
  vi.stubEnv('WRENYARD_AGENT_ACTOR', undefined)
  root = realpathSync(mkdtempSync(join(tmpdir(), 'durable-bot-')))
  workspace = join(root, 'workspace')
  state = join(root, 'state')
  config = join(root, 'config.json')
  socket = join('/tmp', `bot-${randomUUID().slice(0, 12)}.sock`)
  kernel = join(state, 'bot-agents', createHash('sha256').update(workspace).digest('hex'), 'kernel.json')
  registry = new RunRegistry({ WRENYARD_STATE_HOME: state })
  const project = join(workspace, 'projects', 'reports')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'reports.fmproj'), JSON.stringify({ name: 'reports', description: 'Reports project', hosts: { [hostname()]: root } }))
  writeFileSync(config, JSON.stringify({ workspace: { root: workspace }, service: { ipc: { path: socket } },
    router: { intervalMs: 3600000 }, models: { default: { model: 'fixture/model', reasoningEffort: 'low' } } }))
  writeFileSync(join(root, 'pi'), `#!${process.execPath}\n${PI}`, { mode: 0o700 })
})

afterEach(async () => {
  for (const [child, closed] of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
  children.clear()
  await registry.sweep()
  vi.unstubAllEnvs()
  rmSync(socket, { force: true })
  rmSync(root, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('Durable channel bot wakes', () => {
  it.each(['SIGKILL', 'SIGTERM'] as const)('DUR_3a resumes a wake interrupted by %s and dequeues it after delivery', async signal => {
    const first = await daemon('hold')
    const { id } = await channel()
    const request = await post(id, 'Review the report')
    await expect.poll(() => calls()).toHaveLength(1)
    const [original] = calls()
    const [wake] = queue()
    expect(wake.inflight).toMatchObject({ run_id: wake.id, started_at: expect.any(String) })
    // Pi logs the invocation before the daemon persists the session ID needed for an explicit resume.
    await expect.poll(() => registry.read(workspace, wake.id)).toMatchObject({ session: { id: original.id } })
    await stop(first, signal)
    const second = await daemon('reply', 'reply-posted')
    expect(await children.get(second)).toEqual([null, 'SIGKILL'])
    expect(calls()).toHaveLength(2)
    expect(calls()[1]).toMatchObject({ id: original.id, file: original.file, prompt: expect.stringContaining('Review the report') })
    expect(calls()[1].args).toEqual(expect.arrayContaining(['--session', original.id]))
    expect(queue()[0].inflight?.run_id).toBe(`${wake.id}-r1`)
    expect(processAlive(original.pid)).toBe(false)
    await daemon('reply')
    await expect.poll(() => queue()).toEqual([])
    expect(calls()).toHaveLength(2)
    expect(await botReplies(id, request.id)).toEqual(['The request was processed.'])
    expect(await registry.read(workspace, wake.id)).toBeUndefined()
    expect(await registry.read(workspace, `${wake.id}-r1`)).toBeUndefined()
  }, 30_000)

  it.each(['tool-finished', 'tool-started'] as const)('DUR_3b/3c repairs and replays the %s ticket result without repeating the mutation', async checkpoint => {
    const bots = join(workspace, 'bots')
    mkdirSync(bots)
    await createBotDirectory(join(bots, 'helper'), { name: 'Helper', body: 'Handle routine requests.' }, true, { agent: true })
    const first = await daemon('create', checkpoint)
    await post((await channel()).id, 'File one ticket')
    expect(await children.get(first)).toEqual([null, 'SIGKILL'])
    const [original] = calls()
    const [wake] = queue()
    const effects = new ToolEffects(workspace, wake.id, { WRENYARD_STATE_HOME: state })
    expect((await effects.read()).get(effects.key('create-ticket'))?.state).toBe(checkpoint === 'tool-finished' ? 'finished' : 'started')
    await daemon('replay')
    await expect.poll(() => queue()).toEqual([])
    const response = readJson<{ status: number; text: string }>(join(root, 'tool-response.json'))
    const repair = records<{ message?: unknown }>(original.file).map(row => row.message).find(row =>
      (row as { toolCallId?: string } | undefined)?.toolCallId === 'create-ticket')
    expect(repair).toMatchObject({ role: 'toolResult', toolName: 'ticket_create', isError: checkpoint === 'tool-started',
      content: [{ type: 'text', text: response.text }] })
    if (checkpoint === 'tool-finished') {
      expect(response.status).toBe(200)
      const [ticket] = await tickets()
      expect(await tickets()).toHaveLength(1)
      expect(JSON.parse(response.text)).toMatchObject({ key: ticket.key, title: 'Export the report' })
    } else {
      expect(response).toMatchObject({ status: 400, text: expect.stringMatching(/stopped while.*Inspect the current state/) })
      expect(await tickets()).toEqual([])
    }
    await expect.poll(() => queue()).toEqual([])
    expect(calls().filter(call => call.prompt.includes('Current message:') && call.prompt.includes('File one ticket'))).toHaveLength(2)
    expect((await effects.read()).size).toBe(0)
  }, 30_000)

  // Unified Bot and Worker messaging spec, UBW_6a.
  it('recovers an in-flight ticket chat and its queued instruction after a hard daemon stop', async () => {
    const first = await daemon('hold')
    const ticket = await create('Durable ticket conversation')
    const request = rpc('ticket.chat.send', { key: ticket.key, message: 'Verify the original details' }).catch(error => error)
    await expect.poll(() => calls().length).toBe(1)
    const launched = calls()[0]!
    const { turn } = readJson<{ turn: { id: string } }>(join(state, 'ticket-chats', workspaceHash(workspace), ticket.key, 'bot.json'))
    await expect.poll(() => registry.read(workspace, turn.id)).toMatchObject({ owner: { kind: 'ticket-bot', ref: ticket.key }, session: { id: launched.id } })
    const second = rpc('ticket.chat.send', { key: ticket.key, message: 'Also check the revised details' }).catch(error => error)
    await expect.poll(() => rpc<TicketChatListResult>('ticket.chat.list', { key: ticket.key }).then(result => result.messages)).toContainEqual(
      expect.objectContaining({ authorKind: 'user', text: 'Also check the revised details' }),
    )
    expect(calls()).toHaveLength(1)
    await stop(first)
    await Promise.all([request, second])
    await daemon('reply')
    await expect.poll(() => rpc<TicketChatListResult>('ticket.chat.list', { key: ticket.key }).then(result => result.messages)).toEqual(expect.arrayContaining([
      expect.objectContaining({ authorKind: 'user', text: 'Verify the original details' }),
      expect.objectContaining({ authorKind: 'user', text: 'Also check the revised details' }),
      expect.objectContaining({ authorKind: 'bot', text: 'The request was processed.' }),
    ]))
    await expect.poll(() => calls().length).toBe(3)
    expect(calls().map(call => [call.id, call.file])).toEqual(Array(3).fill([launched.id, launched.file]))
    expect(calls()[1].prompt).toContain('Continue the interrupted ticket turn')
    expect(calls()[2].prompt).toContain('Also check the revised details')
    expect(readFileSync(launched.file, 'utf8').split('Verify the original details')).toHaveLength(2)
    expect(processAlive(launched.pid)).toBe(false)
  }, 30_000)

  // Source: Wrenyard V2 pi native session transcript spec, section 10 case 5 (Bot part).
  it('writes only the result beside channel and routine Bot turns (no event copy)', async () => {
    const bots = join(workspace, 'bots')
    mkdirSync(bots)
    await createBotDirectory(join(bots, 'helper'), { name: 'Helper', body: 'Handle routine requests.' }, true, { agent: true })
    await daemon('reply')
    const { id } = await channel()
    const request = await post(id, 'Review the report')
    const { routine } = await rpc<{ routine: RoutineRecord }>('routine.create', { botId: 'helper', prompt: 'Scheduled check', intervalMinutes: 60 })
    await rpc('routine.run', { id: routine.id })
    await expect.poll(() => botReplies(id, request.id)).toEqual(['The request was processed.'])
    await expect.poll(() => runFiles().filter(name => name === 'result.json')).toHaveLength(2)
    expect(runFiles()).toEqual(['events.jsonl', 'events.jsonl', 'result.json', 'result.json'])
  }, 30_000)

  // Source: Wrenyard V2 pi native session transcript spec, section 10 case 6 (Bot part).
  it('recovers a channel Bot answer from the native session after a stop before the result file, and relaunches a turn left unfinished (native session)', async () => {
    const first = await daemon('reply')
    const { id } = await channel()
    const request = await post(id, 'Review the report')
    await expect.poll(() => botReplies(id, request.id)).toEqual(['The request was processed.'])
    await stop(first, 'SIGTERM')
    // The next turn holds the user message only: the Bot resumes it with Pi instead of reusing the earlier answer.
    const second = await daemon('hold')
    await post(id, 'Export the totals', request.id)
    await expect.poll(() => calls()).toHaveLength(2)
    await stop(second)
    const third = await daemon('reply')
    await expect.poll(() => queue()).toEqual([])
    expect(calls()).toHaveLength(3)
    expect(calls()[1].id).not.toBe(calls()[0].id)
    expect(calls()[1].file).not.toBe(calls()[0].file)
    expect(calls()[1].args).not.toContain('--continue')
    expect(calls()[1].prompt).toContain('Review the report')
    expect(calls()[1].prompt).toContain('The request was processed.')
    expect(calls()[2]).toMatchObject({ file: calls()[1].file, prompt: expect.stringContaining('Wrenyard stopped while you were handling this Bot wake') })
    await stop(third, 'SIGTERM')
    // Pi saves its answer, then the daemon stops before Pi reports it or writes the result file.
    const fourth = await daemon('saved')
    await post(id, 'File the summary', request.id)
    await expect.poll(() => calls()).toHaveLength(4)
    await expect.poll(() => readFileSync(calls()[3]!.file, 'utf8')).toContain('Saved before the stop')
    await stop(fourth)
    await daemon('reply')
    await expect.poll(() => queue()).toEqual([])
    expect(calls()).toHaveLength(4)
    expect(await botReplies(id, request.id)).toEqual(['The request was processed.', 'The request was processed.', 'Saved before the stop'])
    // Both interrupted attempts and the turn recovered from the native session left no result file.
    expect(runFiles()).toEqual(['events.jsonl', 'events.jsonl', 'events.jsonl', 'events.jsonl', 'result.json', 'result.json'])
  }, 30_000)

  it('recovers an interrupted routine wake while a manual ticket session stays interrupted', async () => {
    const bots = join(workspace, 'bots')
    mkdirSync(bots)
    const botId = 'helper'
    await createBotDirectory(join(bots, botId), { name: 'Helper', body: 'Handle routine requests.' }, true, { agent: true })
    const first = await daemon('hold')
    const { routine } = await rpc<{ routine: RoutineRecord }>('routine.create', { botId, prompt: 'Scheduled check', intervalMinutes: 60 })
    await rpc('routine.run', { id: routine.id })
    await expect.poll(() => calls().map(call => call.prompt)).toEqual([expect.stringContaining('[wake:routine')])
    await rpc('routine.update', { id: routine.id, state: 'paused' })
    expect(queue(botId)).toMatchObject([{ inflight: { run_id: expect.any(String) } }])
    const ticket = await create('Manual inspection')
    await rpc('ticket.transition', { key: ticket.key, to: 'in_progress' })
    await rpc('ticket.session.start', { key: ticket.key, message: 'Inspect this manually' })
    await expect.poll(() => calls().map(call => call.prompt)).toEqual([expect.any(String), 'Inspect this manually'])
    await stop(first)
    await daemon('reply')
    await expect.poll(() => queue(botId)).toEqual([])
    expect(calls()[2]).toMatchObject({ id: calls()[0].id, file: calls()[0].file, prompt: expect.stringContaining('[wake:routine') })
    expect(calls()).toHaveLength(3)
    const { events } = await rpc<{ events: LedgerEvent[] }>('agent.events', { id: botId, afterSeq: 0 })
    expect(events).toEqual([])
    expect(await rpc<TicketSessionRef[]>('ticket.session.list', { key: ticket.key })).toMatchObject([{ kind: 'manual', status: 'interrupted' }])
  }, 30_000)
})
