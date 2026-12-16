import { afterEach, describe, expect, it, vi } from 'vitest'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import type { SpecTestItem, TicketDeliveryMeta, TicketView } from '../lib/core/ticket/types.mts'
import type { DeliveryIntent, RuntimeTodoRecord, TransientGateRetry } from '../lib/core/router/types.mts'
import {
  classifyTransientCommandFailure,
  classifyTransientGateRun,
  DEFAULT_TRANSIENT_RETRY_BACKOFF_MS,
  doneBlockersSignature,
  evaluateTransientRetryWait,
  planTransientGateRetry,
  planUnblockedIntegrationReverify,
  type BlockerTicketSnapshot,
  type TransientGateTuple,
} from '../lib/core/router/gate-retry.mts'

// Source: gate semantics and transient retry spec, section 2.
const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)
const TARGET_A = '1'.repeat(40)
const TARGET_B = '2'.repeat(40)
const FAILURE_ID = 'hist-failure-1'
const TODO_ID = 'aa11bb22'

const executableSpec: SpecTestItem = {
  id: 'st-1',
  feature: 'Gate',
  rule: 'Checks pass',
  example: 'Run check',
  kind: 'example',
  status: 'passed',
  command: 'true',
  updated_at: '2026-01-01T00:00:00Z',
}

function sampleTicket(overrides: Partial<TicketView> = {}, metaOverrides: Partial<TicketDeliveryMeta> = {}): TicketView {
  const meta: TicketDeliveryMeta = {
    todo_id: TODO_ID,
    worktree_id: TODO_ID,
    branch: `wrenyard/${TODO_ID}`,
    candidate_commit: COMMIT_A,
    commit: null,
    merged_branch: null,
    remote_ref: null,
    pushed: false,
    merged_at: null,
    attempts: 1,
    acceptance_evidence: [],
    last_failure: { code: 'integration_ci_failed', detail: 'Integration CI failed.' },
    integration_failure: { code: 'integration_ci_failed', target: `trunk@${TARGET_A.slice(0, 7)}`, command: 'pnpm test', exit: 1, at: '2026-01-01T00:00:00Z' },
    ...metaOverrides,
  }
  return {
    key: 'SAM-2',
    project: 'sample',
    type: 'task',
    title: 'Re-verify after blockers resolve',
    description: 'Verify automatic rebase and re-verification.',
    status: 'blocked',
    priority: 'medium',
    labels: [],
    assignee: null,
    reporter: 'fixture',
    parent: null,
    blocks: [],
    blocked_by: ['SAM-1'],
    blocked_reason: 'Waiting for baseline fix',
    resolution: null,
    spec_paths: [],
    spec_tests: [executableSpec],
    acceptance: null,
    meta,
    comments: [],
    history: [{ id: FAILURE_ID, timestamp: '2026-01-01T00:00:00Z', actor: 'router', action: 'updated', field: 'last_failure', summary: 'integration_ci_failed' }],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    delivery_target: { branch: 'trunk', isDefault: true, push: false },
    children: [],
    spec_summary: { pending: 0, passed: 1, failed: 0, skipped: 0, total: 1 },
    ...overrides,
  }
}

type TodoInput = Pick<RuntimeTodoRecord,
  'id' | 'ticket_key' | 'status' | 'attempt' | 'worktree_id' | 'worktree_path' | 'candidate_commit' | 'worker_round_id' | 'spec_retry' | 'delivery_intent' | 'unblocked_reverify'
>

function sampleDeliveryIntent(): DeliveryIntent {
  return {
    key: 'SAM-2',
    candidate: COMMIT_A,
    target_branch: 'trunk',
    target_before: TARGET_A,
    step: 'rebased',
    review_hash: 'hash-1',
    push: false,
    worktree_id: TODO_ID,
    branch: `wrenyard/${TODO_ID}`,
    input: {
      todo_id: TODO_ID,
      commit: COMMIT_A,
    },
  }
}

function sampleTodo(overrides: Partial<TodoInput> = {}): TodoInput {
  return {
    id: TODO_ID,
    ticket_key: 'SAM-2',
    status: 'blocked',
    attempt: 1,
    worktree_id: TODO_ID,
    worktree_path: '/virtual/worktree',
    candidate_commit: COMMIT_A,
    ...overrides,
  }
}

function blocker(key: string, status: BlockerTicketSnapshot['status'], doneId = 'h-done-1', commit = TARGET_B): BlockerTicketSnapshot {
  return {
    key,
    status,
    updated_at: '2026-01-01T00:05:00Z',
    history: status === 'done'
      ? [{ id: doneId, timestamp: '2026-01-01T00:05:00Z', actor: 'router', action: 'transition', from_status: 'in_progress', to_status: 'done', summary: 'in_progress -> done' }]
      : [],
    meta: {
      todo_id: null,
      worktree_id: null,
      branch: null,
      candidate_commit: null,
      commit: status === 'done' ? commit : null,
      merged_branch: status === 'done' ? 'trunk' : null,
      remote_ref: null,
      pushed: false,
      merged_at: status === 'done' ? '2026-01-01T00:05:00Z' : null,
      attempts: 1,
      acceptance_evidence: [],
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('Transient gate failure classifier (L1)', () => {
  it.each([
    { label: 'explicit board_locked code', item: { status: 'failed' as const, exit: 1, output: 'TicketError: board_locked while reading store' }, expected: 'board_locked' },
    { label: 'Another board operation is in progress message', item: { status: 'failed' as const, exit: 1, output: 'Error: Another board operation is in progress. Retry shortly.' }, expected: 'board_locked' },
    { label: 'Ticket board is locked message', item: { status: 'failed' as const, exit: 1, output: 'Ticket board is locked. Check .lock and retry.' }, expected: 'board_locked' },
    { label: 'status timeout', item: { status: 'timeout' as const, output: '' }, expected: 'timeout' },
    { label: 'exit timeout', item: { status: 'failed' as const, exit: 'timeout', output: '' }, expected: 'timeout' },
    { label: 'spec evidence exit timeout', item: { status: 'failed' as const, exit: 'exit timeout', output: '' }, expected: 'timeout' },
    { label: 'deterministic assertion error', item: { status: 'failed' as const, exit: 1, output: 'AssertionError: expected 1 to be 2' }, expected: undefined },
    { label: 'deterministic type error', item: { status: 'failed' as const, exit: 2, output: 'TypeError: cannot read properties of undefined' }, expected: undefined },
    { label: 'empty failure output with numeric exit', item: { status: 'failed' as const, exit: 7, output: '' }, expected: undefined },
  ])('classifies $label as $expected', ({ item, expected }) => {
    expect(classifyTransientCommandFailure(item)).toBe(expected)
  })

  it.each([
    {
      label: 'single transient board_locked failure alongside passed checks',
      items: [
        { status: 'passed' as const, exit: 0, output: 'ok' },
        { status: 'failed' as const, exit: 1, output: 'Another board operation is in progress.' },
      ],
      expected: 'board_locked',
    },
    {
      label: 'single timeout failure alongside skipped checks',
      items: [
        { status: 'passed' as const, exit: 0, output: 'ok' },
        { status: 'timeout' as const, exit: 'timeout', output: '' },
        { status: 'skipped' as const, output: '' },
      ],
      expected: 'timeout',
    },
    {
      label: 'mixed deterministic and transient failures suppresses retry',
      items: [
        { status: 'failed' as const, exit: 1, output: 'AssertionError: expected true to be false' },
        { status: 'failed' as const, exit: 1, output: 'board_locked' },
      ],
      expected: undefined,
    },
    {
      label: 'all passed checks returns undefined',
      items: [{ status: 'passed' as const, exit: 0, output: 'ok' }],
      expected: undefined,
    },
  ])('classifies gate run ($label) as $expected', ({ items, expected }) => {
    expect(classifyTransientGateRun(items)).toBe(expected)
  })
})

describe('Transient gate retry state machine (L1)', () => {
  const tuple: TransientGateTuple = {
    candidate_commit: COMMIT_A,
    target_head: TARGET_A,
    gate_stage: 'failed_spec_tests',
  }

  it('schedules one bounded retry with backoff, waits until retry_at, and refuses a second retry across restarts', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T10:00:00.000Z'))

    // First transient failure schedules retry #1.
    const first = planTransientGateRetry({ existing: undefined, tuple, reason: 'board_locked', nowMs: Date.now() })
    expect(first).toEqual({
      action: 'retry',
      next: {
        ...tuple,
        attempts: 1,
        pending: true,
        reason: 'board_locked',
        retry_at: new Date(Date.now() + DEFAULT_TRANSIENT_RETRY_BACKOFF_MS).toISOString(),
      },
    })
    if (first.action !== 'retry') throw new Error('Expected scheduled retry')

    // Simulate JSON persistence across process restart.
    const persisted = JSON.parse(JSON.stringify(first.next)) as TransientGateRetry

    // Before backoff expires, Router waits without executing.
    vi.advanceTimersByTime(DEFAULT_TRANSIENT_RETRY_BACKOFF_MS - 1)
    expect(evaluateTransientRetryWait(persisted, tuple, Date.now())).toEqual({
      action: 'wait',
      retryAtMs: Date.parse(persisted.retry_at),
    })

    // Once backoff elapses, Router consumes pending and runs retry #1.
    vi.advanceTimersByTime(1)
    expect(evaluateTransientRetryWait(persisted, tuple, Date.now())).toEqual({
      action: 'run',
      consumePending: true,
    })

    const running: TransientGateRetry = { ...persisted, pending: false }
    // If retry #1 still fails transiently (even after another restart), cap of 1 prevents a second retry.
    const reloaded = JSON.parse(JSON.stringify(running)) as TransientGateRetry
    const second = planTransientGateRetry({ existing: reloaded, tuple, reason: 'timeout', nowMs: Date.now() })
    expect(second).toEqual({
      action: 'fail',
      next: { ...reloaded, pending: false },
    })
  })

  it('does not retry deterministic failures and clears any pending retry flag on failure', () => {
    const initial = planTransientGateRetry({ existing: undefined, tuple, reason: undefined, nowMs: 1_000 })
    expect(initial).toEqual({ action: 'fail', next: undefined })

    const existing: TransientGateRetry = { ...tuple, attempts: 1, pending: true, reason: 'timeout', retry_at: '2026-12-12T10:00:10.000Z' }
    const afterDeterministic = planTransientGateRetry({ existing, tuple, reason: undefined, nowMs: 20_000 })
    expect(afterDeterministic).toEqual({ action: 'fail', next: { ...existing, pending: false } })
  })

  it.each([
    { label: 'new candidate_commit', nextTuple: { ...tuple, candidate_commit: COMMIT_B } },
    { label: 'new target_head', nextTuple: { ...tuple, target_head: TARGET_B } },
    { label: 'new gate_stage', nextTuple: { ...tuple, gate_stage: 'integration_ci_failed' as const } },
  ])('grants a fresh retry budget when $label changes', ({ nextTuple }) => {
    const exhausted: TransientGateRetry = { ...tuple, attempts: 1, pending: false, reason: 'board_locked', retry_at: '2026-12-12T10:00:10.000Z' }
    const planned = planTransientGateRetry({ existing: exhausted, tuple: nextTuple, reason: 'timeout', nowMs: 30_000, backoffMs: 5_000 })
    expect(planned).toEqual({
      action: 'retry',
      next: { ...nextTuple, attempts: 1, pending: true, reason: 'timeout', retry_at: new Date(35_000).toISOString() },
    })
  })
})

describe('Unblocked integration re-verification policy (L1)', () => {
  it('builds a deterministic done-blocker signature only when every blocker is done', () => {
    const lookup = (map: Record<string, BlockerTicketSnapshot>) => (key: string) => map[key]
    expect(doneBlockersSignature([], lookup({}))).toBeUndefined()
    expect(doneBlockersSignature(['SAM-1'], lookup({ 'SAM-1': blocker('SAM-1', 'in_progress') }))).toBeUndefined()
    expect(doneBlockersSignature(['SAM-1'], lookup({ 'SAM-1': blocker('SAM-1', 'cancelled') }))).toBeUndefined()
    expect(doneBlockersSignature(['SAM-1', 'SAM-3'], lookup({ 'SAM-1': blocker('SAM-1', 'done') }))).toBeUndefined()

    const sig1 = doneBlockersSignature(['SAM-3', 'SAM-1'], lookup({
      'SAM-1': blocker('SAM-1', 'done', 'h1', TARGET_A),
      'SAM-3': blocker('SAM-3', 'done', 'h3', TARGET_B),
    }))
    const sig2 = doneBlockersSignature(['SAM-1', 'SAM-3'], lookup({
      'SAM-1': blocker('SAM-1', 'done', 'h1', TARGET_A),
      'SAM-3': blocker('SAM-3', 'done', 'h3', TARGET_B),
    }))
    expect(sig1).toBe(sig2)
    expect(sig1).toBe(`SAM-1:h1:${TARGET_A},SAM-3:h3:${TARGET_B}`)

    // Reopening and re-delivering a blocker changes the signature.
    const sigRedelivered = doneBlockersSignature(['SAM-1', 'SAM-3'], lookup({
      'SAM-1': blocker('SAM-1', 'done', 'h1-new', COMMIT_B),
      'SAM-3': blocker('SAM-3', 'done', 'h3', TARGET_B),
    }))
    expect(sigRedelivered).not.toBe(sig1)
  })

  it.each([
    {
      label: 'blocked ticket with done blocker and spec tests',
      ticket: sampleTicket(),
      todo: sampleTodo(),
      hasProjectCi: false,
      needsUnblock: true,
    },
    {
      label: 'blocked ticket with escalation cleared on unblock and project CI only',
      ticket: sampleTicket({ spec_tests: [] }, {
        escalation: { threadRootId: 't-1', reason: 'integration_ci_failed', summary: 'Blocked on baseline', escalatedBy: 'ticket-bot', escalatedAt: '2026-01-01T00:00:00Z' },
      }),
      todo: sampleTodo({ status: 'blocked' }),
      hasProjectCi: true,
      needsUnblock: true,
    },
    {
      label: 'in_progress ticket awaiting_bot with resolved blocker',
      ticket: sampleTicket({ status: 'in_progress', blocked_reason: null }),
      todo: sampleTodo({ status: 'awaiting_bot' }),
      hasProjectCi: true,
      needsUnblock: false,
    },
    {
      label: 'in_review ticket awaiting_bot with resolved blocker',
      ticket: sampleTicket({ status: 'in_review', blocked_reason: null }),
      todo: sampleTodo({ status: 'awaiting_bot' }),
      hasProjectCi: true,
      needsUnblock: false,
    },
  ])('plans automatic re-verification for $label', ({ ticket, todo, hasProjectCi, needsUnblock }) => {
    const plan = planUnblockedIntegrationReverify({
      ticket,
      todo,
      lookupBlocker: key => (key === 'SAM-1' ? blocker('SAM-1', 'done') : undefined),
      hasProjectCi,
      worktreeIntact: true,
    })
    expect(plan).toEqual({
      blockerSignature: `SAM-1:h-done-1:${TARGET_B}`,
      failureId: FAILURE_ID,
      commit: COMMIT_A,
      intent: reviewIntentHash(ticket),
      needsUnblock,
    })
  })

  it.each([
    { label: 'no blocked_by links', ticket: sampleTicket({ blocked_by: [] }) },
    { label: 'blocker still in_progress', blockers: { 'SAM-1': blocker('SAM-1', 'in_progress') } },
    { label: 'blocker cancelled instead of done', blockers: { 'SAM-1': blocker('SAM-1', 'cancelled') } },
    { label: 'damaged or dirty worktree', worktreeIntact: false },
    { label: 'non-integration_ci_failed failure code', ticket: sampleTicket({}, { last_failure: { code: 'integration_conflict', detail: 'Conflict' } }) },
    { label: 'failed_spec_tests failure code', ticket: sampleTicket({}, { last_failure: { code: 'failed_spec_tests', detail: 'Spec failed' } }) },
    { label: 'active spec_retry already queued', todo: sampleTodo({ spec_retry: { id: 'r1', failureId: FAILURE_ID, commit: COMMIT_A, intent: 'x' } }) },
    { label: 'active delivery_intent in progress', todo: sampleTodo({ delivery_intent: sampleDeliveryIntent() }) },
    { label: 'same blocker signature already re-verified (anti-loop)', todo: sampleTodo({ unblocked_reverify: `SAM-1:h-done-1:${TARGET_B}` }) },
    { label: 'in_progress ticket with active human escalation', ticket: sampleTicket({ status: 'in_progress' }, { escalation: { threadRootId: 't-1', reason: 'review_requested', summary: 'Human decision', escalatedBy: 'ticket-bot', escalatedAt: '2026-01-01T00:00:00Z' } }), todo: sampleTodo({ status: 'awaiting_bot' }) },
    { label: 'no executable spec tests or project CI', ticket: sampleTicket({ spec_tests: [] }), hasProjectCi: false },
    { label: 'todo in active ready state', todo: sampleTodo({ status: 'ready' }) },
  ])('skips automatic re-verification when $label', ({ ticket, todo, blockers, hasProjectCi = true, worktreeIntact = true }) => {
    const map: Record<string, BlockerTicketSnapshot> = blockers ?? { 'SAM-1': blocker('SAM-1', 'done') }
    const plan = planUnblockedIntegrationReverify({
      ticket: ticket ?? sampleTicket(),
      todo: todo ?? sampleTodo(),
      lookupBlocker: key => map[key],
      hasProjectCi,
      worktreeIntact,
    })
    expect(plan).toBeUndefined()
  })
})
