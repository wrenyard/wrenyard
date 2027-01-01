import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
import { workerFiles } from '../lib/core/router/state-store.mts'
import type { RouterOptions, RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { formatWorkerContext } from '../lib/core/router/worker-context.mts'
import { createWorkerEvidenceTool } from '../lib/core/router/worker-evidence-tool.mts'
import { dirtyWorktreeBouncePrompt, workerProtocol } from '../lib/core/router/worker-runner.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { AgentExecutor, AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { registerProject } from './worktree-git-fixture.ts'

const BASE_SHA = 'a'.repeat(40)
const CANDIDATE_SHA = 'b'.repeat(40)
const ROUTER_OPTIONS: RouterOptions = {
  model: 'fixture/worker',
  reasoningEffort: 'default',
  workerTimeoutMs: 60_000,
}

interface Harness {
  root: string
  workspace: string
  worktree: string
  todoId: string
  key: string
  budget: Awaited<ReturnType<typeof fixedBudget>>
  router: TicketRouter
  launched: AgentRunSpec[]
  bot: TicketBotAgent & {
    gateFailed: ReturnType<typeof vi.fn>
    workerFinished: ReturnType<typeof vi.fn>
    wakeStalledCandidate: ReturnType<typeof vi.fn>
  }
  runtime: AgentExecutor
  writeWorkerResult: (todo: RuntimeTodoRecord, sessionHandle?: string) => void
  createRouter: () => TicketRouter
}

async function createHarness(): Promise<Harness> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dirty-bounce-')))
  const workspace = join(root, 'workspace')
  const stateRoot = join(root, 'state')
  const repoDir = join(root, 'repo')
  const todoId = 'abcd1234'
  const branch = `wrenyard/${todoId}`
  const worktree = join(stateRoot, 'worktrees', todoId)
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  mkdirSync(join(repoDir, '.git'), { recursive: true })
  mkdirSync(join(worktree, '.git'), { recursive: true })
  registerProject(workspace, 'app', repoDir, { git: { default_branch: 'main' } })

  const env = hostname()
  const { key } = await TicketBoard.mutateAsync(workspace, board => {
    const created = board.create({ project: 'app', type: 'task', status: 'todo', title: 'Ensure clean commit handoff' })
    return board.claim(created.key, { todo_id: todoId, worktree_id: todoId, branch })
  }, undefined, undefined, { envName: env })

  const budget = await fixedBudget()
  const launched: AgentRunSpec[] = []
  const runtime = {
    managesBash: false,
    has: vi.fn(() => false),
    get: vi.fn(() => undefined),
    runRecord: vi.fn(async () => undefined),
    prepareResume: vi.fn(async ({ sessionHandle }: { sessionHandle: string }) => ({
      sessionHandle,
      notes: [],
      canTruncate: false,
    })),
    inspectSessionTurn: vi.fn(async () => ({ completed: false, promptInjected: false })),
    acknowledge: vi.fn(async () => {}),
    run: vi.fn(async (spec: AgentRunSpec) => {
      launched.push(spec)
      return {
        runId: spec.meta.runId,
        pid: 4242,
        model: 'fixture/worker',
        subscribe: () => () => {},
        cancel: async () => {},
        result: Promise.resolve({
          status: 'completed' as const,
          finalText: 'Done.',
          exitCode: 0,
          model: 'fixture/worker',
          reasoningEffort: 'default',
          outputStarted: true,
          timedOut: false,
          cancelled: false,
        }),
      }
    }),
  } as unknown as AgentExecutor

  const bot = {
    gateFailed: vi.fn(),
    workerFinished: vi.fn(),
    wakeStalledCandidate: vi.fn(),
    isActive: vi.fn(() => false),
  }

  const createRouter = () => {
    const router = new TicketRouter(workspace, budget, runtime, undefined, undefined, () => {}, undefined, () => env)
    router.ticketBot = bot
    router.leaseCoordinator.markRecoveryComplete()
    vi.spyOn(router.projects, 'resolveWorktreePath').mockResolvedValue(worktree)
    return router
  }

  const router = createRouter()
  const files = workerFiles(key, todoId, 1, 0)
  const now = new Date().toISOString()
  const todo: RuntimeTodoRecord = {
    id: todoId,
    ticket_key: key,
    project: 'app',
    status: 'in_progress',
    attempt: 1,
    worktree_id: todoId,
    worktree_path: worktree,
    branch,
    base_sha: BASE_SHA,
    candidate_commit: null,
    verified_commit: null,
    merged_commit: null,
    worker: {
      client: 'pi',
      model: 'fixture/worker',
      reasoning_effort: 'default',
      pid: null,
      run_id: `router-${todoId}-1`,
      pi_session_id: 'session-initial',
      started_at: now,
      finished_at: null,
      exit_code: null,
      ...files,
    },
    error: null,
    blocked_reason: null,
    created_at: now,
    updated_at: now,
  }
  await router.state.writeTodoAsync(todo)
  await router.state.writeSlotAsync({
    todo_id: todoId,
    ticket_key: key,
    attempt: 1,
    project: 'app',
    started_at: now,
    continuation: false,
  })

  const writeWorkerResult = (record: RuntimeTodoRecord, sessionHandle = 'session-initial') => {
    mkdirSync(dirname(record.worker.result_file), { recursive: true })
    writeFileSync(record.worker.result_file, JSON.stringify({
      run_id: record.worker.run_id,
      exit_code: 0,
      session_handle: sessionHandle,
      model: 'fixture/worker',
      reasoning_effort: 'default',
      started_at: now,
      finished_at: now,
    }))
  }
  writeWorkerResult(todo)

  return { root, workspace, worktree, todoId, key, budget, router, launched, bot, runtime, writeWorkerResult, createRouter }
}

describe('Worker clean-commit prompts and Router single dirty-worktree auto-bounce (L1/L2)', () => {
  const cleanups: (() => Promise<void>)[] = []

  beforeEach(() => {
    vi.clearAllMocks()
    worktreeDriverMocks.preflightWorktree.mockResolvedValue(undefined)
    worktreeDriverMocks.autoRebaseWorktree.mockResolvedValue({
      status: 'current',
      branch: 'main',
      base: BASE_SHA,
      target: BASE_SHA,
      head: BASE_SHA,
      behind: 0,
      ahead: 0,
      conflicts: [],
    })
    worktreeDriverMocks.assertCandidate.mockResolvedValue(undefined)
    worktreeDriverMocks.worktreeHead.mockResolvedValue(CANDIDATE_SHA)
    worktreeDriverMocks.repairWorktreeStatus.mockResolvedValue('## wrenyard/abcd1234\n M src/index.ts\n?? temp-debug.log\n')
    localBranchMocks.requireLocalBranchAsync.mockResolvedValue({ branch: 'main', head: BASE_SHA })
    localBranchMocks.localBranchAsync.mockResolvedValue({ branch: 'main', head: BASE_SHA })
    worktreeStateMocks.gitOperationInProgressAsync.mockResolvedValue(false)
    gitMocks.runGit.mockResolvedValue({ code: 0, stdout: `${CANDIDATE_SHA}\n`, stderr: '' })
    factSourceMocks.collectFactPack.mockResolvedValue({ ticket: {} })
    factSourceMocks.storeFactPack.mockResolvedValue(1)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    while (cleanups.length) await cleanups.pop()!()
  })

  it('ST-1: requires clean git status self-check in workerProtocol and formatWorkerContext and keeps evidence media outside the worktree', async () => {
    expect(workerProtocol).toContain('git status --porcelain')
    expect(workerProtocol).toContain('git add')
    expect(workerProtocol).toContain('$TMPDIR')
    expect(workerProtocol).toContain('reject handoff and bounce')

    const { systemPrompt } = formatWorkerContext(
      '/workspace',
      { key: 'APP-1', project: 'app', labels: [], meta: null },
      '/state/evidence/APP-1/current',
      [],
      { agents: [], checks: [], rootContextFiles: [], skills: [] },
      '/state/worker-tmp/abcd1234',
    )

    expect(systemPrompt).toContain('git status --porcelain')
    expect(systemPrompt).toContain('$WRENYARD_EVIDENCE_DIR or $TMPDIR')
    expect(systemPrompt).toContain('never leave media files inside the Git worktree')
    expect(systemPrompt).not.toContain('Save media for the `evidence` tool in the worktree')

    const bouncePrompt = dirtyWorktreeBouncePrompt('## wrenyard/abcd1234\n M src/app.ts\n?? screenshot.png\n')
    expect(bouncePrompt).not.toContain('## wrenyard/abcd1234')
    expect(bouncePrompt).toContain(' M src/app.ts')
    expect(bouncePrompt).toContain('?? screenshot.png')
    expect(bouncePrompt).toContain('git status --porcelain')
    expect(bouncePrompt).toContain('$WRENYARD_EVIDENCE_DIR')
    expect(bouncePrompt).toContain('$TMPDIR')

    // Verify evidence tool accepts media stored in worker tempDir while still rejecting system tmpdir.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-tempdir-')))
    const externalTmp = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-external-')))
    cleanups.push(async () => {
      rmSync(root, { recursive: true, force: true })
      rmSync(externalTmp, { recursive: true, force: true })
    })
    const worktree = join(root, 'worktree')
    const evidenceDir = join(root, 'evidence')
    const tempDir = join(root, 'worker-tmp')
    mkdirSync(worktree, { recursive: true })
    mkdirSync(evidenceDir, { recursive: true })
    mkdirSync(tempDir, { recursive: true })
    const sample = new URL('../../../docs/images/agents.png', import.meta.url)
    const tempShot = join(tempDir, 'screen.png')
    const externalShot = join(externalTmp, 'outside.png')
    copyFileSync(sample, tempShot)
    copyFileSync(sample, externalShot)

    const tool = createWorkerEvidenceTool({ evidenceDir, acIds: ['ac1'], worktree, tempDir })
    const res = await tool.execute!({ file: tempShot, description: 'Captured in worker temp directory.' }, {
      id: 'ev-temp', signal: new AbortController().signal, acceptsImages: false,
    })
    expect(res).toMatchObject({ ok: true, ac: 'ac1', name: 'screen.png' })
    await expect(tool.execute!({ file: externalShot, description: 'Outside temp dir.' }, {
      id: 'ev-ext', signal: new AbortController().signal, acceptsImages: false,
    })).rejects.toThrow('Evidence 文件必须位于单据 evidence 目录、Worker 临时目录或工作树内。')
  })

  it('ST-2: auto-bounces once on first dirty_worktree without waking Ticket Bot, then hands off cleanly when fixed', async () => {
    const h = await createHarness()
    cleanups.push(async () => {
      await h.budget.close()
      rmSync(h.root, { recursive: true, force: true })
    })

    worktreeDriverMocks.inspectHandoff.mockResolvedValueOnce({
      ok: false,
      code: 'dirty_worktree',
      detail: 'Uncommitted work remains.',
    })

    await h.router.tick(ROUTER_OPTIONS)

    expect(h.bot.gateFailed).not.toHaveBeenCalled()
    expect(h.launched).toHaveLength(1)
    expect(h.launched[0]?.sessionHandle).toBe('session-initial')
    expect(h.launched[0]?.prompt).toContain('M src/index.ts')
    expect(h.launched[0]?.prompt).toContain('?? temp-debug.log')
    expect(h.launched[0]?.prompt).toContain('git status --porcelain')

    const bouncedTodo = h.router.state.readTodo(h.todoId)
    expect(bouncedTodo.status).toBe('in_progress')
    expect(bouncedTodo.dirty_worktree_bounced).toBe(true)
    expect(bouncedTodo.worker.resume_count).toBe(1)
    expect(bouncedTodo.worker_round).toBeUndefined()

    const afterBounce = await TicketBoard.readLatest(h.workspace, board => board.view(h.key))
    expect(afterBounce.status).toBe('in_progress')
    expect(afterBounce.meta?.last_failure).toBeUndefined()
    expect(afterBounce.comments.some(comment => comment.author === 'router' && comment.body.includes('已自动打回执行员'))).toBe(true)

    // Worker cleans up and commits; next tick hands off normally without waking gateFailed.
    h.writeWorkerResult(bouncedTodo)
    worktreeDriverMocks.inspectHandoff.mockResolvedValueOnce({ ok: true, head: CANDIDATE_SHA })

    await h.router.tick(ROUTER_OPTIONS)

    const handedOff = await TicketBoard.readLatest(h.workspace, board => board.view(h.key))
    expect(handedOff.meta?.last_failure).toBeUndefined()
    expect(handedOff.meta?.candidate_commit).toBe(CANDIDATE_SHA)
    expect(h.router.state.readTodo(h.todoId).status).toBe('ready')
    expect(h.bot.gateFailed).not.toHaveBeenCalled()
    expect(h.bot.workerFinished).toHaveBeenCalledTimes(1)
  })

  it('ST-2: falls back to gate failure and wakes Ticket Bot if still dirty after bounce, persists across restart, and resets on Bot nextRound', async () => {
    const h = await createHarness()
    cleanups.push(async () => {
      await h.budget.close()
      rmSync(h.root, { recursive: true, force: true })
    })

    worktreeDriverMocks.inspectHandoff.mockResolvedValue({
      ok: false,
      code: 'dirty_worktree',
      detail: 'Uncommitted work remains.',
    })

    // First dirty exit -> single auto-bounce.
    await h.router.tick(ROUTER_OPTIONS)
    expect(h.launched).toHaveLength(1)
    expect(h.bot.gateFailed).not.toHaveBeenCalled()

    // Simulate daemon restart by creating a new TicketRouter over the same persisted state.
    const restartedRouter = h.createRouter()
    const bouncedTodo = restartedRouter.state.readTodo(h.todoId)
    expect(bouncedTodo.dirty_worktree_bounced).toBe(true)
    h.writeWorkerResult(bouncedTodo)

    // Second dirty exit -> must NOT bounce again; must record dirty_worktree failure and wake Ticket Bot.
    await restartedRouter.tick(ROUTER_OPTIONS)

    expect(h.launched).toHaveLength(1)
    const failedTicket = await TicketBoard.readLatest(h.workspace, board => board.view(h.key))
    expect(failedTicket.status).toBe('in_progress')
    expect(failedTicket.meta?.last_failure).toMatchObject({
      code: 'dirty_worktree',
      detail: 'Uncommitted work remains.',
    })
    expect(restartedRouter.state.readTodo(h.todoId).status).toBe('awaiting_bot')
    expect(h.bot.gateFailed).toHaveBeenCalledTimes(1)

    // Explicit Ticket Bot rework round resets dirty_worktree_bounced so the new round gets a fresh bounce budget.
    const failureId = failedTicket.history.findLast(entry => entry.field === 'last_failure')!.id
    await restartedRouter.requestWorkerRound(h.key, 'round-1', 'Fix the remaining changes and commit cleanly.', 3, undefined, failureId)
    await restartedRouter.tick(ROUTER_OPTIONS)

    expect(h.launched).toHaveLength(2)
    const nextRoundTodo = restartedRouter.state.readTodo(h.todoId)
    expect(nextRoundTodo.worker_round).toBe(1)
    expect(nextRoundTodo.dirty_worktree_bounced).toBeUndefined()
  })

  it('respects draining and budget deferral without prematurely consuming the single dirty-worktree bounce', async () => {
    const h = await createHarness()
    cleanups.push(async () => {
      await h.budget.close()
      rmSync(h.root, { recursive: true, force: true })
    })

    worktreeDriverMocks.inspectHandoff.mockResolvedValue({
      ok: false,
      code: 'dirty_worktree',
      detail: 'Uncommitted work remains.',
    })

    // 1. Draining: pauses slot without consuming dirty_worktree_bounced or failing the gate.
    h.router.draining = true
    await h.router.tick(ROUTER_OPTIONS)
    expect(h.launched).toHaveLength(0)
    expect(h.bot.gateFailed).not.toHaveBeenCalled()
    expect(h.router.state.readTodo(h.todoId).dirty_worktree_bounced).toBeUndefined()
    expect((await h.router.state.readSlot(h.todoId))?.paused).toBe(true)

    // 2. Budget unavailable (deferred): does not consume dirty_worktree_bounced or post duplicate comments.
    h.router.draining = false
    const tryAcquire = vi.spyOn(h.budget, 'tryAcquire').mockReturnValueOnce(undefined)
    await h.router.tick(ROUTER_OPTIONS)
    expect(h.launched).toHaveLength(0)
    expect(h.bot.gateFailed).not.toHaveBeenCalled()
    expect(h.router.state.readTodo(h.todoId).dirty_worktree_bounced).toBeUndefined()
    const deferredTicket = await TicketBoard.readLatest(h.workspace, board => board.view(h.key))
    expect(deferredTicket.comments.filter(comment => comment.body.includes('已自动打回执行员'))).toHaveLength(0)
    tryAcquire.mockRestore()

    // 3. Capacity available: executes the single bounce cleanly.
    await h.router.tick(ROUTER_OPTIONS)
    expect(h.launched).toHaveLength(1)
    expect(h.router.state.readTodo(h.todoId).dirty_worktree_bounced).toBe(true)
    const bouncedTicket = await TicketBoard.readLatest(h.workspace, board => board.view(h.key))
    expect(bouncedTicket.comments.filter(comment => comment.body.includes('已自动打回执行员'))).toHaveLength(1)
  })

  it('degrades to a fresh session on the same worktree when the prior session cannot be resumed during dirty bounce', async () => {
    const h = await createHarness()
    cleanups.push(async () => {
      await h.budget.close()
      rmSync(h.root, { recursive: true, force: true })
    })

    const missing = Object.assign(new Error('missing session'), { code: 'ENOENT' })
    vi.mocked(h.runtime.prepareResume).mockRejectedValueOnce(missing)
    worktreeDriverMocks.inspectHandoff.mockResolvedValueOnce({
      ok: false,
      code: 'dirty_worktree',
      detail: 'Uncommitted work remains.',
    })

    await h.router.tick(ROUTER_OPTIONS)

    expect(h.bot.gateFailed).not.toHaveBeenCalled()
    expect(h.launched).toHaveLength(1)
    expect(h.launched[0]?.sessionHandle).toBeUndefined()
    expect(h.launched[0]?.prompt).toContain('## Worker follow-up')
    expect(h.launched[0]?.prompt).toContain(' M src/index.ts')
    expect(h.launched[0]?.prompt).toContain('?? temp-debug.log')

    const todo = h.router.state.readTodo(h.todoId)
    expect(todo.dirty_worktree_bounced).toBe(true)
    expect(todo.worker.resume_mode).toBe('degraded')

    const ticket = await TicketBoard.readLatest(h.workspace, board => board.view(h.key))
    expect(ticket.comments.some(comment => comment.body.includes('已自动打回执行员'))).toBe(true)
    const degraded = ticket.comments.find(comment => comment.body.includes('无法续跑原会话'))
    expect(degraded).toBeDefined()
    expect(degraded!.body).not.toMatch(/pi/i)
  })
})
