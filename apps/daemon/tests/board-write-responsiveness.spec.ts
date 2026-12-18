import { lstat, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { pendingChannelEvents } from '../lib/core/ticket/channel-events.mts'
import { channelEventsPath } from '../lib/core/ticket/persistence.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { runGit } from '../lib/core/vcs/git.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { fixedBudget } from './resource-fixtures.ts'

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn(fs.rename) }
})
vi.mock('node:timers/promises', async original => {
  const timers = await original<typeof import('node:timers/promises')>()
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) }
})
vi.mock('../lib/core/vcs/git.mts', async original => ({ ...await original<typeof import('../lib/core/vcs/git.mts')>(), runGit: vi.fn() }))

const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let workspace: string
let dir: string
let rpc: RpcRouter
let service: TicketRouterService
let cleanup: () => Promise<void>

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'board-write-'))
  dir = join(workspace, 'tickets')
  vi.stubEnv('WRENYARD_STATE_HOME', join(workspace, 'state'))
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, envName: 'fixture', workspaceSync: { enabled: true } }, { configDir: workspace })
  const budget = await fixedBudget()
  const runtime = new PiRuntimeService({ readConfig: config })
  service = new TicketRouterService(workspace, config, budget, runtime)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, config)
  cleanup = async () => { await service.stop(); await runtime.shutdown(); budget.close() }
})

afterEach(async () => {
  await cleanup()
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  await rm(workspace, { recursive: true, force: true })
})

function call<M extends WrenyardMethod>(method: M, params: MethodParams<M>) {
  return rpc.invoke(method, params) as Promise<MethodResult<M>>
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function gate() {
  const entered = deferred()
  const release = deferred()
  return { entered: entered.promise, release: release.resolve, async wait() { entered.resolve(); await release.promise } }
}

function fsError(code: string) {
  return Object.assign(new Error(`Injected filesystem error: ${code}`), { code })
}

const ticketFile = (key: string) => join(dir, `${key}.json`)
const status = () => call('router.status', {})

it('serves the last committed version while a ticket write retries and notifies after release', async () => {
  const ticket = await call('ticket.create', { title: 'Pending work' })
  const before = await call('ticket.summaries', {})
  const retry = gate()
  vi.mocked(rename).mockImplementationOnce(async (from, to) => {
    // Allow lock publication, then inject the transient failure at ticket installation.
    await fs.rename(from, to)
    vi.mocked(rename).mockImplementationOnce(async (_from, target) => {
      expect(target).toBe(ticketFile(ticket.key))
      throw fsError('EPERM')
    })
  })
  vi.mocked(delay).mockImplementationOnce(async ms => {
    expect(ms).toBe(50)
    await retry.wait()
  })
  const notices: string[] = []
  const unsubscribe = getWrenyardEventBus().subscribe({ async handle(event) {
    if (event.kind !== 'ticket.status_changed' || event.data?.key !== ticket.key) return
    await expect(lstat(join(dir, '.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
    notices.push((await call('ticket.get', { key: ticket.key })).status)
  } })
  const write = call('ticket.transition', { key: ticket.key, to: 'blocked', reason: 'Waiting for review' })
  try {
    await retry.entered
    expect(await status()).toMatchObject({ draining: false })
    expect(await call('ticket.summaries', { revision: before.revision })).toEqual({ revision: before.revision })
    expect(notices).toEqual([])
  } finally { retry.release(); await write; unsubscribe() }
  expect(await call('ticket.summaries', { revision: before.revision })).toMatchObject({ rows: [{ key: ticket.key, status: 'blocked' }] })
  await vi.waitFor(() => expect(notices).toEqual(['blocked']))
})

it('replays an interrupted multi-ticket write before exposing the new revision and its channel event', async () => {
  const first = await call('ticket.create', { title: 'Existing dependency' })
  const before = await call('ticket.summaries', {})
  const replay = gate()
  let interrupted = false
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (basename(String(to)) === `${first.key}.json`) {
      if (!interrupted) { interrupted = true; throw fsError('EIO') }
      await replay.wait()
    }
    await fs.rename(from, to)
  })
  await expect(call('ticket.create', {
    title: 'Linked ticket', blocks: [first.key], sourceChannelId: 'fixture-channel',
  })).rejects.toThrow('Injected filesystem error')
  const journal = join(dir, '.transaction.json')
  const second = Object.keys(JSON.parse(await readFile(journal, 'utf8'))).find(name => name !== `${first.key}.json` && !name.startsWith('_'))!.slice(0, -5)
  expect(JSON.parse(await readFile(ticketFile(second), 'utf8'))).toHaveProperty('blocks', [first.key])
  await expect(lstat(channelEventsPath(dir))).rejects.toMatchObject({ code: 'ENOENT' })

  const reading = TicketBoard.readLatest(workspace, board => board.list())
  try {
    await replay.entered
    expect(await status()).toMatchObject({ draining: false })
    expect(await call('ticket.summaries', { revision: before.revision })).toEqual({ revision: before.revision })
    await expect(lstat(channelEventsPath(dir))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { replay.release(); await reading }
  expect(await call('ticket.summaries', { revision: before.revision })).toMatchObject({ rows: [
    { key: first.key, blockedBy: [second] }, { key: second, title: 'Linked ticket' },
  ] })
  expect(await call('ticket.get', { key: second })).toHaveProperty('blocks', [first.key])
  const events = await pendingChannelEvents(workspace)
  expect(events).toEqual([expect.objectContaining({ ticket: expect.objectContaining({ ticketKey: second }) })])
  await expect(lstat(journal)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('keeps an upload retryable and serves reads before its attachment is installed', async () => {
  const ticket = await call('ticket.create', { title: 'Notes' })
  const data = Buffer.from('Supporting notes\n')
  const { token, id } = await call('ticket.attachment.upload', { name: 'notes.txt', data: data.toString('base64') })
  const install = gate()
  let fail = true
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (String(to).includes(`${sep}attachments${sep}`)) {
      if (fail) throw fsError('EIO')
      await install.wait()
    }
    await fs.rename(from, to)
  })
  const comment = () => call('ticket.comment', { key: ticket.key, body: 'See notes', uploads: [token] })
  await expect(comment()).rejects.toThrow('Injected filesystem error')
  fail = false
  const posting = comment()
  try {
    await install.entered
    expect(await status()).toMatchObject({ draining: false })
    expect((await call('ticket.get', { key: ticket.key })).comments).toEqual([])
    await expect(comment()).rejects.toMatchObject({ data: { code: 'uploads_busy' } })
  } finally { install.release(); await posting }
  const saved = await call('ticket.get', { key: ticket.key })
  expect(saved.attachments).toMatchObject([{ id, bytes: data.length }])
  expect(saved.comments).toHaveLength(1)
  await expect(comment()).rejects.toMatchObject({ data: { code: 'upload_expired' } })
})

function gitOk(stdout = '') { return { code: 0, stdout, stderr: '' } }

function workspaceGit(options: { branch: () => string; counts: string; staged?: string; fetch?: () => Promise<void>; merge?: () => Promise<void> }) {
  const calls: string[] = []
  const remote = 'a'.repeat(40)
  vi.mocked(runGit).mockImplementation(async (_cwd, args) => {
    const [command, ...rest] = args.slice(args[2] === '--no-optional-locks' ? 3 : 2)
    calls.push(command)
    switch (command) {
      case 'rev-parse':
        if (rest[0] === '--verify') return gitOk(`${remote}\n`)
        return gitOk(`true\n\n${rest.filter((_, index) => rest[index - 1] === '--git-path').map(name => `.git/${name}`).join('\n')}\n`)
      case 'symbolic-ref': return gitOk(`refs/heads/${options.branch()}\n`)
      case 'remote': return gitOk('fixture-origin\n')
      case 'diff': return gitOk(options.staged)
      case 'ls-files': return gitOk()
      case 'status': return gitOk()
      case 'add': return gitOk()
      case 'fetch': await options.fetch?.(); return gitOk()
      case 'rev-list': return gitOk(options.counts)
      case 'merge': await options.merge?.(); return gitOk()
      default: throw new Error(`Unexpected Git command: ${command}`)
    }
  })
  return calls
}

it('serves the committed snapshot while Git integrates under the board lock and refreshes before notifying', async () => {
  const ticket = await call('ticket.create', { title: 'Local version' })
  const before = await call('ticket.summaries', {})
  const merging = gate()
  workspaceGit({ branch: () => 'main', counts: '0 1', merge: async () => {
    const incoming = JSON.parse(await readFile(ticketFile(ticket.key), 'utf8'))
    await writeFile(ticketFile(ticket.key), JSON.stringify({ ...incoming, title: 'Integrated version' }))
    await merging.wait()
  } })
  const seen: string[] = []
  const unsubscribe = getWrenyardEventBus().subscribe({ async handle(event) {
    if (event.source === 'workspace-sync' && event.data?.workspace === workspace) {
      const result = await call('ticket.summaries', { revision: before.revision })
      seen.push(result.rows![0].title)
    }
  } })
  const sync = service.workspaceSync.run()
  try {
    await merging.entered
    expect((await lstat(join(dir, '.lock'))).isDirectory()).toBe(true)
    expect(await status()).toMatchObject({ draining: false })
    expect(await call('ticket.summaries', { revision: before.revision })).toEqual({ revision: before.revision })
    expect(seen).toEqual([])
  } finally { merging.release(); await sync; unsubscribe() }
  expect(service.workspaceSync.status.result).toBe('synced')
  await vi.waitFor(() => expect(seen).toEqual(['Integrated version']))
})

it.each(['1 0', '1 1'])('leaves the switched branch and external staging alone after fetch (%s)', async counts => {
  const ticket = await call('ticket.create', { title: 'Unpublished ticket' })
  const fetching = gate()
  let branch = 'main'
  const commands = workspaceGit({ branch: () => branch, counts, staged: 'notes.txt\0', fetch: fetching.wait })
  const sync = service.workspaceSync.run()
  try {
    await fetching.entered
    await expect(lstat(join(dir, '.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
    branch = 'different-branch'
    expect(await status()).toMatchObject({ draining: false })
  } finally { fetching.release(); await sync }
  expect(service.workspaceSync.status).toMatchObject({ result: 'skipped', reason: expect.stringContaining('branch changed during fetch') })
  expect(commands.filter(command => ['add', 'restore', 'commit', 'rebase', 'merge', 'push'].includes(command))).toEqual([])
  expect((await call('ticket.get', { key: ticket.key })).title).toBe('Unpublished ticket')
})
