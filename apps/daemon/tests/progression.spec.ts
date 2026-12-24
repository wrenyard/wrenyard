import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { TicketRouter } from '../lib/core/router/engine.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketSummary, TicketView } from '../lib/core/ticket/types.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { RouterStateStore } from '../lib/core/router/state-store.mts'
import { isAdvancing, nextStep, sameExecution } from '../lib/core/router/progression.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { registerProject } from './worktree-git-fixture.ts'

vi.mock('../lib/core/vcs/git.mts', () => ({ runGit: vi.fn() }))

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

  it('does not deliver a held decision when an old delivery intent exists without current approval', () => {
    const waiting = {
      ...ticket,
      meta: { ...ticket.meta, awaiting_decision: { at: '2026-01-01T00:00:00Z', actor: 'system' } },
    } as TicketSummary
    const held = { ...todo, delivery_intent: { step: 'verified' } } as RuntimeTodoRecord
    expect(isAdvancing(waiting)).toBe(false)
    expect(nextStep(waiting, held, observation)).toMatchObject({ kind: 'wait', reason: 'decision', owner: 'project' })
  })

  it.each(['system', 'ticket-bot'])('keeps a delivery intent held by %s until a current approval', async actor => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'held-delivery-')))
    const workspace = join(root, 'workspace')
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    const budget = await fixedBudget()
    try {
      await mkdir(join(root, 'app', '.git'), { recursive: true })
      registerProject(workspace, 'app', join(root, 'app'), { git: { default_branch: 'main' } })
      const candidate = 'b'.repeat(40)
      const branch = `wrenyard/${todo.id}`
      const { key } = await TicketBoard.mutateAsync(workspace, board => {
        const created = board.create({ project: 'app', type: 'task', status: 'todo', title: 'Hold the delivery' })
        board.claim(created.key, { todo_id: todo.id, worktree_id: todo.id, branch })
        return board.handoff(created.key, candidate)
      }, undefined, undefined, { envName: hostname() })
      const file = join(workspace, 'tickets', `${key}.json`)
      const stored = JSON.parse(await readFile(file, 'utf8'))
      stored.meta.awaiting_decision = { at: '2026-01-01T00:00:00Z', actor }
      await writeFile(file, JSON.stringify(stored))
      const read = () => TicketBoard.readLatest(workspace, board => board.view(key))
      const held = await read()

      const router = new TicketRouter(workspace, budget, undefined, undefined, undefined, () => {}, undefined, () => hostname())
      const deliver = vi.spyOn(router.delivery, 'deliver').mockResolvedValue(held)
      const now = new Date().toISOString()
      const record = { ...todo, ticket_key: key, attempt: 1, branch, status: 'ready', candidate_commit: candidate,
        verified_commit: candidate, verified_intent: reviewIntentHash(held), delivery_intent: { step: 'verified', candidate },
        created_at: now, updated_at: now } as unknown as RuntimeTodoRecord
      router.state.writeTodo(record)
      const processReview = (router as unknown as { processReview(todo: RuntimeTodoRecord, ticket: TicketView, leased: boolean, options: object, result: object): Promise<void> })
        .processReview.bind(router)
      await processReview(record, held, false, {}, { picked_up: [], delivered: [] })
      expect(deliver).not.toHaveBeenCalled()
      expect((await read()).meta?.awaiting_decision).toMatchObject({ actor })

      const gate = () => TicketBoard.mutateAsync(workspace, board => board.delivery(key, {}, false, true))
      await expect(gate()).rejects.toMatchObject({ code: 'instruction_required' })
      // An approval answers a submitted review.
      stored.meta.review_summary = { whatChanged: 'Change', whatVerified: 'Checks', decisionNeeded: true,
        candidate_commit: candidate, intent_hash: reviewIntentHash(held) }
      await writeFile(file, JSON.stringify(stored))
      await TicketBoard.mutateAsync(workspace, board => board.instruct(key, { kind: 'approve', text: 'Deliver it' }, 'local'))
      await expect(gate()).resolves.toMatchObject({ key })
    } finally {
      await budget.close()
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true })
    }
  })

  // ST-2: unified ticket status spec, section 3.3.
  it('waits for the decision while a failure or candidate is held and continues once the hold is cleared', () => {
    const held = { awaiting_decision: { at: '2026-01-01T00:00:00Z', actor: 'ticket-bot' } }
    for (const [state, record, action] of [
      [{ last_failure: { code: 'failed_spec_tests', detail: 'Checks failed.' } }, { status: 'awaiting_bot' }, 'failure'],
      [{ candidate_commit: 'abcd1234' }, { status: 'ready' }, 'review'],
      [{}, { status: 'queued' }, 'dispatch'],
    ] as const) {
      const work = { ...todo, ...record } as RuntimeTodoRecord
      const waiting = { ...ticket, meta: { ...ticket.meta, ...state, ...held } } as TicketSummary
      expect(isAdvancing(waiting)).toBe(false)
      expect(nextStep(waiting, work, observation)).toMatchObject({ kind: 'wait', reason: 'decision', owner: 'project' })
      const cleared = { ...ticket, meta: { ...ticket.meta, ...state } } as TicketSummary
      expect(isAdvancing(cleared)).toBe(true)
      expect(nextStep(cleared, work, observation)).toMatchObject({ kind: 'run', action })
    }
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
