import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as worktrees from '../lib/core/project/worktree-driver.mts'
import { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import { EVENT_LOOP_WINDOW_MS } from '../lib/core/resources/event-loop-admission.mts'
import { TicketRouter } from '../lib/core/router/engine.mts'
import { workerFiles } from '../lib/core/router/state-store.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import * as gitModule from '../lib/core/vcs/git.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { fixedBudget, fixedMachine } from './resource-fixtures.ts'
import { commit, git, initRepo, registerProject } from './worktree-git-fixture.ts'

const options = { model: 'fixture/model', reasoningEffort: 'low', workerTimeoutMs: 120_000 }
const roots: string[] = []

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setupRealWorktree() {
  const root = tempDir('sync-preflight-')
  const checkout = initRepo(root, 'checkout')
  writeFileSync(join(checkout, 'shared.txt'), 'line 1\nline 2\n')
  writeFileSync(join(checkout, 'other.txt'), 'other\n')
  const base = commit(checkout, 'feat: seed files', 'shared.txt', 'other.txt')
  const id = '11223344'
  const branch = `wrenyard/${id}`
  const worktree = join(root, 'state', 'worktrees', id)
  mkdirSync(dirname(worktree), { recursive: true })
  git(checkout, 'worktree', 'add', '-b', branch, worktree, base)
  const gitDir = git(worktree, 'rev-parse', '--absolute-git-dir')
  return { root, checkout, worktree, gitDir, id, branch, base }
}

describe('autoRebaseWorktree fast preflight and clean-worktree snapshot skip', () => {
  it('detects conflicts in memory via merge-tree --write-tree without touching worktree, index, or running git rebase', async () => {
    const { checkout, worktree, gitDir } = setupRealWorktree()
    writeFileSync(join(worktree, 'shared.txt'), 'branch version\nline 2\n')
    const branchHead = commit(worktree, 'feat: branch edit', 'shared.txt')
    writeFileSync(join(checkout, 'shared.txt'), 'target version\nline 2\n')
    const targetHead = commit(checkout, 'feat: target edit', 'shared.txt')
    // Also add uncommitted work to prove preflight leaves working tree and index completely untouched.
    writeFileSync(join(worktree, 'other.txt'), 'local draft\n')
    writeFileSync(join(worktree, 'untracked.txt'), 'notes\n')
    const statusBefore = git(worktree, 'status', '--porcelain', '-uall')
    const indexBefore = readFileSync(join(gitDir, 'index'))

    const gitCalls: string[][] = []
    const actualRunGit = gitModule.runGit
    vi.spyOn(gitModule, 'runGit').mockImplementation((cwd, args, opts) => {
      gitCalls.push([...args])
      return actualRunGit(cwd, args, opts)
    })

    const outcome = await worktrees.autoRebaseWorktree(worktree, 'main')
    expect(outcome).toMatchObject({
      status: 'conflict',
      branch: 'main',
      base: branchHead,
      head: branchHead,
      target: targetHead,
      behind: 1,
      ahead: 1,
      preserved: 2,
      conflicts: ['shared.txt'],
    })
    expect(gitCalls.some(args => args[0] === 'merge-tree' && args.includes('--write-tree'))).toBe(true)
    expect(gitCalls.some(args => args[0] === 'rebase')).toBe(false)
    expect(gitCalls.some(args => args[0] === 'reset')).toBe(false)
    expect(gitCalls.some(args => args[0] === 'diff' && args.includes('--cached'))).toBe(false)
    expect(existsSync(join(gitDir, 'wrenyard', 'rebase-snapshot'))).toBe(false)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(branchHead)
    expect(git(worktree, 'status', '--porcelain', '-uall')).toBe(statusBefore)
    expect(readFileSync(join(gitDir, 'index'))).toEqual(indexBefore)
  })

  it('skips takeSnapshot when the worktree is clean and completes rebase cleanly', async () => {
    const { checkout, worktree, gitDir } = setupRealWorktree()
    writeFileSync(join(worktree, 'feature.txt'), 'feature\n')
    const branchHead = commit(worktree, 'feat: add feature', 'feature.txt')
    writeFileSync(join(checkout, 'upstream.txt'), 'upstream\n')
    const targetHead = commit(checkout, 'feat: add upstream', 'upstream.txt')

    const gitCalls: string[][] = []
    const actualRunGit = gitModule.runGit
    vi.spyOn(gitModule, 'runGit').mockImplementation((cwd, args, opts) => {
      gitCalls.push([...args])
      return actualRunGit(cwd, args, opts)
    })

    const outcome = await worktrees.autoRebaseWorktree(worktree, 'main')
    expect(outcome).toMatchObject({
      status: 'rebased',
      branch: 'main',
      base: branchHead,
      target: targetHead,
      behind: 1,
      ahead: 1,
      preserved: 0,
      conflicts: [],
    })
    expect(outcome.head).not.toBe(branchHead)
    expect(gitCalls.some(args => args[0] === 'merge-tree' && args.includes('--write-tree'))).toBe(true)
    expect(gitCalls.some(args => args[0] === 'rebase')).toBe(true)
    // No snapshot diffs, no write-tree, no reset --hard when clean.
    expect(gitCalls.some(args => args[0] === 'diff' && args.includes('--cached'))).toBe(false)
    expect(gitCalls.some(args => args[0] === 'write-tree')).toBe(false)
    expect(gitCalls.some(args => args[0] === 'reset')).toBe(false)
    expect(existsSync(join(gitDir, 'wrenyard', 'rebase-snapshot'))).toBe(false)
    expect(readFileSync(join(worktree, 'feature.txt'), 'utf8')).toBe('feature\n')
    expect(readFileSync(join(worktree, 'upstream.txt'), 'utf8')).toBe('upstream\n')
  })

  it('falls back cleanly to physical rebase when older Git does not support merge-tree --write-tree', async () => {
    const { checkout, worktree, gitDir } = setupRealWorktree()
    writeFileSync(join(worktree, 'shared.txt'), 'branch version\nline 2\n')
    const branchHead = commit(worktree, 'feat: branch edit', 'shared.txt')
    writeFileSync(join(checkout, 'shared.txt'), 'target version\nline 2\n')
    const targetHead = commit(checkout, 'feat: target edit', 'shared.txt')

    const gitCalls: string[][] = []
    const actualRunGit = gitModule.runGit
    vi.spyOn(gitModule, 'runGit').mockImplementation(async (cwd, args, opts) => {
      gitCalls.push([...args])
      if (args[0] === 'merge-tree' && args.includes('--write-tree')) {
        return { code: 129, stdout: '', stderr: "error: unknown option `write-tree'" }
      }
      return actualRunGit(cwd, args, opts)
    })

    const outcome = await worktrees.autoRebaseWorktree(worktree, 'main')
    expect(outcome).toMatchObject({
      status: 'conflict',
      branch: 'main',
      base: branchHead,
      head: branchHead,
      target: targetHead,
      behind: 1,
      ahead: 1,
      preserved: 0,
      conflicts: ['shared.txt'],
    })
    expect(gitCalls.some(args => args[0] === 'rebase' && args.includes(targetHead))).toBe(true)
    expect(gitCalls.some(args => args[0] === 'rebase' && args.includes('--abort'))).toBe(true)
    // Clean worktree still skipped snapshot even on fallback conflict rollback.
    expect(gitCalls.some(args => args[0] === 'diff' && args.includes('--cached'))).toBe(false)
    expect(existsSync(join(gitDir, 'rebase-merge'))).toBe(false)
    expect(existsSync(join(gitDir, 'wrenyard', 'rebase-snapshot'))).toBe(false)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(branchHead)
    expect(git(worktree, 'status', '--porcelain', '-uall')).toBe('')
  })
})

describe('syncWorktree conflict memory, unlocked execution, and reserved admission', () => {
  async function setupRouterWithRealRepo(budget?: ResourceBudgetManager) {
    const root = tempDir('sync-router-')
    const stateRoot = join(root, 'state')
    vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
    const workspace = join(root, 'workspace')
    const checkout = initRepo(root, 'checkout')
    writeFileSync(join(checkout, 'shared.txt'), 'initial\n')
    const initial = commit(checkout, 'feat: seed shared', 'shared.txt')
    registerProject(workspace, 'sample', checkout, { git: { default_branch: 'main' } })

    const id = 'aabbccdd'
    const branch = `wrenyard/${id}`
    const worktree = join(stateRoot, 'worktrees', id)
    const metadataDir = join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR)
    mkdirSync(dirname(worktree), { recursive: true })
    mkdirSync(metadataDir, { recursive: true })
    git(checkout, 'worktree', 'add', '-b', branch, worktree, initial)
    writeFileSync(join(metadataDir, `${id}.json`), JSON.stringify({ id, project: 'sample', path: worktree }))

    // Create a guaranteed conflict between branch and main.
    writeFileSync(join(worktree, 'shared.txt'), 'branch change\n')
    const branchHead = commit(worktree, 'feat: branch change', 'shared.txt')
    writeFileSync(join(checkout, 'shared.txt'), 'target change\n')
    const targetHead = commit(checkout, 'feat: target change', 'shared.txt')

    const key = TicketBoard.run(workspace, false, board => {
      const ticket = board.create({ title: 'Resolve conflicting branch', project: 'sample' })
      board.claim(ticket.key, { todo_id: id, worktree_id: id, branch })
      board.addSession(ticket.key, { sessionId: `router-${id}-1`, kind: 'router-worker', model: options.model, origin: { by: 'router' } }, 'router')
      board.recordGateFailure(ticket.key, { code: 'rebase_conflict', detail: 'conflict', conflicts: ['shared.txt'] })
      board.requestWorkerRound(ticket.key, { id: 'round-conflict', text: 'Merge main and resolve shared.txt.' }, 5)
      return ticket.key
    })

    const launches: AgentRunSpec[] = []
    const runtime = new AgentExecutor({ readConfig: () => ({}) })
    vi.spyOn(runtime, 'run').mockImplementation(async (spec, launch) => {
      await launch?.beforeSpawn?.()
      launches.push(spec)
      writeFileSync(spec.meta.resultFilePath!, JSON.stringify({ run_id: spec.meta.runId, exit_code: 0, model: options.model }))
      return {
        runId: spec.meta.runId,
        pid: 100,
        model: options.model,
        result: Promise.resolve({ status: 'completed', finalText: '', exitCode: 0, model: options.model, outputStarted: true, timedOut: false, cancelled: false }),
        cancel: vi.fn(),
        subscribe: vi.fn(),
      }
    })
    const activeBudget = budget ?? await fixedBudget()
    const router = new TicketRouter(workspace, activeBudget, runtime)
    const now = new Date().toISOString()
    const { result_file } = workerFiles(key, id, 1)
    mkdirSync(dirname(result_file), { recursive: true })
    writeFileSync(result_file, JSON.stringify({ run_id: `router-${id}-1`, exit_code: 0, finished_at: now }))
    router.state.writeTodo({
      id,
      ticket_key: key,
      project: 'sample',
      status: 'awaiting_bot',
      attempt: 1,
      worktree_id: id,
      worktree_path: worktree,
      branch,
      base_sha: initial,
      candidate_commit: branchHead,
      verified_commit: null,
      merged_commit: null,
      worker: {
        client: 'pi',
        model: options.model,
        reasoning_effort: 'low',
        run_id: `router-${id}-1`,
        pid: null,
        started_at: now,
        finished_at: now,
        exit_code: 0,
        result_file,
      },
      error: null,
      blocked_reason: null,
      created_at: now,
      updated_at: now,
    })

    return { root, workspace, checkout, worktree, id, branch, key, branchHead, targetHead, router, budget: activeBudget, launches, runtime }
  }

  it('persists last_rebase_conflict, reuses it on retry without re-running autoRebaseWorktree, and invalidates when head or target changes', async () => {
    let memPct = 50
    const budget = new ResourceBudgetManager(
      { sample: async () => ({ machine: fixedMachine({ rawMemUsedPct: memPct, memUsedPct: memPct }), processes: [], stateDiskMB: 0 }) },
      undefined,
      { initialLimit: 4, parallelism: 4 },
    )
    await budget.sample()
    const { workspace, checkout, worktree, id, key, branchHead, targetHead, router, launches, runtime } = await setupRouterWithRealRepo(budget)
    try {
      const other = budget.tryAcquire('pi-worker', { class: 'worker' })!
      const originalRebase = worktrees.autoRebaseWorktree
      const rebaseSpy = vi.spyOn(worktrees, 'autoRebaseWorktree')
      // Trigger a hard memory brake during the first sync so launchWorker defers after syncWorktree records conflict memory.
      rebaseSpy.mockImplementationOnce(async (...args) => {
        const result = await originalRebase(...args)
        memPct = 95
        await budget.sample()
        return result
      })

      await router.tick(options)
      expect(launches).toHaveLength(0)
      expect(rebaseSpy).toHaveBeenCalledTimes(1)
      expect(router.state.readTodo(id).last_rebase_conflict).toMatchObject({
        head: branchHead,
        target: targetHead,
        branch: 'main',
        behind: 1,
        conflicts: ['shared.txt'],
      })

      // Recover memory pressure and tick again: conflict memory must be reused without invoking autoRebaseWorktree.
      memPct = 50
      await budget.sample()
      await router.tick(options)
      expect(rebaseSpy).toHaveBeenCalledTimes(1)
      expect(launches).toHaveLength(1)
      expect(launches[0].systemPrompt).toContain('shared.txt')
      other.release()

      // Advance target branch -> probeRebaseConflictCache must miss (invalidate).
      const cached = router.state.readTodo(id).last_rebase_conflict!
      expect(await worktrees.probeRebaseConflictCache(worktree, 'main', cached, `wrenyard/${id}`)).toMatchObject({
        status: 'conflict',
        head: branchHead,
        target: targetHead,
        conflicts: ['shared.txt'],
      })
      writeFileSync(join(checkout, 'another.txt'), 'advance\n')
      commit(checkout, 'feat: advance target', 'another.txt')
      expect(await worktrees.probeRebaseConflictCache(worktree, 'main', cached, `wrenyard/${id}`)).toBeUndefined()

      // Restore target match via new cached entry, then advance branch head -> must also invalidate.
      const newTarget = git(checkout, 'rev-parse', 'main')
      const updatedCache = { ...cached, target: newTarget }
      expect(await worktrees.probeRebaseConflictCache(worktree, 'main', updatedCache, `wrenyard/${id}`)).toBeDefined()
      writeFileSync(join(worktree, 'extra.txt'), 'new commit\n')
      commit(worktree, 'feat: worker commit', 'extra.txt')
      expect(await worktrees.probeRebaseConflictCache(worktree, 'main', updatedCache, `wrenyard/${id}`)).toBeUndefined()

      // Reset branch to cleanly rebase onto main and trigger another round -> last_rebase_conflict clears on success.
      git(worktree, 'reset', '--hard', newTarget)
      writeFileSync(join(worktree, 'clean.txt'), 'clean\n')
      const cleanHead = commit(worktree, 'feat: clean commit', 'clean.txt')
      writeFileSync(join(checkout, 'more.txt'), 'more\n')
      const latestTarget = commit(checkout, 'feat: advance main cleanly', 'more.txt')
      await router.state.updateTodo(id, todo => {
        todo.status = 'awaiting_bot'
        todo.candidate_commit = cleanHead
        todo.last_rebase_conflict = updatedCache
      })
      await router.state.removeSlot(id)
      TicketBoard.run(workspace, false, board => {
        board.recordGateFailure(key, { code: 'failed_spec_tests', detail: 'retry' })
        board.requestWorkerRound(key, { id: 'round-clean', text: 'Continue cleanly.' }, 5)
      })
      await router.tick(options)
      expect(rebaseSpy).toHaveBeenCalledTimes(2)
      expect(router.state.readTodo(id).last_rebase_conflict).toBeUndefined()
      expect(router.state.readTodo(id).base_sha).toBe(latestTarget)
    } finally {
      await runtime.shutdown()
      await budget.close()
    }
  })

  it('does not hold or wait on the project deliveryLock during syncWorktree', async () => {
    const { router, id, launches, budget, runtime } = await setupRouterWithRealRepo()
    // Queued dispatch with prepared worktree goes straight to syncWorktree -> launchWorker.
    await router.state.updateTodo(id, todo => {
      todo.status = 'queued'
      todo.candidate_commit = null
      delete todo.worker.run_id
      todo.worker.started_at = null
      todo.worker.finished_at = null
      todo.worker.exit_code = null
    })
    const deliveryLock = await router.state.acquireDeliveryLock('sample')
    const acquireSpy = vi.spyOn(router.state, 'acquireDeliveryLock')
    try {
      // Even while another delivery holds the project deliveryLock, syncWorktree completes without blocking.
      await router.tick(options)
      expect(acquireSpy).not.toHaveBeenCalled()
      expect(launches).toHaveLength(1)
      expect(launches[0].systemPrompt).toContain('shared.txt')
    } finally {
      await deliveryLock.release()
    }

    // Also verify deliveryLock is free to acquire while syncWorktree is actively executing autoRebaseWorktree.
    const originalRebase = worktrees.autoRebaseWorktree
    let lockFreeDuringRebase = false
    vi.spyOn(worktrees, 'autoRebaseWorktree').mockImplementationOnce(async (...args) => {
      const concurrent = await router.state.tryDeliveryLock('sample')
      lockFreeDuringRebase = concurrent !== null
      await concurrent?.release()
      return originalRebase(...args)
    })
    await router.state.updateTodo(id, todo => {
      todo.status = 'queued'
      delete todo.last_rebase_conflict
      delete todo.worker.run_id
      todo.worker.started_at = null
      todo.worker.finished_at = null
      todo.worker.exit_code = null
    })
    await router.state.removeSlot(id)
    try {
      await router.tick(options)
      expect(lockFreeDuringRebase).toBe(true)
    } finally {
      await runtime.shutdown()
      await budget.close()
    }
  })

  it('does not release a valid reserved slot during launchWorker when transient event_loop_delay occurs, while still enforcing hard limits', async () => {
    let memPct = 50
    const budget = new ResourceBudgetManager(
      { sample: async () => ({ machine: fixedMachine({ rawMemUsedPct: memPct, memUsedPct: memPct }), processes: [], stateDiskMB: 0 }) },
      undefined,
      { initialLimit: 4, parallelism: 4 },
    )
    await budget.sample()
    const { router, launches, runtime } = await setupRouterWithRealRepo(budget)
    try {
      const other = budget.tryAcquire('pi-worker', { class: 'worker' })!
      const originalRebase = worktrees.autoRebaseWorktree
      vi.spyOn(worktrees, 'autoRebaseWorktree').mockImplementationOnce(async (...args) => {
        const result = await originalRebase(...args)
        for (const sequence of [1, 2]) {
          budget.observeEventLoop({
            sequence,
            sampledAt: performance.now(),
            count: 100,
            p99Ms: 260,
            maxMs: 800,
            elapsedMs: EVENT_LOOP_WINDOW_MS,
            lagMs: 0,
          })
        }
        return result
      })

      // Already-reserved launchWorker must proceed despite event_loop_delay spike while other worker is active.
      await router.tick(options)
      expect(launches).toHaveLength(1)
      expect(launches[0].systemPrompt).toContain('shared.txt')
      expect(budget.snapshot()).toMatchObject({ eventLoop: { reason: 'event_loop_delay' } })

      // New slot acquisition is still gated by event_loop_delay when another worker is active.
      expect(budget.tryAcquire('pi-worker', { class: 'worker' })).toBeUndefined()

      // Unit check: reserved continuation still respects hard compute brake (memory redline).
      expect(budget.canStartWorker(other, { ignoreEventLoopDelay: true })).toBe(true)
      memPct = 95
      await budget.sample()
      const extra = budget.observeWorker({ class: 'worker', todoId: 'extra' }, process.pid)
      expect(budget.canStartWorker(other, { ignoreEventLoopDelay: true })).toBe(false)
      extra?.release()
      other.release()
    } finally {
      await runtime.shutdown()
      await budget.close()
    }
  })
})
