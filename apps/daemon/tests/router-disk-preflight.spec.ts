import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import type { WrenyardServiceConfig } from '../lib/config/types.mts'
import { discoverProjects, invalidateProjectCache } from '../lib/core/project/loader.mts'
import * as worktrees from '../lib/core/project/worktree-driver.mts'
import { TicketRouter } from '../lib/core/router/engine.mts'
import {
  DEFAULT_ESTIMATED_WORKTREE_SIZE_BYTES,
  DEFAULT_MIN_FREE_DISK_BYTES,
  MIB,
  WorktreeDiskPreflight,
  measureDirectoryBytesAsync,
  type StatFsLike,
  type StatLike,
} from '../lib/core/router/worktree-disk-preflight.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { runGit } from '../lib/core/vcs/git.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { parseMethodResult } from '../lib/protocol/validate.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
// @ts-expect-error -- tools/daemon-runtime-blocking.mjs is an untyped JS architecture check module
import { daemonBlockingErrors, findDaemonBlockingCalls } from '../../../tools/daemon-runtime-blocking.mjs'
import { fixedBudget } from './resource-fixtures.ts'
import { registerProject } from './worktree-git-fixture.ts'

vi.mock('../lib/core/vcs/git.mts', () => ({ runGit: vi.fn() }))

const GIB = 1024 * MIB
const BLOCK_SIZE = 4096
const baseSha = 'a'.repeat(40)
const role = { model: 'fixture/model', reasoningEffort: 'low' as const }
const tickOptions = { ...role, workerTimeoutMs: 120_000 }

function statfsBytes(availableBytes: number): StatFsLike {
  return { bavail: Math.floor(availableBytes / BLOCK_SIZE), bsize: BLOCK_SIZE }
}

const currentRebase: worktrees.WorktreeRebaseOutcome = {
  status: 'current',
  branch: 'main',
  base: baseSha,
  head: baseSha,
  target: baseSha,
  behind: 0,
  ahead: 0,
  preserved: 0,
  conflicts: [],
}

function writeWorktreeMeta(id: string, project: string, worktreePath: string) {
  const metaDir = join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR)
  mkdirSync(metaDir, { recursive: true })
  const metaPath = join(metaDir, `${id}.json`)
  if (!existsSync(metaPath)) {
    writeFileSync(metaPath, JSON.stringify({ id, project, path: worktreePath }))
  }
}

let root: string
let workspace: string
let stateRoot: string
let checkout: string

function setupGitMock(extra?: (cwd: string, args: readonly string[]) => { code: number; stdout: string; stderr: string } | undefined) {
  vi.mocked(runGit).mockImplementation(async (cwd, args) => {
    const custom = extra?.(cwd, args)
    if (custom) return custom
    if (args[0] === 'for-each-ref') return { code: 0, stdout: `refs/heads/main\0${baseSha}\0${checkout}\0`, stderr: '' }
    if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) return { code: 0, stdout: `${cwd}\n`, stderr: '' }
    if (args[0] === 'rev-parse' && args.includes('--absolute-git-dir')) return { code: 0, stdout: `${join(cwd, '.git')}\n`, stderr: '' }
    if (args[0] === 'rev-parse') return { code: 0, stdout: `${baseSha}\n`, stderr: '' }
    if (args[0] === 'branch' && args[1] === '--show-current') return { code: 0, stdout: 'main\n', stderr: '' }
    if (args[0] === 'status') return { code: 0, stdout: '', stderr: '' }
    if (args[0] === 'worktree' && args[1] === 'list') return { code: 0, stdout: '', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  })
}

function createFakePiRuntime(launches: AgentRunSpec[]) {
  const runtime = new AgentExecutor({ readConfig: () => ({ models: { default: role, worker: role } }) })
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, hooks) => {
    await hooks?.beforeSpawn?.()
    launches.push(spec)
    mkdirSync(dirname(spec.meta.resultFilePath!), { recursive: true })
    writeFileSync(spec.meta.resultFilePath!, JSON.stringify({ run_id: spec.meta.runId, exit_code: 0, model: role.model }))
    return { runId: spec.meta.runId, pid: 4321, model: role.model, result: Promise.resolve({ status: 'completed', finalText: '', exitCode: 0, model: role.model, outputStarted: true, timedOut: false, cancelled: false }), cancel: vi.fn(), subscribe: vi.fn() }
  })
  return runtime
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-disk-preflight-')))
  workspace = join(root, 'workspace')
  stateRoot = join(root, 'state')
  checkout = join(root, 'checkout')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(stateRoot, { recursive: true })
  mkdirSync(checkout, { recursive: true })
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  invalidateProjectCache()
  setupGitMock()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  invalidateProjectCache()
  rmSync(root, { recursive: true, force: true })
})

describe('Configuration parsing and size estimation priority', () => {
  it('parses optional positive integer worktree.estimatedSizeMb from .wyproj and ignores invalid values', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    registerProject(workspace, 'valid-size', checkout, { worktree: { estimatedSizeMb: 2048 } })
    registerProject(workspace, 'zero-size', checkout, { worktree: { estimatedSizeMb: 0 } })
    registerProject(workspace, 'negative-size', checkout, { worktree: { estimatedSizeMb: -10 } })
    registerProject(workspace, 'float-size', checkout, { worktree: { estimatedSizeMb: 12.5 } })
    registerProject(workspace, 'string-size', checkout, { worktree: { estimatedSizeMb: '512' } })

    const projects = discoverProjects(workspace)
    expect(projects.get('valid-size')?.config.worktree?.estimatedSizeMb).toBe(2048)
    expect(projects.get('zero-size')?.config.worktree?.estimatedSizeMb).toBeUndefined()
    expect(projects.get('negative-size')?.config.worktree?.estimatedSizeMb).toBeUndefined()
    expect(projects.get('float-size')?.config.worktree?.estimatedSizeMb).toBeUndefined()
    expect(projects.get('string-size')?.config.worktree?.estimatedSizeMb).toBeUndefined()
    expect(error).toHaveBeenCalledTimes(4)
  })

  it('parses optional router.minFreeDiskMb from config.json and drops invalid values', () => {
    const normalize = (router: unknown) => normalizeWrenyardServiceConfig({ router }, { configDir: root, env: {} }).router
    expect(normalize({ minFreeDiskMb: 8192 })).toEqual({ minFreeDiskMb: 8192 })
    expect(normalize({ minFreeDiskMb: 0 })).toEqual({ minFreeDiskMb: 0 })
    for (const invalid of [-1, 1.5, '5120', null, Number.NaN]) {
      expect(normalize({ minFreeDiskMb: invalid })?.minFreeDiskMb).toBeUndefined()
    }
  })

  it('applies estimation priority: explicit estimatedSizeMb > async sample cache > 1024 MiB default', async () => {
    let nowMs = 1_000_000
    const sampleDir = join(root, 'sample-worktree')
    mkdirSync(join(sampleDir, 'nested'), { recursive: true })
    writeFileSync(join(sampleDir, 'a.bin'), Buffer.alloc(4096))
    writeFileSync(join(sampleDir, 'nested', 'b.bin'), Buffer.alloc(8192))
    // Hard link should only be counted once; symlink should be skipped.
    linkSync(join(sampleDir, 'a.bin'), join(sampleDir, 'a-hardlink.bin'))
    symlinkSync(join(sampleDir, 'nested', 'b.bin'), join(sampleDir, 'b-symlink.bin'))

    expect(await measureDirectoryBytesAsync(sampleDir)).toBe(12288)

    const sampler = vi.fn(measureDirectoryBytesAsync)
    const preflight = new WorktreeDiskPreflight({
      sampleDirectoryBytes: sampler,
      now: () => nowMs,
      sampleIntervalMs: 60_000,
    })

    // 3) Default fallback before any sample or config
    expect(preflight.estimatedBytes('app')).toBe(DEFAULT_ESTIMATED_WORKTREE_SIZE_BYTES)
    expect(preflight.minFreeBytes()).toBe(DEFAULT_MIN_FREE_DISK_BYTES)

    // 2) Async sampling populates cache without blocking, throttled by sampleIntervalMs
    preflight.scheduleSample('app', sampleDir)
    preflight.scheduleSample('app', sampleDir) // deduplicated while in flight
    await preflight.waitForSamples()
    expect(sampler).toHaveBeenCalledTimes(1)
    expect(preflight.estimatedBytes('app')).toBe(12288)

    // Low-frequency throttle ignores repeat sample inside interval
    nowMs += 30_000
    preflight.scheduleSample('app', sampleDir)
    await preflight.waitForSamples()
    expect(sampler).toHaveBeenCalledTimes(1)

    // 1) Explicit project config always overrides cached sample
    expect(preflight.estimatedBytes('app', 256)).toBe(256 * MIB)
  })

  it('falls back to nearest existing parent on statfs failure, logs warn and allows when parent also fails, and falls back to path root when stat fails', async () => {
    const warn = vi.fn()
    const missingRoot = join(root, 'does-not-exist', 'nested', 'worktrees')

    // Case 1: statfs fails on missing target, falls back to nearest existing parent (`root`)
    const statfsFallback = vi.fn(async (p: string): Promise<StatFsLike> => {
      if (p === resolve(missingRoot)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      if (p === root) return statfsBytes(20 * GIB)
      throw new Error(`unexpected path ${p}`)
    })
    const pf1 = new WorktreeDiskPreflight({
      statfs: statfsFallback,
      stat: async (p: string): Promise<StatLike> => {
        if (p === root) return { dev: 777 }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
      log: warn,
    })
    const res1 = await pf1.checkAndReserve({ project: 'app', worktreeRoot: missingRoot })
    expect(res1.allowed).toBe(true)
    expect(res1.partitionKey).toBe('dev:777')
    expect(warn).not.toHaveBeenCalled()
    if (res1.allowed) res1.release()

    // Case 2: statfs fails on both target and parent -> warn log and fail-open allow
    const pf2 = new WorktreeDiskPreflight({
      statfs: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }) },
      stat: async () => ({ dev: 777 }),
      log: warn,
    })
    const res2 = await pf2.checkAndReserve({ project: 'app', worktreeRoot: root })
    expect(res2.allowed).toBe(true)
    if (res2.allowed) expect(res2.fallbackAllowed).toBe(true)
    expect(warn).toHaveBeenCalledWith('warn', expect.stringContaining('statfs failed'), expect.anything())

    // Case 3: stat fails for all ancestors -> partition key falls back to path root
    const pf3 = new WorktreeDiskPreflight({
      statfs: async () => statfsBytes(20 * GIB),
      stat: async () => { throw new Error('EACCES') },
      log: warn,
    })
    const res3 = await pf3.checkAndReserve({ project: 'app', worktreeRoot: root })
    expect(res3.allowed).toBe(true)
    expect(res3.partitionKey).toMatch(/^root:/u)
    if (res3.allowed) res3.release()
  })
})

describe('ST-1: low disk space keeps todo in waiting state without creating worktree', () => {
  it('keeps ticket todo, avoids worktree creation and Git file mutation, and exposes waitingReason + byte counts via IPC views', async () => {
    registerProject(workspace, 'app', checkout, { git: { default_branch: 'main' } })
    const key = TicketBoard.run(workspace, false, board =>
      board.create({ title: 'Low disk preflight test', project: 'app', status: 'todo' }).key,
    )
    const ticketFilePath = join(workspace, 'tickets', `${key}.json`)
    const beforeFileContent = readFileSync(ticketFilePath, 'utf8')

    const availableBytes = Math.floor(5.5 * GIB)
    const expectedRequiredBytes = DEFAULT_ESTIMATED_WORKTREE_SIZE_BYTES + DEFAULT_MIN_FREE_DISK_BYTES
    const prepareSpy = vi.spyOn(worktrees, 'prepareWorktree')
    const launches: AgentRunSpec[] = []
    const runtime = createFakePiRuntime(launches)
    const budget = await fixedBudget(4)
    const readConfig = (): WrenyardServiceConfig => normalizeWrenyardServiceConfig({
      workspace: { root: workspace },
      models: { default: role, worker: role },
    }, { configDir: root, env: {} })
    const service = new TicketRouterService(
      workspace,
      readConfig,
      budget,
      runtime,
      undefined,
      undefined,
      undefined,
      vi.fn(),
      {
        statfs: async () => statfsBytes(availableBytes),
        stat: async () => ({ dev: 1001 }),
      },
    )
    const rpc = new RpcRouter()
    registerTicketHandlers(rpc, service, runtime, readConfig)

    try {
      const tick = parseMethodResult('router.tick', await rpc.invoke('router.tick', {}))
      expect(tick.picked_up).toEqual([])
      expect(prepareSpy).not.toHaveBeenCalled()
      expect(launches).toEqual([])
      expect(existsSync(join(stateRoot, 'worktrees'))).toBe(false)

      // Git ticket file on disk must not be modified by memory-only disk waiting state.
      expect(readFileSync(ticketFilePath, 'utf8')).toBe(beforeFileContent)

      // TicketSummary (ticket.list)
      const list = parseMethodResult('ticket.list', await rpc.invoke('ticket.list', {}))
      expect(list).toHaveLength(1)
      expect(list[0]).toMatchObject({
        key,
        status: 'todo',
        waitingReason: 'disk_space',
        waitingDetail: { availableBytes, requiredBytes: expectedRequiredBytes },
      })

      // TicketView (ticket.get)
      const view = parseMethodResult('ticket.get', await rpc.invoke('ticket.get', { key }))
      expect(view).toMatchObject({
        key,
        status: 'todo',
        waitingReason: 'disk_space',
        waitingDetail: { availableBytes, requiredBytes: expectedRequiredBytes },
      })

      // TicketQueueRow (ticket.summaries)
      const summaries = parseMethodResult('ticket.summaries', await rpc.invoke('ticket.summaries', {}))
      expect(summaries.rows).toHaveLength(1)
      expect(summaries.rows?.[0]).toMatchObject({
        key,
        status: 'todo',
        waitingReason: 'disk_space',
        waitingDetail: { availableBytes, requiredBytes: expectedRequiredBytes },
      })
    } finally {
      await service.stop()
      await runtime.shutdown()
      budget.close()
    }
  })
})

describe('ST-2: same-partition concurrent reservation prevents oversell without blocking other partitions or smaller tickets', () => {
  it('tracks inFlightReservedBytes per partition, admits only fitting tickets, and releases on completion or failure', async () => {
    const volA = join(root, 'vol-a')
    const volB = join(root, 'vol-b')
    mkdirSync(volA, { recursive: true })
    mkdirSync(volB, { recursive: true })

    registerProject(workspace, 'big-a', checkout, { worktree: { estimatedSizeMb: 2048 } })
    registerProject(workspace, 'small-a', checkout, { worktree: { estimatedSizeMb: 512 } })
    registerProject(workspace, 'big-b', checkout, { worktree: { estimatedSizeMb: 2048 } })

    const keys = TicketBoard.run(workspace, false, board => ({
      a1: board.create({ title: 'VolA big 1', project: 'big-a', priority: 'highest', status: 'todo' }).key,
      a2: board.create({ title: 'VolA big 2', project: 'big-a', priority: 'high', status: 'todo' }).key,
      aSmall: board.create({ title: 'VolA small', project: 'small-a', priority: 'medium', status: 'todo' }).key,
      b1: board.create({ title: 'VolB big 1', project: 'big-b', priority: 'low', status: 'todo' }).key,
    }))

    // Pause worktree preparation so all 4 candidates are evaluated while creations are in flight.
    const gates = new Map<string, { resolve: () => void; reject: (err: Error) => void }>()
    const started: string[] = []
    vi.spyOn(worktrees, 'autoRebaseWorktree').mockResolvedValue(currentRebase)
    vi.spyOn(worktrees, 'prepareWorktree').mockImplementation(async (manager, project, id, branch) => {
      started.push(`${project}:${id}`)
      const worktreePath = manager.worktreePath(id, project)
      mkdirSync(worktreePath, { recursive: true })
      writeWorktreeMeta(id, project, worktreePath)
      await new Promise<void>((res, rej) => { gates.set(project, { resolve: res, reject: rej }) })
      return { path: worktreePath, branch, base_sha: baseSha, created: true }
    })

    const launches: AgentRunSpec[] = []
    const runtime = createFakePiRuntime(launches)
    const budget = await fixedBudget(6)
    const routerConfig = () => ({
      worktreeRoot: volA,
      worktreeRoots: { 'big-b': volB },
      minFreeDiskMb: 5120, // 5 GiB
    })
    const router = new TicketRouter(
      workspace,
      budget,
      runtime,
      undefined,
      undefined,
      vi.fn(),
      routerConfig,
      () => hostname(),
      {
        diskPreflight: {
          statfs: async (p: string) => {
            if (p.startsWith(volB)) return statfsBytes(10 * GIB)
            return statfsBytes(8 * GIB) // 8 GiB total -> 3 GiB headroom above 5 GiB floor
          },
          stat: async (p: string) => ({ dev: p.startsWith(volB) ? 202 : 101 }),
        },
      },
    )

    try {
      await router.tick({ ...tickOptions, backgroundDispatch: true })
      await vi.waitFor(() => expect(started).toHaveLength(3))

      // a1 (2 GiB on volA): admitted (8 - 0 - 2 = 6 >= 5)
      // a2 (2 GiB on volA): blocked by inFlightReservedBytes = 2 GiB (8 - 2 - 2 = 4 < 5)
      // aSmall (0.5 GiB on volA): admitted (8 - 2 - 0.5 = 5.5 >= 5)
      // b1 (2 GiB on volB): admitted (10 - 0 - 2 = 8 >= 5)
      const boardStates = TicketBoard.run(workspace, true, board => ({
        a1: board.view(keys.a1).status,
        a2: board.view(keys.a2).status,
        aSmall: board.view(keys.aSmall).status,
        b1: board.view(keys.b1).status,
      }))
      expect(boardStates).toEqual({
        a1: 'in_progress',
        a2: 'todo',
        aSmall: 'in_progress',
        b1: 'in_progress',
      })

      expect(router.diskSpaceWait(keys.a2)).toEqual({
        waitingReason: 'disk_space',
        availableBytes: 8 * GIB,
        requiredBytes: 9 * GIB, // 2 GiB est + 5 GiB floor + 2 GiB in-flight
      })
      expect(router.diskSpaceWait(keys.a1)).toBeUndefined()
      expect(router.diskSpaceWait(keys.aSmall)).toBeUndefined()
      expect(router.diskSpaceWait(keys.b1)).toBeUndefined()

      // Verify in-flight reservations held per partition while creations are running.
      expect(router.diskPreflight.inFlightReservedBytes('dev:101')).toBe(2048 * MIB + 512 * MIB)
      expect(router.diskPreflight.inFlightReservedBytes('dev:202')).toBe(2048 * MIB)

      // Complete big-a and small-a, and fail big-b -> all reservations must be released.
      gates.get('big-a')?.resolve()
      gates.get('small-a')?.resolve()
      gates.get('big-b')?.reject(new Error('simulated worktree create failure'))
      await router.waitForBackground()

      expect(router.diskPreflight.inFlightReservedBytes('dev:101')).toBe(0)
      expect(router.diskPreflight.inFlightReservedBytes('dev:202')).toBe(0)
      expect(router.diskPreflight.inFlightReservedBytes()).toBe(0)
    } finally {
      await runtime.shutdown()
      budget.close()
    }
  })
})

describe('ST-3: reuse exemption (rework & pool slot) and automatic recovery after space rebounds', () => {
  it('exempts rework tickets and available pool slots from disk preflight, and auto-recovers waiting todo tickets once space rises', async () => {
    registerProject(workspace, 'solo', checkout, { git: { default_branch: 'main' } })
    registerProject(workspace, 'pooled', checkout, { git: { default_branch: 'main' }, worktree: { pool: 2 } })

    const reworkId = 'aaaa1111'
    const reworkPath = join(stateRoot, 'worktrees', reworkId)
    mkdirSync(reworkPath, { recursive: true })
    writeFileSync(join(reworkPath, '.git'), 'gitdir: /tmp/fake\n')
    writeWorktreeMeta(reworkId, 'solo', reworkPath)

    const poolId = 'bbbb2222'
    const poolPath = join(stateRoot, 'worktrees', poolId)
    const metaDir = join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR)
    mkdirSync(poolPath, { recursive: true })
    mkdirSync(metaDir, { recursive: true })
    writeFileSync(join(metaDir, `${poolId}.json`), JSON.stringify({
      id: poolId,
      project: 'pooled',
      path: poolPath,
      pooled: true,
      root: join(stateRoot, 'worktrees'),
      created_at: new Date().toISOString(),
      released_at: new Date().toISOString(),
      occupied_by: null,
    }))
    setupGitMock((_cwd, args) => {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { code: 0, stdout: `worktree ${poolPath}\0branch refs/heads/wrenyard/pool-idle\0\0`, stderr: '' }
      }
      return undefined
    })

    const keys = TicketBoard.run(workspace, false, board => {
      // 1. Rework ticket retaining existing worktree
      const rework = board.create({ title: 'Rework ticket', project: 'solo', priority: 'highest', status: 'todo' })
      board.claim(rework.key, { todo_id: reworkId, worktree_id: reworkId, branch: `wrenyard/${reworkId}` })
      board.queueRework(rework.key, 'Apply review feedback')

      // 2. Fresh todo ticket on pooled project that will select the idle pool slot
      const pooledTicket = board.create({ title: 'Pooled ticket', project: 'pooled', priority: 'high', status: 'todo' })

      // 3. Brand-new todo ticket requiring a brand-new worktree
      const freshTicket = board.create({ title: 'Fresh ticket', project: 'solo', priority: 'medium', status: 'todo' })
      return { rework: rework.key, pooled: pooledTicket.key, fresh: freshTicket.key }
    })

    let availableBytes = 5200 * MIB // Below 5 GiB (5120 MiB) + 1 GiB (1024 MiB) default
    const statfsSpy = vi.fn(async () => statfsBytes(availableBytes))

    vi.spyOn(worktrees, 'autoRebaseWorktree').mockResolvedValue(currentRebase)
    vi.spyOn(worktrees, 'preflightWorktree').mockResolvedValue(undefined)
    vi.spyOn(worktrees, 'prepareWorktree').mockImplementation(async (manager, project, id, branch, reuse) => {
      const path = manager.worktreePath(id, project)
      mkdirSync(path, { recursive: true })
      writeWorktreeMeta(id, project, path)
      return { path, branch, base_sha: baseSha, created: !reuse && id !== poolId }
    })

    const launches: AgentRunSpec[] = []
    const runtime = createFakePiRuntime(launches)
    const budget = await fixedBudget(6)
    const readConfig = (): WrenyardServiceConfig => normalizeWrenyardServiceConfig({
      workspace: { root: workspace },
      models: { default: role, worker: role },
    }, { configDir: root, env: {} })
    const service = new TicketRouterService(
      workspace,
      readConfig,
      budget,
      runtime,
      undefined,
      undefined,
      undefined,
      vi.fn(),
      {
        statfs: statfsSpy,
        stat: async () => ({ dev: 303 }),
      },
    )
    const rpc = new RpcRouter()
    registerTicketHandlers(rpc, service, runtime, readConfig)

    try {
      // First tick under low disk space:
      // - rework ticket is exempt -> dispatched into in_progress
      // - pooled ticket reuses idle pool slot -> exempt -> dispatched into in_progress
      // - fresh ticket requires new worktree -> waits in todo with waitingReason='disk_space'
      const firstTick = parseMethodResult('router.tick', await rpc.invoke('router.tick', {}))
      expect(firstTick.picked_up).toEqual([keys.rework, keys.pooled])
      // statfs should only have been queried once (for the fresh ticket), never for exempted rework/pool tickets.
      expect(statfsSpy).toHaveBeenCalledTimes(1)

      const waitingView = parseMethodResult('ticket.get', await rpc.invoke('ticket.get', { key: keys.fresh }))
      expect(waitingView).toMatchObject({
        key: keys.fresh,
        status: 'todo',
        waitingReason: 'disk_space',
        waitingDetail: { availableBytes, requiredBytes: 6 * GIB },
      })

      // Space rebounds above 6 GiB threshold -> next tick clears waitingReason and dispatches into in_progress.
      availableBytes = 7 * GIB
      const secondTick = parseMethodResult('router.tick', await rpc.invoke('router.tick', {}))
      expect(secondTick.picked_up).toEqual([keys.fresh])

      const recoveredView = parseMethodResult('ticket.get', await rpc.invoke('ticket.get', { key: keys.fresh }))
      expect(recoveredView.status).toBe('in_progress')
      expect(recoveredView.waitingReason).toBeUndefined()
      expect(recoveredView.waitingDetail).toBeUndefined()

      const summaries = parseMethodResult('ticket.summaries', await rpc.invoke('ticket.summaries', { keys: [keys.fresh] }))
      expect(summaries.rows?.[0]?.status).toBe('in_progress')
      expect(summaries.rows?.[0]?.waitingReason).toBeUndefined()
      expect(summaries.rows?.[0]?.waitingDetail).toBeUndefined()
    } finally {
      await service.stop()
      await runtime.shutdown()
      budget.close()
    }
  })
})

describe('ST-4: daemon runtime zero-blocking contract', () => {
  it('contains no sync fs or child_process blocking calls and passes daemon-runtime-blocking static check', () => {
    const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
    const preflightRel = 'apps/daemon/lib/core/router/worktree-disk-preflight.mts'
    const preflightSrc = readFileSync(join(repoRoot, preflightRel), 'utf8')

    // Explicitly verify no statfsSync, sync fs imports, or child_process/df usage.
    expect(preflightSrc).not.toMatch(/\bstatfsSync\b/u)
    expect(preflightSrc).not.toMatch(/from\s+['"](?:node:)?child_process['"]/u)
    expect(preflightSrc).not.toMatch(/from\s+['"](?:node:)?fs['"]/u)
    expect(preflightSrc).toMatch(/from\s+['"]node:fs\/promises['"]/u)

    // Verify through the official daemon-runtime-blocking AST analyzer.
    const entry = 'apps/daemon/lib/daemon/services/preflight-check-entry.mts'
    const files = new Map<string, ts.SourceFile>([
      [entry, ts.createSourceFile(entry, `import '../../core/router/worktree-disk-preflight.mts'`, ts.ScriptTarget.Latest, true)],
      [preflightRel, ts.createSourceFile(preflightRel, preflightSrc, ts.ScriptTarget.Latest, true)],
    ])
    const calls = findDaemonBlockingCalls(files, (from: string, spec: string) =>
      spec.startsWith('.') ? posix.normalize(posix.join(posix.dirname(from), spec)) : spec,
    )
    expect(daemonBlockingErrors(calls, {})).toEqual([])
  })
})
