import { stripVTControlCharacters } from 'node:util'
import { redactDiagnosticText, redactString } from '../../daemon/execution/index.mts'
import { ProjectConfigError } from '../project/manager.mts'
import { reviewIntentHash } from '../ticket/intent-tree.mts'
import { portableTicketText } from '../ticket/portable-text.mts'
import { TicketError, type TicketView } from '../ticket/types.mts'
import { INTERNAL_RETRY_DELAYS_MS } from './infrastructure-retry.mts'
import type { RuntimeTodoRecord } from './types.mts'

export const ROUTER_RETRY_DELAYS_MS = INTERNAL_RETRY_DELAYS_MS
export const MAX_ROUTER_RETRIES = ROUTER_RETRY_DELAYS_MS.length
const beforeMerge = new Set(['preflight', 'delivery_rebase', 'spec_tests', 'project_ci', 'merge_ff'])
const UNRECOVERABLE_ERRNO_CODES = new Set(['EACCES', 'EPERM', 'EINVAL', 'ENOENT', 'ERR_ASSERTION', 'ERR_INVALID_ARG_TYPE'])

export function knownRouterError(error: unknown): error is TicketError | ProjectConfigError {
  return (error instanceof TicketError || error instanceof ProjectConfigError) && !['invalid_file', 'board_locked'].includes(error.code)
}

export function isUnrecoverableRouterError(error: unknown): boolean {
  if (error instanceof ProjectConfigError || error instanceof TypeError || error instanceof SyntaxError ||
      error instanceof ReferenceError || error instanceof RangeError) return true
  const code = (error as NodeJS.ErrnoException | null)?.code
  return Boolean(code && UNRECOVERABLE_ERRNO_CODES.has(code))
}

function diagnosticText(text: string): string {
  const clean = stripVTControlCharacters(text)
    .replace(/(\b[\w+.-]+:\/\/)[^\s/]+@/g, '$1[REDACTED]@')
    .replace(/\b(Bearer)\s+[^\s,;]+/gi, '$1 [REDACTED]')
    .replace(/(--[\w-]*(?:token|password|secret|api[-_]key))\s+("[^"\n]*"|'[^'\n]*'|\S+)/gi, '$1 [REDACTED]')
  return portableTicketText(redactDiagnosticText(clean))
}

export function routerFailure(stage: string, error: unknown) {
  const info = error as Record<string, unknown> | null
  const typeName = error instanceof Error && error.name === 'Error' ? error.constructor.name : info?.name
  const name = typeof typeName === 'string' && /^[\w.]{1,64}$/.test(typeName) ? typeName : typeof error
  const code = typeof info?.code === 'string' && /^[\w.]{1,64}$/.test(info.code) ? info.code : undefined
  const exit = info?.exitCode ?? info?.exit_code ?? info?.status ?? info?.code
  const exitCode = typeof exit === 'number' && Number.isInteger(exit) ? exit : undefined
  const stderr = typeof info?.stderr === 'string' ? info.stderr : ''
  const message = typeof info?.message === 'string' ? info.message : typeof error === 'object' ? '' : String(error)
  const summary = redactString(diagnosticText(message.trim() || stderr).trim().split(/[\r\n\u2028\u2029]/, 1)[0], 240) || 'No error message'
  const type = [name, code, exitCode === undefined ? undefined : `exit ${exitCode}`].filter(Boolean).join(' ')
  const failure = { code: 'router_failed', stage, error_type: name, error_code: code, exit_code: exitCode,
    detail: `[${stage}] ${type}: ${summary}` }
  const diagnostic = [typeof info?.stack === 'string' ? info.stack : message, stderr].filter(Boolean).join('\n')
  return { failure, diagnostic: diagnosticText(diagnostic) }
}

export function currentRouterRetry(todo: RuntimeTodoRecord, ticket: TicketView) {
  const retry = todo.router_retry
  if (retry && retry.candidate_commit === ticket.meta?.candidate_commit && retry.review_hash === reviewIntentHash(ticket)) return retry
}

export function hasExhaustedRouterRetry(todo: RuntimeTodoRecord, ticket: TicketView): boolean {
  return (currentRouterRetry(todo, ticket)?.attempts ?? 0) >= MAX_ROUTER_RETRIES
}

export function nextRouterRetry(todo: RuntimeTodoRecord, ticket: TicketView, stage: string, error: unknown, now: number) {
  const candidate = ticket.meta?.candidate_commit
  if (!candidate || candidate !== todo.candidate_commit || ticket.meta?.pending_cleanup || ticket.meta?.last_failure ||
      todo.delivery_intent?.step === 'applied' || !beforeMerge.has(stage) ||
      error instanceof TicketError || isUnrecoverableRouterError(error)) return
  const used = currentRouterRetry(todo, ticket)?.attempts ?? 0
  const delay = ROUTER_RETRY_DELAYS_MS[used]
  if (delay === undefined) return
  return { candidate_commit: candidate, review_hash: reviewIntentHash(ticket),
    attempts: used + 1, retry_at: new Date(now + delay).toISOString() }
}
