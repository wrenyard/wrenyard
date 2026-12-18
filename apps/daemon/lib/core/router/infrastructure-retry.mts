import { GitCommandError, transientGitReason } from '../project/git-failure.mts'
import { portableTicketText } from '../ticket/portable-text.mts'
import { TicketError } from '../ticket/types.mts'
import { GitProcessUnavailable } from './state-store.mts'
import type { RuntimeTodoRecord } from './types.mts'

type Retry = NonNullable<RuntimeTodoRecord['infra_retry']>
export const INFRA_TIMEOUT_MS = 15 * 60_000

export function infrastructureFault(error: unknown): Pick<Retry, 'code' | 'detail'> | undefined {
  if (!(error instanceof Error)) return
  const code = (error as NodeJS.ErrnoException).code
  if (error instanceof GitCommandError) return error.transient ? { code: error.code, detail: error.message } : undefined
  if (error instanceof TicketError) {
    if (error instanceof GitProcessUnavailable || ['checkout_not_ready', 'worktree_busy', 'worktree_damaged', 'board_locked', 'acceptance_busy'].includes(error.code)) {
      return { code: error.code, detail: portableTicketText(error.message) }
    }
    if (error.code !== 'git_failed') return
  }
  // An exception reporting a command exit belongs to the bounded Router failure policy.
  if (code && !('exitCode' in error || 'exit_code' in error) && ['EAGAIN', 'EBUSY', 'EIO', 'EMFILE', 'ENFILE', 'ENOSPC', 'ETIMEDOUT', 'ESTALE'].includes(code)) {
    return { code, detail: `Temporary I/O failure (${(error as NodeJS.ErrnoException).syscall ?? 'system call'}, ${code}).` }
  }
  // Worktree creation can surface raw Git stderr. Never persist it on the board.
  const detail = transientGitReason(error.message)
  if (detail) return { code: 'git_failed', detail }
}

export function nextInfrastructureRetry(previous: Retry | undefined, fault: Pick<Retry, 'code' | 'detail'>, now: number, instruction_id?: string): Retry {
  const since = previous?.since ?? now
  const attempts = (previous?.attempts ?? 0) + 1
  const delay = 15_000 * 2 ** Math.min(attempts - 1, 3)
  return { ...fault, since, attempts, retry_at: Math.min(now + delay, since + INFRA_TIMEOUT_MS), instruction_id }
}
