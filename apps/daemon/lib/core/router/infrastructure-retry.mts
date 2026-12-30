import { GitCommandError, isDiskSpaceGitStderr, transientGitReason } from '../project/git-failure.mts'
import { CheckoutNotReadyError } from '../project/worktree-driver.mts'
import { portableTicketText } from '../ticket/portable-text.mts'
import { TicketError } from '../ticket/types.mts'
import { GitProcessUnavailable } from './state-store.mts'
import type { RuntimeTodoRecord } from './types.mts'

type Retry = NonNullable<RuntimeTodoRecord['infra_retry']>

/** Bounded internal short retry schedule (1-3 retries: 5s -> 15s -> 30s). */
export const INTERNAL_RETRY_DELAYS_MS = [5_000, 15_000, 30_000] as const
export const MAX_INTERNAL_TRANSIENT_RETRIES = INTERNAL_RETRY_DELAYS_MS.length

const TRANSIENT_TICKET_CODES = new Set(['worktree_busy', 'board_locked', 'acceptance_busy'])
const TRANSIENT_ERRNO_CODES = new Set(['EAGAIN', 'EBUSY', 'EIO', 'EMFILE', 'ENFILE', 'ETIMEDOUT', 'ESTALE'])

export function isDiskSpaceError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error instanceof GitCommandError) return error.outOfSpace
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOSPC') return true
  return isDiskSpaceGitStderr(error.message) || /The device is out of space\./i.test(error.message)
}

export function isWorktreeDamagedError(error: unknown): boolean {
  return error instanceof TicketError && (error.code === 'worktree_damaged' || error.code === 'missing_worktree')
}

export function isAllAgentsUnavailableError(error: unknown): boolean {
  if (error instanceof TicketError && error.code === 'agent_unavailable') return true
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return code === 'spawn_failed' && error.message.includes('every model of the chain failed:')
  }
  return false
}

export function infrastructureFault(error: unknown): Pick<Retry, 'code' | 'detail'> | undefined {
  if (!(error instanceof Error)) return
  if (error instanceof CheckoutNotReadyError || isDiskSpaceError(error) || isWorktreeDamagedError(error) || isAllAgentsUnavailableError(error)) {
    return
  }
  const code = (error as NodeJS.ErrnoException).code
  if (error instanceof GitCommandError) return error.transient ? { code: error.code, detail: error.message } : undefined
  if (error instanceof TicketError) {
    if (error instanceof GitProcessUnavailable || TRANSIENT_TICKET_CODES.has(error.code)) {
      return { code: error.code, detail: portableTicketText(error.message) }
    }
    if (error.code !== 'git_failed') return
  }
  // An exception reporting a command exit belongs to the bounded Router failure policy.
  if (code && !('exitCode' in error || 'exit_code' in error) && TRANSIENT_ERRNO_CODES.has(code)) {
    return { code, detail: `Temporary I/O failure (${(error as NodeJS.ErrnoException).syscall ?? 'system call'}, ${code}).` }
  }
  // Worktree creation can surface raw Git stderr. Never persist it on the board.
  const detail = transientGitReason(error.message)
  if (detail) return { code: 'git_failed', detail }
}

/** Schedules the next internal transient retry (1-3 attempts), or returns undefined once retries are exhausted. */
export function nextInfrastructureRetry(previous: Retry | undefined, fault: Pick<Retry, 'code' | 'detail'>, now: number): Retry | undefined {
  const used = previous?.attempts ?? 0
  const delay = INTERNAL_RETRY_DELAYS_MS[used]
  if (delay === undefined) return undefined
  const since = previous?.since ?? now
  return { ...fault, since, attempts: used + 1, retry_at: now + delay }
}
