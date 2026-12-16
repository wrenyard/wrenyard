import type { WrenyardMethod } from '../../protocol/registry.mts'

const LOCK_WARN_MS = 200
const WARN_INTERVAL_MS = 30_000
const HISTORY_SIZE = 64
const LIST_LIMIT = 8

const boardOperations = ['board.read', 'board.write', 'board.refresh', 'workspace.commit', 'workspace.integrate'] as const
export type BoardOperation = typeof boardOperations[number]
type RouterPhase = 'reap' | 'reclaim' | 'review' | 'deliver' | 'dispatch'
export type BoardLockOwner = { pid?: number; operation: BoardOperation | 'unknown' }

export function boardLockOwner(pid: number, operation: unknown): BoardLockOwner {
  return { pid, operation: boardOperations.find(name => name === operation) ?? 'unknown' }
}

type Details =
  | { kind: 'rpc'; method: WrenyardMethod }
  | { kind: 'phase'; phase: RouterPhase }
  | { kind: 'boardLock'; owner: BoardLockOwner; waitMs: number }
  | { kind: 'boardWait'; operation: BoardOperation; observedOwner: BoardLockOwner }
type Activity = Details & { token: number; startedAt: number }
type Completed = Activity & { endedAt: number }

type Warning = 'event loop delay high' | 'slow board lock'
type LogWarning = (level: 'warn', message: Warning, meta: unknown) => void
export let stallContext: StallContext | undefined

export function startStallContext(log: LogWarning): StallContext {
  return stallContext = new StallContext(log)
}

export async function withRouterPhase<T>(phase: RouterPhase, action: () => Promise<T>): Promise<T> {
  const finish = stallContext?.begin({ kind: 'phase', phase })
  try { return await action() } finally { finish?.() }
}

export function roundMs(value: number): number {
  return Math.round(value * 10) / 10
}

function describeActivity({ startedAt, ...activity }: Activity | Completed, now: number) {
  // Project only diagnostic metadata and relative times into the log.
  if ('endedAt' in activity) {
    const { endedAt, ...details } = activity
    return { ...details, durationMs: roundMs(endedAt - startedAt), endedAgoMs: roundMs(now - endedAt) }
  }
  return { ...activity, durationMs: roundMs(now - startedAt) }
}

/** Keep each kind visible when a burst of one kind would otherwise fill the list. */
function summarize(entries: (Activity & { endedAt?: number })[], now: number) {
  const representatives = new Map<string, Activity>()
  for (const entry of entries) {
    const group = entry.kind === 'boardLock' && (entry.endedAt ?? now) - entry.startedAt >= LOCK_WARN_MS ? 'slow boardLock' : entry.kind
    if (!representatives.has(group)) representatives.set(group, entry)
  }
  const sample = new Set(representatives.values())
  for (const entry of entries) {
    if (sample.size >= LIST_LIMIT) break
    sample.add(entry)
  }
  return entries.filter(entry => sample.has(entry)).map(entry => describeActivity(entry, now))
}

class StallContext {
  private nextToken = 1
  private readonly active = new Map<number, Activity>()
  private readonly history: Completed[] = []
  private nextHistory = 0
  private readonly lockTimers = new Set<NodeJS.Timeout>()
  private readonly warnings = new Map<Warning, { loggedAt: number; suppressed: number }>()

  constructor(private readonly log: LogWarning) {}

  begin(details: Details, startedAt = performance.now()): (endedAt?: number) => void {
    const activity: Activity = { ...details, token: this.nextToken++, startedAt }
    this.active.set(activity.token, activity)
    return (endedAt = performance.now()) => {
      if (!this.active.delete(activity.token)) return
      this.history[this.nextHistory] = { ...activity, endedAt }
      this.nextHistory = (this.nextHistory + 1) % HISTORY_SIZE
    }
  }

  waitForBoardLock(operation: BoardOperation) {
    if (stallContext !== this) return
    const observedOwner: BoardLockOwner = { operation: 'unknown' }
    const startedAt = performance.now()
    const finish = this.begin({ kind: 'boardWait', operation, observedOwner }, startedAt)
    return {
      observe(owner: BoardLockOwner) { Object.assign(observedOwner, owner) },
      finish(endedAt = performance.now()) {
        finish(endedAt)
        return endedAt - startedAt
      },
    }
  }

  holdBoardLock(owner: BoardLockOwner, waitMs: number, startedAt: number): (() => void) | undefined {
    if (stallContext !== this) return
    const token = this.nextToken
    const finish = this.begin({ kind: 'boardLock', owner, waitMs: roundMs(waitMs) }, startedAt)
    let warned = false
    let timer: NodeJS.Timeout
    const warn = (now: number, released: boolean) => {
      if (warned || !this.active.has(token) || now - startedAt < LOCK_WARN_MS) return
      warned = true
      const heldMs = roundMs(now - startedAt)
      this.warn('slow board lock', now, () => ({ token, owner, heldMs, waitMs: roundMs(waitMs), released }))
    }
    const check = () => {
      this.lockTimers.delete(timer)
      const now = performance.now()
      warn(now, false)
      if (!warned && this.active.has(token)) schedule(now)
    }
    const schedule = (now: number) => {
      timer = setTimeout(check, Math.max(1, Math.ceil(LOCK_WARN_MS - (now - startedAt)))).unref()
      this.lockTimers.add(timer)
    }
    schedule(performance.now())
    return () => {
      clearTimeout(timer)
      this.lockTimers.delete(timer)
      const now = performance.now()
      warn(now, true)
      finish(now)
    }
  }

  window(startedAt: number, now: number, metrics: () => object): void {
    this.warn('event loop delay high', now, () => ({ ...metrics(), ...this.snapshot(startedAt, now) }))
  }

  stop(): void {
    if (stallContext === this) stallContext = undefined
    for (const timer of this.lockTimers) clearTimeout(timer)
    this.lockTimers.clear()
    this.active.clear()
    this.history.length = 0
    this.warnings.clear()
  }

  private warn(message: Warning, now: number, details: () => object): void {
    const previous = this.warnings.get(message)
    if (previous && now - previous.loggedAt < WARN_INTERVAL_MS) {
      previous.suppressed++
      return
    }
    this.warnings.set(message, { loggedAt: now, suppressed: 0 })
    this.log('warn', message, { ...details(), suppressed: previous?.suppressed ?? 0 })
  }

  private snapshot(startedAt: number, now: number) {
    const active: Activity[] = []
    const locks: Activity[] = []
    const waits: Activity[] = []
    let rpcInFlight = 0
    let lockCount = 0
    let waitCount = 0
    for (const activity of this.active.values()) {
      if (activity.kind === 'boardLock') {
        if (lockCount++ < LIST_LIMIT) locks.push(activity)
      } else if (activity.kind === 'boardWait') {
        if (waitCount++ < LIST_LIMIT) waits.push(activity)
      } else {
        if (activity.kind === 'rpc') rpcInFlight++
        active.push(activity)
      }
    }
    const recent: Completed[] = []
    for (let i = 1; i <= this.history.length; i++) {
      const activity = this.history[(this.nextHistory - i + HISTORY_SIZE) % HISTORY_SIZE]
      if (activity.endedAt < startedAt) break
      recent.push(activity)
    }
    return {
      rpcInFlight,
      active: summarize(active, now), activeOverflow: Math.max(0, active.length - LIST_LIMIT),
      locks: locks.map(entry => describeActivity(entry, now)), lockOverflow: lockCount - locks.length,
      waits: waits.map(entry => describeActivity(entry, now)), waitOverflow: waitCount - waits.length,
      recent: summarize(recent, now), recentOverflow: Math.max(0, recent.length - LIST_LIMIT),
    }
  }
}
