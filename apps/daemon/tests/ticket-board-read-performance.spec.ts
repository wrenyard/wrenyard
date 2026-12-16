import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketSummary, TicketView } from '../lib/core/ticket/types.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) }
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
const ticketReads = () => vi.mocked(readFileSync).mock.calls.filter(([path]) =>
  typeof path === 'string' && path.startsWith(join(dir, 'TKT-')) && path.endsWith('.json')).length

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
  vi.mocked(readFileSync).mockClear()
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
