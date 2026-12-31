import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PipelineConfig, PipelineRunSummary } from '@wrenyard/protocol/pipeline'
import { BranchOccupancyRegistry } from '../lib/core/project/branch-occupancy.mts'
import {
  isPoolSlotOccupied,
  poolParkingBranch,
  type WorktreeLease,
} from '../lib/core/project/checkout-plan.mts'
import { WorktreeLeaseCoordinator } from '../lib/core/project/lease-coordinator.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { RECOVERY_INTERRUPTED_PIPELINE_ERROR, runRecoveryBarrier } from '../lib/core/project/recovery-barrier.mts'
import { prepareCheckoutWorktree } from '../lib/core/project/worktree-checkout.mts'
import { probeCheckoutReady } from '../lib/core/project/worktree-driver.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { TicketRouter } from '../lib/core/router/engine.mts'
import type { RouterOptions } from '../lib/core/router/types.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { AgentExecutor } from '../lib/daemon/execution/index.mts'
import { PipelineService } from '../lib/daemon/services/pipelines/service.mts'
import { PipelineStateStore } from '../lib/daemon/services/pipelines/store.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { installFakePi } from './fake-pi.ts'
import { fixedBudget } from './resource-fixtures.ts'
import { commit, git, initRepo, registerProject } from './worktree-git-fixture.ts'

const workerRole = { model: 'ok/worker', reasoningEffort: 'low' } as const
const routerOptions: RouterOptions = { ...workerRole, workerTimeoutMs: 120_000 }

let root: string
let workspace: string
let stateRoot: string
let checkout: string
let occupancy: BranchOccupancyRegistry
let runtime: AgentExecutor
const activeServices: PipelineService[] = []
const spawnedPids: number[] = []

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function waitForRunTerminal(service: PipelineService, runId: string, timeoutMs = 15_000): Promise<PipelineRunSummary> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const run = service.store.getRun(runId)
    if (run && (run.status === 'succeeded' || run.status === 'failed' || run.status === 'skipped' || run.status === 'cancelled')) {
      return run
    }
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`Timed out waiting for pipeline run ${runId} to settle`)
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw new Error('Timed out waiting for condition')
}

function makePipeline(overrides: Partial<PipelineConfig> & Pick<PipelineConfig, 'id' | 'command'>): PipelineConfig {
  return {
    name: overrides.id,
    env: 'test-env',
    enabled: true,
    trigger: { kind: 'manual' },
    review: [],
    detached: false,
    notify: 'none',
    ...overrides,
  }
}

function commitFile(dir: string, file: string, content: string, message: string): string {
  writeFileSync(join(dir, file), content)
  return commit(dir, message, file)
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-cli-e2e-')))
  workspace = join(root, 'workspace')
  stateRoot = join(root, 'state')
  checkout = initRepo(root, 'repo')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  occupancy = new BranchOccupancyRegistry()
  invalidateProjectCache()

  const executable = installFakePi(root)
  runtime = new AgentExecutor({
    readConfig: () => ({ models: { default: workerRole, worker: workerRole } }),
    env: { ...process.env, PI_CODING_AGENT_DIR: join(root, 'pi'), FAKE_PI_ARGV_LOG: join(root, 'worker-args') },
    resolveExecutable: async () => executable,
  })
})

afterEach(async () => {
  for (const service of activeServices.splice(0)) {
    await service.stop().catch(() => {})
  }
  for (const pid of spawnedPids.splice(0)) {
    try { process.kill(-pid, 'SIGKILL') } catch {}
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
  await runtime?.shutdown()
  occupancy.clear()
  invalidateProjectCache()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe('ST-4 | e2e | cross-consumer-pool', () => {
  it('creates standalone CLI worktrees for default/ref/branch/legacy modes without consuming pool, anchors default_branch, and avoids branch ID collisions', async () => {
    // Set up local branches: trunk (default), integration, release/v2; leave main checkout on release/v2.
    git(checkout, 'branch', 'trunk')
    git(checkout, 'checkout', '-q', 'trunk')
    const trunkSha = commitFile(checkout, 'trunk.txt', 'trunk\n', 'feat: trunk base')
    git(checkout, 'checkout', '-q', '-b', 'integration', 'trunk')
    const integrationSha = commitFile(checkout, 'integration.txt', 'integration\n', 'feat: integration base')
    git(checkout, 'checkout', '-q', '-b', 'release/v2', 'trunk')
    const releaseSha = commitFile(checkout, 'release.txt', 'release\n', 'feat: release base')
    expect(releaseSha).not.toBe(trunkSha)

    // Pre-create a colliding refs/heads/wrenyard/<id> branch to verify random ID skips it.
    git(checkout, 'branch', 'wrenyard/deadbeef', trunkSha)

    registerProject(workspace, 'app', checkout, {
      git: { default_branch: 'trunk' },
      worktree: { pool: 1 },
    })
    // Register a second local repo whose branch is only 'custom-only' (no 'main', no default_branch).
    const noMainCheckout = initRepo(root, 'no-main-repo')
    git(noMainCheckout, 'branch', '-m', 'main', 'custom-only')
    registerProject(workspace, 'nomain', noMainCheckout, { git: {} })
    invalidateProjectCache()

    const idSeq = ['pool0001', 'deadbeef', 'cafebabe', 'feed0001', 'feed0002', 'feed0003']
    let idIdx = 0
    const manager = new ProjectManager({
      workspaceRoot: workspace,
      stateRoot,
      readWorktreeConfig: () => undefined,
      idGenerator: () => idSeq[idIdx++] ?? (0x10000000 + idIdx).toString(16).slice(-8),
    })
    const coordinator = new WorktreeLeaseCoordinator({ manager, occupancy, log: () => {} })
    const rpc = new RpcRouter()
    registerProjectHandlers(rpc, { workspaceRoot: workspace, leaseCoordinator: coordinator }, manager)

    // Occupy the sole pool slot (pool: 1) before CLI calls to prove CLI never consumes pool.
    const occupiedSlot = await coordinator.acquirePipelineWorktree({
      project: 'app',
      runId: 'run-hold-pool',
      pipelineId: 'ci',
      plan: { kind: 'generated', branch: 'wrenyard/hold0001', baseRef: 'trunk', baseSha: trunkSha },
      branchOwnership: 'pipeline_ephemeral',
    })
    expect(occupiedSlot.pooled).toBe(true)

    // 1. Default CLI create: skips colliding 'deadbeef', uses 'cafebabe', starts from default_branch 'trunk' (NOT HEAD 'release/v2'), does NOT touch pool.
    const defaultWt = await rpc.invoke('project.worktree.create', { project: 'app' }) as {
      worktree_id: string
      path: string
      branch: string
      ref?: string
      branch_ownership?: string
    }
    expect(defaultWt.worktree_id).toBe('cafebabe')
    expect(defaultWt.branch).toBe('wrenyard/cafebabe')
    expect(defaultWt.ref).toBe('trunk')
    expect(defaultWt.branch_ownership).toBe('cli_managed')
    expect(git(defaultWt.path, 'rev-parse', 'HEAD')).toBe(trunkSha)
    const defaultMeta = await manager.readWorktreeMetadataAsync(defaultWt.worktree_id)
    expect(defaultMeta?.pooled).not.toBe(true)
    expect(defaultMeta?.owner).toEqual({ kind: 'cli' })
    expect(defaultMeta?.lease?.branch_ownership).toBe('cli_managed')
    expect((await manager.listPoolSlotsAsync('app')).map(slot => slot.id)).toEqual([occupiedSlot.worktreeId])

    // 2. --ref mode: creates new wrenyard/<id> from 'integration' without moving 'integration'.
    const refWt = await rpc.invoke('project.worktree.create', { project: 'app', ref: 'integration' }) as {
      worktree_id: string
      path: string
      branch: string
      ref?: string
      branch_ownership?: string
    }
    expect(refWt.branch).toBe(`wrenyard/${refWt.worktree_id}`)
    expect(refWt.ref).toBe('integration')
    expect(refWt.branch_ownership).toBe('cli_managed')
    expect(git(refWt.path, 'rev-parse', 'HEAD')).toBe(integrationSha)
    commitFile(refWt.path, 'ref-edit.txt', 'ref edit\n', 'feat: local edit on ref branch')
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(integrationSha)

    // 3. --branch mode (external): attaches existing local branch 'integration' directly.
    const extWt = await rpc.invoke('project.worktree.create', { project: 'app', branch: 'integration' }) as {
      worktree_id: string
      path: string
      branch: string
      branch_ownership?: string
    }
    expect(extWt.branch).toBe('integration')
    expect(extWt.branch_ownership).toBe('external')
    expect(git(extWt.path, 'branch', '--show-current')).toBe('integration')
    expect(git(extWt.path, 'rev-parse', 'HEAD')).toBe(integrationSha)

    // Second attach to occupied 'integration' -> branch_in_use; attach to main checkout branch 'release/v2' -> branch_in_use.
    await expect(rpc.invoke('project.worktree.create', { project: 'app', branch: 'integration' }))
      .rejects.toMatchObject({ data: { code: 'branch_in_use' } })
    await expect(rpc.invoke('project.worktree.create', { project: 'app', branch: 'release/v2' }))
      .rejects.toMatchObject({ data: { code: 'branch_in_use' } })

    // Missing branch -> branch_not_found and NEVER creates branch.
    await expect(rpc.invoke('project.worktree.create', { project: 'app', branch: 'nonexistent-branch' }))
      .rejects.toMatchObject({ data: { code: 'branch_not_found' } })
    expect(git(checkout, 'branch', '--list', 'nonexistent-branch')).toBe('')

    // Missing default branch (no default_branch & no 'main') -> branch_not_found (never falls back to HEAD).
    await expect(rpc.invoke('project.worktree.create', { project: 'nomain' }))
      .rejects.toMatchObject({ data: { code: 'branch_not_found' } })

    // 4. External branch protections: merge, rebase, Ticket binding, Router delivery deferral, and remove.
    await expect(rpc.invoke('project.worktree.merge', { project: 'app', worktree_id: extWt.worktree_id }))
      .resolves.toMatchObject({ merged: false, removed: false, reason: 'external_branch_protected' })
    await expect(rpc.invoke('project.worktree.rebase', { project: 'app', worktree_id: extWt.worktree_id }))
      .resolves.toMatchObject({ rebased: false, reason: 'external_branch_protected' })

    const ticketKey = TicketBoard.run(workspace, false, board => board.create({ title: 'Do not bind external', project: 'app' }).key)
    expect(() => TicketBoard.run(workspace, false, board => board.update(ticketKey, { worktree_id: extWt.worktree_id }, 'local')))
      .toThrow(/external branch/u)

    // Router delivery probe targeting 'integration' defers with branch_busy while external CLI worktree holds it.
    const probe = await probeCheckoutReady(workspace, 'app', 'integration', [], undefined, { occupancy, stateRoot })
    expect(probe).toMatchObject({ ready: false, reason: 'branch_busy' })

    // project.worktree.remove checks project mismatch and active pool/pipeline leases.
    await expect(rpc.invoke('project.worktree.remove', { worktree_id: extWt.worktree_id, project: 'nomain' }))
      .rejects.toMatchObject({ data: { code: 'project_mismatch' } })
    await expect(rpc.invoke('project.worktree.remove', { worktree_id: occupiedSlot.worktreeId, project: 'app' }))
      .rejects.toMatchObject({ data: { code: 'pool_slot_occupied' } })

    // Dirty external worktree refuses removal without mentioning --force.
    writeFileSync(join(extWt.path, 'untracked.txt'), 'dirty\n')
    const dirtyRemove = await rpc.invoke('project.worktree.remove', { worktree_id: extWt.worktree_id, project: 'app' }) as {
      removed: boolean
      error?: string
    }
    expect(dirtyRemove.removed).toBe(false)
    expect(dirtyRemove.error).not.toContain('--force')
    expect(existsSync(extWt.path)).toBe(true)

    // Clean cli + external worktree removes ONLY the directory & metadata and NEVER deletes 'integration'.
    rmSync(join(extWt.path, 'untracked.txt'))
    const cleanRemove = await rpc.invoke('project.worktree.remove', { worktree_id: extWt.worktree_id, project: 'app' }) as {
      removed: boolean
    }
    expect(cleanRemove.removed).toBe(true)
    expect(existsSync(extWt.path)).toBe(false)
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(integrationSha)

    // Occupancy was released, so attaching 'integration' again succeeds immediately.
    const reattached = await rpc.invoke('project.worktree.create', { project: 'app', branch: 'integration' }) as {
      worktree_id: string
      branch: string
    }
    expect(reattached.branch).toBe('integration')

    // 5. Legacy RPC compatibility: branch: 'wrenyard/...' creates managed cli_managed branch (NOT external).
    const legacyWt = await rpc.invoke('project.worktree.create', { project: 'app', branch: 'wrenyard/legacy-compat' }) as {
      worktree_id: string
      path: string
      branch: string
      branch_ownership?: string
    }
    expect(legacyWt.branch).toBe('wrenyard/legacy-compat')
    expect(legacyWt.branch_ownership).toBe('cli_managed')
    commitFile(legacyWt.path, 'legacy.txt', 'legacy\n', 'feat: legacy managed change')
    // Can be bound to a ticket (not external) and rebased cleanly.
    const legacyTicket = TicketBoard.run(workspace, false, board => board.create({ title: 'Bind legacy managed', project: 'app' }).key)
    TicketBoard.run(workspace, false, board => board.update(legacyTicket, { worktree_id: legacyWt.worktree_id }, 'local'))
    await expect(rpc.invoke('project.worktree.rebase', { project: 'app', worktree_id: legacyWt.worktree_id }))
      .resolves.toMatchObject({ rebased: true })
    // Active ticket binding blocks removeWorktree!
    await expect(rpc.invoke('project.worktree.remove', { worktree_id: legacyWt.worktree_id, project: 'app' }))
      .rejects.toMatchObject({ data: { code: 'worktree_in_use' } })

    await coordinator.rollbackLease('app', occupiedSlot.worktreeId, occupiedSlot.lease)
  })

  it('reuses a single pool slot across Pipeline (ref/default/external) and Task Worker while preserving ignored caches and keeping Worker clean', async () => {
    git(checkout, 'branch', 'integration')
    const mainSha = git(checkout, 'rev-parse', 'refs/heads/main')
    git(checkout, 'checkout', '-q', 'integration')
    const integrationSha = commitFile(checkout, 'integration-only.txt', 'integration only\n', 'feat: integration commit')
    git(checkout, 'checkout', '-q', 'main')

    const scriptCacheAndScratch = [
      'node -e "',
      'const fs = require(\'node:fs\');',
      'const path = require(\'node:path\');',
      'fs.mkdirSync(\'cache\', { recursive: true });',
      'fs.writeFileSync(\'cache/build.bin\', \'warm-cache\');',
      'fs.writeFileSync(\'pipeline-scratch.tmp\', \'untracked-temp\');',
      'console.log(JSON.stringify({',
      '  cwd: fs.realpathSync(process.cwd()),',
      '  wt: process.env.WRENYARD_WORKTREE_DIR,',
      '  branch: process.env.WRENYARD_CHECKOUT_BRANCH,',
      '  ref: process.env.WRENYARD_CHECKOUT_REF,',
      '  sha: process.env.WRENYARD_CHECKOUT_SHA,',
      '}));',
      '"',
    ].join(' ')

    const scriptCheckPreserved = [
      'node -e "',
      'const fs = require(\'node:fs\');',
      'if (!fs.existsSync(\'cache/build.bin\')) process.exit(21);',
      'if (!fs.existsSync(\'pipeline-scratch.tmp\')) process.exit(22);',
      'console.log(\'preserved-both\');',
      '"',
    ].join(' ')

    const scriptExternalBranch = [
      'node -e "',
      'const fs = require(\'node:fs\');',
      'if (process.env.WRENYARD_CHECKOUT_BRANCH !== \'integration\') process.exit(31);',
      'if (process.env.WRENYARD_CHECKOUT_REF !== undefined) process.exit(32);',
      'if (!fs.existsSync(\'integration-only.txt\')) process.exit(33);',
      'console.log(\'external-ok\');',
      '"',
    ].join(' ')

    registerProject(workspace, 'app', checkout, {
      git: { default_branch: 'main' },
      worktree: { pool: 1 },
      automation: {
        pipelines: [
          makePipeline({ id: 'p-ref', checkout: { ref: 'integration' }, command: scriptCacheAndScratch }),
          makePipeline({ id: 'p-default', checkout: true, command: scriptCheckPreserved }),
          makePipeline({ id: 'p-ext', checkout: { branch: 'integration' }, command: scriptExternalBranch }),
        ],
      },
    })
    invalidateProjectCache()

    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot, readWorktreeConfig: () => undefined })
    const coordinator = new WorktreeLeaseCoordinator({ manager, occupancy, log: () => {} })
    const pipelines = new PipelineService({
      workspaceRoot: workspace,
      stateDir: join(root, 'pipelines-state'),
      currentEnvName: () => 'test-env',
      leaseCoordinator: coordinator,
      log: () => {},
    })
    activeServices.push(pipelines)
    await pipelines.start()

    // 1. Pipeline 1 (checkout: { ref: 'integration' }) creates the single pool slot, leaves ignored cache + untracked temp.
    const run1 = await pipelines.trigger({ project: 'app', pipelineId: 'p-ref' })
    const done1 = await waitForRunTerminal(pipelines, run1.run.runId)
    expect(done1.status).toBe('succeeded')
    expect(done1.checkoutRef).toBe('integration')
    expect(done1.checkoutSha).toBe(integrationSha)
    expect(done1.worktreeId).toBeTruthy()
    const slotId = done1.worktreeId!
    // Ephemeral branch deleted, slot parked on wrenyard/pool/<slotId>, integration untouched.
    expect(git(checkout, 'branch', '--list', done1.checkoutBranch!)).toBe('')
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(integrationSha)
    const slotAfter1 = await manager.readPoolSlotAsync(slotId)
    expect(slotAfter1 && !isPoolSlotOccupied(slotAfter1)).toBe(true)
    expect(git(slotAfter1!.path, 'branch', '--show-current')).toBe(poolParkingBranch(slotId))

    // 2. Pipeline 2 (checkout: true) reuses the SAME slot, preserving both ignored cache and non-ignored untracked temp.
    const run2 = await pipelines.trigger({ project: 'app', pipelineId: 'p-default' })
    const done2 = await waitForRunTerminal(pipelines, run2.run.runId)
    expect(done2.status).toBe('succeeded')
    expect(done2.worktreeId).toBe(slotId)
    expect(done2.checkoutRef).toBe('main')
    expect(done2.checkoutSha).toBe(mainSha)
    expect(git(checkout, 'branch', '--list', done2.checkoutBranch!)).toBe('')

    // 3. Task Worker reuses the SAME slot: ignored cache/build.bin is PRESERVED, non-ignored pipeline-scratch.tmp is quarantined so Worker starts strictly clean!
    const budget = await fixedBudget(4)
    const router = new TicketRouter(workspace, budget, runtime, undefined, undefined, () => {}, undefined, undefined, {
      leaseCoordinator: coordinator,
    })
    const ticketKey = TicketBoard.run(workspace, false, board => board.create({ title: 'Reuse slot cleanly', project: 'app', status: 'todo' }).key)
    expect((await router.tick(routerOptions)).picked_up).toEqual([ticketKey])
    const todos = await router.state.listTodos()
    const workerTodo = todos.find(todo => todo.ticket_key === ticketKey)
    expect(workerTodo?.worktree_id).toBe(slotId)
    expect(existsSync(join(slotAfter1!.path, 'cache', 'build.bin'))).toBe(true)
    expect(existsSync(join(slotAfter1!.path, 'pipeline-scratch.tmp'))).toBe(false)
    expect(git(slotAfter1!.path, 'status', '--porcelain', '-unormal')).toBe('')

    // Release ticket slot back to pool through Router's real close-and-reclaim cycle so Pipeline 3 reuses it.
    const ticketAfterWorker = await TicketBoard.read(workspace, board => board.view(ticketKey))
    if (ticketAfterWorker.status !== 'done' && ticketAfterWorker.status !== 'cancelled') {
      TicketBoard.run(workspace, false, board => {
        if (ticketAfterWorker.status !== 'blocked') {
          board.move(ticketKey, 'blocked', 'local', 'release slot for next check')
        }
        board.move(ticketKey, 'cancelled', 'local', undefined, 'wontfix', true)
      })
      await router.tick(routerOptions)
    }

    // 4. Pipeline 3 (checkout: { branch: 'integration' }) reuses the SAME slot directly on external branch 'integration',
    //    then parks cleanly on wrenyard/pool/<slotId> and NEVER deletes 'integration'.
    const run3 = await pipelines.trigger({ project: 'app', pipelineId: 'p-ext' })
    const done3 = await waitForRunTerminal(pipelines, run3.run.runId)
    expect(done3.status).toBe('succeeded')
    expect(done3.worktreeId).toBe(slotId)
    expect(done3.checkoutBranch).toBe('integration')
    expect(done3.checkoutRef).toBeUndefined()
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(integrationSha)
    expect(git(slotAfter1!.path, 'branch', '--show-current')).toBe(poolParkingBranch(slotId))
    expect(existsSync(join(slotAfter1!.path, 'cache', 'build.bin'))).toBe(true)
  })
})

describe('ST-5 | e2e | recovery-barrier', () => {
  it('handles graceful restart drain vs force process-tree termination and non-destructive error grading', async () => {
    const mainSha = git(checkout, 'rev-parse', 'refs/heads/main')
    const readyFile = join(root, 'p1-ready')
    const finishFile = join(root, 'p1-finish')
    const childPidFile = join(root, 'p-force-child.pid')

    const longRunningScript = join(root, 'graceful.mjs')
    writeFileSync(longRunningScript, [
      `import { existsSync, writeFileSync } from 'node:fs'`,
      `writeFileSync(${JSON.stringify(readyFile)}, 'ok')`,
      `const timer = setInterval(() => { if (existsSync(${JSON.stringify(finishFile)})) { clearInterval(timer); process.exit(0) } }, 30)`,
    ].join('\n'))
    const treeSpawningScript = join(root, 'force-tree.mjs')
    writeFileSync(treeSpawningScript, [
      `import { writeFileSync } from 'node:fs'`,
      `import { spawn } from 'node:child_process'`,
      `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })`,
      `writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid))`,
      `setInterval(() => {}, 1000)`,
    ].join('\n'))
    const longRunningCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(longRunningScript)}`
    const treeSpawningCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(treeSpawningScript)}`

    registerProject(workspace, 'app', checkout, {
      git: { default_branch: 'main' },
      worktree: { pool: 1 },
      automation: {
        pipelines: [
          makePipeline({ id: 'graceful', checkout: true, command: longRunningCmd }),
          makePipeline({ id: 'queued-behind', checkout: true, command: 'node -e "process.exit(0)"' }),
          makePipeline({ id: 'force-tree', checkout: true, command: treeSpawningCmd }),
        ],
      },
    })
    invalidateProjectCache()

    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot, readWorktreeConfig: () => undefined })
    const coordinator = new WorktreeLeaseCoordinator({ manager, occupancy, log: () => {} })
    const pipelines = new PipelineService({
      workspaceRoot: workspace,
      stateDir: join(root, 'pipelines-drain-state'),
      currentEnvName: () => 'test-env',
      leaseCoordinator: coordinator,
      log: () => {},
    })
    activeServices.push(pipelines)
    await pipelines.start()

    // 1. Graceful drain: running isolated checkout finishes naturally, queued run cancels immediately.
    const r1 = await pipelines.trigger({ project: 'app', pipelineId: 'graceful' })
    await waitForCondition(() => existsSync(readyFile))
    const r2 = await pipelines.trigger({ project: 'app', pipelineId: 'queued-behind' })

    pipelines.beginDrain('restart', false)
    const done2 = await waitForRunTerminal(pipelines, r2.run.runId)
    expect(done2.status).toBe('cancelled')

    // Blocking pipelines status exposes the active isolated checkout run during graceful drain.
    expect(pipelines.blockingShutdownRuns()).toEqual([
      expect.objectContaining({ runId: r1.run.runId, project: 'app', pipelineId: 'graceful' }),
    ])

    // Allow r1 to finish naturally; drain completes and releases the pool slot cleanly.
    writeFileSync(finishFile, 'go')
    const done1 = await waitForRunTerminal(pipelines, r1.run.runId)
    await pipelines.stop()
    expect(done1.status).toBe('succeeded')
    expect(git(checkout, 'branch', '--list', done1.checkoutBranch!)).toBe('')
    const slotId = done1.worktreeId!
    const slot = await manager.readPoolSlotAsync(slotId)
    expect(slot && !isPoolSlotOccupied(slot)).toBe(true)

    // Seed ignored cache to verify non-destructive errors never destroy the slot directory.
    mkdirSync(join(slot!.path, 'cache'), { recursive: true })
    writeFileSync(join(slot!.path, 'cache', 'keep.bin'), 'keep-me')

    // Non-destructive error: checkout missing external branch does not destroy the healthy slot.
    await expect(prepareCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: slotId,
      plan: { kind: 'existing', branch: 'does-not-exist', expectedHead: mainSha },
      lease: {
        lease_id: 'lease-fail-1',
        generation: 99,
        owner: { kind: 'pipeline', run_id: 'run-fail-1', pipeline_id: 'p' },
        branch: 'does-not-exist',
        branch_ownership: 'external',
        base_sha: mainSha,
        phase: 'preparing',
        since: new Date().toISOString(),
      },
      pooled: true,
      occupancy,
    })).rejects.toMatchObject({ code: 'branch_not_found' })
    expect(existsSync(join(slot!.path, 'cache', 'keep.bin'))).toBe(true)

    // 2. Force stop kills the entire managed process tree (parent + descendant child process) and releases the slot.
    const pipelines2 = new PipelineService({
      workspaceRoot: workspace,
      stateDir: join(root, 'pipelines-force-state'),
      currentEnvName: () => 'test-env',
      leaseCoordinator: coordinator,
      log: () => {},
    })
    activeServices.push(pipelines2)
    await pipelines2.start()

    const rForce = await pipelines2.trigger({ project: 'app', pipelineId: 'force-tree' })
    await waitForCondition(() => existsSync(childPidFile))
    const descendantPid = Number(readFileSync(childPidFile, 'utf8').trim())
    expect(Number.isSafeInteger(descendantPid) && descendantPid > 1).toBe(true)
    expect(isPidAlive(descendantPid)).toBe(true)

    pipelines2.beginDrain('force-stop', true)
    await pipelines2.stop()
    const doneForce = await waitForRunTerminal(pipelines2, rForce.run.runId)
    expect(doneForce.status).toBe('cancelled')
    await waitForCondition(() => !isPidAlive(descendantPid), 5_000)
    expect(isPidAlive(descendantPid)).toBe(false)
    expect(git(checkout, 'branch', '--list', doneForce.checkoutBranch!)).toBe('')
  })

  it('recovers crashed pipeline processes, cleans sensitive temp paths safely, preserves CLI & external branches, and quarantines corrupt metadata on cold start', async () => {
    git(checkout, 'branch', 'integration')
    git(checkout, 'branch', 'release/v2')
    const mainSha = git(checkout, 'rev-parse', 'refs/heads/main')
    const integrationSha = git(checkout, 'rev-parse', 'refs/heads/integration')
    const releaseSha = git(checkout, 'rev-parse', 'refs/heads/release/v2')

    registerProject(workspace, 'app', checkout, {
      git: { default_branch: 'main' },
      worktree: { pool: 2 },
    })
    invalidateProjectCache()

    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot, readWorktreeConfig: () => undefined })
    const coordinator = new WorktreeLeaseCoordinator({
      manager,
      occupancy,
      requireRecoveryBarrier: true,
      log: () => {},
    })
    expect(coordinator.isRecoveryComplete()).toBe(false)

    // 1. Crashed pooled pipeline with a real surviving detached process + sensitive temp file.
    const orphanChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    })
    orphanChild.unref()
    const orphanPid = orphanChild.pid!
    spawnedPids.push(orphanPid)
    expect(isPidAlive(orphanPid)).toBe(true)

    const crashedPoolId = 'aa110001'
    const crashedPoolPath = manager.worktreePath(crashedPoolId, 'app')
    mkdirSync(join(stateRoot, 'worktrees'), { recursive: true })
    git(checkout, 'worktree', 'add', '-b', `wrenyard/${crashedPoolId}`, crashedPoolPath, mainSha)
    writeFileSync(join(crashedPoolPath, 'secret.env'), 'TOKEN=sensitive\n')
    const crashedPoolLease: WorktreeLease = {
      lease_id: 'lease-crashed-pool',
      generation: 2,
      owner: { kind: 'pipeline', run_id: 'run-crashed-pool', pipeline_id: 'ci' },
      branch: `wrenyard/${crashedPoolId}`,
      branch_ownership: 'pipeline_ephemeral',
      base_sha: mainSha,
      phase: 'running',
      pid: orphanPid,
      pgid: orphanPid,
      managed_temp_paths: ['secret.env'],
      since: '2026-12-31T00:00:00.000Z',
    }
    await manager.writeWorktreeMetadata({
      id: crashedPoolId,
      project: 'app',
      path: crashedPoolPath,
      pooled: true,
      root: realpathSync(join(stateRoot, 'worktrees')),
      created_at: '2026-12-31T00:00:00.000Z',
      generation: 2,
      occupied_by: null,
      owner: crashedPoolLease.owner,
      lease: crashedPoolLease,
      quarantined: null,
    })

    // 2. Crashed pooled pipeline on external branch 'integration'.
    const crashedExtId = 'aa110002'
    const crashedExtPath = manager.worktreePath(crashedExtId, 'app')
    git(checkout, 'worktree', 'add', crashedExtPath, 'integration')
    const crashedExtLease: WorktreeLease = {
      lease_id: 'lease-crashed-ext',
      generation: 2,
      owner: { kind: 'pipeline', run_id: 'run-crashed-ext', pipeline_id: 'ci-ext' },
      branch: 'integration',
      branch_ownership: 'external',
      base_sha: integrationSha,
      phase: 'running',
      since: '2026-12-31T00:00:00.000Z',
    }
    await manager.writeWorktreeMetadata({
      id: crashedExtId,
      project: 'app',
      path: crashedExtPath,
      pooled: true,
      root: realpathSync(join(stateRoot, 'worktrees')),
      created_at: '2026-12-31T00:00:00.000Z',
      generation: 2,
      occupied_by: null,
      owner: crashedExtLease.owner,
      lease: crashedExtLease,
      quarantined: null,
    })

    // 3. Human CLI standalone worktree on external branch 'release/v2' -> must remain completely untouched.
    const cliExt = await coordinator.createCliWorktree({ project: 'app', worktreeId: 'cc110003', branch: 'release/v2' })
    expect(cliExt.branch_ownership).toBe('external')

    // 4. Corrupt metadata file -> quarantined without deleting worktree directory.
    const corruptId = 'bb110004'
    const corruptPath = manager.worktreePath(corruptId, 'app')
    mkdirSync(corruptPath, { recursive: true })
    writeFileSync(join(corruptPath, 'keep-corrupt.txt'), 'untouched')
    writeFileSync(join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR, `${corruptId}.json`), '{invalid-json')

    // Seed PipelineStateStore with unsettled runs for crashed leases.
    const store = new PipelineStateStore(join(root, 'recovery-pipelines'))
    await store.load()
    for (const runId of ['run-crashed-pool', 'run-crashed-ext']) {
      store.upsertRun({
        runId,
        project: 'app',
        pipelineId: 'ci',
        pipelineName: 'CI',
        env: 'test-env',
        status: 'running',
        triggerType: 'manual',
        triggerSource: 'manual',
        triggerReason: 'crash test',
        detached: false,
        createdAt: '2026-12-31T00:00:00.000Z',
        startedAt: '2026-12-31T00:00:01.000Z',
      })
    }
    await store.flush()

    const report = await runRecoveryBarrier({
      coordinator,
      pipelineStore: store,
      log: () => {},
    })

    expect(coordinator.isRecoveryComplete()).toBe(true)
    expect(report.recoveredPipelines.sort()).toEqual([crashedPoolId, crashedExtId].sort())
    expect(report.preservedCli).toContain('cc110003')
    expect(report.quarantined).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: corruptId, reason: 'corrupt_metadata' }),
    ]))

    // Surviving orphan process terminated & sensitive temp file removed.
    expect(isPidAlive(orphanPid)).toBe(false)
    expect(existsSync(join(crashedPoolPath, 'secret.env'))).toBe(false)
    expect(git(crashedPoolPath, 'branch', '--show-current')).toBe(poolParkingBranch(crashedPoolId))
    expect(git(checkout, 'branch', '--list', `wrenyard/${crashedPoolId}`)).toBe('')

    // External branch 'integration' detached cleanly to parking branch and NEVER deleted.
    expect(git(crashedExtPath, 'branch', '--show-current')).toBe(poolParkingBranch(crashedExtId))
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(integrationSha)

    // Unsettled pipeline runs marked failed with restart interruption error (never auto-rerun).
    for (const runId of ['run-crashed-pool', 'run-crashed-ext']) {
      expect(store.getRun(runId)).toMatchObject({
        status: 'failed',
        error: RECOVERY_INTERRUPTED_PIPELINE_ERROR,
      })
    }

    // Human CLI external worktree & corrupt directory preserved untouched.
    expect(existsSync(cliExt.path)).toBe(true)
    expect(git(cliExt.path, 'branch', '--show-current')).toBe('release/v2')
    expect(git(checkout, 'rev-parse', 'refs/heads/release/v2')).toBe(releaseSha)
    expect(readFileSync(join(corruptPath, 'keep-corrupt.txt'), 'utf8')).toBe('untouched')
  })
})
