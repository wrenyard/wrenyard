import type { DatabaseConnection } from '../db/connection.mts'

/** Hard bound on concurrent waiters per connection; oldest is evicted first. */
const MAX_WAITERS = 128

type SettleWaiter = (notified: boolean) => void

interface AppendNotifyState {
  generation: number
  waiters: Set<SettleWaiter>
  /** Cursor confirmed caught up at the current generation. */
  caughtUp: number | undefined
}

const states = new WeakMap<DatabaseConnection, AppendNotifyState>()

function stateFor(db: DatabaseConnection): AppendNotifyState {
  let state = states.get(db)
  if (!state) {
    state = { generation: 0, waiters: new Set(), caughtUp: undefined }
    states.set(db, state)
  }
  return state
}

export function appendGeneration(db: DatabaseConnection): number {
  return stateFor(db).generation
}

export function isCaughtUpCursor(db: DatabaseConnection, cursor: number): boolean {
  return stateFor(db).caughtUp === cursor
}

export function recordCaughtUpCursor(db: DatabaseConnection, cursor: number): void {
  stateFor(db).caughtUp = cursor
}

/** Subscribe before reading so a commit during catch-up can settle the wait. */
export function subscribeAppendWaiter(db: DatabaseConnection) {
  const { waiters } = stateFor(db)
  let resolve!: SettleWaiter
  const promise = new Promise<boolean>(settle => { resolve = settle })
  const settle: SettleWaiter = (notified) => {
    waiters.delete(settle)
    resolve(notified)
  }
  if (waiters.size >= MAX_WAITERS) waiters.values().next().value?.(false)
  waiters.add(settle)
  const cancel = () => settle(false)
  return {
    async wait(timeoutMs: number, signal: AbortSignal): Promise<boolean> {
      if (signal.aborted) return false
      const timer = setTimeout(cancel, timeoutMs)
      signal.addEventListener('abort', cancel, { once: true })
      try {
        return await promise
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
      }
    },
    cancel,
  }
}

/** Called by the connection after a worker acknowledges a committed insert. */
export function notifyAppendCommitted(db: DatabaseConnection): void {
  const state = stateFor(db)
  state.generation += 1
  state.caughtUp = undefined
  for (const settle of state.waiters) settle(true)
}
