// Source: on-demand ticket loading spec, Web summary and delta protocol.
import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts'
import type { WatchListener, WatchOptionsWithStringEncoding } from 'node:fs'
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as acceptance from '../lib/core/router/acceptance.mts'
import { CiExecution } from '../lib/core/router/ci.mts'
import { ticketLiveStage } from '../lib/core/router/live-stage.mts'
import * as registry from '../lib/daemon/execution/run-registry.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { fixedBudget } from './resource-fixtures.ts'

// macOS can batch directory events for seconds. Watch the existing files via
// kqueue too, so both listeners are attached before the update and deletion.
let ticketWatchListener: WatchListener<string> | undefined
let suppressRealTicketWatch = false
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const { EventEmitter } = await import('node:events')
  return { ...fs, watch(path: string, options: WatchOptionsWithStringEncoding, listener: WatchListener<string>) {
    if (path === join(workspace, 'tickets') && suppressRealTicketWatch) {
      ticketWatchListener = listener
      return Object.assign(new EventEmitter(), { close() {} })
    }
    const directory = fs.watch(path, options, listener)
    if (path !== join(workspace, 'tickets')) return directory
    ticketWatchListener = listener
    if (process.platform === 'darwin') {
      for (const name of fs.readdirSync(path)) {
        if (!name.endsWith('.json')) continue
        const file = fs.watch(join(path, name), options, listener)
        directory.once('close', () => file.close())
      }
    }
    return directory
  } }
})

let workspace: string
let rpc: RpcRouter
let runtime: AgentExecutor
let service: TicketRouterService
let channels: ChannelStore
const errors: unknown[] = []
function observeBoard(changed: (key?: string) => void) {
  return getWrenyardEventBus().subscribe({ handle(event) {
    if (event.kind === 'ticket.board_changed' && event.data?.workspace === workspace) changed(event.data.key as string | undefined)
  } })
}

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'ticket-summaries-'))
  const stateRoot = join(workspace, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, envName: 'alpha' }, { configDir: workspace })
  runtime = new AgentExecutor({ readConfig })
  channels = new ChannelStore({ workspaceRoot: workspace, stateRoot, envName: () => 'alpha' })
  const bridge = new ChannelTicketBridge(workspace, channels, error => errors.push(error))
  service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime, bridge)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, readConfig)
  registerChannelHandlers(rpc, channels, bridge)
})

afterEach(async () => {
  ticketWatchListener = undefined
  suppressRealTicketWatch = false
  await service.stop()
  await rm(workspace, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  expect(errors.splice(0)).toEqual([])
})

function call<M extends WrenyardMethod>(method: M, params: MethodParams<M>) {
  return rpc.invoke(method, params) as Promise<MethodResult<M>>
}

it('returns a bounded summary for a long review and sends only changed rows and removals to an older revision', async ({ onTestFinished }) => {
  const long = 'Detailed review findings. '.repeat(2500)
  const a = await call('ticket.create', { title: 'Review export', project: 'demo', description: long })
  const b = await call('ticket.create', { title: 'Remove import' })
  const sha = 'a'.repeat(40)
  TicketBoard.run(workspace, false, board => {
    board.claim(a.key, { todo_id: '1234abcd', worktree_id: '1234abcd', branch: 'wrenyard/sample' })
    board.handoff(a.key, sha)
    board.recordReview(a.key, sha, reviewIntentHash(board.view(a.key)), {
      whatChanged: long, whatVerified: long, reason: long, decisionNeeded: true,
    }, [])
    board.addSession(a.key, { kind: 'reviewer', sessionId: 'review-session', model: 'test/model' }, 'local')
  })
  service.start(() => false, error => errors.push(error))
  const initial = await call('ticket.summaries', {})
  expect(initial.rows?.map(row => row.key)).toEqual([a.key, b.key])
  expect(initial.rows?.[0]).toMatchObject({ activeSessions: 1, activeKind: 'agent', reviewNeeded: true, title: 'Review export' })
  expect(initial.rows?.[1]).not.toHaveProperty('activeKind')
  const [legacy] = await call('ticket.list', {})
  const detail = await call('ticket.get', { key: a.key })
  expect(detail.live_stage).toMatchObject({ kind: 'reviewer', inspect: { kind: 'session', sessionId: 'review-session' } })
  expect(detail.description.startsWith('Detailed review findings.')).toBe(true)
  expect(detail.description.length).toBeGreaterThan(50_000)
  expect(detail.meta?.review_summary?.whatChanged).toContain('Detailed review findings.')
  expect(legacy.meta?.review_summary?.whatChanged.length).toBeGreaterThan(50_000)
  const wire = JSON.stringify(initial)
  expect(Buffer.byteLength(wire)).toBeLessThan(1000)
  expect(wire).not.toMatch(/review_summary|review-session|spec_tests|comments|history|Detailed review findings/)
  expect(await call('ticket.summaries', { revision: initial.revision })).toEqual({ revision: initial.revision })

  const changes = new Promise<string[]>(resolve => {
    const keys = new Set<string>()
    onTestFinished(observeBoard(key => {
      if (key) keys.add(key)
      if (keys.has(a.key) && keys.has(b.key)) resolve([...keys])
    }))
  })
  await call('ticket.update', { key: a.key, title: 'Export review revised' })
  await call('ticket.session.update', { key: a.key, sessionId: 'review-session', status: 'completed' })
  await unlink(join(workspace, 'tickets', `${b.key}.json`))
  expect(await changes).toEqual(expect.arrayContaining([a.key, b.key]))
  expect((await call('ticket.get', { key: a.key })).live_stage?.kind).not.toBe('reviewer')
  const updated = await call('ticket.summaries', { revision: initial.revision })
  expect(updated).toMatchObject({ rows: [{ key: a.key, title: 'Export review revised', activeSessions: 0 }], removed: [b.key] })
  expect(await call('ticket.summaries', { revision: updated.revision })).toEqual({ revision: updated.revision })
  expect(await call('ticket.summaries', { revision: 'expired:1' })).toEqual({ revision: updated.revision, rows: updated.rows })
  const scoped = await call('ticket.summaries', { keys: [b.key, a.key.toLowerCase()], revision: updated.revision })
  expect(scoped).toMatchObject({ rows: [{ key: a.key }] })
  expect(scoped).not.toHaveProperty('removed')
  expect(scoped.revision).not.toBe(updated.revision)
})

it('applies host ownership and reflects a channel decision resolving without a ticket write', async () => {
  await channels.reconcileProjectChannels(['demo'])
  const channel = (await channels.getChannelByRootProject('demo'))!
  const owned = await call('ticket.create', { project: 'demo', title: 'Pick output', env: 'alpha' })
  const foreign = await call('ticket.create', { project: 'demo', title: 'Foreign', env: 'beta' })
  const { message } = await call('channel.card.post', { channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
    card: { kind: 'decision', decisionId: 'output', ticketKey: owned.key, prompt: 'Pick output', options: [{ id: 'csv', label: 'CSV' }] } })
  const ownedOnly = await call('ticket.summaries', { ownerOnly: true, scope: 'workspace' })
  expect(ownedOnly.rows?.map(row => row.key)).toEqual([owned.key])
  expect((await call('ticket.summaries', { keys: [foreign.key] })).rows).toMatchObject([{ key: foreign.key, inboxVisible: false }])
  const attention = await call('ticket.summaries', { attentionOnly: true })
  expect(attention.rows).toMatchObject([{ key: owned.key, reviewNeeded: true, decision: { channelId: channel.id, messageId: message.id, cardIndex: 0 } }])
  const before = (await call('ticket.get', { key: owned.key })).updated_at
  await call('channel.card.action', { channelId: channel.id, messageId: message.id, optionId: 'csv', action: 'resolve_decision' })
  expect((await call('ticket.get', { key: owned.key })).updated_at).toBe(before)
  expect(await call('ticket.summaries', { attentionOnly: true, revision: attention.revision })).toMatchObject({ rows: [], removed: [owned.key] })
})

it('includes the ticket Bot in summary deltas only while it is typing', async () => {
  const { key } = await call('ticket.create', { title: 'Review totals' })
  const idle = await call('ticket.summaries', {})
  let release!: () => void
  const reply = new Promise<void>(resolve => { release = resolve })
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    await reply
    options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: 'Totals checked' })
    return { runId: spec.meta.runId, pid: 0, model: 'test/model', subscribe: () => () => {}, cancel: async () => {}, result: Promise.resolve({
      status: 'completed' as const, finalText: 'Totals checked', exitCode: 0, model: 'test/model', reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false,
    }) }
  })
  const answer = call('ticket.chat.send', { key, message: 'Check the totals' })
  try {
    await vi.waitFor(() => expect(service.chat?.isTyping(key)).toBe(true))
    const typing = await call('ticket.summaries', { revision: idle.revision })
    expect(typing.rows).toMatchObject([{ key, activeKind: 'bot', activeSessions: 0 }])
    expect((await call('ticket.get', { key })).live_stage).toMatchObject({ kind: 'ticket_bot', inspect: { kind: 'discussion' } })
    release()
    await answer
    const finished = await call('ticket.summaries', { revision: typing.revision })
    expect(finished.rows).toMatchObject([{ key }])
    expect(finished.rows?.[0]).not.toHaveProperty('activeKind')
  } finally { release() }
})

it('projects the current lease, scoped stages and retry deadlines without changing the ticket', async ({ onTestFinished }) => {
  const { key } = await call('ticket.create', { project: 'demo', title: 'Verify changes', spec_tests: [
    { feature: 'Export', rule: 'Totals', example: 'Check sums', command: 'pnpm test', kind: 'example', status: 'pending' },
  ] })
  const id = '1234abcd'
  const branch = 'wrenyard/sample'
  const state = service.engine.state
  const get = () => call('ticket.get', { key })
  const ticket = await get()
  expect(ticket.live_stage).toBeUndefined()
  const now = Date.now()
  const started_at = new Date(now).toISOString()
  const planner = { sessionId: 'planning', kind: 'planner', status: 'running', createdAt: started_at, updatedAt: started_at, model: 'test/model' } as const
  expect(ticketLiveStage({ ...ticket, type: 'story', sessions: [planner] }, { now, ci: ticket.ci }))
    .toMatchObject({ kind: 'planner', inspect: { kind: 'session', sessionId: planner.sessionId } })
  TicketBoard.run(workspace, false, board => board.claim(key, { todo_id: id, worktree_id: id, branch }))
  state.writeTodo({ id, ticket_key: key, project: 'demo', status: 'verifying', attempt: 1, worktree_id: id, worktree_path: workspace,
    branch, base_sha: 'a'.repeat(40), candidate_commit: null, verified_commit: null, merged_commit: null, error: null, blocked_reason: null,
    created_at: started_at, updated_at: started_at, worker: { client: 'pi', model: 'test/model', reasoning_effort: 'low', pid: null,
      started_at, finished_at: started_at, exit_code: 0, result_file: join(workspace, 'result.json') } })
  state.writeSlot({ todo_id: id, ticket_key: key, attempt: 1, project: 'demo', started_at })
  const summary = async () => (await call('ticket.summaries', { keys: [key] })).rows?.[0]
  const before = await get()
  expect(before.live_stage?.kind).toBe('acceptance')
  expect(await summary()).toMatchObject({ activeKind: 'ci' })
  const boardEvents: (string | undefined)[] = []
  onTestFinished(observeBoard(changed => boardEvents.push(changed)))
  {
    using stage = state.enterStage(key, 'waiting_lock', '等待交付锁')
    expect((await get()).live_stage?.kind).toBe('waiting_lock')
    expect(await summary()).toMatchObject({ activeKind: 'system_wait', activeStage: 'waiting_lock' })
    for (const kind of ['preflight', 'rebase', 'merge', 'cleanup'] as const) {
      stage.move(kind, kind, 'main')
      expect((await get()).live_stage).toMatchObject({ kind, detail: 'main' })
      expect(await summary()).toMatchObject({ activeKind: 'preparing', activeStage: kind })
    }
  }
  expect(await get()).toEqual(before)
  expect(boardEvents).toEqual(Array(6).fill(key))
  const owner = vi.spyOn(registry, 'ownerAlive').mockResolvedValue(true)
  await state.writeCiProgress(state.readTodo(id), { owner: { pid: 123, started_at }, phase: 'integration', index: 0,
    item: { source: 'ticket', command: 'pnpm test' }, started_at })
  expect((await get()).live_stage).toMatchObject({ kind: 'spec_tests', started_at, inspect: { kind: 'ci', index: 0 } })
  expect(await summary()).toMatchObject({ activeKind: 'ci' })
  owner.mockResolvedValue(false)
  expect((await get()).live_stage?.kind).toBe('acceptance')
  await state.updateTodo(id, todo => { todo.infra_retry = { since: now, retry_at: now + 15_000, attempts: 2, code: 'EBUSY', detail: 'Busy' } })
  expect((await get()).live_stage?.kind).not.toBe('waiting_backoff')
  expect((await get()).live_stage?.label).not.toContain('基础设施退避')
  expect((await get()).run_state?.phase).toBe('cooking')
  const resume_after = new Date(now + 60_000).toISOString()
  await state.updateTodo(id, todo => {
    delete todo.infra_retry
    todo.paused = { reason: 'upstream_paused', phase: 'worker', pause_kind: 'upstream_quota', pause_detail: 'HTTP 429', paused_at: started_at, resume_after, count: 2, forced: false, elapsed_ms: 0 }
  })
  expect((await get()).live_stage).toMatchObject({ kind: 'waiting_backoff', phase: 'waiting', attempts: 2, retry_at: resume_after })
  expect(await summary()).toMatchObject({ activeKind: 'system_wait', activeStage: 'waiting_backoff', run_state: { phase: 'waiting' } })
  await state.updateTodo(id, todo => { todo.attempt++ })
  expect((await get()).live_stage?.kind).not.toBe('waiting_backoff')
  expect(await summary()).toMatchObject({ activeKind: 'preparing', activeStage: 'preflight' })
})

it('serves live stdout and stderr only for the active ticket, then reads the final receipt', async () => {
  const command = 'pnpm test'
  const ticket = await call('ticket.create', { title: 'Check results', project: 'demo', spec_tests: [
    { feature: 'Export', rule: 'Totals', example: 'Check sums', command, kind: 'example', status: 'pending' },
  ] })
  const { key } = ticket
  const other = await call('ticket.create', { title: 'Other' })
  vi.spyOn(registry, 'processIdentity').mockResolvedValue({ pid: process.pid, started_at: '' })
  const ci = new CiExecution(ticket, '1234abcd', 'integration', 'a'.repeat(40), workspace, { workspace, ref: key }, () => {})
  let uri = ''
  vi.spyOn(acceptance, 'runCommand').mockImplementation(async (_path, _cmd, _expect, _env, _timeout, _lease, _run, output) => {
    const detail = await call('ticket.get', { key })
    const item = detail.ci.items[0]
    uri = item.log_uri!
    expect(item.state).toBe('running')
    expect(detail.live_stage).toMatchObject({ kind: 'spec_tests', detail: command, started_at: item.started_at, inspect: { kind: 'ci', index: 0, log_uri: uri } })
    const log = () => call('ticket.ci.log', { key, uri })
    output!('out', 'checking')
    expect((await log()).chunks).toMatchObject([{ s: 'out', d: 'checking' }])
    output!('err', 'warning')
    expect((await log()).chunks).toMatchObject([{ s: 'out', d: 'checking' }, { s: 'err', d: 'warning' }])
    await expect(call('ticket.ci.log', { key: other.key, uri })).rejects.toMatchObject({ data: { code: 'invalid_ci_log' } })
    return { passed: true, exit: '0', output: 'checking', outputLength: 8, matched: true }
  })
  expect((await ci.execute({ source: 'ticket', command }, 1000)).passed).toBe(true)
  TicketBoard.run(workspace, false, board => board.recordCiRun(key, ci.run))
  const done = await call('ticket.get', { key })
  expect(done.live_stage).toBeUndefined()
  expect(done.ci.items[0]).toMatchObject({ state: 'passed', log_uri: uri })
  expect((await call('ticket.ci.log', { key, uri })).chunks).toHaveLength(2)
})

it('maps project CI after ticket commands and bounds the live page to recent output', async () => {
  const command = 'pnpm check'
  const dir = join(workspace, 'projects', 'demo')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'demo.wyproj'), JSON.stringify({ name: 'demo', description: 'CI fixture',
    hosts: { [hostname()]: workspace }, git: { default_branch: 'main' }, delivery: { checks: [{ command }] } }))
  const ticket = await call('ticket.create', { title: 'Check project CI', project: 'demo', spec_tests: [
    { feature: 'Export', rule: 'Totals', example: 'Check sums', command: 'pnpm test', kind: 'example', status: 'pending' },
  ] })
  const { key } = ticket
  vi.spyOn(registry, 'processIdentity').mockResolvedValue({ pid: process.pid, started_at: '' })
  const ci = new CiExecution(ticket, '1234abcd', 'integration', 'a'.repeat(40), workspace, { workspace, ref: key }, () => {}, 'main')
  let uri = ''
  vi.spyOn(acceptance, 'runCommand').mockImplementation(async (_path, _cmd, _expect, _env, _timeout, _lease, _run, output) => {
    output!('out', 'a'.repeat(300_000))
    output!('err', 'last line')
    const detail = await call('ticket.get', { key })
    expect(detail.live_stage).toMatchObject({ kind: 'project_ci', detail: command, inspect: { kind: 'ci', index: 1 } })
    expect((await call('ticket.summaries', {})).rows).toMatchObject([{ key, activeKind: 'ci' }])
    uri = detail.ci.items[1].log_uri!
    const page = await call('ticket.ci.log', { key, uri })
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(256 * 1024)
    expect(page.chunks.at(-1)).toMatchObject({ s: 'err', d: 'last line' })
    return { passed: true, exit: '0', output: 'last line', outputLength: 9, matched: true }
  })
  expect((await ci.execute({ source: 'project', command }, 1000)).passed).toBe(true)
  expect((await call('ticket.get', { key })).live_stage).toBeUndefined()
  await expect(call('ticket.ci.log', { key, uri })).rejects.toMatchObject({ data: { code: 'invalid_ci_log' } })
})

// Source: work queue recent completion spec.
it('reports the last entry into done as the completion time of a summary row', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const done = await call('ticket.create', { title: 'Delivered export' })
  const open = await call('ticket.create', { title: 'Open export' })
  const row = async (key: string) => (await call('ticket.summaries', { keys: [key] })).rows?.[0]
  vi.setSystemTime(new Date('2026-06-01T08:00:00Z'))
  await call('ticket.transition', { key: done.key, to: 'in_progress' })
  TicketBoard.run(workspace, false, board => recordMerge(board, done.key))
  expect(await row(done.key)).toMatchObject({ status: 'done', completed_at: '2026-06-01T08:00:00.000Z' })
  expect(await row(open.key)).not.toHaveProperty('completed_at')
  vi.setSystemTime(new Date('2026-06-01T09:00:00Z'))
  await call('ticket.reopen', { key: done.key, to: 'todo' })
  expect(await row(done.key)).not.toHaveProperty('completed_at')
  vi.setSystemTime(new Date('2026-06-01T10:00:00Z'))
  await call('ticket.transition', { key: done.key, to: 'in_progress' })
  TicketBoard.run(workspace, false, board => recordMerge(board, done.key))
  expect(await row(done.key)).toMatchObject({ completed_at: '2026-06-01T10:00:00.000Z' })
})

it('emits one board change per actual file update across split filesystem event batches', async () => {
  const first = await call('ticket.create', { title: 'First ticket' })
  const second = await call('ticket.create', { title: 'Second ticket' })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const events: (string | undefined)[] = []
  const stop = TicketBoard.watch(workspace, key => events.push(key), error => errors.push(error))
  try {
    expect(ticketWatchListener).toBeDefined()
    TicketBoard.run(workspace, false, board => {
      board.update(first.key, { title: 'First updated' }, 'local')
    })
    ticketWatchListener!('rename', `${first.key}.json`)
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(events).toEqual([first.key]))

    // A delayed duplicate batch for the same write must not emit another change.
    ticketWatchListener!('rename', `${first.key}.json`)
    ticketWatchListener!('rename', '.lock')
    await vi.advanceTimersByTimeAsync(100)
    await TicketBoard.readLatest(workspace, () => {})

    // A subsequent real change is still detected and emitted once.
    TicketBoard.run(workspace, false, board => {
      board.update(second.key, { title: 'Second updated' }, 'local')
    })
    ticketWatchListener!('rename', `${second.key}.json`)
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(events).toEqual([first.key, second.key]))
  } finally {
    stop()
  }
})

it('re-schedules deferred flushes even after emitting an earlier diff while a second write holds the board lock', async () => {
  const first = await call('ticket.create', { title: 'First ticket' })
  const second = await call('ticket.create', { title: 'Second ticket' })
  suppressRealTicketWatch = true
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const events: (string | undefined)[] = []
  const stop = TicketBoard.watch(workspace, key => events.push(key), error => errors.push(error))
  let releaseSecond: (() => void) | undefined
  let secondWrite: Promise<void> | undefined
  try {
    expect(ticketWatchListener).toBeDefined()
    TicketBoard.run(workspace, false, board => {
      board.update(first.key, { title: 'First committed' }, 'local')
    })
    let secondLocked!: () => void
    const lockHeld = new Promise<void>(resolve => { secondLocked = resolve })
    const lockGate = new Promise<void>(resolve => { releaseSecond = resolve })
    secondWrite = TicketBoard.mutateAsync(workspace, async board => {
      board.update(second.key, { title: 'Second under lock' }, 'local')
      secondLocked()
      await lockGate
    })
    await lockHeld

    // Both ticket events are consumed while the write lock for the second ticket is still held.
    ticketWatchListener!('rename', `${first.key}.json`)
    ticketWatchListener!('rename', `${second.key}.json`)
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => {
      expect(events).toEqual([first.key])
      expect(vi.getTimerCount()).toBe(1)
    })

    // After the lock releases with only a lock event (no new ticket json event), the second change must still emit once.
    releaseSecond!()
    await secondWrite
    secondWrite = undefined
    ticketWatchListener!('rename', '.lock')
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(events).toEqual([first.key, second.key]))
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    releaseSecond?.()
    await secondWrite?.catch(() => {})
    stop()
  }
})

it('does not establish the initial watch baseline from a deferred snapshot when observed is unset', async () => {
  const first = await call('ticket.create', { title: 'Initial first' })
  const second = await call('ticket.create', { title: 'Initial second' })
  await TicketBoard.invalidateSnapshot(workspace)
  suppressRealTicketWatch = true
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const events: (string | undefined)[] = []
  const stop = TicketBoard.watch(workspace, key => events.push(key), error => errors.push(error))
  let releaseLock: (() => void) | undefined
  let holdLock: Promise<void> | undefined
  try {
    expect(ticketWatchListener).toBeDefined()
    // Commit a change while observed is still unset, populating the board snapshot with the committed state.
    TicketBoard.run(workspace, false, board => {
      board.update(first.key, { title: 'Committed before first flush' }, 'local')
    })
    let lockAcquired!: () => void
    const lockHeld = new Promise<void>(resolve => { lockAcquired = resolve })
    const lockGate = new Promise<void>(resolve => { releaseLock = resolve })
    holdLock = TicketBoard.mutateAsync(workspace, async () => {
      lockAcquired()
      await lockGate
    })
    await lockHeld

    // The first flush sees a deferred snapshot that already includes the committed ticket.
    ticketWatchListener!('rename', `${first.key}.json`)
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
    expect(events).toEqual([])

    // Once the lock releases and a stable read succeeds, the committed change is notified once.
    releaseLock!()
    await holdLock
    holdLock = undefined
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(events).toEqual([first.key]))
    expect(vi.getTimerCount()).toBe(0)

    // The stable read established the baseline: a stale duplicate event for the first ticket does not re-emit.
    TicketBoard.run(workspace, false, board => {
      board.update(second.key, { title: 'Second updated after baseline' }, 'local')
    })
    ticketWatchListener!('rename', `${first.key}.json`)
    ticketWatchListener!('rename', `${second.key}.json`)
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(events).toEqual([first.key, second.key]))
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    releaseLock?.()
    await holdLock?.catch(() => {})
    stop()
  }
})
