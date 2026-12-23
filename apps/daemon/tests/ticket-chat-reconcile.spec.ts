import * as fs from 'node:fs'
import { readFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import { workspaceHash } from '@wrenyard/paths'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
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
let runtime: PiRuntimeService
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
  runtime = new PiRuntimeService({ readConfig, resolveExecutable: launch })
  service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
  sessions = new TicketSessionService(workspace, service.engine.projects, runtime, readConfig)
  chat = new TicketChatService(service, runtime, sessions)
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
