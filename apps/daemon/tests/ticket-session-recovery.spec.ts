// Source: cutover-resilient delivery and sessions, section 2.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService, type PiLaunchSpec, type PiRunResult, type PiRuntimeHandle } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketChatService } from '../lib/daemon/services/ticket-chat-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { sessionInterruptReason, TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { fixedBudget } from './resource-fixtures.ts'

vi.mock('../lib/core/vcs/git.mts', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/core/vcs/git.mts')>(),
  runGit: async () => ({ code: 0, stdout: '', stderr: '' }),
}))

describe('external session cancellation policy', () => {
  it.each(['shutdown', 'pause'])('records a %s as a restart', reason => {
    expect(sessionInterruptReason(reason)).toBe('daemon_restart')
  })
  it.each(['user', 'system', 'reviewer_budget', undefined])('leaves %s terminal', reason => {
    expect(sessionInterruptReason(reason)).toBeUndefined()
  })
})

describe('ticket session cutover', () => {
  let root: string, workspace: string, key: string
  let router: TicketRouterService, chat: TicketChatService, sessions: TicketSessionService, runtime: PiRuntimeService
  let role: 'worker' | 'reviewer'
  let launches: PiLaunchSpec[], prompts: string[]
  /** The Bot's scripted pi_session call when a test expects its refusal, and the refusal it received. */
  let refusedCall: Record<string, unknown> | undefined, refusal: { status: number; text: string } | undefined
  let finish: (result?: Partial<PiRunResult>) => void
  const ticket = () => TicketBoard.readLatest(workspace, board => board.view(key))
  const idle = () => vi.waitFor(() => expect(chat.isActive(key)).toBe(false))
  const running = () => vi.waitFor(async () => expect((await ticket()).sessions).toMatchObject([{ status: 'running' }]))

  async function delegate() {
    const { ticket: requested, instruction } = TicketBoard.run(workspace, false, board => board.instruct(key, { kind: 'follow_up', text: 'Check the change.' }, 'local'))
    chat.acceptInstruction(requested, instruction!)
    await idle()
    await running()
    expect(launches).toHaveLength(1)
    return instruction!.id
  }

  async function boot() {
    const readConfig = () => normalizeWrenyardServiceConfig({ models: { default: { model: 'fixture/model' } } }, { configDir: root })
    runtime = new PiRuntimeService({ readConfig })
    router = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    vi.spyOn(router.engine.projects, 'resolveWorktreePath').mockResolvedValue(root)
    sessions = new TicketSessionService(workspace, router.engine.projects, runtime, readConfig)
    chat = new TicketChatService(router, runtime, sessions)
    router.chat = chat
    router.ticketSessions = sessions
    let active: PiRuntimeHandle | undefined
    vi.spyOn(runtime, 'get').mockImplementation(id => active?.runId === id ? active : undefined)
    vi.spyOn(runtime, 'has').mockImplementation(id => active?.runId === id)
    vi.spyOn(runtime, 'cancel').mockImplementation(async (id, reason) => { await runtime.get(id)?.kill(reason) })
    // The runtime verifies the interrupted conversation before a coding session resumes it.
    vi.spyOn(runtime, 'repairSession').mockImplementation(async (_workspace, _runId, _cwd, session) => ({ sessionId: session.id, canTruncate: true, notes: [] }))
    vi.spyOn(runtime, 'launch').mockImplementation(async (spec, options) => {
      const { runId } = spec
      const result: PiRunResult = { exitCode: 0, model: 'fixture/model', reasoningEffort: 'default',
        timedOut: false, cancelled: false, outputStarted: true }
      let settle!: (result: PiRunResult) => void
      const run = new Promise<PiRunResult>(resolve => { settle = resolve })
      const handle: PiRuntimeHandle = { runId, model: result.model, pid: process.pid, subscribe: () => () => {}, wait: () => run,
        kill: async reason => finish({ cancelled: true, cancelReason: reason }) }
      if (spec.role === 'bots') {
        prompts.push(spec.prompt!)
        if (prompts.length === 1) {
          const response = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
            body: JSON.stringify({ id: 'request', name: 'pi_session', arguments: JSON.stringify(refusedCall ?? { op: 'start', role, prompt: 'Check the change.',
              ...(role === 'reviewer' && { focus: 'code' }) }) }) })
          if (refusedCall) refusal = { status: response.status, text: await response.text() }
          else if (!response.ok) throw new Error(await response.text())
        }
        settle(result)
      } else {
        launches.push(spec)
        active = handle
        finish = (overrides = {}) => {
          active = undefined
          const settled = { ...result, piSessionId: 'original', ...overrides }
          // Like the runtime, a finished or stopped run leaves its receipt beside the session.
          writeFileSync(spec.resultFilePath, JSON.stringify({ run_id: runId, cancelled: settled.cancelled, cancel_reason: settled.cancelReason ?? null,
            pi_session_id: settled.piSessionId, exit_code: settled.exitCode, error: settled.error ?? null, timed_out: settled.timedOut, model: settled.model }))
          if (spec.readOnly && !overrides.cancelled) options?.onEvent?.({ type: 'record', runId, attempt: 0,
            record: { type: 'message_end', message: { role: 'assistant', content: 'Review completed.' } } })
          settle(settled)
        }
      }
      return handle
    })
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    root = mkdtempSync(join(tmpdir(), 'session-recovery-'))
    workspace = join(root, 'workspace')
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    const project = join(workspace, 'projects', 'sample')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'sample.wyproj'), JSON.stringify({ name: 'sample', description: 'Fixture', hosts: { [hostname()]: root }, git: { default_branch: 'main' } }))
    key = TicketBoard.run(workspace, false, board => {
      const { key } = board.create({ project: 'sample', title: 'Check the change' })
      // A hand-held worktree without a Router record: only here may the Bot start a coding Worker.
      board.update(key, { worktree_id: '1234abcd' }, 'local')
      board.move(key, 'in_progress', 'local')
      return key
    })
    launches = []
    prompts = []
    role = 'worker'
    refusedCall = refusal = undefined
    await boot()
  })

  async function shutdown() {
    await router.drain()
    await router.stop()
    await runtime.shutdown()
  }

  afterEach(async () => {
    await shutdown()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  it.each(['worker', 'reviewer'] as const)('continues a delegated %s across two drains and finishes the instruction only after its result turn', async kind => {
    role = kind
    const instructionId = await delegate()
    const rounds = (await ticket()).meta!.worker_rounds
    expect(rounds ?? 0).toBe(kind === 'worker' ? 1 : 0)
    for (const count of [1, 2]) {
      await shutdown()
      expect((await ticket()).sessions).toMatchObject([{ status: 'interrupted', interrupt_reason: 'daemon_restart', piSessionId: 'original' }])
      await boot()
      await sessions.reconcileLocal('other-device')
      expect(launches).toHaveLength(count)
      if (count === 2) await chat.reconcile()
      await sessions.reconcileLocal(hostname())
      await running()
      await sessions.reconcileLocal(hostname())
      expect(launches).toHaveLength(count + 1)
      expect(launches.at(-1)).toMatchObject({ role: kind, resumeSessionId: 'original', runId: launches[0].runId })
      expect((await ticket()).sessions).toMatchObject([{ status: 'running', restart_count: count }])
      expect((await ticket()).meta?.pending_instruction?.id).toBe(instructionId)
      expect(prompts).toHaveLength(1)
    }
    finish()
    await vi.waitFor(async () => expect((await ticket()).meta?.pending_instruction).toBeUndefined())
    await idle()
    expect(prompts[1]).toContain(kind === 'worker' ? 'session.finished' : 'reviewer.reported')
    expect((await ticket()).sessions).toMatchObject([{ status: 'completed', piSessionId: 'original' }])
    expect((await ticket()).meta?.worker_rounds).toBe(rounds)
    await chat.reconcile()
    await idle()
    expect(prompts).toHaveLength(2)
  })

  // A commit from a session outside the Router leaves the recorded candidate behind and fails every later approval with candidate_changed.
  it.each([
    ['starting a Worker', { op: 'start', role: 'worker', prompt: 'Fix the caption.' }],
    ['resuming a Worker started outside the Router', { op: 'resume', sessionId: 'outside', prompt: 'Fix the caption.' }],
  ])('refuses %s on a Router-managed ticket and points to the main Worker', async (_name, call) => {
    key = TicketBoard.run(workspace, false, board => {
      const { key } = board.create({ project: 'sample', title: 'Fix the caption', status: 'todo' })
      board.claim(key, { todo_id: 'abcd1234', worktree_id: 'abcd1234', branch: 'managed' })
      board.addSession(key, { sessionId: 'outside', kind: 'worker', model: 'fixture/model', status: 'completed', piSessionId: 'original' }, 'session')
      return key
    })
    refusedCall = call
    const { ticket: requested, instruction } = TicketBoard.run(workspace, false, board => board.instruct(key, { kind: 'follow_up', text: 'Fix it.' }, 'local'))
    chat.acceptInstruction(requested, instruction!)
    await vi.waitFor(() => expect(refusal).toBeDefined())
    await idle()
    expect(refusal).toMatchObject({ status: 400, text: expect.stringContaining('pi_session op "resume" without a sessionId') })
    expect(launches).toEqual([])
    expect((await ticket()).sessions).toMatchObject([{ sessionId: 'outside', status: 'completed' }])
    expect((await ticket()).meta?.worker_rounds ?? 0).toBe(0)
  })

  it('recovers a pause saved before board settlement and reports a real failure only once', async () => {
    await delegate()
    const { sessionId } = (await ticket()).sessions![0]
    await shutdown()
    // Restore the checkpoint between writing the runtime result and settling the board.
    TicketBoard.run(workspace, false, board => board.updateSession(key, { sessionId, status: 'running' }, 'session'))
    writeFileSync(launches[0].resultFilePath, JSON.stringify({ run_id: launches[0].runId, cancelled: true, cancel_reason: 'pause', pi_session_id: 'original' }))
    await boot()
    await sessions.reconcileAll()
    expect((await ticket()).sessions).toMatchObject([{ status: 'interrupted', interrupt_reason: 'daemon_restart' }])
    await Promise.all([sessions.reconcileLocal(hostname()), sessions.reconcileLocal(hostname())])
    await running()
    expect(launches).toHaveLength(2)
    expect(launches[1]).toMatchObject({ resumeSessionId: 'original', runId: launches[0].runId })
    finish({ exitCode: 1, error: 'Provider unavailable' })
    await vi.waitFor(async () => expect((await ticket()).meta?.pending_instruction).toBeUndefined())
    await idle()
    await sessions.reconcileLocal(hostname())
    expect(launches).toHaveLength(2)
    expect(prompts[1]).toContain('"status":"failed"')
    expect((await ticket()).meta?.worker_rounds).toBe(1)
  })

  it('reports an exhausted recovery limit without another launch', async () => {
    await delegate()
    await shutdown()
    const { sessionId } = (await ticket()).sessions![0]
    TicketBoard.run(workspace, false, board => board.updateSession(key, { sessionId, restart_count: 8 }, 'session'))
    await boot()
    await sessions.reconcileLocal(hostname())
    await vi.waitFor(async () => expect((await ticket()).meta?.pending_instruction).toBeUndefined())
    await idle()
    expect(launches).toHaveLength(1)
    expect((await ticket()).sessions).toMatchObject([{ status: 'failed', restart_count: 8 }])
    expect(prompts[1]).toContain('session.finished')
  })

  it.each(['worker', 'reviewer'] as const)('never revives a user-interrupted %s after a restart', async kind => {
    role = kind
    await delegate()
    const { sessionId } = (await ticket()).sessions![0]
    expect(await sessions.interrupt(key, sessionId)).toMatchObject({ status: 'interrupted' })
    await shutdown()
    await boot()
    await chat.reconcile()
    await sessions.reconcileLocal(hostname())
    await vi.waitFor(() => expect(chat.hasActiveStages).toBe(false))
    expect(launches).toHaveLength(1)
    expect((await ticket()).sessions![0].interrupt_reason).toBeUndefined()
  })
})
