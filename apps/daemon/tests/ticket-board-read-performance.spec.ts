import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketActivityResult } from '@wrenyard/protocol/daemon'
import type { TicketSummary, TicketView } from '../lib/core/ticket/types.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { publishWrenyardEvent } from '../lib/events/event-bus.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, readFileSync: vi.fn(fs.readFileSync), readdirSync: vi.fn(fs.readdirSync), statSync: vi.fn(fs.statSync) }
})
vi.mock('node:fs/promises', async importOriginal => {
  const files = await importOriginal<typeof import('node:fs/promises')>()
  return { ...files, readFile: vi.fn(files.readFile) }
})

let root: string
let workspace: string
let dir: string
let rpc: RpcRouter
let stop: () => Promise<void>
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

const pathOf = (key: string) => join(dir, `${key}.json`)
const list = () => rpc.invoke('ticket.list', {}) as Promise<TicketSummary[]>
const view = (key: string) => rpc.invoke('ticket.get', { key }) as Promise<TicketView>
const ticketReads = () => vi.mocked(readFile).mock.calls.filter(([path]) =>
  typeof path === 'string' && path.startsWith(join(dir, 'TKT-')) && path.endsWith('.json')).length
const syncBoardCalls = () => [readFileSync, readdirSync, statSync].flatMap(api => (api as unknown as Mock).mock.calls)
  .map(call => String(call[0])).filter(path => path.startsWith(dir))

function seed(count: number, historyLength = 1) {
  const template = join(root, 'template')
  const { key } = TicketBoard.run(template, false, board => board.create({ title: 'Ticket 1', project: 'app', prefix: 'TKT', env: 'local-device' }))
  const first = JSON.parse(readFileSync(join(template, 'tickets', `${key}.json`), 'utf8'))
  mkdirSync(dir, { recursive: true })
  const history = Array.from({ length: historyLength }, (_, index) => ({ ...first.history[0], id: `h${index + 1}`, reason: 'Recorded decision. '.repeat(8) }))
  for (let index = 1; index <= count; index++) {
    const ticketKey = `TKT-${index}`
    writeFileSync(pathOf(ticketKey), JSON.stringify({ ...first, key: ticketKey, title: `Ticket ${index}`, history }))
  }
  vi.mocked(readFile).mockClear()
  return first
}

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'board-read-')))
  workspace = join(root, 'workspace')
  dir = join(workspace, 'tickets')
  const projects = join(workspace, 'projects', 'app')
  mkdirSync(projects, { recursive: true })
  writeFileSync(join(projects, 'app.wyproj'), JSON.stringify({ name: 'app', description: 'Fixture', hosts: { [hostname()]: root }, git: {} }))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, envName: 'local-device' }, { configDir: workspace })
  const budget = await fixedBudget()
  const runtime = new PiRuntimeService({ readConfig: config })
  const service = new TicketRouterService(workspace, config, budget, runtime)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, config)
  stop = async () => { await service.stop(); await runtime.shutdown(); budget.close() }
})

afterEach(async () => {
  await stop()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

// Source: on-demand ticket loading and daemon performance spec (2026-12-11), ST-1.
describe('Cached ticket read projections', () => {
  it('single-flights each projection and keeps request parameters isolated', async () => {
    seed(2)
    const boardReads = vi.spyOn(TicketBoard, 'read')
    const first = view('TKT-1')
    const second = view('TKT-1')
    await expect(second).resolves.toEqual(await first)
    expect(boardReads).toHaveBeenCalledTimes(1)

    await rpc.invoke('ticket.get', { key: 'TKT-1', scope: 'workspace' })
    expect(boardReads).toHaveBeenCalledTimes(2)

    await Promise.all([rpc.invoke('ticket.summaries', {}), rpc.invoke('ticket.summaries', {})])
    expect(boardReads).toHaveBeenCalledTimes(3)
    await rpc.invoke('ticket.activity', { limit: 1 })
    expect(boardReads).toHaveBeenCalledTimes(4)
    await rpc.invoke('ticket.activity', { limit: 2 })
    expect(boardReads).toHaveBeenCalledTimes(5)
  })

  it('invalidates projections after board, decision, and activity cursor changes', async () => {
    seed(1)
    const boardReads = vi.spyOn(TicketBoard, 'read').mockClear()
    const get = () => view('TKT-1')
    const summaries = () => rpc.invoke('ticket.summaries', {})
    const activity = () => rpc.invoke('ticket.activity', {})
    const event = (kind: string, key?: string) => publishWrenyardEvent({ id: kind, kind, source: 'test', severity: 'info', refs: {},
      data: { workspace, ...(key && { key }) }, occurredAt: new Date().toISOString() })

    await Promise.all([get(), summaries(), activity()])
    expect(boardReads).toHaveBeenCalledTimes(3)
    await rpc.invoke('ticket.update', { key: 'TKT-1', title: 'Updated' })
    await Promise.all([get(), summaries(), activity()])
    expect(boardReads).toHaveBeenCalledTimes(6)
    expect((await get()).title).toBe('Updated')

    await event('ticket.decision_changed', 'TKT-1')
    await Promise.all([get(), summaries(), activity()])
    expect(boardReads).toHaveBeenCalledTimes(9)

    const before = await activity()
    await rpc.invoke('ticket.activity.markRead', { lastReadAt: '2026-01-01T00:00:00.000Z' })
    const after = await rpc.invoke('ticket.activity', {}) as TicketActivityResult
    expect(boardReads).toHaveBeenCalledTimes(10)
    expect(after).not.toEqual(before)
    expect(after.readState?.lastReadAt).toBe('2026-01-01T00:00:00.000Z')
    await event('ticket.board_changed', 'TKT-1')
  })
})

// Source: on-demand ticket loading and daemon performance spec (2026-12-11), ST-1.
describe('Committed ticket board reads', () => {
  it('reuses the 600 parsed records across twenty RPC reads and reloads only the changed ticket', async () => {
    seed(600, 160)
    const cold = list()
    const concurrent = list()
    const [first, second] = await Promise.all([cold, concurrent])
    expect(first).toHaveLength(600)
    expect(second).toEqual(first)
    expect(ticketReads()).toBe(600)
    for (let index = 0; index < 20; index++) expect(await list()).toEqual(first)
    expect(ticketReads()).toBe(600)

    await rpc.invoke('ticket.update', { key: 'TKT-300', title: 'Updated by RPC' })
    expect((await list()).find(ticket => ticket.key === 'TKT-300')?.title).toBe('Updated by RPC')
    expect((await view('TKT-300')).history).toHaveLength(161)
    expect(ticketReads()).toBe(601)
    rmSync(pathOf('TKT-600'))
    expect(await list()).toHaveLength(599)
    expect(ticketReads()).toBe(601)
  })

  // Daemon nonblocking drain-first spec, principle 1: a poll scans the whole board many times.
  it('scans, reads and commits the board without a synchronous file call', async () => {
    seed(100)
    for (const api of [readFileSync, readdirSync, statSync]) (api as unknown as Mock).mockClear()
    expect(await TicketBoard.readLatest(workspace, board => board.list())).toHaveLength(100)
    expect(await TicketBoard.read(workspace, board => board.list())).toHaveLength(100)
    await TicketBoard.mutateAsync(workspace, board => board.update('TKT-7', { title: 'Committed' }, 'fixture'))
    expect(await TicketBoard.readLatest(workspace, board => board.view('TKT-7').title)).toBe('Committed')
    expect(syncBoardCalls()).toEqual([])
  })

  it('never replaces a commit with an older scan that finishes after it', async () => {
    seed(2)
    await list()
    const files = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const entered = deferred()
    const release = deferred()
    const path = pathOf('TKT-1')
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), title: 'Edited' }))
    // The scan reads the edited ticket, then waits while a commit replaces it.
    vi.mocked(readFile).mockImplementationOnce(async (...args: Parameters<typeof readFile>) => {
      const contents = await files.readFile(...args)
      entered.resolve()
      await release.promise
      return contents
    })
    const scan = TicketBoard.readLatest(workspace, board => board.view('TKT-1').title)
    await entered.promise
    await TicketBoard.mutateAsync(workspace, board => board.update('TKT-1', { title: 'Committed' }, 'fixture'))
    release.resolve()
    expect(await scan).toBe('Committed')
    const held = await TicketBoard.mutateAsync(workspace, () => TicketBoard.read(workspace, board => board.view('TKT-1').title))
    expect(held).toBe('Committed')
  })

  it('yields while loading a cold board snapshot before starting the write', async () => {
    seed(600, 2)
    let started = false
    const mutation = TicketBoard.mutateAsync(workspace, board => {
      started = true
      return board.list().length
    })
    await yieldToEventLoop()
    expect(started).toBe(false)
    await expect(mutation).resolves.toBe(600)
  })
  it('answers read RPCs while a write is waiting and keeps a failed transaction private', async () => {
    seed(2)
    expect(await list()).toHaveLength(2)
    const writing = deferred()
    const release = deferred()
    const background = TicketBoard.mutateAsync(workspace, async board => {
      board.update('TKT-1', { title: 'Uncommitted' }, 'fixture')
      board.update('TKT-2', { title: 'Also uncommitted' }, 'fixture')
      writing.resolve()
      await release.promise
      throw new Error('Failed background operation')
    })
    const failed = expect(background).rejects.toThrow('Failed background operation')
    try {
      await writing.promise
      expect(await rpc.invoke('router.status', {})).toMatchObject({ draining: false })
      expect((await list()).map(ticket => ticket.title)).toEqual(['Ticket 1', 'Ticket 2'])
      expect((await view('TKT-1')).title).toBe('Ticket 1')
    } finally { release.resolve(); await failed }
    expect((await list()).map(ticket => ticket.title)).toEqual(['Ticket 1', 'Ticket 2'])
  })

  it('waits asynchronously for a peer lock on a cold read and publishes journal replay as one version', async () => {
    seed(2)
    const lock = join(dir, '.lock')
    mkdirSync(lock)
    writeFileSync(join(lock, `owner.${process.ppid}.json`), JSON.stringify({ pid: process.ppid }))
    let settled = false
    const pending = list().finally(() => { settled = true })
    try {
      await yieldToEventLoop()
      expect(await rpc.invoke('router.status', {})).toMatchObject({ draining: false })
      expect(settled).toBe(false)
    } finally { rmSync(lock, { recursive: true, force: true }) }
    expect(await pending).toHaveLength(2)

    const records = Object.fromEntries(['TKT-1', 'TKT-2'].map(key => [`${key}.json`, { ...JSON.parse(readFileSync(pathOf(key), 'utf8')), title: 'Replayed' }]))
    writeFileSync(join(dir, '.transaction.json'), JSON.stringify(records))
    writeFileSync(pathOf('TKT-1'), JSON.stringify(records['TKT-1.json']))
    expect((await list()).map(ticket => ticket.title)).toEqual(['Replayed', 'Replayed'])
  })

  it('revalidates file replacement, project changes and invalid records through the read API', async () => {
    const first = seed(1)
    expect((await list())[0].delivery_target?.branch).toBe('main')
    const next = join(dir, 'replacement.json')
    writeFileSync(next, JSON.stringify({ ...first, title: 'Replacement' }))
    renameSync(next, pathOf('TKT-1'))
    writeFileSync(join(workspace, 'projects', 'app', 'app.wyproj'), JSON.stringify({
      name: 'app', description: 'Fixture', hosts: { [hostname()]: root }, git: { default_branch: 'trunk' },
    }))
    expect((await view('TKT-1'))).toMatchObject({ title: 'Replacement', delivery_target: { branch: 'trunk' } })
    writeFileSync(pathOf('TKT-1'), '{}')
    await expect(list()).rejects.toMatchObject({ data: { code: 'invalid_file' } })
    writeFileSync(pathOf('TKT-1'), JSON.stringify(first))
    expect((await list())[0].title).toBe(first.title)
  })
})
