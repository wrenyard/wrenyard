import { expect, it } from 'vitest'
import { normalizeRunPhase, ticketIdleDeadline, ticketPhase, ticketQueueRow, ticketSeverity, type TicketPhase, type TicketQueueRow } from '../src/workspace/index.ts'

// Source: unified ticket status and work queue spec, section 4.
const now = Date.parse('2026-12-23T10:00:00Z')
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString()
const decision = { channelId: 'channel', threadRootId: 'topic', messageId: 'question', cardIndex: 0 }
type Row = Parameters<typeof ticketPhase>[0]

it.each<[string, Partial<TicketQueueRow>, TicketPhase | undefined]>([
  ['an open question comes before everything else', { status: 'blocked', decision, gateFailed: true, run_state: { idle_since: ago(600) } }, 'decision'],
  ['an open question comes before running work', { decision, run_state: { phase: 'cooking' } }, 'decision'],
  ['blocked error comes before running work', { status: 'blocked', run_state: { phase: 'cooking' } }, 'error'],
  ['blocked warning (dirty target)', { status: 'blocked', blocked_kind: 'dirty_target', blocked_severity: 'warning', run_state: { phase: 'merging' } }, 'warning'],
  ['blocked warning (disk space)', { status: 'blocked', blocked_kind: 'disk_space' }, 'warning'],
  ['blocked warning (agent unavailable)', { status: 'blocked', blocked_kind: 'agent_unavailable' }, 'warning'],
  ['blocked error (worktree damaged)', { status: 'blocked', blocked_kind: 'worktree_damaged' }, 'error'],
  ['blocked error (system error)', { status: 'blocked', blocked_kind: 'system_error' }, 'error'],
  ['cooking', { run_state: { phase: 'cooking' } }, 'cooking'],
  ['reviewing', { run_state: { phase: 'reviewing' } }, 'reviewing'],
  ['merging', { run_state: { phase: 'merging' } }, 'merging'],
  ['a Bot that handles a failure', { gateFailed: true, run_state: { phase: 'reviewing' } }, 'reviewing'],
  ['a cooldown that ends later', { run_state: { phase: 'waiting', idle_since: ago(-300) } }, 'waiting'],
  ['a cooldown that ended 59 seconds ago', { run_state: { phase: 'waiting', idle_since: ago(59) } }, 'waiting'],
  ['a cooldown that ended 61 seconds ago', { run_state: { phase: 'waiting', idle_since: ago(61) } }, 'stalled_idle'],
  ['a cutover pause or resource queue without an end', { run_state: { phase: 'waiting' } }, 'waiting'],
  ['idle for 59 seconds', { gateFailed: true, run_state: { idle_since: ago(59) } }, 'advancing'],
  ['idle for exactly 60 seconds', { run_state: { idle_since: ago(60) } }, 'advancing'],
  ['idle for 61 seconds with a failure', { gateFailed: true, run_state: { idle_since: ago(61) } }, 'error'],
  ['idle for 61 seconds with a merge conflict', { gateFailed: true, mergeConflict: true, run_state: { idle_since: ago(61) } }, 'warning'],
  ['idle for 61 seconds without a failure', { run_state: { idle_since: ago(61) } }, 'stalled_idle'],
  ['no signal from the owning device', {}, 'advancing'],
  ['queued', { status: 'todo', decision, run_state: { idle_since: ago(600) } }, undefined],
  ['done', { status: 'done', run_state: { idle_since: ago(600) } }, undefined],
  ['a Story', { type: 'story', run_state: { idle_since: ago(600) } }, undefined],
])('ST-1 gives one phase for %s', (_name, fields, phase) => {
  expect(ticketPhase({ type: 'task', status: 'in_progress', ...fields } as Row, now)).toBe(phase)
})

it('ST-1 derives warning and error severity across statuses', () => {
  expect(ticketSeverity({ type: 'task', status: 'in_progress', decision } as Row, now)).toBe('warning')
  expect(ticketSeverity({ type: 'task', status: 'todo', waitingReason: 'disk_space' } as Row, now)).toBe('warning')
  expect(ticketSeverity({ type: 'task', status: 'todo' } as Row, now)).toBeUndefined()
  expect(ticketSeverity({ type: 'task', status: 'blocked', blocked_kind: 'dirty_target' } as Row, now)).toBe('warning')
  expect(ticketSeverity({ type: 'task', status: 'blocked', blocked_kind: 'disk_space' } as Row, now)).toBe('warning')
  expect(ticketSeverity({ type: 'task', status: 'blocked', blocked_kind: 'agent_unavailable' } as Row, now)).toBe('warning')
  expect(ticketSeverity({ type: 'task', status: 'blocked', blocked_kind: 'worktree_damaged' } as Row, now)).toBe('error')
  expect(ticketSeverity({ type: 'task', status: 'blocked', blocked_kind: 'system_error' } as Row, now)).toBe('error')
  expect(ticketSeverity({ type: 'task', status: 'in_progress', run_state: { phase: 'waiting', idle_since: ago(-300) } } as Row, now)).toBeUndefined()
  expect(ticketSeverity({ type: 'task', status: 'in_progress', run_state: { idle_since: ago(61) } } as Row, now)).toBe('warning')
  expect(ticketSeverity({ type: 'task', status: 'in_progress', gateFailed: true, run_state: { idle_since: ago(61) } } as Row, now)).toBe('error')
})

it('ST-1 normalizes legacy run phases onto the 4 canonical phases', () => {
  expect(normalizeRunPhase('coding')).toBe('cooking')
  expect(normalizeRunPhase('verifying')).toBe('reviewing')
  expect(normalizeRunPhase('bot_working')).toBe('reviewing')
  expect(normalizeRunPhase('delivering')).toBe('merging')
  expect(normalizeRunPhase('paused_recoverable')).toBe('waiting')
})

it('ST-1 reports the moment at which an idle ticket stalls', () => {
  expect(ticketIdleDeadline({ status: 'in_progress', run_state: { idle_since: ago(0) } })).toBe(now + 60_000)
  expect(ticketIdleDeadline({ status: 'in_progress', run_state: { phase: 'cooking' } })).toBeUndefined()
  expect(ticketIdleDeadline({ status: 'todo', run_state: { idle_since: ago(0) } })).toBeUndefined()
})

it.each([['rebase_conflict', true], ['integration_conflict', true], ['failed_spec_tests', undefined]])('ST-1 reports %s as a merge conflict: %s', (code, mergeConflict) => {
  const ticket = { key: 'DEMO-1', type: 'task', status: 'in_progress', blocked_by: [], meta: { last_failure: { code, detail: '' } } }
  const row = ticketQueueRow(ticket as unknown as Parameters<typeof ticketQueueRow>[0])
  expect(row.gateFailed).toBe(true)
  expect(row.mergeConflict).toBe(mergeConflict)
})

it('projects structured blocked fields onto queue rows', () => {
  const ticket = {
    key: 'DEMO-2',
    type: 'task',
    status: 'blocked',
    blocked_by: [],
    blocked_reason: '主目录冲突 · develop 改动重叠（Foo.cpp）',
    blocked_kind: 'dirty_target',
    blocked_severity: 'warning',
    auto_resume: { kind: 'checkout_ready', branch: 'develop', paths: ['Foo.cpp'] },
  }
  const row = ticketQueueRow(ticket as unknown as Parameters<typeof ticketQueueRow>[0])
  expect(row.blocked_kind).toBe('dirty_target')
  expect(row.blocked_severity).toBe('warning')
  expect(row.auto_resume).toEqual({ kind: 'checkout_ready', branch: 'develop', paths: ['Foo.cpp'] })
})
