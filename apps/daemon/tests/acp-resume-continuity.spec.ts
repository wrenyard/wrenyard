// ST-1: Router ACP rework resumption and cutover inspection after RunRegistry cleanup.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeAgent, messageChunk, type FakeAgentScript } from '@wrenyard/client-acp/testing'

const worktreeDriverMocks = vi.hoisted(() => ({
  preflightWorktree: vi.fn(),
  inspectHandoff: vi.fn(),
  repairWorktreeStatus: vi.fn(),
  autoRebaseWorktree: vi.fn(),
  assertCandidate: vi.fn(),
  worktreeHead: vi.fn(),
}))

const localBranchMocks = vi.hoisted(() => ({
  requireLocalBranchAsync: vi.fn(),
  localBranchAsync: vi.fn(),
}))

const gitMocks = vi.hoisted(() => ({
  runGit: vi.fn(),
}))

const worktreeStateMocks = vi.hoisted(() => ({
  gitOperationInProgressAsync: vi.fn(),
}))

const factSourceMocks = vi.hoisted(() => ({
  collectFactPack: vi.fn(),
  storeFactPack: vi.fn(),
}))

vi.mock('../lib/core/project/worktree-driver.mts', async importOriginal => {
  const original = await importOriginal<typeof import('../lib/core/project/worktree-driver.mts')>()
  return {
    ...original,
    preflightWorktree: worktreeDriverMocks.preflightWorktree,
    inspectHandoff: worktreeDriverMocks.inspectHandoff,
    repairWorktreeStatus: worktreeDriverMocks.repairWorktreeStatus,
    autoRebaseWorktree: worktreeDriverMocks.autoRebaseWorktree,
    assertCandidate: worktreeDriverMocks.assertCandidate,
    worktreeHead: worktreeDriverMocks.worktreeHead,
  }
})

vi.mock('../lib/core/project/local-branch.mts', async importOriginal => {
  const original = await importOriginal<typeof import('../lib/core/project/local-branch.mts')>()
  return {
    ...original,
    requireLocalBranchAsync: localBranchMocks.requireLocalBranchAsync,
    localBranchAsync: localBranchMocks.localBranchAsync,
  }
})

vi.mock('../lib/core/vcs/git.mts', () => ({
  runGit: gitMocks.runGit,
}))

vi.mock('../lib/core/vcs/worktree-state.mts', async importOriginal => {
  const original = await importOriginal<typeof import('../lib/core/vcs/worktree-state.mts')>()
  return {
    ...original,
    gitOperationInProgressAsync: worktreeStateMocks.gitOperationInProgressAsync,
  }
})

vi.mock('../lib/core/router/ticket-fact-sources.mts', () => ({
  collectFactPack: factSourceMocks.collectFactPack,
  storeFactPack: factSourceMocks.storeFactPack,
}))

import { TicketRouter, type TicketBotAgent } from '../lib/core/router/engine.mts'
import { workerEventsCopy, workerFiles } from '../lib/core/router/state-store.mts'
import type { RouterOptions, RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import {
  AGENT_EVENT_SCHEMA_VERSION,
  AgentExecutor,
  appendCanonicalEvents,
  type AgentExecutorOptions,
} from '../lib/daemon/execution/index.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { registerProject } from './worktree-git-fixture.ts'

const BASE_SHA = 'a'.repeat(40)
const CANDIDATE_SHA = 'b'.repeat(40)
const ACP_MODEL = 'acp:fake/default'
const ROUTER_OPTIONS: RouterOptions = {
  model: ACP_MODEL,
  reasoningEffort: 'default',
  workerTimeoutMs: 60_000,
}

class QueuedAgents {
  readonly fakes: ReturnType<typeof fakeAgent>[] = []
  constructor(private readonly queue: FakeAgentScript[]) {}

  readonly transport: NonNullable<AgentExecutorOptions['acpTransport']> = () => {
    const script = this.queue.length > 1 ? this.queue.shift()! : this.queue[0]!
    const fake = fakeAgent({ ...script, holdPrompt: true })
    this.fakes.push(fake)
    return fake.transport()
  }
}

async function settle(turns = 25): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise(resolve => setTimeout(resolve, 2))
}

interface Harness {
  root: string
  workspace: string
  worktree: string
  todoId: string
  key: string
  budget: Awaited<ReturnType<typeof fixedBudget>>
  runtime: AgentExecutor
  router: TicketRouter
  agents: QueuedAgents
  bot: TicketBotAgent & {
    gateFailed: ReturnType<typeof vi.fn>
    workerFinished: ReturnType<typeof vi.fn>
    wakeStalledCandidate: ReturnType<typeof vi.fn>
  }
}

async function createHarness(scripts: FakeAgentScript[]): Promise<Harness> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'acp-rework-resume-')))
  const workspace = join(root, 'workspace')
  const stateRoot = join(root, 'state')
  const repoDir = join(root, 'repo')
  const todoId = 'abcd1234'
  const branch = `wrenyard/${todoId}`
  const worktree = join(stateRoot, 'worktrees', todoId)
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi-agent'))
  mkdirSync(join(repoDir, '.git'), { recursive: true })
  mkdirSync(join(worktree, '.git'), { recursive: true })
  registerProject(workspace, 'app', repoDir, { git: { default_branch: 'main' } })

  const env = hostname()
  const { key } = await TicketBoard.mutateAsync(workspace, board => {
    const created = board.create({ project: 'app', type: 'task', status: 'todo', title: 'ACP rework resume verification' })
    return board.claim(created.key, { todo_id: todoId, worktree_id: todoId, branch })
  }, undefined, undefined, { envName: env })

  const budget = await fixedBudget()
  const agents = new QueuedAgents(scripts)
  const runtime = new AgentExecutor({
    readConfig: () => ({ models: { worker: { model: ACP_MODEL } } }),
    env: { ...process.env, WRENYARD_STATE_HOME: stateRoot, PI_CODING_AGENT_DIR: join(root, 'pi-agent') },
    resolveAcpClient: async client => client === 'fake'
      ? { id: 'fake', command: 'fake-agent', args: ['acp'], displayName: 'Fake', source: 'custom' }
      : undefined,
    acpTransport: agents.transport,
    budget,
  })

  const bot = {
    gateFailed: vi.fn(),
    workerFinished: vi.fn(),
    wakeStalledCandidate: vi.fn(),
    isActive: vi.fn(() => false),
  }

  const router = new TicketRouter(workspace, budget, runtime, undefined, undefined, () => {}, undefined, () => env)
  router.ticketBot = bot
  router.leaseCoordinator.markRecoveryComplete()
  vi.spyOn(router.projects, 'resolveWorktreePath').mockResolvedValue(worktree)

  return { root, workspace, worktree, todoId, key, budget, runtime, router, agents, bot }
}

const cleanups: (() => Promise<void>)[] = []

beforeEach(() => {
  worktreeDriverMocks.preflightWorktree.mockReset().mockResolvedValue(undefined)
  worktreeDriverMocks.inspectHandoff.mockReset().mockResolvedValue({ ok: true, head: CANDIDATE_SHA })
  worktreeDriverMocks.repairWorktreeStatus.mockReset().mockResolvedValue('')
  worktreeDriverMocks.autoRebaseWorktree.mockReset().mockResolvedValue({ status: 'current', branch: 'main', target: BASE_SHA, base: BASE_SHA, behind: 0 })
  worktreeDriverMocks.assertCandidate.mockReset().mockResolvedValue(undefined)
  worktreeDriverMocks.worktreeHead.mockReset().mockResolvedValue(CANDIDATE_SHA)
  localBranchMocks.requireLocalBranchAsync.mockReset().mockResolvedValue('main')
  localBranchMocks.localBranchAsync.mockReset().mockResolvedValue('main')
  worktreeStateMocks.gitOperationInProgressAsync.mockReset().mockResolvedValue(false)
  gitMocks.runGit.mockReset().mockImplementation(async (_cwd: string, args: string[]) => {
    if (args[0] === 'branch' && args[1] === '--show-current') return { code: 0, stdout: 'wrenyard/abcd1234\n', stderr: '' }
    if (args[0] === 'log') return { code: 0, stdout: `${CANDIDATE_SHA.slice(0, 7)} feat: work\n`, stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  })
  factSourceMocks.collectFactPack.mockReset().mockResolvedValue({ version: 1, ticket: 'ticket-1', sections: {} })
  factSourceMocks.storeFactPack.mockReset().mockResolvedValue('/tmp/fact-pack.json')
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.unstubAllEnvs()
})

describe('ST-1: Router ACP rework resumption and cutover inspection', () => {
  it('resumes an archived ACP worker via session/load after handoff cleans RunRegistry without degrading to a cold session', async () => {
    const h = await createHarness([
      { sessionId: 'acp-sess-1', prompt: [{ update: messageChunk('Round 1 finished.') }] },
      { loadableSessionId: 'acp-sess-1', sessionId: 'acp-cold-should-not-use', prompt: [{ update: messageChunk('Round 2 finished.') }] },
    ])
    cleanups.push(async () => {
      await h.runtime.shutdown()
      await h.budget.close()
      rmSync(h.root, { recursive: true, force: true })
    })

    // Seed an active todo for round 1 and execute the real ACP worker through AgentExecutor.
    const files = workerFiles(h.key, h.todoId, 1)
    const runId = `router-${h.todoId}-1`
    const eventsLog = workerEventsCopy(h.key, h.todoId, 1, 0)
    const handle = await h.runtime.run({
      modelChain: [{ model: ACP_MODEL, reasoningEffort: 'default' }],
      cwd: h.worktree,
      prompt: 'Round 1 task',
      concurrency: { pool: 'compute', processWork: 'worker', budgetClass: 'worker' },
      retention: 'keep',
      meta: {
        runId,
        workspace: h.workspace,
        owner: { kind: 'worker', ref: h.todoId },
        eventsLog,
        resultFilePath: files.result_file,
        labels: { todoId: h.todoId, ticketKey: h.key },
      },
    })
    await settle()
    h.agents.fakes[0]!.agent.finishPrompt()
    const round1Outcome = await handle.result
    expect(round1Outcome).toMatchObject({ status: 'completed', sessionHandle: 'acp-sess-1' })

    const now = new Date().toISOString()
    const todo: RuntimeTodoRecord = {
      id: h.todoId,
      ticket_key: h.key,
      project: 'app',
      branch: `wrenyard/${h.todoId}`,
      worktree_id: h.todoId,
      worktree_path: h.worktree,
      base_sha: BASE_SHA,
      candidate_commit: null,
      verified_commit: null,
      merged_commit: null,
      status: 'in_progress',
      attempt: 1,
      worker: {
        client: 'pi',
        model: ACP_MODEL,
        reasoning_effort: 'default',
        pid: null,
        run_id: runId,
        pi_session_id: 'acp-sess-1',
        started_at: now,
        finished_at: null,
        exit_code: null,
        result_file: files.result_file,
      },
      error: null,
      blocked_reason: null,
      created_at: now,
      updated_at: now,
    }
    await h.router.state.writeTodoAsync(todo)
    await h.router.state.writeSlotAsync({
      todo_id: h.todoId,
      ticket_key: h.key,
      attempt: 1,
      project: 'app',
      started_at: now,
      continuation: false,
    })

    // Tick 1: completes handoff and removes RunRegistry record via acknowledgeWorker().
    await h.router.tick(ROUTER_OPTIONS)
    expect(h.bot.workerFinished).toHaveBeenCalledTimes(1)
    expect(await h.runtime.runRecord(h.workspace, runId)).toBeUndefined()
    expect(h.router.state.readTodo(h.todoId).status).toBe('ready')

    // Ticket Bot requests a rework round.
    const verifiedCandidate = h.bot.workerFinished.mock.calls[0]![1]
    await h.router.requestWorkerRound(h.key, 'req-rework-1', 'Please fix the edge case.', 3, verifiedCandidate)

    // Tick 2: launches rework round — must recognize archived ACP session and call session/load.
    await h.router.tick(ROUTER_OPTIONS)
    await settle()

    expect(h.agents.fakes).toHaveLength(2)
    expect(h.agents.fakes[1]!.agent.received['session/load']).toEqual([
      expect.objectContaining({ sessionId: 'acp-sess-1', cwd: h.worktree }),
    ])
    expect(h.agents.fakes[1]!.agent.received['session/new']).toBeUndefined()

    const resumedTodo = h.router.state.readTodo(h.todoId)
    expect(resumedTodo.worker.resume_mode).toBe('session')
    expect(resumedTodo.worker.pi_session_id).toBe('acp-sess-1')

    const ticket = await TicketBoard.readLatest(h.workspace, board => board.view(h.key))
    expect(ticket.comments.some(comment => comment.body.includes('无法续跑'))).toBe(false)

    h.agents.fakes[1]!.agent.finishPrompt()
    await settle()
  })

  it('recognizes a completed ACP turn during cutover inspection even when RunRegistry was cleaned up', async () => {
    const h = await createHarness([])
    cleanups.push(async () => {
      await h.runtime.shutdown()
      await h.budget.close()
      rmSync(h.root, { recursive: true, force: true })
    })

    const files = workerFiles(h.key, h.todoId, 1)
    const runId = `router-${h.todoId}-1`
    const eventsLog = workerEventsCopy(h.key, h.todoId, 1, 0)
    const startedMs = Date.now() - 2_000
    const startedAt = new Date(startedMs).toISOString()

    // Simulate a cutover where the ACP agent already flushed turn.finished & run.ended(completed),
    // but the RunRegistry record was cleared and a paused checkpoint remained on the todo.
    await appendCanonicalEvents(eventsLog, [
      {
        v: AGENT_EVENT_SCHEMA_VERSION,
        type: 'run.started',
        runId,
        attempt: 0,
        ts: startedMs + 10,
        driver: 'acp',
        model: ACP_MODEL,
        sessionHandle: 'acp-cutover-done',
      },
      {
        v: AGENT_EVENT_SCHEMA_VERSION,
        type: 'turn.started',
        runId,
        attempt: 0,
        ts: startedMs + 20,
        prompt: 'Implement cutover check',
      },
      {
        v: AGENT_EVENT_SCHEMA_VERSION,
        type: 'turn.finished',
        runId,
        attempt: 0,
        ts: startedMs + 100,
        finalText: 'All changes committed.',
        stopReason: 'stop',
      },
      {
        v: AGENT_EVENT_SCHEMA_VERSION,
        type: 'run.ended',
        runId,
        attempt: 0,
        ts: startedMs + 110,
        status: 'completed',
        model: ACP_MODEL,
        sessionHandle: 'acp-cutover-done',
        finalText: 'All changes committed.',
      },
    ])
    mkdirSync(dirname(files.result_file), { recursive: true })
    writeFileSync(files.result_file, JSON.stringify({
      run_id: runId,
      driver: 'acp',
      exit_code: 0,
      model: ACP_MODEL,
      session_handle: 'acp-cutover-done',
      acp_session_id: 'acp-cutover-done',
      events_log: eventsLog,
      output_started: true,
      timed_out: false,
      cancelled: true,
      cancel_reason: 'pause',
      pause_forced: false,
      error: null,
      started_at: startedAt,
      finished_at: new Date(startedMs + 120).toISOString(),
    }) + '\n')

    const todo: RuntimeTodoRecord = {
      id: h.todoId,
      ticket_key: h.key,
      project: 'app',
      branch: `wrenyard/${h.todoId}`,
      worktree_id: h.todoId,
      worktree_path: h.worktree,
      base_sha: BASE_SHA,
      candidate_commit: null,
      verified_commit: null,
      merged_commit: null,
      status: 'in_progress',
      attempt: 1,
      paused: {
        reason: 'cutover_paused',
        phase: 'worker',
        paused_at: new Date(startedMs + 120).toISOString(),
        forced: false,
        elapsed_ms: 120,
        pi_session_id: 'acp-cutover-done',
      },
      worker: {
        client: 'pi',
        model: ACP_MODEL,
        reasoning_effort: 'default',
        pid: null,
        run_id: runId,
        pi_session_id: 'acp-cutover-done',
        started_at: startedAt,
        finished_at: new Date(startedMs + 120).toISOString(),
        exit_code: 0,
        interrupted: true,
        result_file: files.result_file,
      },
      error: null,
      blocked_reason: null,
      created_at: startedAt,
      updated_at: startedAt,
    }
    await h.router.state.writeTodoAsync(todo)
    await h.router.state.writeSlotAsync({
      todo_id: h.todoId,
      ticket_key: h.key,
      attempt: 1,
      project: 'app',
      started_at: startedAt,
      continuation: false,
      paused: true,
    })

    expect(await h.runtime.runRecord(h.workspace, runId)).toBeUndefined()

    // Tick should recognize the completed ACP turn via canonical events and hand off without relaunching.
    await h.router.tick(ROUTER_OPTIONS)

    expect(h.agents.fakes).toHaveLength(0)
    expect(h.bot.workerFinished).toHaveBeenCalledTimes(1)
    expect(h.router.state.readTodo(h.todoId).status).toBe('ready')
  })

  it('posts engine-neutral degradation copy without hardcoded pi wording when session resume genuinely fails', async () => {
    const h = await createHarness([
      { sessionId: 'acp-fresh-after-degrade', prompt: [{ update: messageChunk('Fresh session complete.') }] },
    ])
    cleanups.push(async () => {
      await h.runtime.shutdown()
      await h.budget.close()
      rmSync(h.root, { recursive: true, force: true })
    })

    const files = workerFiles(h.key, h.todoId, 1)
    const runId = `router-${h.todoId}-1`
    const now = new Date().toISOString()
    mkdirSync(dirname(files.result_file), { recursive: true })
    writeFileSync(files.result_file, JSON.stringify({
      run_id: runId,
      driver: 'acp',
      exit_code: 0,
      model: ACP_MODEL,
      session_handle: 'missing-session-id',
      acp_session_id: 'missing-session-id',
      output_started: true,
      timed_out: false,
      cancelled: true,
      cancel_reason: 'pause',
      pause_forced: true,
      error: null,
      started_at: now,
      finished_at: now,
    }) + '\n')
    const todo: RuntimeTodoRecord = {
      id: h.todoId,
      ticket_key: h.key,
      project: 'app',
      branch: `wrenyard/${h.todoId}`,
      worktree_id: h.todoId,
      worktree_path: h.worktree,
      base_sha: BASE_SHA,
      candidate_commit: null,
      verified_commit: null,
      merged_commit: null,
      status: 'in_progress',
      attempt: 1,
      paused: {
        reason: 'cutover_paused',
        phase: 'worker',
        paused_at: now,
        forced: true,
        elapsed_ms: 100,
        pi_session_id: 'missing-session-id',
      },
      worker: {
        client: 'pi',
        model: ACP_MODEL,
        reasoning_effort: 'default',
        pid: null,
        run_id: runId,
        pi_session_id: 'missing-session-id',
        started_at: now,
        finished_at: now,
        exit_code: null,
        interrupted: true,
        result_file: files.result_file,
      },
      error: null,
      blocked_reason: null,
      created_at: now,
      updated_at: now,
    }
    await h.router.state.writeTodoAsync(todo)
    await h.router.state.writeSlotAsync({
      todo_id: h.todoId,
      ticket_key: h.key,
      attempt: 1,
      project: 'app',
      started_at: now,
      continuation: false,
      paused: true,
    })

    vi.spyOn(h.runtime, 'prepareResume').mockResolvedValueOnce(undefined)

    await h.router.tick(ROUTER_OPTIONS)
    await settle()

    expect(h.router.state.readTodo(h.todoId).worker.resume_mode).toBe('degraded')
    const ticket = await TicketBoard.readLatest(h.workspace, board => board.view(h.key))
    const degraded = ticket.comments.find(comment => comment.body.includes('无法续跑原会话'))
    expect(degraded).toBeDefined()
    expect(degraded!.body).toBe('无法续跑原会话，已在原工作树新开会话续跑，保留已有改动。')
    expect(degraded!.body).not.toMatch(/pi/i)

    h.agents.fakes[0]!.agent.finishPrompt()
    await settle()
  })
})
