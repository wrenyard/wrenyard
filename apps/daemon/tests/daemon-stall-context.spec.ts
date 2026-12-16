import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { stallContext, withRouterPhase } from '../lib/core/diagnostics/stall-context.mts'
import { acquireBoardLock, acquireBoardLockAsync, underLock } from '../lib/core/ticket/persistence.mts'
import { flushDaemonLog, writeDaemonLog } from '../lib/daemon/daemon-log.mts'
import { startEventLoopDelayMonitor } from '../lib/server/event-loop-monitor.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const log = vi.fn()
let now: number
let state: string
let stop: (() => void) | undefined

beforeEach(() => {
  log.mockClear()
  now = 0
  state = mkdtempSync(join(tmpdir(), 'stall-context-'))
})

afterEach(() => {
  stop?.()
  stop = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(state, { recursive: true, force: true })
})

function start() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] })
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const onWindow = vi.fn()
  stop = startEventLoopDelayMonitor({ log, onWindow, admission: () => ({ open: false, limit: 2, zone: 'brake', reason: 'cpu', changedAt: 0 }) })
  return onWindow
}

async function nextWindow() {
  now += 5_600
  await vi.advanceTimersByTimeAsync(5_000)
}

function events(message: string) {
  return log.mock.calls.filter(([, name]) => name === message).map(([, , meta]) => meta)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

it('correlates same-name requests and a released 250 ms lock with a late window, then reports suppression', async () => {
  const onWindow = start()
  const router = new RpcRouter({ onRequestEnd: log })
  const cancellation = new AbortController()
  const pending = deferred<[]>()
  const phase = deferred<void>()
  router.register('ticket.list', async (_params, _message, context) => {
    if (context) return pending.promise
    return []
  })
  cancellation.signal.addEventListener('abort', () => pending.reject(cancellation.signal.reason), { once: true })

  const running = router.invoke('ticket.list', { search: 'private-search-input' }, cancellation.signal)
  const finished = router.handleMessage({ jsonrpc: '2.0', id: 'private-request-id', method: 'ticket.list', params: { search: 'private-search-input' } })
  const reaping = withRouterPhase('reap', () => phase.promise)
  await expect(finished).resolves.toMatchObject({ result: [] })
  await router.handleMessage({ jsonrpc: '2.0', id: 0, method: 'private-unknown-method' })

  underLock(state, () => { now = 250 }, 'board.write')
  expect(events('slow board lock')).toEqual([expect.objectContaining({ owner: { pid: process.pid, operation: 'board.write' }, heldMs: 250, waitMs: 0, released: true, suppressed: 0 })])
  now = 5_600
  await vi.advanceTimersByTimeAsync(5_000)
  const [warning] = events('event loop delay high')
  expect(warning).toMatchObject({ windowMs: 5_600, timerLagMs: 600, rpcInFlight: 1, suppressed: 0,
    admission: { open: false, limit: 2, zone: 'brake' },
    active: [{ kind: 'rpc', method: 'ticket.list', durationMs: 5_600 }, { kind: 'phase', phase: 'reap' }],
    locks: [],
    recent: [{ kind: 'boardLock', owner: { pid: process.pid, operation: 'board.write' }, durationMs: 250 }, { kind: 'rpc', method: 'ticket.list' }],
  })
  expect(onWindow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    sequence: 1, sampledAt: 5_600, elapsedMs: warning.windowMs, lagMs: warning.timerLagMs, count: warning.count,
  }))
  expect(warning.active[0].token).not.toBe(warning.recent[1].token)

  const rejected = expect(running).rejects.toMatchObject({ code: -32603 })
  cancellation.abort(new Error('private-abort-reason'))
  await rejected
  phase.resolve()
  await reaping
  for (let window = 0; window < 6; window++) await nextWindow()
  expect(events('event loop delay high')).toEqual([warning, expect.objectContaining({ rpcInFlight: 0, active: [], recent: [], suppressed: 5 })])
  expect(onWindow.mock.calls.map(([window]) => window.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7])
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-|stall-context-/)
})

function observeBoardWait() {
  const observed = deferred<void>()
  const context = stallContext!
  const waitForBoardLock = context.waitForBoardLock.bind(context)
  vi.spyOn(context, 'waitForBoardLock').mockImplementation(operation => {
    const wait = waitForBoardLock(operation)!
    return { ...wait, observe(owner) { wait.observe(owner); observed.resolve() } }
  })
  return observed.promise
}

it('reports a live holder once, tracks a local competitor separately, and clears a failed transaction', async () => {
  start()
  const release = acquireBoardLock(state, 'board.write')
  const observed = observeBoardWait()
  const waiting = acquireBoardLockAsync(state, true, 'board.refresh')
  await observed
  now = 200
  await vi.advanceTimersByTimeAsync(200)
  expect(events('slow board lock')).toEqual([expect.objectContaining({ heldMs: 200, released: false, suppressed: 0 })])
  now = 5_600
  await vi.advanceTimersByTimeAsync(4_800)
  expect(events('event loop delay high')[0]).toMatchObject({
    locks: [{ kind: 'boardLock', owner: { pid: process.pid, operation: 'board.write' } }],
    waits: [{ kind: 'boardWait', operation: 'board.refresh', observedOwner: { pid: process.pid, operation: 'board.write' } }],
  })
  release()
  await vi.advanceTimersByTimeAsync(15)
  const releaseWaiter = await waiting
  await releaseWaiter()
  expect(events('slow board lock')).toHaveLength(1)

  expect(() => underLock(state, () => { now += 250; throw new Error('failed transaction') }, 'board.write')).toThrow('failed transaction')
  expect(events('slow board lock')).toHaveLength(1)
  now = 30_200
  underLock(state, () => { now += 250 }, 'board.write')
  expect(events('slow board lock')[1]).toMatchObject({ heldMs: 250, released: true, suppressed: 1 })
  for (let window = 0; window < 6; window++) await nextWindow()
  expect(events('event loop delay high').at(-1)).toMatchObject({ locks: [], waits: [] })
})

it('reports a legacy owner PID without inferring its operation, then clears a timed-out wait', async () => {
  start()
  mkdirSync(join(state, '.lock'))
  writeFileSync(join(state, '.lock', 'owner.json'), JSON.stringify({ pid: process.ppid }))
  const observed = observeBoardWait()
  const waiting = acquireBoardLockAsync(state, true, 'board.refresh')
  const rejected = expect(waiting).rejects.toMatchObject({ code: 'board_locked' })
  await observed
  now = 3_000
  await vi.advanceTimersByTimeAsync(3_000)
  await rejected
  now = 5_600
  await vi.advanceTimersByTimeAsync(2_000)
  expect(events('event loop delay high')[0]).toMatchObject({ locks: [], waits: [], recent: [
    { kind: 'boardWait', operation: 'board.refresh', durationMs: 3_000, observedOwner: { pid: process.ppid, operation: 'unknown' } },
  ] })
})

it('bounds the active list and completed history under a burst of RPCs', async () => {
  start()
  const router = new RpcRouter()
  const pending = deferred<[]>()
  router.register('ticket.list', async (_params, _message, context) => context ? pending.promise : [])
  await Promise.all(Array.from({ length: 70 }, () => router.invoke('ticket.list', {})))
  const running = Array.from({ length: 10 }, () => router.invoke('ticket.list', {}, true))
  await nextWindow()
  const [warning] = events('event loop delay high')
  expect(warning).toMatchObject({ rpcInFlight: 10, activeOverflow: 2, recentOverflow: 56 })
  expect(warning.active).toHaveLength(8)
  expect(warning.recent.map((entry: { token: number }) => entry.token)).toEqual([70, 69, 68, 67, 66, 65, 64, 63])
  pending.resolve([])
  await Promise.all(running)
})

it('writes daemon logs in order and counts entries dropped from a full queue', async () => {
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  for (let i = 0; i < 150; i++) writeDaemonLog('info', `entry ${i}`)
  await flushDaemonLog()
  writeDaemonLog('info', 'after the burst')
  await flushDaemonLog()
  const lines = readFileSync(join(state, 'logs', 'daemon.log'), 'utf8').trim().split('\n')
  expect(lines).toEqual([
    ...Array.from({ length: 128 }, (_, i) => `[wrenyard-daemon] info: entry ${i}`),
    '[wrenyard-daemon] warn: daemon log queue saturated {"dropped":22}',
    '[wrenyard-daemon] info: after the burst',
  ])
})
