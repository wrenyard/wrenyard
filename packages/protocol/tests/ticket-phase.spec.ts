import { expect, it } from 'vitest'
import { ticketIdleDeadline, ticketPhase, ticketQueueRow, type TicketPhase, type TicketQueueRow } from '../src/workspace/index.ts'

// Source: unified ticket status and work queue spec, section 4.
const now = Date.parse('2026-12-23T10:00:00Z')
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString()
const decision = { channelId: 'channel', threadRootId: 'topic', messageId: 'question', cardIndex: 0 }
type Row = Parameters<typeof ticketPhase>[0]

it.each<[string, Partial<TicketQueueRow>, TicketPhase | undefined]>([
  ['an open question comes before everything else', { status: 'blocked', decision, gateFailed: true, run_state: { idle_since: ago(600) } }, 'decision'],
  ['an open question comes before running work', { decision, run_state: { phase: 'coding' } }, 'decision'],
  ['blocked comes before running work', { status: 'blocked', run_state: { phase: 'coding' } }, 'error'],
  ['coding', { run_state: { phase: 'coding' } }, 'coding'],
  ['verifying', { run_state: { phase: 'verifying' } }, 'verifying'],
  ['delivering', { run_state: { phase: 'delivering' } }, 'delivering'],
  ['reviewing', { run_state: { phase: 'reviewing' } }, 'reviewing'],
  ['a Bot that handles a failure', { gateFailed: true, run_state: { phase: 'bot_working' } }, 'bot_working'],
  ['a cooldown that ends later', { run_state: { phase: 'paused_recoverable', idle_since: ago(-300) } }, 'paused_recoverable'],
  ['a cooldown that ended 59 seconds ago', { run_state: { phase: 'paused_recoverable', idle_since: ago(59) } }, 'paused_recoverable'],
  ['a cooldown that ended 61 seconds ago', { run_state: { phase: 'paused_recoverable', idle_since: ago(61) } }, 'stalled_idle'],
  ['a cutover pause or resource queue without an end', { run_state: { phase: 'paused_recoverable' } }, 'paused_recoverable'],
  ['idle for 59 seconds', { gateFailed: true, run_state: { idle_since: ago(59) } }, 'advancing'],
  ['idle for exactly 60 seconds', { run_state: { idle_since: ago(60) } }, 'advancing'],
  ['idle for 61 seconds with a failure', { gateFailed: true, run_state: { idle_since: ago(61) } }, 'error'],
  ['idle for 61 seconds without a failure', { run_state: { idle_since: ago(61) } }, 'stalled_idle'],
  ['no signal from the owning device', {}, 'advancing'],
  ['queued', { status: 'todo', decision, run_state: { idle_since: ago(600) } }, undefined],
  ['done', { status: 'done', run_state: { idle_since: ago(600) } }, undefined],
  ['a Story', { type: 'story', run_state: { idle_since: ago(600) } }, undefined],
])('ST-1 gives one phase for %s', (_name, fields, phase) => {
  expect(ticketPhase({ type: 'task', status: 'in_progress', ...fields } as Row, now)).toBe(phase)
})

it('ST-1 reports the moment at which an idle ticket stalls', () => {
  expect(ticketIdleDeadline({ status: 'in_progress', run_state: { idle_since: ago(0) } })).toBe(now + 60_000)
  expect(ticketIdleDeadline({ status: 'in_progress', run_state: { phase: 'coding' } })).toBeUndefined()
  expect(ticketIdleDeadline({ status: 'todo', run_state: { idle_since: ago(0) } })).toBeUndefined()
})

it.each([['rebase_conflict', true], ['integration_conflict', true], ['failed_spec_tests', undefined]])('ST-1 reports %s as a merge conflict: %s', (code, mergeConflict) => {
  const ticket = { key: 'DEMO-1', type: 'task', status: 'in_progress', blocked_by: [], meta: { last_failure: { code, detail: '' } } }
  const row = ticketQueueRow(ticket as unknown as Parameters<typeof ticketQueueRow>[0])
  expect(row.gateFailed).toBe(true)
  expect(row.mergeConflict).toBe(mergeConflict)
})
