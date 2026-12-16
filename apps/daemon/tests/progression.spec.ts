import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { TicketSummary } from '../lib/core/ticket/types.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { RouterStateStore } from '../lib/core/router/state-store.mts'
import { nextStep, sameExecution } from '../lib/core/router/progression.mts'

// Progression audit. A wake, an execution and a delivery receipt have separate identities.
const ticket = { key: 'APP-1', project: 'app', status: 'in_progress', type: 'task', blocked_by: [],
  meta: { todo_id: 'abcd0123', attempts: 2, worktree_id: 'abcd0123' } } as unknown as TicketSummary
const todo = { id: 'abcd0123', ticket_key: 'APP-1', project: 'app', worktree_id: 'abcd0123', attempt: 2,
  branch: 'feature', status: 'in_progress', worker: { run_id: 'run', result_file: 'result.json' } } as RuntimeTodoRecord
const observation = { assigned: true, dependencies: [], bot: false, now: 0 }

describe('local progression', () => {
  it.each([
    ['missing record', undefined, { kind: 'wait', reason: 'execution_binding' }],
    ['old generation', { attempt: 1 }, { kind: 'wait', reason: 'execution_binding' }],
    ['pending verification', { spec_retry: { id: 'retry' } }, { kind: 'run', action: 'reverify' }],
    ['delivery receipt', { delivery_intent: { step: 'applied' } }, { kind: 'run', action: 'delivery' }],
    ['orphan review', { status: 'ready' }, { kind: 'wait', reason: 'recovery_required' }],
    ['queued worker', { status: 'queued' }, { kind: 'run', action: 'dispatch' }],
    ['interrupted worker', { paused: { phase: 'worker' } }, { kind: 'run', action: 'worker' }],
  ] as const)('identifies the next owner for %s', (_, state, expected) => {
    const record = state && { ...todo, ...state } as RuntimeTodoRecord
    expect(nextStep(ticket, record, observation)).toMatchObject(expected)
  })

  it('preserves cancellation, assignment and live ownership before considering local work', () => {
    const running = { ...observation, run: 'run' }
    expect(nextStep({ ...ticket, status: 'cancelled' }, todo, running)).toMatchObject({ kind: 'terminal' })
    expect(nextStep(ticket, todo, { ...running, assigned: false })).toMatchObject({ kind: 'wait', owner: 'device' })
    expect(nextStep(ticket, todo, running)).toEqual({ kind: 'running', owner: 'run' })
  })

  it('rejects late completion and progress writes from the previous run of the same attempt', async () => {
    const root = await mkdtemp(join(tmpdir(), 'generation-'))
    vi.stubEnv('WRENYARD_STATE_HOME', root)
    try {
      const store = new RouterStateStore(root)
      const current = { ...todo, worker: { ...todo.worker, run_id: 'next', resume_count: 1 } }
      expect(sameExecution(current, todo)).toBe(false)
      await store.writeTodoAsync(current)
      await expect(store.writeTodoAsync(todo)).rejects.toMatchObject({ code: 'candidate_changed' })
      await expect(store.updateTodo(todo, record => { record.status = 'done' })).rejects.toMatchObject({ code: 'candidate_changed' })
      await store.writeWorkerPid(todo.id, 'run', 1234)
      expect(store.readTodo(todo.id)).toMatchObject(current)
      expect(store.readTodo(todo.id).worker.pid).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true })
    }
  })
})
