import { EventEmitter } from 'node:events'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname as osHostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CheckoutPlan, WorktreeLease } from '../lib/core/project/checkout-plan.mts'
import {
  WorktreeLeaseCoordinator,
  type AcquiredPipelineWorktree,
  type ReleasePipelineWorktreeInput,
  type ReleasePipelineWorktreeResult,
} from '../lib/core/project/lease-coordinator.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { localBranchAsync } from '../lib/core/project/local-branch.mts'
import { TicketError } from '../lib/core/ticket/types.mts'
import {
  DAEMON_BLOCKED_DURING_SHUTDOWN,
  drainShutdownWork,
  enforceDaemonAdmission,
  SHUTDOWN_DRAIN_TIMEOUT_MS,
} from '../lib/daemon/daemon.mts'
import {
  buildPipelineCommandEnv,
  createDefaultWindowsProcessTreeController,
  launchManagedCommand,
  PipelineService,
  resolvePipelineCheckoutPlan,
  type PipelineFailureEscalation,
  type PipelineReviewContext,
  type PipelineSpawnFn,
  type WindowsProcessTreeContainer,
  type WindowsProcessTreeController,
} from '../lib/daemon/services/pipelines/index.mts'
import { WrenyardEventBus } from '../lib/events/event-bus.mts'
import { parseMethodResult } from '../lib/protocol/validate.mts'
import { registerCoreHandlers } from '../lib/server/handlers/core.mts'
import { registerPipelineHandlers } from '../lib/server/handlers/pipeline.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { initRepo } from './worktree-git-fixture.ts'

const SHA_A = '1111111111111111111111111111111111111111'
const SHA_B = '2222222222222222222222222222222222222222'
const SHA_C = '3333333333333333333333333333333333333333'

class FakeManagedChild extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdinChunks: string[] = []
  readonly ipcMessages: unknown[] = []
  readonly killedSignals: Array<NodeJS.Signals | number | undefined> = []
  readonly latchOpened: Promise<void>
  private resolveLatch!: () => void
  pid: number
  connected = true
  unreffed = false
  disconnected = false
  autoExitOnKill = true

  constructor(pid: number) {
    super()
    this.pid = pid
    this.latchOpened = new Promise<void>(resolve => { this.resolveLatch = resolve })
    this.stdin.on('data', (chunk: Buffer | string) => {
      const text = chunk.toString()
      this.stdinChunks.push(text)
      if (text.includes('start')) this.resolveLatch()
    })
  }

  send(message: unknown): boolean {
    this.ipcMessages.push(message)
    this.resolveLatch()
    return true
  }

  disconnect(): void {
    this.connected = false
    this.disconnected = true
  }

  unref(): this {
    this.unreffed = true
    return this
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal)
    if (this.autoExitOnKill) {
      const sig = typeof signal === 'string' ? signal : 'SIGTERM'
      queueMicrotask(() => this.emitExit(null, sig))
    }
    return true
  }

  emitExit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.stdout.end()
    this.stderr.end()
    this.emit('close', code, signal)
  }
}

interface FakeSpawnRecord {
  command: string
  args: readonly string[]
  options: SpawnOptions
  child: FakeManagedChild
}

function createFakeSpawner(onSpawn?: (rec: FakeSpawnRecord) => void): {
  spawnFn: PipelineSpawnFn
  records: FakeSpawnRecord[]
} {
  let nextPid = 51000
  const records: FakeSpawnRecord[] = []
  const spawnFn: PipelineSpawnFn = (command, args, options) => {
    const child = new FakeManagedChild(nextPid++)
    const rec: FakeSpawnRecord = { command, args, options, child }
    records.push(rec)
    onSpawn?.(rec)
    return child as unknown as ChildProcess
  }
  return { spawnFn, records }
}

interface FakeLeaseHarness {
  coordinator: WorktreeLeaseCoordinator
  acquiredPlans: CheckoutPlan[]
  transitions: Array<{ worktreeId: string; patch: Partial<WorktreeLease> }>
  releases: ReleasePipelineWorktreeInput[]
  rollbacks: Array<{ worktreeId: string; leaseId: string }>
  quarantines: Array<{ worktreeId: string; reason: string; detail?: string }>
  cancelWaitersCalls: number
  setReleaseOutcome: (outcome: Partial<ReleasePipelineWorktreeResult>) => void
  blockAcquireUntil?: () => Promise<void>
}

function createFakeLeaseCoordinator(worktreePath: string): FakeLeaseHarness {
  const acquiredPlans: CheckoutPlan[] = []
  const transitions: Array<{ worktreeId: string; patch: Partial<WorktreeLease> }> = []
  const releases: ReleasePipelineWorktreeInput[] = []
  const rollbacks: Array<{ worktreeId: string; leaseId: string }> = []
  const quarantines: Array<{ worktreeId: string; reason: string; detail?: string }> = []
  let generation = 1
  let cancelWaitersCalls = 0
  let releaseOverride: Partial<ReleasePipelineWorktreeResult> = {}
  const harness: FakeLeaseHarness = {
    coordinator: undefined as unknown as WorktreeLeaseCoordinator,
    acquiredPlans,
    transitions,
    releases,
    rollbacks,
    quarantines,
    get cancelWaitersCalls() {
      return cancelWaitersCalls
    },
    setReleaseOutcome(outcome) {
      releaseOverride = outcome
    },
  }

  const coordinator = {
    manager: {},
    isRecoveryComplete: () => true,
    protectedPipelineRunIds: async () => new Set<string>(),
    cancelAllWaiters: () => {
      cancelWaitersCalls += 1
    },
    acquirePipelineWorktree: async (input: {
      project: string
      runId: string
      pipelineId: string
      plan: CheckoutPlan
      branchOwnership: WorktreeLease['branch_ownership']
      signal?: AbortSignal
    }): Promise<AcquiredPipelineWorktree> => {
      if (input.signal?.aborted) {
        throw new TicketError('cancelled', 'Wait aborted')
      }
      if (harness.blockAcquireUntil) {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new TicketError('cancelled', 'Wait aborted during drain'))
          input.signal?.addEventListener('abort', onAbort, { once: true })
          void harness.blockAcquireUntil!().then(() => {
            input.signal?.removeEventListener('abort', onAbort)
            resolve()
          }, reject)
        })
      }
      acquiredPlans.push(structuredClone(input.plan))
      generation += 1
      const lease: WorktreeLease = {
        lease_id: `lease-${generation}`,
        generation,
        owner: { kind: 'pipeline', run_id: input.runId, pipeline_id: input.pipelineId },
        branch: input.plan.branch,
        branch_ownership: input.branchOwnership,
        base_sha: input.plan.kind === 'generated' ? input.plan.baseSha : input.plan.expectedHead,
        phase: 'reserved',
        since: '2026-12-31T12:00:00.000Z',
      }
      return {
        worktreeId: 'wt-slot-1',
        path: worktreePath,
        pooled: true,
        reused: true,
        lease,
        waitDurationMs: 0,
      }
    },
    transitionLease: async (
      _project: string,
      worktreeId: string,
      expected: { lease_id: string; generation: number },
      patch: Partial<WorktreeLease>,
    ) => {
      generation += 1
      transitions.push({ worktreeId, patch: structuredClone(patch) })
      return {
        applied: true as const,
        lease: {
          lease_id: expected.lease_id,
          generation,
          owner: { kind: 'pipeline' as const, run_id: 'r', pipeline_id: 'p' },
          branch: patch.branch ?? 'wrenyard/pipeline/r',
          branch_ownership: 'pipeline_ephemeral' as const,
          base_sha: patch.base_sha ?? SHA_A,
          phase: patch.phase ?? 'running',
          ...(patch.pid !== undefined ? { pid: patch.pid } : {}),
          ...(patch.pgid !== undefined ? { pgid: patch.pgid } : {}),
          since: '2026-12-31T12:00:00.000Z',
        },
      }
    },
    releasePipelineWorktree: async (input: ReleasePipelineWorktreeInput): Promise<ReleasePipelineWorktreeResult> => {
      releases.push(input)
      return {
        applied: true,
        pooled: true,
        destroyed: false,
        quarantined: false,
        parkingBranch: 'wrenyard/pool/wt-slot-1',
        branchDeleted: input.lease.branch_ownership === 'pipeline_ephemeral',
        retainedBranch: input.lease.branch_ownership === 'external' ? input.lease.branch : null,
        ...releaseOverride,
      }
    },
    rollbackLease: async (_project: string, worktreeId: string, expected: { lease_id: string }) => {
      rollbacks.push({ worktreeId, leaseId: expected.lease_id })
      return { applied: true }
    },
    quarantineSlot: async (
      _project: string,
      worktreeId: string,
      reason: string,
      options?: { detail?: string },
    ) => {
      quarantines.push({ worktreeId, reason, detail: options?.detail })
      return { applied: true }
    },
  } as unknown as WorktreeLeaseCoordinator

  harness.coordinator = coordinator
  return harness
}

async function createTempEnv() {
  const root = await mkdtemp(join(tmpdir(), 'wrenyard-pl-checkout-'))
  const workspaceRoot = join(root, 'workspace')
  const stateDir = join(root, 'state', 'pipelines')
  const mainCheckout = join(root, 'main-checkout')
  const worktreeDir = join(root, 'worktree-slot-1')
  await mkdir(workspaceRoot, { recursive: true })
  await mkdir(join(mainCheckout, '.git', 'refs', 'heads'), { recursive: true })
  await mkdir(worktreeDir, { recursive: true })
  return { root, workspaceRoot, stateDir, mainCheckout, worktreeDir }
}

async function writeWyproj(
  workspaceRoot: string,
  projectName: string,
  mainCheckout: string,
  pipelinesYaml: string,
  extraYaml = '',
): Promise<void> {
  const dir = join(workspaceRoot, 'projects', projectName)
  await mkdir(dir, { recursive: true })
  const yaml = [
    `name: ${projectName}`,
    `description: Fixture ${projectName}`,
    'git:',
    '  remote: ""',
    '  default_branch: main',
    'hosts:',
    `  builder-a: ${mainCheckout}`,
    ...(extraYaml ? [extraYaml] : []),
    'automation:',
    '  pipelines:',
    pipelinesYaml,
  ].join('\n') + '\n'
  await writeFile(join(dir, `${projectName}.wyproj`), yaml, 'utf8')
}

const tempRoots: string[] = []
const activeServices: PipelineService[] = []

afterEach(async () => {
  vi.useRealTimers()
  while (activeServices.length > 0) {
    await activeServices.pop()!.stop().catch(() => {})
  }
  invalidateProjectCache()
  while (tempRoots.length > 0) {
    await rm(tempRoots.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('ST-3: env injection table, execution order, fixed snapshot, result separation, and 20s drain exemption', () => {
  it('enforces the env variable table on POSIX and Windows (strips residual vars, interpolates ${worktree}, writes WRENYARD_* last, omits WRENYARD_WORKTREE_DIR without checkout)', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      WRENYARD_PROJECT_ROOT: '/stale/project',
      WRENYARD_PIPELINE_RUN_ID: 'stale-run',
      WRENYARD_WORKTREE_DIR: '/stale/wt',
      WRENYARD_CHECKOUT_BRANCH: 'stale-branch',
      WRENYARD_CHECKOUT_REF: 'stale-ref',
      WRENYARD_CHECKOUT_SHA: '0'.repeat(40),
      WRENYARD_CHECKOUT_CUSTOM: 'stale',
      GIT_DIR: '/stale/.git',
      GIT_WORK_TREE: '/stale/tree',
      GIT_INDEX_FILE: '/stale/index',
    }

    // Without checkout: residual vars stripped, WRENYARD_PROJECT_ROOT & WRENYARD_PIPELINE_RUN_ID injected,
    // WRENYARD_WORKTREE_DIR never set, ${worktree}-interpolated project env preserved.
    const inplaceEnv = buildPipelineCommandEnv({
      baseEnv,
      declaredEnv: {
        APP_ROOT: '/repos/demo',
        WRENYARD_WORKTREE_DIR: '/injected-should-be-stripped',
        WRENYARD_PROJECT_ROOT: '/rogue/root',
        WRENYARD_PIPELINE_RUN_ID: 'rogue-run',
      },
      executionCwd: '/repos/demo',
      projectRoot: '/repos/demo',
      runId: 'pl-inplace-1',
      platform: 'linux',
    })
    expect(inplaceEnv.PATH).toBe('/usr/bin')
    expect(inplaceEnv.APP_ROOT).toBe('/repos/demo')
    expect(inplaceEnv.WRENYARD_PROJECT_ROOT).toBe('/repos/demo')
    expect(inplaceEnv.WRENYARD_PIPELINE_RUN_ID).toBe('pl-inplace-1')
    expect(inplaceEnv.WRENYARD_WORKTREE_DIR).toBeUndefined()
    expect(inplaceEnv.WRENYARD_CHECKOUT_BRANCH).toBeUndefined()
    expect(inplaceEnv.WRENYARD_CHECKOUT_REF).toBeUndefined()
    expect(inplaceEnv.WRENYARD_CHECKOUT_SHA).toBeUndefined()
    expect(inplaceEnv.WRENYARD_CHECKOUT_CUSTOM).toBeUndefined()
    expect(inplaceEnv.GIT_DIR).toBeUndefined()
    expect(inplaceEnv.GIT_WORK_TREE).toBeUndefined()
    expect(inplaceEnv.GIT_INDEX_FILE).toBeUndefined()

    // With isolated checkout (ref mode): WRENYARD_* overwritten last with authoritative values.
    const isolatedRefEnv = buildPipelineCommandEnv({
      baseEnv,
      declaredEnv: {
        CACHE_DIR: '/wt/slot-1/.cache',
        GIT_DIR: '/rogue/.git',
      },
      executionCwd: '/wt/slot-1',
      projectRoot: '/repos/demo',
      runId: 'pl-1',
      checkout: {
        worktreeId: 'slot-1',
        branch: 'wrenyard/pipeline/pl-1',
        ref: 'main',
        sha: SHA_A,
      },
      platform: 'linux',
    })
    expect(isolatedRefEnv.CACHE_DIR).toBe('/wt/slot-1/.cache')
    expect(isolatedRefEnv.GIT_DIR).toBeUndefined()
    expect(isolatedRefEnv.WRENYARD_PROJECT_ROOT).toBe('/repos/demo')
    expect(isolatedRefEnv.WRENYARD_PIPELINE_RUN_ID).toBe('pl-1')
    expect(isolatedRefEnv.WRENYARD_WORKTREE_DIR).toBe('/wt/slot-1')
    expect(isolatedRefEnv.WRENYARD_CHECKOUT_WORKTREE_ID).toBe('slot-1')
    expect(isolatedRefEnv.WRENYARD_CHECKOUT_BRANCH).toBe('wrenyard/pipeline/pl-1')
    expect(isolatedRefEnv.WRENYARD_CHECKOUT_REF).toBe('main')
    expect(isolatedRefEnv.WRENYARD_CHECKOUT_SHA).toBe(SHA_A)
    expect(isolatedRefEnv.WRENYARD_CHECKOUT_CUSTOM).toBeUndefined()

    // With isolated checkout (branch mode): WRENYARD_CHECKOUT_REF stays unset, case-insensitive Windows stripping works.
    const winEnv = buildPipelineCommandEnv({
      baseEnv: {
        Path: 'C:\\Windows\\System32',
        wrenyard_project_root: 'C:\\stale\\root',
        wrenyard_pipeline_run_id: 'stale',
        wrenyard_worktree_dir: 'C:\\stale',
        wrenyard_checkout_ref: 'stale',
        git_dir: 'C:\\stale\\.git',
        git_work_tree: 'C:\\stale',
        git_index_file: 'C:\\stale\\index',
      },
      declaredEnv: { BUILD_DIR: 'C:\\wt\\slot-2\\out' },
      executionCwd: 'C:\\wt\\slot-2',
      projectRoot: 'C:\\repos\\demo',
      runId: 'pl-win-2',
      checkout: {
        worktreeId: 'slot-2',
        branch: 'release/v1',
        sha: SHA_B,
      },
      platform: 'win32',
    })
    expect(winEnv.BUILD_DIR).toBe('C:\\wt\\slot-2\\out')
    expect(winEnv.WRENYARD_PROJECT_ROOT).toBe('C:\\repos\\demo')
    expect(winEnv.WRENYARD_PIPELINE_RUN_ID).toBe('pl-win-2')
    expect(winEnv.wrenyard_project_root).toBeUndefined()
    expect(winEnv.wrenyard_pipeline_run_id).toBeUndefined()
    expect(winEnv.WRENYARD_WORKTREE_DIR).toBe('C:\\wt\\slot-2')
    expect(winEnv.WRENYARD_CHECKOUT_BRANCH).toBe('release/v1')
    expect(winEnv.WRENYARD_CHECKOUT_SHA).toBe(SHA_B)
    expect(winEnv.WRENYARD_CHECKOUT_REF).toBeUndefined()
    expect(winEnv.wrenyard_checkout_ref).toBeUndefined()
    expect(winEnv.git_dir).toBeUndefined()
  })

  it('executes worktree prep -> read-only review in ready worktree -> secondary HEAD check -> managed spawn -> release, keeps fixed snapshot across reload, and separates commandStatus from cleanupError', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)

    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: build-isolated',
        '      name: Build Isolated',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: { ref: main }',
        '      review: [security]',
        '      command: echo build',
        '      notify: none',
        '      escalate_on_failure: true',
      ].join('\n'),
      'env:\n  WORK_OUT: "${worktree}/dist"',
    )

    const events: string[] = []
    const harness = createFakeLeaseCoordinator(env.worktreeDir)
    harness.setReleaseOutcome({ cleanupError: 'Managed temp path cleanup failed' })

    const reviewCwds: string[] = []
    const escalations: PipelineFailureEscalation[] = []
    let releaseChild!: () => void
    const childGate = new Promise<void>(resolve => { releaseChild = resolve })
    const { spawnFn, records } = createFakeSpawner((rec) => {
      events.push(`spawn:${rec.options.cwd}`)
      void childGate.then(() => rec.child.emitExit(0))
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      leaseCoordinator: harness.coordinator,
      spawnFn,
      isProcessGroupAlive: () => false,
      baseEnv: () => ({
        PATH: '/usr/bin',
        WRENYARD_WORKTREE_DIR: '/stale/dir',
        GIT_DIR: '/stale/.git',
      }),
      resolveLocalBranch: async (_checkout, branch) => (branch === 'main' ? { head: SHA_A } : undefined),
      prepareWorktree: async (_mgr, input) => {
        events.push(`prepare:${input.worktreeId}`)
        return {
          worktreeId: input.worktreeId,
          path: env.worktreeDir,
          branch: input.plan.branch,
          head: SHA_A,
          commonDir: join(env.mainCheckout, '.git'),
          pooled: true,
          created: false,
          recoveredSlots: [],
          prewarmed: [],
        }
      },
      verifyWorktreeHead: async (_wt, _main, plan) => {
        events.push(`verify-head:${plan.branch}`)
        return { branch: plan.branch, head: SHA_A }
      },
      reviewRunner: async (ctx: PipelineReviewContext) => {
        events.push(`review:${ctx.checkoutPath}`)
        reviewCwds.push(ctx.checkoutPath)
        // Hot-reload .wyproj mid-run to prove fixed snapshot is unaffected.
        await writeWyproj(
          env.workspaceRoot,
          'demo',
          env.mainCheckout,
          [
            '    - id: build-isolated',
            '      name: Build Mutated',
            '      env: builder-a',
            '      trigger: { kind: manual }',
            '      command: echo changed',
            '      notify: none',
            '      escalate_on_failure: false',
          ].join('\n'),
        )
        invalidateProjectCache()
        await service.reload()
        return {
          verdict: {
            status: 'passed',
            checks: ['security'],
            summary: 'ok',
            findings: [],
            reviewedAt: '2026-12-31T12:00:01.000Z',
          },
        }
      },
      onFailureEscalation: (payload) => { escalations.push(payload) },
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'build-isolated' })
    releaseChild()
    await service.waitForActiveRuns()

    expect(events).toEqual([
      'prepare:wt-slot-1',
      `review:${env.worktreeDir}`,
      `verify-head:wrenyard/pipeline/${run.runId}`,
      `spawn:${env.worktreeDir}`,
    ])
    expect(reviewCwds).toEqual([env.worktreeDir])

    // Verify env injected into child process.
    expect(records).toHaveLength(1)
    expect(records[0]!.options.env?.WORK_OUT).toBe(`${env.worktreeDir}/dist`)
    expect(records[0]!.options.env?.WRENYARD_PROJECT_ROOT).toBe(env.mainCheckout)
    expect(records[0]!.options.env?.WRENYARD_PIPELINE_RUN_ID).toBe(run.runId)
    expect(records[0]!.options.env?.WRENYARD_WORKTREE_DIR).toBe(env.worktreeDir)
    expect(records[0]!.options.env?.WRENYARD_CHECKOUT_REF).toBe('main')
    expect(records[0]!.options.env?.WRENYARD_CHECKOUT_SHA).toBe(SHA_A)
    expect(records[0]!.options.env?.GIT_DIR).toBeUndefined()

    // Verify commandStatus and cleanupError are recorded separately without overwriting succeeded command.
    const settled = service.getRun(run.runId)!
    expect(settled.status).toBe('succeeded')
    expect(settled.commandStatus).toBe('succeeded')
    expect(settled.cleanupError).toContain('Managed temp path cleanup failed')
    expect(settled.error).toBeUndefined()
    expect(settled.worktreeId).toBe('wt-slot-1')
    expect(settled.checkoutRef).toBe('main')
    expect(settled.checkoutSha).toBe(SHA_A)
    expect(settled.phase).toBeUndefined()
    expect(escalations).toEqual([])
    expect(harness.releases).toHaveLength(1)
  })

  it('escalates using the run fixed snapshot even after hot-reload disables escalate_on_failure', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)

    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: fail-snap',
        '      name: Fail Snapshot',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: { ref: main }',
        '      command: exit 1',
        '      notify: none',
        '      escalate_on_failure: true',
      ].join('\n'),
    )

    const harness = createFakeLeaseCoordinator(env.worktreeDir)
    const escalations: PipelineFailureEscalation[] = []
    let finishChild!: () => void
    const childDone = new Promise<void>(resolve => { finishChild = resolve })
    const { spawnFn } = createFakeSpawner((rec) => {
      void childDone.then(() => rec.child.emitExit(2))
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      leaseCoordinator: harness.coordinator,
      spawnFn,
      isProcessGroupAlive: () => false,
      resolveLocalBranch: async () => ({ head: SHA_A }),
      prepareWorktree: async (_mgr, input) => ({
        worktreeId: input.worktreeId,
        path: env.worktreeDir,
        branch: input.plan.branch,
        head: SHA_A,
        commonDir: join(env.mainCheckout, '.git'),
        pooled: true,
        created: false,
        recoveredSlots: [],
        prewarmed: [],
      }),
      verifyWorktreeHead: async (_wt, _main, plan) => ({ branch: plan.branch, head: SHA_A }),
      onFailureEscalation: (payload) => { escalations.push(payload) },
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'fail-snap' })

    // Flip escalate_on_failure to false mid-run via hot reload.
    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: fail-snap',
        '      name: Fail Snapshot',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: { ref: main }',
        '      command: exit 1',
        '      notify: none',
        '      escalate_on_failure: false',
      ].join('\n'),
    )
    invalidateProjectCache()
    await service.reload()

    finishChild()
    await service.waitForActiveRuns()

    expect(escalations).toHaveLength(1)
    expect(escalations[0]!.runId).toBe(run.runId)
    expect(escalations[0]!.toSha).toBe(SHA_A)
    expect(escalations[0]!.branch).toBe(`wrenyard/pipeline/${run.runId}`)
  })

  it('exempts spawned isolated-checkout runs from 20s SHUTDOWN_DRAIN_TIMEOUT_MS with Fake Clock while cancelling pre-spawn runs and honoring explicit force', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'))

    const env = await createTempEnv()
    tempRoots.push(env.root)

    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: ci-running',
        '      name: CI Running',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: true',
        '      command: echo running',
        '      notify: none',
        '    - id: ci-queued',
        '      name: CI Queued',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: true',
        '      command: echo queued',
        '      notify: none',
      ].join('\n'),
    )

    const harness = createFakeLeaseCoordinator(env.worktreeDir)
    let spawnedChild!: FakeManagedChild
    let resolveSpawned!: () => void
    const spawned = new Promise<void>(resolve => { resolveSpawned = resolve })
    const { spawnFn } = createFakeSpawner((rec) => {
      spawnedChild = rec.child
      resolveSpawned()
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      leaseCoordinator: harness.coordinator,
      spawnFn,
      now: () => new Date(),
      isProcessGroupAlive: () => false,
      resolveLocalBranch: async () => ({ head: SHA_A }),
      prepareWorktree: async (_mgr, input) => ({
        worktreeId: input.worktreeId,
        path: env.worktreeDir,
        branch: input.plan.branch,
        head: SHA_A,
        commonDir: join(env.mainCheckout, '.git'),
        pooled: true,
        created: false,
        recoveredSlots: [],
        prewarmed: [],
      }),
      verifyWorktreeHead: async (_wt, _main, plan) => ({ branch: plan.branch, head: SHA_A }),
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const first = await service.trigger({ project: 'demo', pipelineId: 'ci-running' })
    const second = await service.trigger({ project: 'demo', pipelineId: 'ci-queued' })
    await spawned
    await spawnedChild.latchOpened

    expect(service.hasActiveDrainExemptRuns()).toBe(true)

    // Graceful shutdown begins: cancels queued run immediately, preserves spawned isolated checkout run.
    service.beginDrain('SIGTERM', false)
    await vi.advanceTimersByTimeAsync(0)
    expect(service.getRun(second.run.runId)?.status).toBe('cancelled')
    expect(service.hasActiveDrainExemptRuns()).toBe(true)
    expect(service.hasNonExemptActiveAttachedRuns()).toBe(false)

    // Start daemon drain loop and advance fake clock WELL past 20s SHUTDOWN_DRAIN_TIMEOUT_MS (to 45s).
    let escalated = false
    let exemptNoticed = false
    const drainPromise = drainShutdownWork({
      timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
      pollMs: 200,
      isForced: () => false,
      isIdle: () => !service.hasActiveAttachedRuns(),
      hasNonExemptWork: () => service.hasNonExemptActiveAttachedRuns(),
      hasDrainExemptPipelines: () => service.hasActiveDrainExemptRuns(),
      onTimeoutEscalation: () => { escalated = true },
      onExemptTimeoutNotice: () => { exemptNoticed = true },
    })

    await vi.advanceTimersByTimeAsync(45_000)
    expect(escalated).toBe(false)
    expect(exemptNoticed).toBe(true)

    // daemon.status blocker reports runId, phase, elapsed duration >= 45s, and drainExempt: true.
    const blockers = service.blockingShutdownRuns()
    expect(blockers).toHaveLength(1)
    expect(blockers[0]).toMatchObject({
      runId: first.run.runId,
      project: 'demo',
      pipelineId: 'ci-running',
      phase: 'running',
      checkout: true,
      drainExempt: true,
    })
    expect(blockers[0]!.durationMs).toBeGreaterThanOrEqual(45_000)

    // Natural exit finishes drain cleanly without force-kill.
    spawnedChild.emitExit(0)
    await service.waitForActiveRuns()
    await vi.advanceTimersByTimeAsync(200)
    const drainResult = await drainPromise
    expect(drainResult).toEqual({ forced: false, exemptWaited: true })
    expect(service.getRun(first.run.runId)?.status).toBe('succeeded')

    // Non-exempt work still escalates at 20s, and explicit --force breaks exempt drain immediately.
    let nonExemptEscalated = false
    const nonExemptDrain = drainShutdownWork({
      timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
      pollMs: 200,
      isForced: () => false,
      isIdle: () => false,
      hasNonExemptWork: () => true,
      hasDrainExemptPipelines: () => false,
      onTimeoutEscalation: () => { nonExemptEscalated = true },
    })
    await vi.advanceTimersByTimeAsync(20_200)
    expect(await nonExemptDrain).toEqual({ forced: true, exemptWaited: false })
    expect(nonExemptEscalated).toBe(true)

    let forcedFlag = false
    const forceDrain = drainShutdownWork({
      timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
      pollMs: 200,
      isForced: () => forcedFlag,
      isIdle: () => false,
      hasNonExemptWork: () => false,
      hasDrainExemptPipelines: () => true,
      onTimeoutEscalation: () => { throw new Error('should not auto-escalate') },
    })
    await vi.advanceTimersByTimeAsync(30_000)
    forcedFlag = true
    await vi.advanceTimersByTimeAsync(200)
    expect(await forceDrain).toEqual({ forced: true, exemptWaited: true })
  })

  it('cancels waiting_worktree and reviewing pre-spawn runs immediately on beginDrain without blocking restart', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)

    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: wait-wt',
        '      name: Wait Worktree',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: true',
        '      command: echo never',
        '      notify: none',
      ].join('\n'),
    )

    const harness = createFakeLeaseCoordinator(env.worktreeDir)
    harness.blockAcquireUntil = () => new Promise<void>(() => {})
    const { spawnFn, records } = createFakeSpawner()

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      leaseCoordinator: harness.coordinator,
      spawnFn,
      resolveLocalBranch: async () => ({ head: SHA_A }),
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'wait-wt' })
    await vi.waitFor(() => {
      expect(service.getRun(run.runId)?.phase).toBe('waiting_worktree')
    })

    // Triggering new runs is blocked once drain begins, and waiting_worktree run is cancelled cleanly.
    service.beginDrain('SIGTERM', false)
    await service.waitForActiveRuns()
    expect(harness.cancelWaitersCalls).toBeGreaterThanOrEqual(1)
    expect(service.getRun(run.runId)?.status).toBe('cancelled')
    expect(service.getRun(run.runId)?.phase).toBeUndefined()
    expect(records).toHaveLength(0)
    await expect(service.trigger({ project: 'demo', pipelineId: 'wait-wt' })).rejects.toThrow(/暂不允许触发/)
  })
})

describe('ST-4: branch_change fixed toSha mapping and checkout_changed drift rejection', () => {
  it('pins event toSha for checkout: { ref: X } even if refs/heads/X advances, and rejects checkout: { branch: X } with checkout_changed on HEAD drift', async () => {
    // 1. { ref: 'main' } pins event toSha = SHA_A even though refs/heads/main already moved to SHA_B.
    const refPlan = await resolvePipelineCheckoutPlan({
      runId: 'pl-ref-1',
      checkoutConfig: { ref: 'main' },
      trigger: { kind: 'branch_change', branch: 'main', on_rewrite: 'run' },
      triggerToSha: SHA_A,
      resolveLocalBranch: async () => ({ head: SHA_B }),
    })
    expect(refPlan.plan).toEqual({
      kind: 'generated',
      branch: 'wrenyard/pipeline/pl-ref-1',
      baseRef: 'main',
      baseSha: SHA_A,
    })
    expect(refPlan.branchOwnership).toBe('pipeline_ephemeral')
    expect(refPlan.checkoutRef).toBe('main')
    expect(refPlan.checkoutSha).toBe(SHA_A)

    // 2. { branch: 'release' } matches when HEAD equals event toSha.
    const branchOk = await resolvePipelineCheckoutPlan({
      runId: 'pl-br-1',
      checkoutConfig: { branch: 'release' },
      trigger: { kind: 'branch_change', branch: 'release', on_rewrite: 'run' },
      triggerToSha: SHA_A,
      resolveLocalBranch: async () => ({ head: SHA_A }),
    })
    expect(branchOk.plan).toEqual({ kind: 'existing', branch: 'release', expectedHead: SHA_A })
    expect(branchOk.branchOwnership).toBe('external')
    expect(branchOk.checkoutRef).toBeUndefined()

    // 3. { branch: 'release' } rejects with checkout_changed when HEAD drifted from event toSha.
    await expect(resolvePipelineCheckoutPlan({
      runId: 'pl-br-2',
      checkoutConfig: { branch: 'release' },
      trigger: { kind: 'branch_change', branch: 'release', on_rewrite: 'run' },
      triggerToSha: SHA_A,
      resolveLocalBranch: async () => ({ head: SHA_B }),
    })).rejects.toMatchObject({ code: 'checkout_changed' })

    // 4. Missing local branch (e.g. tag or non-existent branch not under refs/heads/) -> branch_not_found.
    await expect(resolvePipelineCheckoutPlan({
      runId: 'pl-tag-1',
      checkoutConfig: { ref: 'v1.0.0' },
      trigger: { kind: 'manual' },
      resolveLocalBranch: async () => undefined,
    })).rejects.toMatchObject({ code: 'branch_not_found' })
  })

  it('rejects spawn when secondary HEAD verification detects drift after review', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)

    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: drift-check',
        '      name: Drift Check',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: { branch: release }',
        '      command: echo should-not-run',
        '      notify: none',
      ].join('\n'),
    )

    const harness = createFakeLeaseCoordinator(env.worktreeDir)
    const { spawnFn, records } = createFakeSpawner()

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      leaseCoordinator: harness.coordinator,
      spawnFn,
      resolveLocalBranch: async (_c, branch) => (branch === 'release' ? { head: SHA_A } : undefined),
      prepareWorktree: async (_mgr, input) => ({
        worktreeId: input.worktreeId,
        path: env.worktreeDir,
        branch: 'release',
        head: SHA_A,
        commonDir: join(env.mainCheckout, '.git'),
        pooled: true,
        created: false,
        recoveredSlots: [],
        prewarmed: [],
      }),
      verifyWorktreeHead: async () => {
        throw new TicketError('checkout_changed', `External branch 'release' drifted to ${SHA_C.slice(0, 7)}`)
      },
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'drift-check' })
    await service.waitForActiveRuns()

    expect(records).toHaveLength(0)
    const settled = service.getRun(run.runId)!
    expect(settled.status).toBe('failed')
    expect(settled.error).toContain('checkout_changed')
    expect(settled.commandStatus).toBeUndefined()
    expect(harness.releases).toHaveLength(1)
  })

  it('wires PipelineBranchWatcher git.branch.updated toSha into checkout: { ref } (pinned) and checkout: { branch } (drift rejected)', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)

    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: watch-ref',
        '      name: Watch Ref',
        '      env: builder-a',
        '      trigger: { kind: branch_change, branch: main, on_rewrite: run }',
        '      checkout: { ref: main }',
        '      command: echo watch-ref',
        '      notify: none',
        '    - id: watch-branch',
        '      name: Watch Branch',
        '      env: builder-a',
        '      trigger: { kind: branch_change, branch: release, on_rewrite: run }',
        '      checkout: { branch: release }',
        '      command: echo watch-branch',
        '      notify: none',
      ].join('\n'),
    )

    const eventBus = new WrenyardEventBus()
    const harness = createFakeLeaseCoordinator(env.worktreeDir)
    const { spawnFn } = createFakeSpawner((rec) => {
      void rec.child.latchOpened.then(() => rec.child.emitExit(0))
    })

    // Initial branch heads: main=SHA_A, release=SHA_A.
    let watcherMainHead = SHA_A
    let watcherReleaseHead = SHA_A
    const gitRunner = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === 'rev-parse' && args[1] === 'refs/heads/main') {
        return { code: 0, stdout: `${watcherMainHead}\n`, stderr: '' }
      }
      if (args[0] === 'rev-parse' && args[1] === 'refs/heads/release') {
        return { code: 0, stdout: `${watcherReleaseHead}\n`, stderr: '' }
      }
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })

    // During checkout plan resolution, simulate both branches already having moved on to SHA_C!
    const resolveLocalBranch = vi.fn(async (_cwd: string, branch: string) => {
      if (branch === 'main') return { head: SHA_C }
      if (branch === 'release') return { head: SHA_C }
      return undefined
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      leaseCoordinator: harness.coordinator,
      spawnFn,
      gitRunner,
      watchFn: vi.fn(() => ({ close: vi.fn(), on: vi.fn() })) as never,
      resolveLocalBranch,
      isProcessGroupAlive: () => false,
      prepareWorktree: async (_mgr, input) => ({
        worktreeId: input.worktreeId,
        path: env.worktreeDir,
        branch: input.plan.branch,
        head: input.plan.kind === 'generated' ? input.plan.baseSha : input.plan.expectedHead,
        commonDir: join(env.mainCheckout, '.git'),
        pooled: true,
        created: false,
        recoveredSlots: [],
        prewarmed: [],
      }),
      verifyWorktreeHead: async (_wt, _main, plan) => ({
        branch: plan.branch,
        head: plan.kind === 'generated' ? plan.baseSha : plan.expectedHead,
      }),
      eventBus,
    })
    activeServices.push(service)
    await service.start()

    // Advance main -> SHA_B and emit git.branch.updated; watch-ref pins SHA_B even though resolveLocalBranch sees SHA_C.
    watcherMainHead = SHA_B
    await eventBus.publish({
      id: 'evt-main',
      kind: 'git.branch.updated',
      source: 'router',
      severity: 'info',
      refs: { project: 'demo' },
      data: { workspace: env.workspaceRoot, project: 'demo', branch: 'main' },
      occurredAt: '2026-12-31T12:00:01.000Z',
    })
    await service.flush()
    await service.waitForActiveRuns()

    const refRun = service.runs({ project: 'demo', pipelineId: 'watch-ref' }).runs[0]!
    expect(refRun.status).toBe('succeeded')
    expect(refRun.checkoutRef).toBe('main')
    expect(refRun.checkoutSha).toBe(SHA_B)
    expect(harness.acquiredPlans[0]).toEqual({
      kind: 'generated',
      branch: `wrenyard/pipeline/${refRun.runId}`,
      baseRef: 'main',
      baseSha: SHA_B,
    })

    // Advance release -> SHA_B and emit git.branch.updated; watch-branch sees HEAD moved to SHA_C and rejects with checkout_changed.
    watcherReleaseHead = SHA_B
    await eventBus.publish({
      id: 'evt-release',
      kind: 'git.branch.updated',
      source: 'router',
      severity: 'info',
      refs: { project: 'demo' },
      data: { workspace: env.workspaceRoot, project: 'demo', branch: 'release' },
      occurredAt: '2026-12-31T12:00:02.000Z',
    })
    await service.flush()
    await service.waitForActiveRuns()

    const branchRun = service.runs({ project: 'demo', pipelineId: 'watch-branch' }).runs[0]!
    expect(branchRun.status).toBe('failed')
    expect(branchRun.error).toContain('checkout_changed')
    expect(branchRun.commandStatus).toBeUndefined()
  })
})

describe('ST-5: managed process tree startup latch, POSIX group & Windows container exit confirmation, and quarantine', () => {
  it('holds POSIX startup latch until pid/pgid persist, escalates SIGTERM->SIGKILL on lingering descendants, and quarantines when exit cannot be confirmed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const env = await createTempEnv()
    tempRoots.push(env.root)

    // Case 1: Latch ordering & SIGTERM->SIGKILL descendant cleanup confirmation.
    const steps: string[] = []
    const signalsSent: Array<{ pgid: number; signal: NodeJS.Signals }> = []
    let groupAlive = true
    const { spawnFn, records } = createFakeSpawner()

    const handlePromise = launchManagedCommand({
      runId: 'pl-posix-1',
      command: 'echo hi',
      cwd: env.worktreeDir,
      env: { PATH: '/usr/bin' },
      logPath: join(env.stateDir, 'posix-1.log'),
      platform: 'linux',
      spawnFn,
      stopGraceMs: 500,
      exitConfirmPollMs: 100,
      exitConfirmTimeoutMs: 400,
      isProcessGroupAlive: () => groupAlive,
      signalProcessGroup: (pgid, signal) => {
        signalsSent.push({ pgid, signal })
        if (signal === 'SIGKILL') groupAlive = false
        return true
      },
      onProcessRegistered: async ({ pid, pgid }) => {
        steps.push(`registered:${pid}:${pgid}`)
        // Latch must still be closed before onProcessRegistered resolves.
        expect(records[0]!.child.stdinChunks).toEqual([])
      },
    })

    const handle = await handlePromise
    expect(records[0]!.options.detached).toBe(true)
    expect(handle.pid).toBe(handle.pgid)
    expect(steps).toEqual([`registered:${handle.pid}:${handle.pgid}`])
    expect(records[0]!.child.stdinChunks.join('')).toBe('start\n')

    // Latch failure test: if onProcessRegistered throws, latch never receives 'start\n' and group is killed.
    const abortSignals: Array<{ pgid: number; signal: NodeJS.Signals }> = []
    const spawnerFail = createFakeSpawner()
    await expect(launchManagedCommand({
      runId: 'pl-posix-abort',
      command: 'echo never-runs',
      cwd: env.worktreeDir,
      env: { PATH: '/usr/bin' },
      logPath: join(env.stateDir, 'posix-abort.log'),
      platform: 'linux',
      spawnFn: spawnerFail.spawnFn,
      signalProcessGroup: (pgid, signal) => {
        abortSignals.push({ pgid, signal })
        return true
      },
      onProcessRegistered: async () => {
        throw new Error('persist failed before latch')
      },
    })).rejects.toThrow(/persist failed before latch/)
    expect(spawnerFail.records[0]!.child.stdinChunks.join('')).not.toContain('start')
    expect(abortSignals.some(s => s.signal === 'SIGKILL')).toBe(true)

    records[0]!.child.emitExit(0)
    await handle.wait()

    const confirmPromise = handle.confirmTreeExited()
    await vi.advanceTimersByTimeAsync(700)
    expect(await confirmPromise).toEqual({ confirmed: true })
    expect(signalsSent).toEqual([
      { pgid: handle.pgid, signal: 'SIGTERM' },
      { pgid: handle.pgid, signal: 'SIGKILL' },
    ])

    // Case 2: Unconfirmed descendant exit -> PipelineService quarantines slot and preserves commandStatus.
    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: stubborn-tree',
        '      name: Stubborn Tree',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: true',
        '      command: echo done',
        '      notify: none',
      ].join('\n'),
    )
    const harness = createFakeLeaseCoordinator(env.worktreeDir)
    let resolveChild2Exited!: () => void
    const child2Exited = new Promise<void>(resolve => { resolveChild2Exited = resolve })
    const spawner2 = createFakeSpawner((rec) => {
      void rec.child.latchOpened.then(() => {
        rec.child.emitExit(0)
        resolveChild2Exited()
      })
    })
    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      leaseCoordinator: harness.coordinator,
      spawnFn: spawner2.spawnFn,
      managedProcessPlatform: 'linux',
      isProcessGroupAlive: () => true, // Stubborn descendant never exits!
      signalProcessGroup: () => true,
      managedStopGraceMs: 200,
      managedExitConfirmPollMs: 50,
      managedExitConfirmTimeoutMs: 200,
      resolveLocalBranch: async () => ({ head: SHA_A }),
      prepareWorktree: async (_mgr, input) => ({
        worktreeId: input.worktreeId,
        path: env.worktreeDir,
        branch: input.plan.branch,
        head: SHA_A,
        commonDir: join(env.mainCheckout, '.git'),
        pooled: true,
        created: false,
        recoveredSlots: [],
        prewarmed: [],
      }),
      verifyWorktreeHead: async (_wt, _main, plan) => ({ branch: plan.branch, head: SHA_A }),
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const triggered = await service.trigger({ project: 'demo', pipelineId: 'stubborn-tree' })
    await child2Exited
    let settledAll = false
    const waitAll = service.waitForActiveRuns().then(() => { settledAll = true })
    for (let step = 0; step < 30 && !settledAll; step++) {
      await vi.advanceTimersByTimeAsync(50)
    }
    await waitAll

    const run = service.getRun(triggered.run.runId)!
    expect(run.status).toBe('succeeded')
    expect(run.commandStatus).toBe('succeeded')
    expect(run.cleanupError).toContain('live descendants')
    expect(harness.releases).toHaveLength(0)
    expect(harness.quarantines).toHaveLength(1)
    expect(harness.quarantines[0]!.reason).toBe('process_exit_unconfirmed')
    // pid & pgid were durably persisted to lease before latch opened.
    expect(harness.transitions.some(t => t.patch.pid !== undefined && t.patch.pgid !== undefined)).toBe(true)
  })

  it('controls Windows process tree container with CREATE_NO_WINDOW (detached: false), IPC latch, terminate, and close', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const env = await createTempEnv()
    tempRoots.push(env.root)

    const order: string[] = []
    let alive = true
    const controller: WindowsProcessTreeController = {
      createContainer(pid: number): WindowsProcessTreeContainer {
        return {
          pid,
          attach() { order.push(`attach:${pid}`) },
          isAlive() { return alive },
          terminate() {
            order.push(`terminate:${pid}`)
            alive = false
            return true
          },
          close() { order.push(`close:${pid}`) },
        }
      },
    }

    const { spawnFn, records } = createFakeSpawner()
    const handle = await launchManagedCommand({
      runId: 'pl-win-1',
      command: 'echo win',
      cwd: env.worktreeDir,
      env: { SystemRoot: 'C:\\Windows' },
      logPath: join(env.stateDir, 'win-1.log'),
      platform: 'win32',
      spawnFn,
      windowsContainerController: controller,
      exitConfirmPollMs: 50,
      exitConfirmTimeoutMs: 200,
      onProcessRegistered: async ({ pid, pgid }) => {
        order.push(`persist:${pid}:${pgid}`)
        // IPC latch must NOT be sent until after attach + persist.
        expect(records[0]!.child.ipcMessages).toEqual([])
      },
    })

    expect(records[0]!.options.detached).toBe(false)
    expect(records[0]!.options.windowsHide).toBe(true)
    expect(records[0]!.child.ipcMessages).toHaveLength(1)
    expect(order).toEqual([`attach:${handle.pid}`, `persist:${handle.pid}:${handle.pid}`])

    records[0]!.child.emitExit(0)
    await handle.wait()
    expect(await handle.confirmTreeExited()).toEqual({ confirmed: true })
    expect(order).toEqual([
      `attach:${handle.pid}`,
      `persist:${handle.pid}:${handle.pid}`,
      `terminate:${handle.pid}`,
      `close:${handle.pid}`,
    ])
  })
})

describe('ST-6: existing detached: true pipelines without checkout remain 100% compatible', () => {
  it('spawns detached pipeline without WRENYARD_WORKTREE_DIR, does not block daemon drain, and survives graceful shutdown', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)

    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: legacy-detached',
        '      name: Legacy Detached',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      command: echo detached',
        '      detached: true',
        '      notify: none',
      ].join('\n'),
    )

    const { spawnFn, records } = createFakeSpawner()
    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      spawnFn,
      baseEnv: () => ({
        PATH: '/usr/bin',
        WRENYARD_WORKTREE_DIR: '/stale/wt',
        GIT_DIR: '/stale/.git',
      }),
      isProcessAlive: () => true,
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'legacy-detached' })
    await vi.waitFor(() => expect(records).toHaveLength(1))

    expect(records[0]!.child.unreffed).toBe(true)
    expect(records[0]!.options.env?.WRENYARD_PROJECT_ROOT).toBe(env.mainCheckout)
    expect(records[0]!.options.env?.WRENYARD_PIPELINE_RUN_ID).toBe(run.runId)
    expect(records[0]!.options.env?.WRENYARD_WORKTREE_DIR).toBeUndefined()
    expect(records[0]!.options.env?.GIT_DIR).toBeUndefined()
    expect(service.hasActiveAttachedRuns()).toBe(false)
    expect(service.hasActiveDrainExemptRuns()).toBe(false)
    expect(service.blockingShutdownRuns()).toEqual([])

    // Graceful shutdown leaves detached child untouched (no kill signal sent).
    service.beginDrain('SIGTERM', false)
    await service.stop()
    expect(records[0]!.child.killedSignals).toEqual([])
    expect(service.getRun(run.runId)?.status).toBe('running')
  })
})

describe('ST-7: RPC schema sync for pipeline.* and daemon.status blockingPipelines', () => {
  it('validates extended pipeline.* responses and daemon.status blockingPipelines through RpcRouter', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'))

    const env = await createTempEnv()
    tempRoots.push(env.root)

    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: rpc-co',
        '      name: RPC Checkout',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: { ref: main }',
        '      command: echo rpc',
        '      notify: none',
      ].join('\n'),
    )

    const harness = createFakeLeaseCoordinator(env.worktreeDir)
    let activeChild!: FakeManagedChild
    let resolveSpawn!: () => void
    const spawned = new Promise<void>(resolve => { resolveSpawn = resolve })
    const { spawnFn } = createFakeSpawner((rec) => {
      activeChild = rec.child
      resolveSpawn()
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      leaseCoordinator: harness.coordinator,
      spawnFn,
      now: () => new Date(),
      isProcessGroupAlive: () => false,
      resolveLocalBranch: async () => ({ head: SHA_A }),
      prepareWorktree: async (_mgr, input) => ({
        worktreeId: input.worktreeId,
        path: env.worktreeDir,
        branch: input.plan.branch,
        head: SHA_A,
        commonDir: join(env.mainCheckout, '.git'),
        pooled: true,
        created: false,
        recoveredSlots: [],
        prewarmed: [],
      }),
      verifyWorktreeHead: async (_wt, _main, plan) => ({ branch: plan.branch, head: SHA_A }),
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const router = new RpcRouter()
    registerPipelineHandlers(router, { pipelines: service })
    registerCoreHandlers(router, {
      startedAt: Date.now(),
      workspaceRoot: env.workspaceRoot,
      envName: 'builder-a',
      isIdle: () => !service.hasActiveAttachedRuns(),
      isShuttingDown: () => true,
      blockingPipelines: () => service.blockingShutdownRuns(),
    })

    const triggered = parseMethodResult(
      'pipeline.trigger',
      await router.invoke('pipeline.trigger', { project: 'demo', pipelineId: 'rpc-co' }),
    )
    await spawned
    await activeChild.latchOpened
    await vi.advanceTimersByTimeAsync(12_500)

    const status = parseMethodResult('daemon.status', await router.invoke('daemon.status', {}))
    expect(status.blockingPipelines).toHaveLength(1)
    expect(status.blockingPipelines![0]).toMatchObject({
      runId: triggered.run.runId,
      project: 'demo',
      pipelineId: 'rpc-co',
      phase: 'running',
      checkout: true,
      drainExempt: true,
    })
    expect(status.blockingPipelines![0]!.durationMs).toBeGreaterThanOrEqual(12_500)

    const listed = parseMethodResult('pipeline.list', await router.invoke('pipeline.list', { project: 'demo' }))
    expect(listed.pipelines[0]!.config.checkout).toEqual({ ref: 'main' })

    activeChild.emitExit(0)
    await service.waitForActiveRuns()

    const runsRes = parseMethodResult('pipeline.runs', await router.invoke('pipeline.runs', { project: 'demo', pipelineId: 'rpc-co' }))
    expect(runsRes.runs[0]).toMatchObject({
      runId: triggered.run.runId,
      status: 'succeeded',
      commandStatus: 'succeeded',
      worktreeId: 'wt-slot-1',
      checkoutRef: 'main',
      checkoutSha: SHA_A,
    })
  })
})

describe('Integration & review regressions: non-pooled checkout, Windows tree, §5.1-§5.3 snapshot/review/escalation, §6.1-§6.2 stdio & drain races', () => {
  it('executes non-pooled isolated checkout end-to-end with real ProjectManager, WorktreeLeaseCoordinator, and prepareCheckoutWorktree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wrenyard-pl-nonpooled-'))
    tempRoots.push(root)
    const workspaceRoot = join(root, 'workspace')
    const stateRoot = join(root, 'state')
    const stateDir = join(stateRoot, 'pipelines')
    await mkdir(workspaceRoot, { recursive: true })
    await mkdir(stateRoot, { recursive: true })

    const mainCheckout = initRepo(root, 'repo-nonpooled')
    const mainHead = (await localBranchAsync(mainCheckout, 'main'))!.head
    const host = osHostname()

    const projectDir = join(workspaceRoot, 'projects', 'solo')
    await mkdir(projectDir, { recursive: true })
    await writeFile(
      join(projectDir, 'solo.wyproj'),
      [
        'name: solo',
        'description: Non-pooled fixture',
        'git:',
        '  remote: ""',
        '  default_branch: main',
        'hosts:',
        `  ${host}: ${mainCheckout}`,
        'automation:',
        '  pipelines:',
        '    - id: build-solo',
        '      name: Build Solo',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: { ref: main }',
        '      command: echo solo',
        '      notify: none',
      ].join('\n') + '\n',
      'utf8',
    )

    const manager = new ProjectManager({ workspaceRoot, stateRoot })
    const coordinator = new WorktreeLeaseCoordinator({ manager })
    let observedWorktreeExistsDuringSpawn = false
    const { spawnFn, records } = createFakeSpawner((rec) => {
      void rec.child.latchOpened.then(async () => {
        const cwd = String(rec.options.cwd)
        observedWorktreeExistsDuringSpawn = await lstat(join(cwd, 'tracked.txt')).then(() => true, () => false)
        rec.child.emitExit(0)
      })
    })

    const service = new PipelineService({
      workspaceRoot,
      stateDir,
      currentEnvName: () => 'builder-a',
      hostname: () => host,
      leaseCoordinator: coordinator,
      spawnFn,
      isProcessGroupAlive: () => false,
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'solo', pipelineId: 'build-solo' })
    await service.waitForActiveRuns()

    const settled = service.getRun(run.runId)!
    expect(settled.status).toBe('succeeded')
    expect(settled.commandStatus).toBe('succeeded')
    expect(settled.cleanupError).toBeUndefined()
    expect(settled.error).toBeUndefined()
    expect(settled.worktreeId).toBeDefined()
    expect(settled.checkoutBranch).toBe(`wrenyard/pipeline/${run.runId}`)
    expect(settled.checkoutRef).toBe('main')
    expect(settled.checkoutSha).toBe(mainHead)
    expect(observedWorktreeExistsDuringSpawn).toBe(true)

    expect(records).toHaveLength(1)
    const spawnedCwd = String(records[0]!.options.cwd)
    expect(spawnedCwd).not.toBe(mainCheckout)
    expect(records[0]!.options.env?.WRENYARD_PROJECT_ROOT).toBe(mainCheckout)
    expect(records[0]!.options.env?.WRENYARD_PIPELINE_RUN_ID).toBe(run.runId)
    expect(records[0]!.options.env?.WRENYARD_WORKTREE_DIR).toBe(spawnedCwd)

    // After release, standalone worktree directory, metadata, and ephemeral branch are cleaned up.
    expect(await lstat(spawnedCwd).then(() => true, () => false)).toBe(false)
    expect(await manager.readWorktreeMetadataAsync(settled.worktreeId!)).toBeNull()
    expect(await localBranchAsync(mainCheckout, `wrenyard/pipeline/${run.runId}`)).toBeUndefined()
  })

  it('tracks Windows descendants in createDefaultWindowsProcessTreeController (Job Object and Win32_Process fallback) and fails closed when unconfirmed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const env = await createTempEnv()
    tempRoots.push(env.root)

    // Case 1: Job Object active descendant keeps tree alive even after root PID exits.
    let jobActiveCount = 1
    let jobTerminated = false
    let jobClosed = false
    const jobController = createDefaultWindowsProcessTreeController({
      createJobObjectHandle: async () => ({
        queryActiveCount: async () => jobActiveCount,
        terminate: async () => {
          jobTerminated = true
          jobActiveCount = 0
          return true
        },
        close: async () => {
          jobClosed = true
        },
      }),
      isPidAlive: () => false, // Root launcher PID already exited!
    })
    const spawner1 = createFakeSpawner()
    const handle1 = await launchManagedCommand({
      runId: 'pl-win-job',
      command: 'echo win-job',
      cwd: env.worktreeDir,
      env: { SystemRoot: 'C:\\Windows' },
      logPath: join(env.stateDir, 'win-job.log'),
      platform: 'win32',
      spawnFn: spawner1.spawnFn,
      windowsContainerController: jobController,
      exitConfirmPollMs: 50,
      exitConfirmTimeoutMs: 200,
    })
    spawner1.records[0]!.child.emitExit(0)
    await handle1.wait()
    expect(await handle1.confirmTreeExited()).toEqual({ confirmed: true })
    expect(jobTerminated).toBe(true)
    expect(jobClosed).toBe(true)

    // Case 2: Job Object query throws -> confirmTreeExited returns confirmed: false (triggers quarantine).
    const brokenJobController = createDefaultWindowsProcessTreeController({
      createJobObjectHandle: async () => ({
        queryActiveCount: async () => { throw new Error('Job Object host crashed') },
        terminate: async () => false,
        close: async () => {},
      }),
      isPidAlive: () => false,
    })
    const spawner2 = createFakeSpawner()
    const handle2 = await launchManagedCommand({
      runId: 'pl-win-job-err',
      command: 'echo win-job-err',
      cwd: env.worktreeDir,
      env: { SystemRoot: 'C:\\Windows' },
      logPath: join(env.stateDir, 'win-job-err.log'),
      platform: 'win32',
      spawnFn: spawner2.spawnFn,
      windowsContainerController: brokenJobController,
      exitConfirmPollMs: 50,
      exitConfirmTimeoutMs: 200,
    })
    spawner2.records[0]!.child.emitExit(0)
    await handle2.wait()
    const unconfirmedJob = await handle2.confirmTreeExited()
    expect(unconfirmedJob.confirmed).toBe(false)
    expect(unconfirmedJob.reason).toBe('process_exit_unconfirmed')

    // Case 3: Fallback Win32_Process descendant enumeration detects live grandchild after root PID exits.
    const terminatedPids: number[] = []
    let descendantStillAlive = true
    const spawner3 = createFakeSpawner()
    let capturedRootPid = 0
    const fallbackController = createDefaultWindowsProcessTreeController({
      createJobObjectHandle: async () => null,
      isPidAlive: () => false, // Root launcher PID already exited!
      listProcesses: async () => (
        descendantStillAlive
          ? [{ pid: capturedRootPid + 100, ppid: capturedRootPid, command: 'node.exe background-child.js' }]
          : []
      ),
      terminatePid: async (pid) => {
        terminatedPids.push(pid)
        if (pid === capturedRootPid + 100) descendantStillAlive = false
        return true
      },
    })
    const handle3 = await launchManagedCommand({
      runId: 'pl-win-fallback',
      command: 'echo win-fallback',
      cwd: env.worktreeDir,
      env: { SystemRoot: 'C:\\Windows' },
      logPath: join(env.stateDir, 'win-fallback.log'),
      platform: 'win32',
      spawnFn: (cmd, args, opts) => {
        const child = spawner3.spawnFn(cmd, args, opts)
        capturedRootPid = child.pid!
        return child
      },
      windowsContainerController: fallbackController,
      exitConfirmPollMs: 50,
      exitConfirmTimeoutMs: 200,
    })
    spawner3.records[0]!.child.emitExit(0)
    await handle3.wait()
    expect(await handle3.confirmTreeExited()).toEqual({ confirmed: true })
    expect(terminatedPids).toContain(capturedRootPid + 100)

    // Case 4: Fallback descendant refuses to die -> confirmed: false (must NEVER release on root PID alone).
    const spawner4 = createFakeSpawner()
    let stubbornRootPid = 0
    const stubbornFallbackController = createDefaultWindowsProcessTreeController({
      createJobObjectHandle: async () => null,
      isPidAlive: () => false,
      listProcesses: async () => [{ pid: stubbornRootPid + 200, ppid: stubbornRootPid, command: 'worker.exe' }],
      terminatePid: async () => false,
    })
    const handle4 = await launchManagedCommand({
      runId: 'pl-win-stubborn',
      command: 'echo stubborn',
      cwd: env.worktreeDir,
      env: { SystemRoot: 'C:\\Windows' },
      logPath: join(env.stateDir, 'win-stubborn.log'),
      platform: 'win32',
      spawnFn: (cmd, args, opts) => {
        const child = spawner4.spawnFn(cmd, args, opts)
        stubbornRootPid = child.pid!
        return child
      },
      windowsContainerController: stubbornFallbackController,
      exitConfirmPollMs: 50,
      exitConfirmTimeoutMs: 150,
    })
    spawner4.records[0]!.child.emitExit(0)
    await handle4.wait()
    const confirmPromise4 = handle4.confirmTreeExited()
    await vi.advanceTimersByTimeAsync(300)
    const unconfirmedFallback = await confirmPromise4
    expect(unconfirmedFallback.confirmed).toBe(false)
    expect(unconfirmedFallback.reason).toBe('process_exit_unconfirmed')
  })

  it('pins project default branch D (not trigger.branch) for checkout: true under branch_change when trigger.branch !== defaultBranch', async () => {
    const plan = await resolvePipelineCheckoutPlan({
      runId: 'pl-default-d',
      checkoutConfig: true,
      trigger: { kind: 'branch_change', branch: 'release/v2', on_rewrite: 'run' },
      triggerToSha: SHA_B,
      defaultBranch: 'main',
      resolveLocalBranch: async (branch) => {
        if (branch === 'main') return { head: SHA_A }
        if (branch === 'release/v2') return { head: SHA_B }
        return undefined
      },
    })
    expect(plan).toEqual({
      plan: {
        kind: 'generated',
        branch: 'wrenyard/pipeline/pl-default-d',
        baseRef: 'main',
        baseSha: SHA_A,
      },
      branchOwnership: 'pipeline_ephemeral',
      checkoutBranch: 'wrenyard/pipeline/pl-default-d',
      checkoutRef: 'main',
      checkoutSha: SHA_A,
    })

    // When trigger.branch === defaultBranch, checkout: true pins triggerToSha.
    const sameBranchPlan = await resolvePipelineCheckoutPlan({
      runId: 'pl-default-same',
      checkoutConfig: true,
      trigger: { kind: 'branch_change', branch: 'main', on_rewrite: 'run' },
      triggerToSha: SHA_B,
      defaultBranch: 'main',
      resolveLocalBranch: async () => ({ head: SHA_C }),
    })
    expect(sameBranchPlan.plan).toEqual({
      kind: 'generated',
      branch: 'wrenyard/pipeline/pl-default-same',
      baseRef: 'main',
      baseSha: SHA_B,
    })
  })

  it('fixes CheckoutPlan at enqueue time before project FIFO wait and verifies repository identity before execution', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)

    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: first-job',
        '      name: First Job',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: { ref: main }',
        '      command: echo first',
        '      notify: none',
        '    - id: queued-job',
        '      name: Queued Job',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: { ref: main }',
        '      command: echo queued',
        '      notify: none',
        '    - id: id-drift-job',
        '      name: Identity Drift Job',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: { ref: main }',
        '      command: echo drift',
        '      notify: none',
      ].join('\n'),
    )

    let currentMainHead = SHA_A
    let currentRepoIdentity = join(env.mainCheckout, '.git')
    const harness = createFakeLeaseCoordinator(env.worktreeDir)
    let firstChild!: FakeManagedChild
    let resolveFirstSpawned!: () => void
    const firstSpawned = new Promise<void>(resolve => { resolveFirstSpawned = resolve })
    const { spawnFn } = createFakeSpawner((rec) => {
      if (!firstChild) {
        firstChild = rec.child
        resolveFirstSpawned()
      } else {
        void rec.child.latchOpened.then(() => rec.child.emitExit(0))
      }
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      leaseCoordinator: harness.coordinator,
      spawnFn,
      isProcessGroupAlive: () => false,
      resolveLocalBranch: async () => ({ head: currentMainHead }),
      resolveRepoIdentity: async () => currentRepoIdentity,
      prepareWorktree: async (_mgr, input) => ({
        worktreeId: input.worktreeId,
        path: env.worktreeDir,
        branch: input.plan.branch,
        head: input.plan.kind === 'generated' ? input.plan.baseSha : input.plan.expectedHead,
        commonDir: currentRepoIdentity,
        pooled: true,
        created: false,
        recoveredSlots: [],
        prewarmed: [],
      }),
      verifyWorktreeHead: async (_wt, _main, plan) => ({
        branch: plan.branch,
        head: plan.kind === 'generated' ? plan.baseSha : plan.expectedHead,
      }),
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const first = await service.trigger({ project: 'demo', pipelineId: 'first-job' })
    await firstSpawned
    await firstChild.latchOpened

    // Enqueue queued-job while main is still at SHA_A.
    const second = await service.trigger({ project: 'demo', pipelineId: 'queued-job' })
    expect(second.run.phase).toBe('project_queue')
    expect(second.run.checkoutSha).toBe(SHA_A)

    // Advance main to SHA_B WHILE queued-job is still waiting in project_queue!
    currentMainHead = SHA_B

    firstChild.emitExit(0)
    await service.waitForActiveRuns()

    expect(service.getRun(first.run.runId)?.status).toBe('succeeded')
    const settledSecond = service.getRun(second.run.runId)!
    expect(settledSecond.status).toBe('succeeded')
    expect(settledSecond.checkoutSha).toBe(SHA_A)
    expect(harness.acquiredPlans[1]).toEqual({
      kind: 'generated',
      branch: `wrenyard/pipeline/${second.run.runId}`,
      baseRef: 'main',
      baseSha: SHA_A,
    })

    // Repository identity drift between enqueue and dequeue rejects with worktree_mismatch.
    firstChild = undefined as unknown as FakeManagedChild
    const first2Spawned = new Promise<void>(resolve => { resolveFirstSpawned = resolve })
    const third = await service.trigger({ project: 'demo', pipelineId: 'first-job' })
    await first2Spawned
    await firstChild.latchOpened

    const drift = await service.trigger({ project: 'demo', pipelineId: 'id-drift-job' })
    // Change repo commonDir identity while id-drift-job sits in project_queue.
    currentRepoIdentity = join(env.root, 'replaced-repo', '.git')
    firstChild.emitExit(0)
    await service.waitForActiveRuns()

    expect(service.getRun(third.run.runId)?.status).toBe('succeeded')
    const settledDrift = service.getRun(drift.run.runId)!
    expect(settledDrift.status).toBe('failed')
    expect(settledDrift.error).toContain('worktree_mismatch')
  })

  it('scopes cross-branch review and escalate_on_failure strictly to the fixed checkout snapshot and never reads main repo HEAD', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)

    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: cross-watch',
        '      name: Cross Branch Watch',
        '      env: builder-a',
        '      trigger: { kind: branch_change, branch: dev, on_rewrite: run }',
        '      checkout: true',
        '      review: [security]',
        '      command: exit 1',
        '      notify: none',
        '      escalate_on_failure: true',
        '    - id: early-fail',
        '      name: Early Fail Checkout',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: { ref: missing-branch }',
        '      command: echo never',
        '      notify: none',
        '      escalate_on_failure: true',
      ].join('\n'),
    )

    const eventBus = new WrenyardEventBus()
    const harness = createFakeLeaseCoordinator(env.worktreeDir)
    const reviewContexts: PipelineReviewContext[] = []
    const escalations: PipelineFailureEscalation[] = []
    const headReadCalls: Array<readonly string[]> = []

    let devHead = SHA_A
    const gitRunner = vi.fn(async (_cwd: string, args: readonly string[]) => {
      if (args[0] === 'symbolic-ref' || (args[0] === 'rev-parse' && args[1] === 'HEAD')) {
        headReadCalls.push(args)
      }
      if (args[0] === 'rev-parse' && args[1] === 'refs/heads/dev') {
        return { code: 0, stdout: `${devHead}\n`, stderr: '' }
      }
      if (args[0] === 'merge-base') {
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: '' }
    })

    const { spawnFn } = createFakeSpawner((rec) => {
      void rec.child.latchOpened.then(() => rec.child.emitExit(1))
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      leaseCoordinator: harness.coordinator,
      spawnFn,
      gitRunner,
      watchFn: vi.fn(() => ({ close: vi.fn(), on: vi.fn() })) as never,
      isProcessGroupAlive: () => false,
      resolveLocalBranch: async (_cwd, branch) => (branch === 'main' ? { head: SHA_C } : undefined),
      prepareWorktree: async (_mgr, input) => ({
        worktreeId: input.worktreeId,
        path: env.worktreeDir,
        branch: input.plan.branch,
        head: SHA_C,
        commonDir: join(env.mainCheckout, '.git'),
        pooled: true,
        created: false,
        recoveredSlots: [],
        prewarmed: [],
      }),
      verifyWorktreeHead: async (_wt, _main, plan) => ({ branch: plan.branch, head: SHA_C }),
      reviewRunner: async (ctx) => {
        reviewContexts.push(ctx)
        return {
          verdict: {
            status: 'passed',
            checks: ['security'],
            summary: 'ok',
            findings: [],
            reviewedAt: '2026-12-31T12:00:01.000Z',
          },
        }
      },
      onFailureEscalation: (payload) => { escalations.push(payload) },
      eventBus,
    })
    activeServices.push(service)
    await service.start()

    // Trigger dev branch change (SHA_A -> SHA_B) while checkout: true checks out default branch main (SHA_C).
    devHead = SHA_B
    await eventBus.publish({
      id: 'evt-dev',
      kind: 'git.branch.updated',
      source: 'router',
      severity: 'info',
      refs: { project: 'demo' },
      data: { workspace: env.workspaceRoot, project: 'demo', branch: 'dev' },
      occurredAt: '2026-12-31T12:00:01.000Z',
    })
    await service.flush()
    await service.waitForActiveRuns()

    const crossRun = service.runs({ project: 'demo', pipelineId: 'cross-watch' }).runs[0]!
    expect(crossRun.status).toBe('failed')
    expect(crossRun.checkoutRef).toBe('main')
    expect(crossRun.checkoutSha).toBe(SHA_C)

    // Review received actual checked-out snapshot (checkoutBranch + SHA_C), NEVER dev's fromSha/toSha!
    expect(reviewContexts).toHaveLength(1)
    expect(reviewContexts[0]!.branch).toBe(`wrenyard/pipeline/${crossRun.runId}`)
    expect(reviewContexts[0]!.toSha).toBe(SHA_C)
    expect(reviewContexts[0]!.fromSha).toBeUndefined()

    // Escalation used fixed checkout snapshot (checkoutBranch + SHA_C), NOT dev's SHAs.
    expect(escalations).toHaveLength(1)
    expect(escalations[0]!.branch).toBe(`wrenyard/pipeline/${crossRun.runId}`)
    expect(escalations[0]!.toSha).toBe(SHA_C)
    expect(escalations[0]!.fromSha).toBeUndefined()

    // Early checkout failure (missing-branch) must NOT fall back to reading main repo's HEAD.
    headReadCalls.length = 0
    await service.trigger({ project: 'demo', pipelineId: 'early-fail' })
    await service.waitForActiveRuns()
    expect(escalations).toHaveLength(2)
    expect(escalations[1]!.branch).toBeUndefined()
    expect(escalations[1]!.toSha).toBeUndefined()
    expect(headReadCalls).toEqual([])
  })

  it('blocks project.worktree.* mutations during shutdown, cancels queued detached runs on beginDrain, and closes the onProcessRegistered post-persist latch race', async () => {
    // 1. Unified shutdown admission blocks project.worktree.{create,remove,merge,rebase}.
    for (const method of ['project.worktree.create', 'project.worktree.remove', 'project.worktree.merge', 'project.worktree.rebase']) {
      expect(DAEMON_BLOCKED_DURING_SHUTDOWN.has(method)).toBe(true)
      expect(() => enforceDaemonAdmission(method, {}, {
        isShuttingDown: () => true,
        blockedDuringShutdown: DAEMON_BLOCKED_DURING_SHUTDOWN,
        blockedDuringSwitch: new Set(),
      })).toThrow(/Daemon is restarting/)
    }

    // 2. beginDrain cancels queued detached: true run and pumpProjectQueue never starts it during drain.
    const env = await createTempEnv()
    tempRoots.push(env.root)
    await writeWyproj(
      env.workspaceRoot,
      'demo',
      env.mainCheckout,
      [
        '    - id: active-co',
        '      name: Active Checkout',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      checkout: true',
        '      command: echo active',
        '      notify: none',
        '    - id: queued-detached',
        '      name: Queued Detached',
        '      env: builder-a',
        '      trigger: { kind: manual }',
        '      command: echo detached',
        '      detached: true',
        '      notify: none',
      ].join('\n'),
    )

    const harness1 = createFakeLeaseCoordinator(env.worktreeDir)
    let activeChild!: FakeManagedChild
    let resolveActiveSpawned!: () => void
    const activeSpawned = new Promise<void>(resolve => { resolveActiveSpawned = resolve })
    const spawner1 = createFakeSpawner((rec) => {
      activeChild = rec.child
      resolveActiveSpawned()
    })
    const svc1 = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: join(env.stateDir, 'svc1'),
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      leaseCoordinator: harness1.coordinator,
      spawnFn: spawner1.spawnFn,
      isProcessGroupAlive: () => false,
      resolveLocalBranch: async () => ({ head: SHA_A }),
      prepareWorktree: async (_mgr, input) => ({
        worktreeId: input.worktreeId,
        path: env.worktreeDir,
        branch: input.plan.branch,
        head: SHA_A,
        commonDir: join(env.mainCheckout, '.git'),
        pooled: true,
        created: false,
        recoveredSlots: [],
        prewarmed: [],
      }),
      verifyWorktreeHead: async (_wt, _main, plan) => ({ branch: plan.branch, head: SHA_A }),
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(svc1)
    await svc1.start()

    const r1 = await svc1.trigger({ project: 'demo', pipelineId: 'active-co' })
    await activeSpawned
    await activeChild.latchOpened
    const r2 = await svc1.trigger({ project: 'demo', pipelineId: 'queued-detached' })
    expect(r2.run.status).toBe('queued')

    svc1.beginDrain('SIGTERM', false)
    await vi.waitFor(() => {
      expect(svc1.getRun(r2.run.runId)?.status).toBe('cancelled')
    })
    activeChild.emitExit(0)
    await svc1.waitForActiveRuns()
    expect(svc1.getRun(r1.run.runId)?.status).toBe('succeeded')
    expect(spawner1.records).toHaveLength(1) // Queued detached run never spawned!

    // 3. onProcessRegistered rechecks abort/drain AFTER async transitionLease & persist and BEFORE releasing latch.
    const harness2 = createFakeLeaseCoordinator(env.worktreeDir)
    let releasePersistGate!: () => void
    let resolveInPersist!: () => void
    const inPersist = new Promise<void>(resolve => { resolveInPersist = resolve })
    const persistGate = new Promise<void>(resolve => { releasePersistGate = resolve })
    const origTransition = harness2.coordinator.transitionLease.bind(harness2.coordinator)
    harness2.coordinator.transitionLease = async (project, worktreeId, expected, patch) => {
      const res = await origTransition(project, worktreeId, expected, patch)
      if (patch.phase === 'running' && patch.pid !== undefined) {
        resolveInPersist()
        await persistGate
      }
      return res
    }

    const spawner2 = createFakeSpawner()
    const svc2 = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: join(env.stateDir, 'svc2'),
      currentEnvName: () => 'builder-a',
      hostname: () => 'builder-a',
      leaseCoordinator: harness2.coordinator,
      spawnFn: spawner2.spawnFn,
      isProcessGroupAlive: () => false,
      signalProcessGroup: () => true,
      resolveLocalBranch: async () => ({ head: SHA_A }),
      prepareWorktree: async (_mgr, input) => ({
        worktreeId: input.worktreeId,
        path: env.worktreeDir,
        branch: input.plan.branch,
        head: SHA_A,
        commonDir: join(env.mainCheckout, '.git'),
        pooled: true,
        created: false,
        recoveredSlots: [],
        prewarmed: [],
      }),
      verifyWorktreeHead: async (_wt, _main, plan) => ({ branch: plan.branch, head: SHA_A }),
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(svc2)
    await svc2.start()

    const r3 = await svc2.trigger({ project: 'demo', pipelineId: 'active-co' })
    await inPersist
    // Trigger beginDrain WHILE onProcessRegistered is awaiting lease/state persistence!
    svc2.beginDrain('SIGTERM', false)
    releasePersistGate()
    await svc2.waitForActiveRuns()

    // Startup latch MUST NOT have opened, and the run must settle as cancelled with lease released.
    expect(spawner2.records).toHaveLength(1)
    expect(spawner2.records[0]!.child.stdinChunks.join('')).not.toContain('start')
    expect(svc2.getRun(r3.run.runId)?.status).toBe('cancelled')
    expect(harness2.releases).toHaveLength(1)
  })

  it('does not hang wait() when main command emits exit but an orphan descendant keeps stdout/stderr pipes open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const env = await createTempEnv()
    tempRoots.push(env.root)

    let groupAlive = true
    const signalsSent: NodeJS.Signals[] = []
    const { spawnFn, records } = createFakeSpawner()

    const handle = await launchManagedCommand({
      runId: 'pl-stdio-orphan',
      command: 'echo main && sleep 999 &',
      cwd: env.worktreeDir,
      env: { PATH: '/usr/bin' },
      logPath: join(env.stateDir, 'stdio-orphan.log'),
      platform: 'linux',
      spawnFn,
      stdioDrainGraceMs: 200,
      stopGraceMs: 200,
      exitConfirmPollMs: 50,
      exitConfirmTimeoutMs: 200,
      isProcessGroupAlive: () => groupAlive,
      signalProcessGroup: (_pgid, sig) => {
        signalsSent.push(sig)
        if (sig === 'SIGTERM') groupAlive = false
        return true
      },
    })

    // Main process writes output and emits 'exit', but does NOT close stdout/stderr or emit 'close'!
    const child = records[0]!.child
    child.stdout.write('main done\n')
    child.emit('exit', 0, null)

    const waitPromise = handle.wait()
    await vi.advanceTimersByTimeAsync(250)
    const result = await waitPromise
    expect(result.exitCode).toBe(0)
    expect(result.signal).toBeNull()
    expect(child.stdout.destroyed).toBe(true)
    expect(child.stderr.destroyed).toBe(true)

    // confirmTreeExited() runs cleanly and terminates the lingering descendant.
    const confirmation = await handle.confirmTreeExited()
    expect(confirmation).toEqual({ confirmed: true })
    expect(signalsSent).toEqual(['SIGTERM'])
  })
})
