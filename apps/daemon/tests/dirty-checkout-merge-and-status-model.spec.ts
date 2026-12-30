import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TicketCiView, TicketView } from '@wrenyard/protocol/workspace'
import { GitCommandError } from '../lib/core/project/git-failure.mts'
import * as worktrees from '../lib/core/project/worktree-driver.mts'
import { CheckoutNotReadyError, openIntegration, pathsOverlap, probeCheckoutReady } from '../lib/core/project/worktree-driver.mts'
import { CHECKOUT_READY_PROBE_INTERVAL_MS, TicketRouter } from '../lib/core/router/engine.mts'
import * as infraRetry from '../lib/core/router/infrastructure-retry.mts'
import {
  INTERNAL_RETRY_DELAYS_MS,
  MAX_INTERNAL_TRANSIENT_RETRIES,
  infrastructureFault,
  isAllAgentsUnavailableError,
  isDiskSpaceError,
  isWorktreeDamagedError,
  nextInfrastructureRetry,
} from '../lib/core/router/infrastructure-retry.mts'
import { ticketLiveStage, ticketRunState } from '../lib/core/router/live-stage.mts'
import { isUnrecoverableRouterError, nextRouterRetry } from '../lib/core/router/router-failure.mts'
import { GitProcessUnavailable, workerFiles } from '../lib/core/router/state-store.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { TicketError } from '../lib/core/ticket/types.mts'
import { AgentExecutor, AgentExecutorError } from '../lib/daemon/execution/index.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { registerProject } from './worktree-git-fixture.ts'

const options = { model: 'fixture/model', reasoningEffort: 'low', workerTimeoutMs: 120_000 }
const roots: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      LC_ALL: 'C',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trimEnd()
}

function createRealRepoFixture(targetBranch = 'develop') {
  const root = makeTempDir('dirty-checkout-merge-')
  const stateHome = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateHome)
  const workspace = join(root, 'workspace')
  const checkout = join(root, 'repo')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(checkout, { recursive: true })
  gitSync(checkout, 'init', '-b', targetBranch)
  writeFileSync(join(checkout, '.gitignore'), '*.ignored\n')
  writeFileSync(join(checkout, 'base.txt'), 'base line\n')
  writeFileSync(join(checkout, 'shared.txt'), 'initial shared\n')
  writeFileSync(join(checkout, 'unrelated.txt'), 'initial unrelated\n')
  gitSync(checkout, 'add', '.gitignore', 'base.txt', 'shared.txt', 'unrelated.txt')
  gitSync(checkout, 'commit', '-m', 'init')
  const baseHead = gitSync(checkout, 'rev-parse', 'HEAD')

  const worktreeId = 'abcd1234'
  const branch = `wrenyard/${worktreeId}`
  const worktreePath = join(stateHome, 'worktrees', worktreeId)
  mkdirSync(dirname(worktreePath), { recursive: true })
  gitSync(checkout, 'worktree', 'add', '-b', branch, worktreePath, targetBranch)

  const metadataDir = join(stateHome, 'worktrees', WORKTREE_METADATA_DIR)
  mkdirSync(metadataDir, { recursive: true })
  writeFileSync(join(metadataDir, `${worktreeId}.json`), JSON.stringify({ id: worktreeId, project: 'sample', path: worktreePath }))

  registerProject(workspace, 'sample', checkout, { git: { default_branch: targetBranch } })
  return { root, stateHome, workspace, checkout, worktreeId, branch, worktreePath, baseHead, targetBranch }
}

function stubTicket(overrides: Partial<TicketView> = {}): TicketView {
  const now = '2026-12-28T10:00:00.000Z'
  return {
    key: 'DEMO-1',
    project: 'sample',
    type: 'task',
    title: 'Deliver feature',
    description: '',
    status: 'in_progress',
    priority: 'medium',
    labels: [],
    assignee: null,
    reporter: 'local',
    parent: null,
    blocks: [],
    blocked_by: [],
    blocked_reason: null,
    resolution: null,
    spec_paths: [],
    spec_tests: [],
    acceptance: null,
    meta: {
      todo_id: 'abcd1234',
      worktree_id: 'abcd1234',
      branch: 'wrenyard/abcd1234',
      candidate_commit: 'b'.repeat(40),
      commit: null,
      merged_branch: null,
      merged_at: null,
      attempts: 1,
      acceptance_evidence: [],
    },
    comments: [],
    history: [],
    created_at: now,
    updated_at: now,
    delivery_target: { branch: 'develop', isDefault: true },
    children: [],
    spec_summary: { pending: 0, passed: 0, failed: 0, skipped: 0, total: 0 },
    ...overrides,
  }
}

function stubTodo(overrides: Partial<RuntimeTodoRecord> = {}): RuntimeTodoRecord {
  const now = '2026-12-28T10:00:00.000Z'
  return {
    id: 'abcd1234',
    ticket_key: 'DEMO-1',
    project: 'sample',
    status: 'ready',
    attempt: 1,
    worktree_id: 'abcd1234',
    worktree_path: '/tmp/wt',
    branch: 'wrenyard/abcd1234',
    base_sha: 'a'.repeat(40),
    candidate_commit: 'b'.repeat(40),
    verified_commit: 'b'.repeat(40),
    merged_commit: null,
    worker: {
      client: 'pi',
      model: 'fixture/model',
      reasoning_effort: 'low',
      pid: null,
      started_at: now,
      finished_at: now,
      exit_code: 0,
      result_file: '/tmp/result.json',
    },
    error: null,
    blocked_reason: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  }
}

const emptyCi: TicketCiView = { items: [], passed: 0, total: 0 }

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  while (roots.length) {
    rmSync(roots.pop()!, { recursive: true, force: true })
  }
})

describe('pathsOverlap', () => {
  it('detects disjoint sets, exact matches, and parent/child path prefix collisions', () => {
    expect(pathsOverlap(['src/a.ts', 'src/b.ts'], ['docs/readme.md', 'src/c.ts'])).toEqual([])
    expect(pathsOverlap(['src/b.ts', 'src/a.ts'], ['src/a.ts', 'docs/readme.md'])).toEqual(['src/a.ts'])
    expect(pathsOverlap(['src/dir/file.ts'], ['src/dir'])).toEqual(['src/dir'])
    expect(pathsOverlap(['src/dir'], ['src/dir/nested.ts'])).toEqual(['src/dir/nested.ts'])
    expect(pathsOverlap(['src\\a.ts'], ['src/a.ts/'])).toEqual(['src/a.ts'])
  })
})

describe('dirty target checkout lossless merge and conflict detection', () => {
  it('rebases and fast-forward merges with --no-overwrite-ignore while preserving disjoint staged, unstaged, untracked and ignored edits', async () => {
    const { workspace, checkout, worktreePath, branch, baseHead, targetBranch } = createRealRepoFixture('develop')

    // Candidate commit modifies incoming.txt only.
    writeFileSync(join(worktreePath, 'incoming.txt'), 'from candidate\n')
    gitSync(worktreePath, 'add', 'incoming.txt')
    gitSync(worktreePath, 'commit', '-m', 'add incoming file')
    const candidateHead = gitSync(worktreePath, 'rev-parse', 'HEAD')

    // Main checkout has disjoint staged, unstaged, untracked, and ignored changes.
    writeFileSync(join(checkout, 'staged.txt'), 'staged content\n')
    gitSync(checkout, 'add', 'staged.txt')
    writeFileSync(join(checkout, 'unrelated.txt'), 'user unstaged edit\n')
    writeFileSync(join(checkout, 'scratch.txt'), 'user untracked file\n')
    writeFileSync(join(checkout, 'local.ignored'), 'ignored cache\n')

    const integration = await openIntegration(workspace, 'sample', worktreePath, () => {}, undefined, targetBranch)
    const rebased = await integration.rebase(candidateHead, baseHead, branch, async () => {})
    expect(rebased).toBe(candidateHead)

    await integration.apply(rebased, baseHead, branch)

    expect(gitSync(checkout, 'rev-parse', 'HEAD')).toBe(rebased)
    expect(readFileSync(join(checkout, 'incoming.txt'), 'utf8')).toBe('from candidate\n')
    expect(readFileSync(join(checkout, 'staged.txt'), 'utf8')).toBe('staged content\n')
    expect(readFileSync(join(checkout, 'unrelated.txt'), 'utf8')).toBe('user unstaged edit\n')
    expect(readFileSync(join(checkout, 'scratch.txt'), 'utf8')).toBe('user untracked file\n')
    expect(readFileSync(join(checkout, 'local.ignored'), 'utf8')).toBe('ignored cache\n')
    expect(gitSync(checkout, 'diff', '--cached', '--name-only')).toBe('staged.txt')
  })

  it('throws structured CheckoutNotReadyError on overlapping dirty path, wrong branch, or unfinished Git operation without touching main checkout', async () => {
    const { workspace, checkout, worktreePath, branch, baseHead, targetBranch } = createRealRepoFixture('develop')

    writeFileSync(join(worktreePath, 'shared.txt'), 'candidate edit\n')
    gitSync(worktreePath, 'add', 'shared.txt')
    gitSync(worktreePath, 'commit', '-m', 'update shared')
    const candidateHead = gitSync(worktreePath, 'rev-parse', 'HEAD')

    // 1. Overlapping dirty path
    writeFileSync(join(checkout, 'shared.txt'), 'human local edit\n')
    const integration = await openIntegration(workspace, 'sample', worktreePath, () => {}, undefined, targetBranch)
    const rebased = await integration.rebase(candidateHead, baseHead, branch, async () => {})
    await expect(integration.apply(rebased, baseHead, branch)).rejects.toMatchObject({
      code: 'checkout_not_ready',
      reason: 'dirty_overlap',
      branch: targetBranch,
      paths: ['shared.txt'],
    })
    expect(gitSync(checkout, 'rev-parse', 'HEAD')).toBe(baseHead)
    expect(readFileSync(join(checkout, 'shared.txt'), 'utf8')).toBe('human local edit\n')
    expect(await probeCheckoutReady(workspace, 'sample', targetBranch, ['shared.txt'])).toEqual({
      ready: false,
      reason: 'dirty_overlap',
      paths: ['shared.txt'],
    })

    // 2. Clean shared.txt -> probe ready; then switch to wrong branch -> wrong_branch
    gitSync(checkout, 'checkout', '--', 'shared.txt')
    expect(await probeCheckoutReady(workspace, 'sample', targetBranch, ['shared.txt'])).toEqual({ ready: true })
    gitSync(checkout, 'checkout', '-b', 'feature/other')
    await expect(integration.apply(rebased, baseHead, branch)).rejects.toMatchObject({
      code: 'checkout_not_ready',
      reason: 'wrong_branch',
      branch: targetBranch,
      currentBranch: 'feature/other',
      paths: [],
    })
    expect(await probeCheckoutReady(workspace, 'sample', targetBranch, ['shared.txt'])).toEqual({
      ready: false,
      reason: 'wrong_branch',
      currentBranch: 'feature/other',
    })

    // 3. Switch back to targetBranch and simulate unfinished merge (MERGE_HEAD)
    gitSync(checkout, 'checkout', targetBranch)
    const mergeHeadPath = join(checkout, '.git', 'MERGE_HEAD')
    writeFileSync(mergeHeadPath, `${baseHead}\n`)
    await expect(integration.apply(rebased, baseHead, branch)).rejects.toMatchObject({
      code: 'checkout_not_ready',
      reason: 'git_operation_in_progress',
      branch: targetBranch,
    })
    expect(await probeCheckoutReady(workspace, 'sample', targetBranch, ['shared.txt'])).toEqual({
      ready: false,
      reason: 'git_operation_in_progress',
    })
    rmSync(mergeHeadPath, { force: true })
    expect(await probeCheckoutReady(workspace, 'sample', targetBranch, ['shared.txt'])).toEqual({ ready: true })
  })
})

describe('router immediate dirty_target block and 30s silent read-only auto-resume', () => {
  it('blocks immediately with warning + auto_resume, throttles read-only probe for 30s without preflight/rebase, auto-resumes when clean, and never touches manual blocked tickets', async () => {
    const startTime = Date.parse('2026-12-28T10:00:00Z')
    let now = startTime
    const { workspace, checkout, worktreeId, branch, worktreePath, baseHead, targetBranch } = createRealRepoFixture('develop')

    // Candidate modifies shared.txt
    writeFileSync(join(worktreePath, 'shared.txt'), 'candidate version\n')
    gitSync(worktreePath, 'add', 'shared.txt')
    gitSync(worktreePath, 'commit', '-m', 'feat: update shared')
    const candidateHead = gitSync(worktreePath, 'rev-parse', 'HEAD')

    // Main checkout has conflicting local edit on shared.txt AND an unrelated edit on unrelated.txt
    writeFileSync(join(checkout, 'shared.txt'), 'human conflict edit\n')
    writeFileSync(join(checkout, 'unrelated.txt'), 'human keep edit\n')

    const { key, manualKey, intentHash } = TicketBoard.run(workspace, false, board => {
      const ticket = board.create({ title: 'Update shared module', project: 'sample' })
      board.claim(ticket.key, { todo_id: worktreeId, worktree_id: worktreeId, branch })
      board.handoff(ticket.key, candidateHead, [])
      const manual = board.create({ title: 'Manually paused ticket', project: 'sample' })
      board.move(manual.key, 'blocked', 'local', 'Paused by human')
      return { key: ticket.key, manualKey: manual.key, intentHash: reviewIntentHash(board.view(ticket.key)) }
    })

    const budget = await fixedBudget()
    const router = new TicketRouter(workspace, budget, undefined, undefined, undefined, () => {}, undefined, undefined, { now: () => now })
    const createdAt = new Date(now).toISOString()
    router.state.writeTodo({
      id: worktreeId,
      ticket_key: key,
      project: 'sample',
      status: 'ready',
      attempt: 1,
      worktree_id: worktreeId,
      worktree_path: worktreePath,
      branch,
      base_sha: baseHead,
      candidate_commit: candidateHead,
      verified_commit: candidateHead,
      verified_intent: intentHash,
      verified_evidence: [],
      merged_commit: null,
      worker: {
        client: 'pi',
        model: options.model,
        reasoning_effort: 'low',
        pid: null,
        started_at: createdAt,
        finished_at: createdAt,
        exit_code: 0,
        ...workerFiles(key, worktreeId, 1),
      },
      error: null,
      blocked_reason: null,
      created_at: createdAt,
      updated_at: createdAt,
    })

    const view = (ticketKey: string) => TicketBoard.run(workspace, true, board => board.view(ticketKey))

    // First tick: rebase succeeds in isolated worktree, apply hits overlap -> zero retries, immediate blocked(warning/dirty_target)
    await router.tick(options)
    expect(view(key)).toMatchObject({
      status: 'blocked',
      blocked_kind: 'dirty_target',
      blocked_severity: 'warning',
      auto_resume: { kind: 'checkout_ready', branch: targetBranch, paths: ['shared.txt'] },
    })
    expect(view(key).blocked_reason).toContain('shared.txt')
    expect(router.state.readTodo(worktreeId).infra_retry).toBeUndefined()
    expect(router.state.readTodo(worktreeId).delivery_intent?.step).toBe('verified')

    const preflightSpy = vi.spyOn(worktrees, 'preflightWorktree')
    const probeSpy = vi.spyOn(worktrees, 'probeCheckoutReady')

    // Within 30s window: throttled -> no probe, no preflight, no resume even if cleaned early
    now += CHECKOUT_READY_PROBE_INTERVAL_MS - 1_000
    await router.tick(options)
    expect(probeSpy).not.toHaveBeenCalled()
    expect(preflightSpy).not.toHaveBeenCalled()
    expect(view(key).status).toBe('blocked')

    // At 30s while conflict still exists: silent read-only probe runs, stays blocked, never calls preflight
    now += 1_000
    await router.tick(options)
    expect(probeSpy).toHaveBeenCalledTimes(1)
    expect(preflightSpy).not.toHaveBeenCalled()
    expect(view(key).status).toBe('blocked')

    // Clean only the conflicting file (keep unrelated.txt dirty!) and advance another 30s
    gitSync(checkout, 'checkout', '--', 'shared.txt')
    now += CHECKOUT_READY_PROBE_INTERVAL_MS
    await router.tick(options)

    // Auto-resumed and delivered seamlessly, keeping unrelated.txt intact!
    expect(view(key)).toMatchObject({ status: 'done', blocked_reason: null })
    expect(view(key).blocked_kind).toBeUndefined()
    expect(view(key).blocked_severity).toBeUndefined()
    expect(view(key).auto_resume).toBeUndefined()
    expect(readFileSync(join(checkout, 'shared.txt'), 'utf8')).toBe('candidate version\n')
    expect(readFileSync(join(checkout, 'unrelated.txt'), 'utf8')).toBe('human keep edit\n')

    // Manual blocked ticket was never touched by auto-resume
    expect(view(manualKey)).toMatchObject({ status: 'blocked', blocked_reason: 'Paused by human' })
    expect(view(manualKey).auto_resume).toBeUndefined()
  })
})

describe('retry policy consolidation and immediate severity classification', () => {
  it('removes 15-minute INFRA_TIMEOUT_MS and bounds internal transient retries to 3 short attempts (5s -> 15s -> 30s)', () => {
    expect('INFRA_TIMEOUT_MS' in infraRetry).toBe(false)
    expect(MAX_INTERNAL_TRANSIENT_RETRIES).toBe(3)
    expect(INTERNAL_RETRY_DELAYS_MS).toEqual([5_000, 15_000, 30_000])

    const fault = { code: 'board_locked', detail: 'Locked' }
    const t0 = 1_000_000
    const r1 = nextInfrastructureRetry(undefined, fault, t0)
    expect(r1).toMatchObject({ attempts: 1, retry_at: t0 + 5_000 })
    const r2 = nextInfrastructureRetry(r1, fault, t0 + 5_000)
    expect(r2).toMatchObject({ attempts: 2, retry_at: t0 + 20_000 })
    const r3 = nextInfrastructureRetry(r2, fault, t0 + 20_000)
    expect(r3).toMatchObject({ attempts: 3, retry_at: t0 + 50_000 })
    expect(nextInfrastructureRetry(r3, fault, t0 + 50_000)).toBeUndefined()
  })

  it('classifies zero-retry errors (checkout_not_ready, worktree_damaged, ENOSPC, all agents unavailable) outside infrastructureFault', () => {
    const dirty = new CheckoutNotReadyError({ reason: 'dirty_overlap', branch: 'develop', paths: ['a.ts'], message: 'overlap' })
    const damaged = new TicketError('worktree_damaged', 'Worktree missing')
    const missingWt = new TicketError('missing_worktree', 'No worktree')
    const enospc = Object.assign(new Error('write ENOSPC'), { code: 'ENOSPC', syscall: 'write' })
    const gitEnospc = new GitCommandError('checkout', 'fatal: unable to write file: No space left on device')
    const allAgentsFailed = new AgentExecutorError('spawn_failed', 'every model of the chain failed: m1: 429; m2: 503')
    const agentUnavailable = new TicketError('agent_unavailable', 'No agent available')

    for (const err of [dirty, damaged, missingWt, enospc, gitEnospc, allAgentsFailed, agentUnavailable]) {
      expect(infrastructureFault(err)).toBeUndefined()
    }
    expect(isDiskSpaceError(enospc)).toBe(true)
    expect(isDiskSpaceError(gitEnospc)).toBe(true)
    expect(isWorktreeDamagedError(damaged)).toBe(true)
    expect(isWorktreeDamagedError(missingWt)).toBe(true)
    expect(isAllAgentsUnavailableError(allAgentsFailed)).toBe(true)
    expect(isAllAgentsUnavailableError(agentUnavailable)).toBe(true)

    // Internal transient faults still qualify for 1-3 short internal retries
    expect(infrastructureFault(new TicketError('board_locked', 'locked'))).toBeDefined()
    expect(infrastructureFault(new TicketError('worktree_busy', 'busy'))).toBeDefined()
    expect(infrastructureFault(new TicketError('acceptance_busy', 'busy'))).toBeDefined()
    expect(infrastructureFault(new GitProcessUnavailable())).toBeDefined()
    expect(infrastructureFault(Object.assign(new Error('try again'), { code: 'EAGAIN' }))).toBeDefined()
    expect(infrastructureFault(Object.assign(new Error('busy'), { code: 'EBUSY' }))).toBeDefined()
  })

  it('immediately blocks with exact severity on worktree_damaged (error), ENOSPC (warning), and all candidate agents unavailable (warning)', async () => {
    const cases: Array<{
      name: string
      error: Error
      expectedKind: TicketView['blocked_kind']
      expectedSeverity: TicketView['blocked_severity']
    }> = [
      {
        name: 'worktree_damaged',
        error: new TicketError('worktree_damaged', 'Managed worktree directory vanished'),
        expectedKind: 'worktree_damaged',
        expectedSeverity: 'error',
      },
      {
        name: 'ENOSPC',
        error: Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }),
        expectedKind: 'disk_space',
        expectedSeverity: 'warning',
      },
      {
        name: 'all candidate agents unavailable',
        error: new AgentExecutorError('spawn_failed', 'every model of the chain failed: a: 429; b: 503'),
        expectedKind: 'agent_unavailable',
        expectedSeverity: 'warning',
      },
    ]

    for (const tc of cases) {
      const { workspace, worktreeId, branch, worktreePath, baseHead } = createRealRepoFixture('develop')
      const key = TicketBoard.run(workspace, false, board => {
        const ticket = board.create({ title: `Test ${tc.name}`, project: 'sample' })
        board.claim(ticket.key, { todo_id: worktreeId, worktree_id: worktreeId, branch })
        return ticket.key
      })
      const budget = await fixedBudget()
      const pi = new AgentExecutor({ readConfig: () => ({}) })
      const router = new TicketRouter(workspace, budget, pi, undefined, undefined, () => {})
      const nowIso = new Date().toISOString()
      router.state.writeTodo({
        id: worktreeId,
        ticket_key: key,
        project: 'sample',
        status: 'queued',
        attempt: 1,
        worktree_id: worktreeId,
        worktree_path: worktreePath,
        branch,
        base_sha: baseHead,
        candidate_commit: null,
        verified_commit: null,
        merged_commit: null,
        worker: {
          client: 'pi',
          model: options.model,
          reasoning_effort: 'low',
          pid: null,
          started_at: null,
          finished_at: null,
          exit_code: null,
          ...workerFiles(key, worktreeId, 1),
        },
        error: null,
        blocked_reason: null,
        created_at: nowIso,
        updated_at: nowIso,
      })
      router.state.writeSlot({ todo_id: worktreeId, ticket_key: key, project: 'sample', attempt: 1, started_at: nowIso })
      vi.spyOn(pi, 'run').mockRejectedValueOnce(tc.error)

      await router.tick(options)
      const ticket = TicketBoard.run(workspace, true, board => board.view(key))
      expect(ticket).toMatchObject({
        status: 'blocked',
        blocked_kind: tc.expectedKind,
        blocked_severity: tc.expectedSeverity,
      })
      expect(router.state.readTodo(worktreeId).infra_retry).toBeUndefined()
      expect(existsSync(worktreePath)).toBe(true)
    }
  })

  it('gives zero retries for unrecoverable router errors and bounds recoverable router retries to 3 short attempts', () => {
    const ticket = stubTicket()
    const todo = stubTodo()
    expect(isUnrecoverableRouterError(new TypeError('bad state'))).toBe(true)
    expect(isUnrecoverableRouterError(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe(true)
    expect(nextRouterRetry(todo, ticket, 'merge_ff', new TypeError('bad state'), 10_000)).toBeUndefined()

    const recoverable = Object.assign(new Error('transient'), { exitCode: 75 })
    const r1 = nextRouterRetry(todo, ticket, 'merge_ff', recoverable, 10_000)
    expect(r1?.attempts).toBe(1)
    expect(Date.parse(r1!.retry_at)).toBe(15_000)
    const r2 = nextRouterRetry({ ...todo, router_retry: r1 }, ticket, 'merge_ff', recoverable, 15_000)
    expect(r2?.attempts).toBe(2)
    expect(Date.parse(r2!.retry_at)).toBe(30_000)
    const r3 = nextRouterRetry({ ...todo, router_retry: r2 }, ticket, 'merge_ff', recoverable, 30_000)
    expect(r3?.attempts).toBe(3)
    expect(Date.parse(r3!.retry_at)).toBe(60_000)
    expect(nextRouterRetry({ ...todo, router_retry: r3 }, ticket, 'merge_ff', recoverable, 60_000)).toBeUndefined()
  })
})

describe('4-phase monotonic live-stage and run_state mapping without internal jargon', () => {
  const now = Date.parse('2026-12-28T10:05:00.000Z')

  it('maps preflight by calling context (cooking vs merging) and keeps delivery spec_tests/project_ci in merging without backward jumps', () => {
    const ticket = stubTicket()
    const todo = stubTodo()

    // Startup preflight -> cooking
    const cookingPreflight = ticketRunState(ticket, {
      todo,
      ci: emptyCi,
      stage: { kind: 'preflight', phase: 'cooking', label: '正在准备环境', started_at: new Date(now).toISOString() },
      now,
    }, { ended: [] })
    expect(cookingPreflight?.phase).toBe('cooking')

    // Delivery preflight -> merging (never jumps back to cooking)
    const mergingPreflight = ticketRunState(ticket, {
      todo,
      ci: emptyCi,
      stage: { kind: 'preflight', phase: 'merging', label: '正在预检交付', started_at: new Date(now).toISOString() },
      now,
    }, { ended: [] })
    expect(mergingPreflight?.phase).toBe('merging')

    // Delivery spec_tests -> merging
    const specCi: TicketCiView = {
      items: [{ source: 'ticket', command: 'pnpm test', state: 'running', phase: 'integration', started_at: new Date(now).toISOString() }],
      last: { phase: 'integration', started_at: new Date(now).toISOString() },
      passed: 0,
      total: 1,
    }
    expect(ticketLiveStage(ticket, { todo, ci: specCi, now })?.phase).toBe('merging')
    expect(ticketRunState(ticket, { todo, ci: specCi, now }, { ended: [] })?.phase).toBe('merging')

    // Delivery project_ci -> merging
    const projectCi: TicketCiView = {
      items: [{ source: 'project', command: 'pnpm check', state: 'running', phase: 'integration', started_at: new Date(now).toISOString() }],
      last: { phase: 'integration', started_at: new Date(now).toISOString() },
      passed: 0,
      total: 1,
    }
    expect(ticketLiveStage(ticket, { todo, ci: projectCi, now })?.phase).toBe('merging')
    expect(ticketRunState(ticket, { todo, ci: projectCi, now }, { ended: [] })?.phase).toBe('merging')
  })

  it('maps upstream rate limit to waiting while keeping internal short retries hidden from external status and jargon', () => {
    const ticket = stubTicket()
    const resumeAfter = new Date(now + 120_000).toISOString()

    // Upstream rate limit -> waiting
    const pausedTicket = stubTicket({
      upstream_paused: {
        reason: 'upstream_paused',
        pause_kind: 'upstream_quota',
        pause_detail: 'HTTP 429',
        paused_at: new Date(now).toISOString(),
        resume_after: resumeAfter,
        count: 1,
      },
    })
    const pauseStage = ticketLiveStage(pausedTicket, { ci: emptyCi, now })
    expect(pauseStage).toMatchObject({ kind: 'waiting_backoff', phase: 'waiting', label: '模型限流', retry_at: resumeAfter })
    expect(ticketRunState(pausedTicket, { ci: emptyCi, now }, { ended: [] })).toMatchObject({
      phase: 'waiting',
      idle_since: resumeAfter,
    })

    // Internal transient retries must NEVER expose waiting_backoff or jargon
    const retryTodos: RuntimeTodoRecord[] = [
      stubTodo({
        infra_retry: { since: now, retry_at: now + 5_000, attempts: 1, code: 'board_locked', detail: 'board_locked' },
      }),
      stubTodo({
        transient_gate_retry: {
          candidate_commit: 'b'.repeat(40),
          target_head: 'a'.repeat(40),
          gate_stage: 'integration_ci_failed',
          attempts: 1,
          pending: true,
          reason: 'board_locked',
          retry_at: new Date(now + 10_000).toISOString(),
        },
      }),
      stubTodo({
        router_retry: {
          candidate_commit: 'b'.repeat(40),
          review_hash: reviewIntentHash(ticket),
          attempts: 1,
          retry_at: new Date(now + 5_000).toISOString(),
        },
      }),
      stubTodo({
        delivery_intent: {
          key: 'deliver:DEMO-1:' + 'b'.repeat(40),
          candidate: 'b'.repeat(40),
          target_branch: 'develop',
          target_before: 'a'.repeat(40),
          step: 'verified',
          probe_retry_at: now + 5_000,
          review_hash: reviewIntentHash(ticket),
          worktree_id: 'abcd1234',
          branch: 'wrenyard/abcd1234',
          input: {},
        },
      }),
    ]

    for (const todo of retryTodos) {
      const stage = ticketLiveStage(ticket, { todo, ci: emptyCi, now })
      expect(stage?.kind).not.toBe('waiting_backoff')
      const text = `${stage?.label ?? ''} ${stage?.detail ?? ''}`
      expect(text).not.toMatch(/基础设施退避|看板锁被占用|等待重查 Git|board_locked|ENOSPC/)
      const state = ticketRunState(ticket, { todo, ci: emptyCi, now }, { ended: [] })
      expect(state?.phase).toBe('merging')
      expect(state?.idle_since).toBeUndefined()
    }
  })
})
