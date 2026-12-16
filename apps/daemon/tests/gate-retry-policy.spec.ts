import { describe, expect, it } from 'vitest'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import type { SpecTestItem, TicketDeliveryMeta, TicketView } from '../lib/core/ticket/types.mts'
import { canQueueSpecRetry, isRetryableGateFailure, specRetryRejection } from '../lib/core/router/engine.mts'
import { resolveSpecRetryRequest } from '../lib/daemon/services/ticket-chat-service.mts'
import type { TicketTrigger } from '../lib/daemon/services/ticket-channel.mts'

// Source: gate semantics and transient retry spec, section 1.
const COMMIT = 'a'.repeat(40)
const FAILURE_ID = 'hist-failure-1'
const TODO_ID = 'aa11bb22'
const WORKTREE_ID = 'aa11bb22'

function sampleTicket(overrides: Partial<TicketView> = {}, metaOverrides: Partial<TicketDeliveryMeta> = {}): TicketView {
  const meta: TicketDeliveryMeta = {
    todo_id: TODO_ID,
    worktree_id: WORKTREE_ID,
    branch: `wrenyard/${TODO_ID}`,
    candidate_commit: COMMIT,
    commit: null,
    merged_branch: null,
    remote_ref: null,
    pushed: false,
    merged_at: null,
    attempts: 1,
    acceptance_evidence: [],
    last_failure: { code: 'integration_ci_failed', detail: 'Integration CI failed.' },
    ...metaOverrides,
  }
  return {
    key: 'SAM-1',
    project: 'sample',
    type: 'task',
    title: 'Verify pure gate retry policy',
    description: 'Ensure pure verification retries handle integration CI failures.',
    status: 'in_progress',
    priority: 'medium',
    labels: [],
    assignee: null,
    reporter: 'fixture',
    parent: null,
    blocks: [],
    blocked_by: [],
    blocked_reason: null,
    resolution: null,
    spec_paths: [],
    spec_tests: [],
    acceptance: null,
    meta,
    comments: [],
    history: [{ id: FAILURE_ID, timestamp: '2026-01-01T00:00:00Z', actor: 'router', action: 'updated', field: 'last_failure', summary: 'integration_ci_failed' }],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    delivery_target: { branch: 'main', isDefault: true, push: false },
    children: [],
    spec_summary: { pending: 0, passed: 0, failed: 0, skipped: 0, total: 0 },
    ...overrides,
  }
}

function sampleTodo() {
  return {
    id: TODO_ID,
    ticket_key: 'SAM-1',
    attempt: 1,
    worktree_id: WORKTREE_ID,
    worktree_path: '/virtual/worktree',
    candidate_commit: COMMIT,
  }
}

const executableSpecTest: SpecTestItem = {
  id: 'st-1',
  feature: 'Gate',
  rule: 'Checks pass',
  example: 'Run check',
  kind: 'example',
  status: 'failed',
  command: 'true',
  updated_at: '2026-01-01T00:00:00Z',
}

describe('Gate retry eligibility policy (L1)', () => {
  it.each([
    { code: 'failed_spec_tests', retryable: true },
    { code: 'integration_ci_failed', retryable: true },
    { code: 'dirty_worktree', retryable: false },
    { code: 'commit_hygiene', retryable: false },
    { code: 'no_commits', retryable: false },
    { code: 'integration_conflict', retryable: false },
    { code: 'rebase_conflict', retryable: false },
    { code: undefined, retryable: false },
  ])('classifies failure code $code as retryable=$retryable', ({ code, retryable }) => {
    expect(isRetryableGateFailure(code)).toBe(retryable)
  })

  it.each([
    { todoStatus: 'awaiting_bot' as const, queued: false, allowed: true },
    { todoStatus: 'in_progress' as const, queued: false, allowed: false },
    { todoStatus: 'blocked' as const, queued: false, allowed: false },
    { todoStatus: 'ready' as const, queued: false, allowed: false },
    { todoStatus: 'awaiting_bot' as const, queued: true, allowed: false },
  ])('evaluates queueing for todo=$todoStatus queued=$queued', ({ todoStatus, queued, allowed }) => {
    const todo = {
      status: todoStatus,
      ...(queued && { spec_retry: { id: 'retry-existing', failureId: FAILURE_ID, commit: COMMIT, intent: 'x' } }),
    }
    expect(canQueueSpecRetry(todo)).toBe(allowed)
  })

  it.each([
    { label: 'integration_ci_failed in in_progress with project CI only', status: 'in_progress' as const, code: 'integration_ci_failed', specTests: [], hasProjectCi: true },
    { label: 'integration_ci_failed in in_review with project CI only', status: 'in_review' as const, code: 'integration_ci_failed', specTests: [], hasProjectCi: true },
    { label: 'integration_ci_failed in in_progress with spec test only', status: 'in_progress' as const, code: 'integration_ci_failed', specTests: [executableSpecTest], hasProjectCi: false },
    { label: 'failed_spec_tests in in_progress with spec test', status: 'in_progress' as const, code: 'failed_spec_tests', specTests: [executableSpecTest], hasProjectCi: false },
    { label: 'failed_spec_tests in in_review with spec test', status: 'in_review' as const, code: 'failed_spec_tests', specTests: [executableSpecTest], hasProjectCi: false },
  ])('accepts valid retry state: $label', ({ status, code, specTests, hasProjectCi }) => {
    const ticket = sampleTicket({ status, spec_tests: specTests }, { last_failure: { code, detail: 'Failed.' } })
    const retry = { id: 'retry-1', failureId: FAILURE_ID, commit: COMMIT, intent: reviewIntentHash(ticket) }
    expect(specRetryRejection({ ticket, todo: sampleTodo(), retry, hasProjectCi, hasWorktreeGit: true })).toBeUndefined()
  })

  it.each([
    {
      label: 'non-retryable failure code',
      mutate: () => ({ ticket: sampleTicket({}, { last_failure: { code: 'integration_conflict', detail: 'Conflict.' } }), hasProjectCi: true, hasWorktreeGit: true }),
      expected: 'stale_gate_failure',
    },
    {
      label: 'superseded failure id',
      mutate: () => ({ ticket: sampleTicket(), retryOverride: { failureId: 'older-failure' }, hasProjectCi: true, hasWorktreeGit: true }),
      expected: 'stale_gate_failure',
    },
    {
      label: 'blocked ticket on failed_spec_tests',
      mutate: () => ({ ticket: sampleTicket({ status: 'blocked', spec_tests: [executableSpecTest] }, { last_failure: { code: 'failed_spec_tests', detail: 'Spec failed.' } }), hasProjectCi: true, hasWorktreeGit: true }),
      expected: 'worker_unavailable',
    },
    {
      label: 'failed_spec_tests without executable spec tests even with project CI',
      mutate: () => ({ ticket: sampleTicket({}, { last_failure: { code: 'failed_spec_tests', detail: 'Spec failed.' } }), hasProjectCi: true, hasWorktreeGit: true }),
      expected: 'stale_gate_failure',
    },
    {
      label: 'integration_ci_failed with neither spec tests nor project CI',
      mutate: () => ({ ticket: sampleTicket(), hasProjectCi: false, hasWorktreeGit: true }),
      expected: 'stale_gate_failure',
    },
    {
      label: 'missing worktree git metadata',
      mutate: () => ({ ticket: sampleTicket(), hasProjectCi: true, hasWorktreeGit: false }),
      expected: 'missing_worktree',
    },
    {
      label: 'candidate commit mismatch',
      mutate: () => ({ ticket: sampleTicket(), retryOverride: { commit: 'b'.repeat(40) }, hasProjectCi: true, hasWorktreeGit: true }),
      expected: 'candidate_changed',
    },
    {
      label: 'changed acceptance intent hash',
      mutate: () => ({ ticket: sampleTicket(), retryOverride: { intent: 'different-intent' }, hasProjectCi: true, hasWorktreeGit: true }),
      expected: 'stale_gate_failure',
    },
    {
      label: 'unmatched pending instruction',
      mutate: () => ({
        ticket: sampleTicket({}, {
          pending_instruction: { id: 'inst-1', kind: 'rework', text: 'Rerun', at: '2026-01-01T00:00:00Z', intent_hash: 'h', candidate_commit: COMMIT },
        }),
        hasProjectCi: true,
        hasWorktreeGit: true,
      }),
      expected: 'worker_unavailable',
    },
  ])('rejects invalid retry state ($label) with $expected', ({ mutate, expected }) => {
    const { ticket, retryOverride, hasProjectCi, hasWorktreeGit } = mutate() as {
      ticket: TicketView
      retryOverride?: Partial<{ id: string; failureId: string; commit: string; intent: string }>
      hasProjectCi: boolean
      hasWorktreeGit: boolean
    }
    const retry = { id: 'retry-1', failureId: FAILURE_ID, commit: COMMIT, intent: reviewIntentHash(ticket), ...retryOverride }
    expect(specRetryRejection({ ticket, todo: sampleTodo(), retry, hasProjectCi, hasWorktreeGit })).toMatchObject({ code: expected })
  })

  it('allows a matching pending rework instruction when allowInstructionId is supplied', () => {
    const ticket = sampleTicket({}, {
      pending_instruction: { id: 'inst-1', kind: 'rework', text: 'Rerun CI', at: '2026-01-01T00:00:00Z', intent_hash: 'h', candidate_commit: COMMIT },
    })
    const retry = { id: 'retry-1', failureId: FAILURE_ID, commit: COMMIT, intent: reviewIntentHash(ticket) }
    expect(specRetryRejection({ ticket, todo: sampleTodo(), retry, hasProjectCi: true, hasWorktreeGit: true, allowInstructionId: 'inst-1' })).toBeUndefined()
  })
})

describe('Ticket Bot verificationOnly routing (L1)', () => {
  const rulingTrigger: TicketTrigger = {
    id: 'msg-1',
    kind: 'ticket.message',
    failureId: FAILURE_ID,
    message: { id: 'msg-1', role: 'user', author: '#sample', text: 'Rerun the integration gate.', createdAt: '2026-01-01T00:00:00Z' },
  }
  const integrationGateTrigger: TicketTrigger = {
    id: 'gate-1',
    kind: 'gate.failed',
    failureId: FAILURE_ID,
    failure: { code: 'integration_ci_failed', detail: 'CI failed.' },
  }
  const conflictGateTrigger: TicketTrigger = {
    id: 'gate-2',
    kind: 'gate.failed',
    failureId: FAILURE_ID,
    failure: { code: 'integration_conflict', detail: 'Rebase conflict.' },
  }

  it.each([
    {
      label: 'project channel ruling on integration_ci_failed',
      ticket: sampleTicket(),
      triggers: [rulingTrigger],
      humanChat: false,
      verification: 'spec_tests' as const,
      expected: { useSpecRetry: true, failureId: FAILURE_ID },
    },
    {
      label: 'direct gate.failed on integration_ci_failed',
      ticket: sampleTicket(),
      triggers: [integrationGateTrigger],
      humanChat: false,
      verification: 'spec_tests' as const,
      expected: { useSpecRetry: true, failureId: FAILURE_ID },
    },
    {
      label: 'human chat message on integration_ci_failed',
      ticket: sampleTicket(),
      triggers: [],
      humanChat: true,
      verification: 'spec_tests' as const,
      expected: { useSpecRetry: true, failureId: FAILURE_ID },
    },
    {
      label: 'human rework instruction on integration_ci_failed',
      ticket: sampleTicket(),
      triggers: [],
      humanChat: false,
      instruction: { kind: 'rework' as const },
      verification: 'spec_tests' as const,
      expected: { useSpecRetry: true, failureId: FAILURE_ID },
    },
    {
      label: 'direct gate.failed on failed_spec_tests without a channel ruling stays on the existing spec-retry admission',
      ticket: sampleTicket({ spec_tests: [executableSpecTest] }, { last_failure: { code: 'failed_spec_tests', detail: 'Spec failed.' } }),
      triggers: [{
        id: 'gate-spec',
        kind: 'gate.failed' as const,
        failureId: FAILURE_ID,
        failure: { code: 'failed_spec_tests', detail: 'Spec failed.' },
      }],
      humanChat: false,
      verification: 'spec_tests' as const,
      expected: { useSpecRetry: false },
    },
    {
      label: 'media verification stays on worker round',
      ticket: sampleTicket(),
      triggers: [integrationGateTrigger],
      humanChat: false,
      verification: 'media' as const,
      expected: { useSpecRetry: false },
    },
    {
      label: 'ordinary coding resume without verificationOnly stays on worker round',
      ticket: sampleTicket(),
      triggers: [integrationGateTrigger],
      humanChat: false,
      verification: undefined,
      expected: { useSpecRetry: false },
    },
    {
      label: 'non-retryable integration_conflict without ruling stays on worker round',
      ticket: sampleTicket({}, { last_failure: { code: 'integration_conflict', detail: 'Conflict.' } }),
      triggers: [conflictGateTrigger],
      humanChat: false,
      verification: 'spec_tests' as const,
      expected: { useSpecRetry: false },
    },
  ])('routes $label', ({ ticket, triggers, humanChat, instruction, verification, expected }) => {
    expect(resolveSpecRetryRequest({ ticket, triggers, humanChat, instruction, verification })).toEqual(expected)
  })
})
