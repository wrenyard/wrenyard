import * as fs from 'node:fs'
import { readFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import { workspaceHash } from '@wrenyard/paths'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { TicketChannel } from '../lib/daemon/services/ticket-channel.mts'
import { TicketChatService } from '../lib/daemon/services/ticket-chat-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { fixedBudget } from './resource-fixtures.ts'

vi.mock('node:fs', async importOriginal => {
  const files = await importOriginal<typeof import('node:fs')>()
  return { ...files, existsSync: vi.fn(files.existsSync), readFileSync: vi.fn(files.readFileSync), readdirSync: vi.fn(files.readdirSync) }
})
vi.mock('node:fs/promises', async importOriginal => {
  const files = await importOriginal<typeof import('node:fs/promises')>()
  return { ...files, readFile: vi.fn(files.readFile) }
})

let root: string
let chats: string
let keys: string[]
let service: TicketRouterService
let runtime: AgentExecutor
let chat: TicketChatService
let sessions: TicketSessionService
const launch = vi.fn(async () => { throw new Error('Unexpected Pi launch') })
const channel = (key: string) => new TicketChannel(join(chats, key), key)

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'chat-reconcile-')))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  const workspace = join(root, 'workspace')
  const project = join(workspace, 'projects', 'sample')
  fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(join(project, 'sample.wyproj'), JSON.stringify({ name: 'sample', description: 'Sample', hosts: { [hostname()]: root }, git: {} }))
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: workspace })
  runtime = new AgentExecutor({ readConfig, resolveExecutable: launch })
  service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
  sessions = new TicketSessionService(workspace, service.engine.projects, runtime, readConfig)
  chat = new TicketChatService(service, runtime, sessions)
  service.chat = service.engine.ticketBot = chat
  chats = join(root, 'state', 'ticket-chats', workspaceHash(workspace))
  keys = TicketBoard.run(workspace, false, board => ['First', 'Second', 'Third'].map(title => board.create({ title, project: 'sample' }).key))
  for (const key of keys) await channel(key).save({ ...channel(key).binding(), generation: 1 })
})

afterEach(async () => {
  await chat.stop()
  await service.stop()
  await runtime.shutdown()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

it.each(['close', 'cancelled'] as const)('retires the local Bot on %s and starts fresh on reopen', async status => {
  const [key, other] = keys
  const dir = channel(key).dir
  const archive = join(chats, `${key}.jsonl`)
  const tickets = join(service.workspace, 'tickets')
  const files = fs.readdirSync(tickets, { recursive: true }).sort()
  await chat.freezeBot()
  await chat.receiveHumanMessage(key, 'before', 'Keep this discussion')
  for (const name of ['pi', 'turns', 'fact-packs', 'reviews']) fs.mkdirSync(join(dir, name))
  const history = fs.readFileSync(archive, 'utf8')
  expect(fs.readdirSync(dir).sort()).toEqual(['bot.json', 'fact-packs', 'pi', 'reviews', 'triggers.jsonl', 'turns'])
  const ticket = status === 'close' ? await service.operations['ticket.close']({ key, resolution: 'wontfix' })
    : await service.operations['ticket.transition']({ key, to: status })
  expect(ticket.status).toBe('cancelled')
  expect(fs.existsSync(dir)).toBe(false)
  expect(fs.existsSync(channel(other).dir)).toBe(true)
  expect((await chat.list(key)).messages).toContainEqual(expect.objectContaining({ text: 'Keep this discussion' }))
  await expect(chat.send(key, 'Too late')).rejects.toThrow('closed')
  await expect(service.operations['ticket.rework']({ key, text: 'Too late' })).rejects.toMatchObject({ code: 'invalid_transition' })
  await chat.receiveHumanMessage(key, 'late', 'Delayed reply')
  expect(fs.existsSync(dir)).toBe(false)
  expect(fs.readFileSync(archive, 'utf8')).toBe(history)
  await service.operations['ticket.reopen']({ key })
  expect(channel(key).binding().generation).toBe(0)
  expect(await channel(key).pending()).toMatchObject([{ kind: 'ticket.reopened' }])
  expect(fs.readdirSync(dir)).toEqual(['triggers.jsonl'])
  expect(fs.existsSync(join(service.workspace, 'bots'))).toBe(false)
  expect(fs.readdirSync(tickets, { recursive: true }).sort()).toEqual(files)
})

it('interrupts a live turn and rejects its waiting chat request before returning from cancellation', async () => {
  const [key] = keys
  let started!: () => void, interrupted!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  const stopped = new Promise<void>(resolve => { interrupted = resolve })
  vi.spyOn(runtime, 'interrupt').mockImplementation(async () => interrupted())
  vi.spyOn(runtime, 'run').mockImplementation(async spec => ({
    runId: spec.meta.runId, pid: 0, model: 'test', subscribe: () => () => {}, cancel: async () => {},
    result: (async () => {
      started()
      await stopped
      return { status: 'cancelled' as const, finalText: '', exitCode: 1, model: 'test', reasoningEffort: 'default', outputStarted: false, timedOut: false, cancelled: true }
    })(),
  }))
  const reply = expect(chat.send(key, 'Check the changes')).rejects.toThrow('closed')
  await running
  await chat.receiveHumanMessage(key, 'next', 'Queued while busy')
  await service.operations['ticket.transition']({ key, to: 'cancelled' })
  await reply
  expect(runtime.interrupt).toHaveBeenCalledOnce()
  expect(runtime.run).toHaveBeenCalledOnce()
  expect(chat.hasActiveStages).toBe(false)
  expect(chat.settledAt(key)).toBeUndefined()
  expect((await chat.list(key)).activeRuns).toEqual([])
  expect(fs.existsSync(channel(key).dir)).toBe(false)
})

it('rejects manual completion without a merge and keeps the ticket Bot available', async () => {
  const { key } = await service.operations['ticket.create']({ title: 'Manual completion' })
  await service.operations['ticket.transition']({ key, to: 'in_progress' })
  await channel(key).save(channel(key).binding())
  await expect(service.operations['ticket.transition']({ key, to: 'done' })).rejects.toMatchObject({ code: 'invalid_transition' })
  await expect(service.operations['ticket.deliver']({ key })).rejects.toMatchObject({ code: 'missing_worktree' })
  expect(fs.existsSync(channel(key).dir)).toBe(true)
})

it('reconciles synced closures without replaying queued triggers or reviewer jobs', async () => {
  const [done, cancelled, open] = keys
  TicketBoard.run(service.workspace, false, board => {
    board.move(done, 'cancelled', 'local', undefined, 'duplicate', true)
    board.move(cancelled, 'cancelled', 'local')
  })
  for (const key of [done, cancelled]) {
    await channel(key).enqueue({ kind: 'ticket.updated', id: 'stale', changes: {} })
    const dir = join(channel(key).dir, 'reviews')
    fs.mkdirSync(dir)
    fs.writeFileSync(join(dir, `reviewer-${'a'.repeat(32)}.json`), JSON.stringify({ focus: 'code', factPack: 1 }))
  }
  const start = vi.spyOn(sessions, 'start')
  await chat.reconcile()
  expect(fs.readdirSync(chats)).toEqual([open])
  expect(chat.hasActiveStages).toBe(false)
  expect(start).not.toHaveBeenCalled()
  expect(launch).not.toHaveBeenCalled()
  await Promise.all([chat.cleanupClosed(done), chat.cleanupClosed(done)])
  expect(fs.readdirSync(chats)).toEqual([open])
})

// Daemon nonblocking drain-first spec, principle 1: every poll visits every ticket channel.
it('scans every ticket channel without a synchronous file call or a second look at a paused turn', async () => {
  const [paused, reviewed] = keys
  const resume = new Date(Date.now() + 3_600_000).toISOString()
  await channel(paused).save({ ...channel(paused).binding(), turn: { id: 'turn', triggers: [], factPack: 0,
    paused: { reason: 'upstream_paused', paused_at: new Date().toISOString(), resume_after: resume } as never } })
  const reviews = join(chats, reviewed, 'reviews')
  const id = `reviewer-${'a'.repeat(32)}`
  fs.mkdirSync(reviews, { recursive: true })
  fs.writeFileSync(join(reviews, `${id}.json`), JSON.stringify({ turn: 'turn', focus: 'code', question: 'Check.', factPack: 1, cwd: root }))
  fs.writeFileSync(join(reviews, `${id}.reported.json`), JSON.stringify({ id }))
  const start = vi.spyOn(sessions, 'start')
  const apis = [fs.existsSync, fs.readFileSync, fs.readdirSync] as unknown as Mock[]
  for (const api of apis) api.mockClear()
  vi.mocked(readFile).mockClear()
  await chat.reconcile()
  expect(apis.flatMap(api => api.mock.calls).map(([path]) => String(path)).filter(path => path.startsWith(chats))).toEqual([])
  const bindings = vi.mocked(readFile).mock.calls.map(([path]) => String(path)).filter(path => path.endsWith('bot.json'))
  expect(bindings.sort()).toEqual(keys.map(key => join(chats, key, 'bot.json')).sort())
  expect(chat.hasActiveStages).toBe(false)
  expect(start).not.toHaveBeenCalled()
})

it('returns the binding saved while an older version was being read', async () => {
  const [key] = keys
  const files = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(readFile).mockImplementationOnce(async (...args: Parameters<typeof readFile>) => {
    const stale = await files.readFile(...args)
    await channel(key).save({ ...channel(key).binding(), generation: 2 })
    return stale
  })
  expect((await channel(key).readBinding()).generation).toBe(2)
})
