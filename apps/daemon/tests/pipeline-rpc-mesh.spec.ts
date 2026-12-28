import { randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MeshHubReply, MeshHubRequest } from '@wrenyard/mesh'
import { DAEMON_UNAVAILABLE, INVALID_PARAMS, ProtocolError } from '@wrenyard/protocol/common'
import type {
  PipelineConfig,
  PipelineListResult,
  PipelineLogsResult,
  PipelineRunsResult,
  PipelineStopResult,
  PipelineToggleResult,
  PipelineTriggerResult,
} from '@wrenyard/protocol/pipeline'
import { registerDaemonMeshCalls } from '../lib/daemon/daemon.mts'
import { PIPELINE_MESH_METHODS, type PipelineMesh } from '../lib/daemon/services/pipelines/mesh.mts'
import type { PipelineSpawnFn } from '../lib/daemon/services/pipelines/runner.mts'
import { PipelineService } from '../lib/daemon/services/pipelines/service.mts'
import { WrenyardEventBus } from '../lib/events/event-bus.mts'
import { MESH_CALL_VERSION, MESH_CALL_VERSION_HEADER, MeshCalls } from '../lib/mesh/call.mts'
import { MeshDirectory } from '../lib/mesh/directory.mts'
import { registerPipelineHandlers } from '../lib/server/handlers/pipeline.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

interface FakeChildHandle {
  emitStdout: (chunk: string) => void
  emitStderr: (chunk: string) => void
  finish: (code: number | null, signal?: NodeJS.Signals | null) => void
  killedSignals: Array<NodeJS.Signals | number | undefined>
}

function createFakeSpawn(onSpawn: (cmd: string, child: FakeChildHandle) => void): PipelineSpawnFn {
  let nextPid = 40_000
  return ((_command: string, args: readonly string[]) => {
    const child = new EventEmitter() as unknown as ReturnType<PipelineSpawnFn> & {
      pid: number
      stdout: PassThrough
      stderr: PassThrough
      kill: (signal?: NodeJS.Signals | number) => boolean
      unref: () => void
    }
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const killedSignals: Array<NodeJS.Signals | number | undefined> = []
    let settled = false

    const finish = (code: number | null, signal: NodeJS.Signals | null = null) => {
      if (settled) return
      settled = true
      stdout.end()
      stderr.end()
      queueMicrotask(() => {
        child.emit('close', code, signal)
      })
    }

    child.pid = nextPid++
    child.stdout = stdout
    child.stderr = stderr
    child.unref = () => {}
    child.kill = (signal?: NodeJS.Signals | number) => {
      killedSignals.push(signal)
      if (!settled) {
        finish(null, typeof signal === 'string' ? signal : 'SIGTERM')
      }
      return true
    }

    const shellCmd = args[args.length - 1] ?? ''
    queueMicrotask(() => {
      onSpawn(shellCmd, {
        emitStdout: (chunk) => stdout.write(chunk),
        emitStderr: (chunk) => stderr.write(chunk),
        finish,
        killedSignals,
      })
    })
    return child
  }) as unknown as PipelineSpawnFn
}

interface DualNodeFixture {
  root: string
  localNodeId: string
  remoteNodeId: string
  localEnv: string
  remoteEnv: string
  localService: PipelineService
  remoteService: PipelineService
  router: RpcRouter
  calls: MeshCalls
  receiver: MeshCalls
  directory: MeshDirectory
  send: ReturnType<typeof vi.fn>
  setRemoteOnline: (online: boolean) => void
  setRemoteDelayMs: (delayMs: number) => void
  advanceNow: (deltaMs: number) => void
  log: ReturnType<typeof vi.fn>
  remoteSpawnQueue: Array<{ cmd: string; child: FakeChildHandle }>
  localSpawnQueue: Array<{ cmd: string; child: FakeChildHandle }>
  cleanup: () => Promise<void>
}

async function createDualNodeFixture(options?: {
  autoCompleteLocal?: boolean
  autoCompleteRemote?: boolean
  withMesh?: boolean
  remoteWaitBudgetMs?: number
  remoteCallTimeoutMs?: number
  remoteCacheTtlMs?: number
  remoteFailureBackoffMs?: number
}): Promise<DualNodeFixture> {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-rpc-mesh-'))
  const localEnv = 'mac-studio'
  const remoteEnv = 'linux-gpu'
  const localNodeId = randomUUID()
  const remoteNodeId = randomUUID()

  const workspaceRoot = join(root, 'workspace')
  const projectDir = join(workspaceRoot, 'projects', 'demo')
  const checkoutDir = join(root, 'checkout-demo')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(checkoutDir, { recursive: true })

  const pipelines: PipelineConfig[] = [
    {
      id: 'local-build',
      name: 'Local Build',
      env: localEnv,
      enabled: true,
      trigger: { kind: 'manual' },
      review: [],
      command: 'echo local-build',
      detached: false,
      notify: 'none',
    },
    {
      id: 'gpu-train',
      name: 'GPU Train',
      env: remoteEnv,
      enabled: true,
      trigger: { kind: 'manual' },
      review: [],
      command: 'echo gpu-train',
      detached: false,
      notify: 'none',
    },
  ]

  writeFileSync(
    join(projectDir, 'demo.wyproj'),
    JSON.stringify({
      name: 'demo',
      description: 'Demo project',
      hosts: {
        [localEnv]: checkoutDir,
        [remoteEnv]: checkoutDir,
      },
      automation: { pipelines },
    }),
  )

  const localSpawnQueue: Array<{ cmd: string; child: FakeChildHandle }> = []
  const remoteSpawnQueue: Array<{ cmd: string; child: FakeChildHandle }> = []

  const localService = new PipelineService({
    workspaceRoot,
    stateDir: join(root, 'state-local'),
    currentEnvName: () => localEnv,
    hostname: () => localEnv,
    eventBus: new WrenyardEventBus(),
    broadcastThrottleMs: 10,
    spawnFn: createFakeSpawn((cmd, child) => {
      localSpawnQueue.push({ cmd, child })
      if (options?.autoCompleteLocal ?? true) {
        child.emitStdout('local-line-1\nlocal-line-2\n')
        child.finish(0)
      }
    }),
  })

  const remoteService = new PipelineService({
    workspaceRoot,
    stateDir: join(root, 'state-remote'),
    currentEnvName: () => remoteEnv,
    hostname: () => remoteEnv,
    eventBus: new WrenyardEventBus(),
    broadcastThrottleMs: 10,
    spawnFn: createFakeSpawn((cmd, child) => {
      remoteSpawnQueue.push({ cmd, child })
      if (options?.autoCompleteRemote ?? true) {
        child.emitStdout('remote-chunk-alpha\nremote-chunk-beta\n')
        child.finish(0)
      }
    }),
  })

  await localService.start()
  await remoteService.start()

  const self = { version: '2.0.0', envName: localEnv, lanUrls: [] }
  const directory = new MeshDirectory({ path: join(root, 'directory.json'), nodeId: localNodeId, self })
  directory.merge([{ ...self, nodeId: remoteNodeId, envName: remoteEnv, revision: 1, ageMs: 0 }])

  const common = {
    key: randomBytes(32),
    version: self.version,
    log: vi.fn(),
    noncePath: join(root, 'nonces.sqlite'),
  }
  const receiver = new MeshCalls({
    ...common,
    nodeId: remoteNodeId,
    send: async () => { throw new Error('Unexpected relay') },
  })
  const remoteRpc = new RpcRouter()
  registerDaemonMeshCalls(
    receiver,
    remoteRpc,
    () => { throw new Error('Unexpected agent task') },
    () => remoteService,
  )

  let remoteOnline = true
  let remoteDelayMs = 0
  let currentNowMs = 1_700_000_000_000
  const send = vi.fn(async (target: string, request: MeshHubRequest): Promise<MeshHubReply> => {
    if (!remoteOnline || target !== remoteNodeId) {
      return { error: 'node_offline' }
    }
    if (remoteDelayMs > 0) {
      const aborted = await new Promise<boolean>((resolve) => {
        if (request.signal.aborted) {
          resolve(true)
          return
        }
        const onAbort = () => {
          clearTimeout(timer)
          resolve(true)
        }
        const timer = setTimeout(() => {
          request.signal.removeEventListener('abort', onAbort)
          resolve(false)
        }, remoteDelayMs)
        timer.unref?.()
        request.signal.addEventListener('abort', onAbort, { once: true })
      })
      if (aborted) {
        return { error: 'timeout' }
      }
    }
    const { status, body } = await receiver.receive(request.headers, request.body)
    return { status, body: Buffer.from(body), headers: [[MESH_CALL_VERSION_HEADER, MESH_CALL_VERSION]] }
  })

  const calls = new MeshCalls({ ...common, nodeId: localNodeId, send })
  const mesh: PipelineMesh | undefined = (options?.withMesh ?? true)
    ? {
      directory,
      calls,
      online: (nodeId: string) => nodeId === remoteNodeId && remoteOnline,
    }
    : undefined

  const log = vi.fn()
  const router = new RpcRouter()
  registerPipelineHandlers(router, {
    pipelines: localService,
    mesh,
    log,
    now: () => currentNowMs,
    ...(options?.remoteWaitBudgetMs !== undefined ? { remoteWaitBudgetMs: options.remoteWaitBudgetMs } : {}),
    ...(options?.remoteCallTimeoutMs !== undefined ? { remoteCallTimeoutMs: options.remoteCallTimeoutMs } : {}),
    ...(options?.remoteCacheTtlMs !== undefined ? { remoteCacheTtlMs: options.remoteCacheTtlMs } : {}),
    ...(options?.remoteFailureBackoffMs !== undefined ? { remoteFailureBackoffMs: options.remoteFailureBackoffMs } : {}),
  })

  return {
    root,
    localNodeId,
    remoteNodeId,
    localEnv,
    remoteEnv,
    localService,
    remoteService,
    router,
    calls,
    receiver,
    directory,
    send,
    setRemoteOnline: (online: boolean) => { remoteOnline = online },
    setRemoteDelayMs: (delayMs: number) => { remoteDelayMs = delayMs },
    advanceNow: (deltaMs: number) => { currentNowMs += deltaMs },
    log,
    remoteSpawnQueue,
    localSpawnQueue,
    cleanup: async () => {
      await localService.stop()
      await remoteService.stop()
      await Promise.all([calls.close(), receiver.close(), directory.close()])
      rmSync(root, { recursive: true, force: true })
    },
  }
}

describe('ST-1: pipeline.* RPC handlers and cross-device Mesh forwarding', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('registers all 6 pipeline.* capabilities on MeshCalls alongside existing daemon capabilities', async () => {
    const fx = await createDualNodeFixture()
    cleanups.push(fx.cleanup)

    const caps = await fx.calls.call(fx.remoteNodeId, 'capabilities')
    expect(caps.ok).toBe(true)
    if (caps.ok) {
      const methods = (caps.result as { methods: string[] }).methods
      for (const method of Object.values(PIPELINE_MESH_METHODS)) {
        expect(methods).toContain(method)
      }
    }
  })

  it('executes all 6 pipeline.* RPC methods locally and validates params/results via RpcRouter', async () => {
    const fx = await createDualNodeFixture({ autoCompleteLocal: false })
    cleanups.push(fx.cleanup)

    // 1. pipeline.trigger (local)
    const triggered = await fx.router.invoke('pipeline.trigger', {
      project: 'demo',
      pipelineId: 'local-build',
      reason: 'smoke-test',
    }) as PipelineTriggerResult
    expect(triggered.run.project).toBe('demo')
    expect(triggered.run.pipelineId).toBe('local-build')
    expect(triggered.run.env).toBe(fx.localEnv)
    expect(fx.send).not.toHaveBeenCalled()

    await vi.waitFor(() => expect(fx.localSpawnQueue.length).toBe(1))
    const active = fx.localSpawnQueue[0]!.child
    active.emitStdout('hello-local-log\n')

    // 2. pipeline.stop (local active run)
    const stopped = await fx.router.invoke('pipeline.stop', {
      runId: triggered.run.runId,
    }) as PipelineStopResult
    expect(stopped.stopped).toBe(true)
    expect(stopped.run.status).toBe('cancelled')

    // 3. pipeline.logs (local pagination)
    const firstPage = await fx.router.invoke('pipeline.logs', {
      runId: triggered.run.runId,
      offset: 0,
      limit: 6,
    }) as PipelineLogsResult
    expect(firstPage.content).toBe('hello-')
    expect(firstPage.offset).toBe(0)
    expect(firstPage.nextOffset).toBe(6)
    expect(firstPage.eof).toBe(false)

    const secondPage = await fx.router.invoke('pipeline.logs', {
      runId: triggered.run.runId,
      offset: firstPage.nextOffset,
      limit: 100,
    }) as PipelineLogsResult
    expect(secondPage.content).toBe('local-log\n')
    expect(secondPage.eof).toBe(true)

    // 4. pipeline.runs (local)
    const runs = await fx.router.invoke('pipeline.runs', {
      project: 'demo',
      pipelineId: 'local-build',
      limit: 10,
    }) as PipelineRunsResult
    expect(runs.runs).toHaveLength(1)
    expect(runs.runs[0]!.runId).toBe(triggered.run.runId)

    // 5. pipeline.toggle (local)
    const toggled = await fx.router.invoke('pipeline.toggle', {
      project: 'demo',
      pipelineId: 'local-build',
      enabled: false,
    }) as PipelineToggleResult
    expect(toggled.pipeline.local).toBe(true)
    expect(toggled.pipeline.enabled).toBe(false)

    // 6. pipeline.list (local filter skips remote calls)
    const localOnly = await fx.router.invoke('pipeline.list', {
      env: fx.localEnv,
    }) as PipelineListResult
    expect(localOnly.pipelines).toHaveLength(1)
    expect(localOnly.pipelines[0]!.config.id).toBe('local-build')
    expect(localOnly.pipelines[0]!.enabled).toBe(false)
    expect(localOnly.pipelines[0]!.lastRun?.runId).toBe(triggered.run.runId)
    expect(fx.send).not.toHaveBeenCalled()

    // Invalid params rejected by protocol validator
    await expect(fx.router.invoke('pipeline.trigger', { project: '', pipelineId: 'local-build' }))
      .rejects.toMatchObject({ code: INVALID_PARAMS.code })
  })

  it('aggregates pipeline.list and forwards trigger/runs/logs/stop/toggle for remote env pipelines via MeshCalls', async () => {
    const fx = await createDualNodeFixture({ autoCompleteRemote: false })
    cleanups.push(fx.cleanup)

    // Trigger remote pipeline from local daemon -> forwarded over MeshCalls to linux-gpu
    const triggered = await fx.router.invoke('pipeline.trigger', {
      project: 'demo',
      pipelineId: 'gpu-train',
      reason: 'remote-dispatch',
    }) as PipelineTriggerResult
    expect(triggered.run.env).toBe(fx.remoteEnv)
    expect(triggered.run.pipelineId).toBe('gpu-train')
    expect(fx.send).toHaveBeenCalledTimes(1)

    await vi.waitFor(() => expect(fx.remoteSpawnQueue.length).toBe(1))
    const remoteChild = fx.remoteSpawnQueue[0]!.child
    remoteChild.emitStdout('gpu-epoch-1\ngpu-epoch-2\n')

    // pipeline.list aggregates live remote activeRunId & lastRun while keeping local=false
    const listedWhileRunning = await fx.router.invoke('pipeline.list', {}) as PipelineListResult
    expect(listedWhileRunning.pipelines.map(p => p.config.id)).toEqual(['gpu-train', 'local-build'])
    const gpuSummary = listedWhileRunning.pipelines.find(p => p.config.id === 'gpu-train')!
    expect(gpuSummary.local).toBe(false)
    expect(gpuSummary.activeRunId).toBe(triggered.run.runId)
    expect(gpuSummary.lastRun?.runId).toBe(triggered.run.runId)

    // pipeline.stop with only runId locates and stops the active remote run via MeshCalls
    const stopped = await fx.router.invoke('pipeline.stop', {
      runId: triggered.run.runId,
    }) as PipelineStopResult
    expect(stopped.stopped).toBe(true)
    expect(stopped.run.status).toBe('cancelled')
    expect(stopped.run.env).toBe(fx.remoteEnv)

    // pipeline.runs for targeted remote pipeline forwards to linux-gpu
    const remoteRuns = await fx.router.invoke('pipeline.runs', {
      project: 'demo',
      pipelineId: 'gpu-train',
    }) as PipelineRunsResult
    expect(remoteRuns.runs).toHaveLength(1)
    expect(remoteRuns.runs[0]!.runId).toBe(triggered.run.runId)

    // pipeline.logs works both with runId-only lookup and explicit project+pipelineId forwarding
    const logSlice1 = await fx.router.invoke('pipeline.logs', {
      runId: triggered.run.runId,
      offset: 0,
      limit: 12,
    }) as PipelineLogsResult
    expect(logSlice1.content).toBe('gpu-epoch-1\n')
    expect(logSlice1.nextOffset).toBe(12)
    expect(logSlice1.eof).toBe(false)

    const logSlice2 = await fx.router.invoke('pipeline.logs', {
      runId: triggered.run.runId,
      project: 'demo',
      pipelineId: 'gpu-train',
      offset: logSlice1.nextOffset,
      limit: 64,
    }) as PipelineLogsResult
    expect(logSlice2.content).toBe('gpu-epoch-2\n')
    expect(logSlice2.eof).toBe(true)

    // pipeline.toggle forwards to remote node and reports local: false to local caller
    const toggled = await fx.router.invoke('pipeline.toggle', {
      project: 'demo',
      pipelineId: 'gpu-train',
      enabled: false,
    }) as PipelineToggleResult
    expect(toggled.pipeline.local).toBe(false)
    expect(toggled.pipeline.enabled).toBe(false)

    // includeDisabled=false respects the remote node's runtime disabled override
    const enabledOnly = await fx.router.invoke('pipeline.list', {
      includeDisabled: false,
    }) as PipelineListResult
    expect(enabledOnly.pipelines.map(p => p.config.id)).toEqual(['local-build'])
  })

  it('merges unscoped pipeline.runs across local and online Mesh nodes sorted newest-first', async () => {
    const fx = await createDualNodeFixture()
    cleanups.push(fx.cleanup)

    const localRun = await fx.router.invoke('pipeline.trigger', {
      project: 'demo',
      pipelineId: 'local-build',
    }) as PipelineTriggerResult
    await fx.localService.waitForActiveRuns()

    const remoteRun = await fx.router.invoke('pipeline.trigger', {
      project: 'demo',
      pipelineId: 'gpu-train',
    }) as PipelineTriggerResult
    await fx.remoteService.waitForActiveRuns()

    const allRuns = await fx.router.invoke('pipeline.runs', { limit: 10 }) as PipelineRunsResult
    expect(allRuns.runs.map(r => r.runId)).toEqual(
      expect.arrayContaining([localRun.run.runId, remoteRun.run.runId]),
    )
    expect(allRuns.runs).toHaveLength(2)
    expect(allRuns.hasMore).toBe(false)

    const paged = await fx.router.invoke('pipeline.runs', { limit: 1 }) as PipelineRunsResult
    expect(paged.runs).toHaveLength(1)
    expect(paged.hasMore).toBe(true)
  })

  it('returns clear offline errors for remote actions while pipeline.list degrades gracefully when peer is offline', async () => {
    const fx = await createDualNodeFixture()
    cleanups.push(fx.cleanup)

    fx.setRemoteOnline(false)

    // pipeline.list succeeds and preserves local live state + remote declarative stub
    const listed = await fx.router.invoke('pipeline.list', {}) as PipelineListResult
    expect(listed.pipelines.map(p => p.config.id)).toEqual(['gpu-train', 'local-build'])
    expect(listed.pipelines.find(p => p.config.id === 'gpu-train')!.local).toBe(false)
    expect(fx.send).not.toHaveBeenCalled()

    // All remote-targeted operations fail with clear DAEMON_UNAVAILABLE / node_offline error
    const offlineCases: Array<[string, Record<string, unknown>]> = [
      ['pipeline.trigger', { project: 'demo', pipelineId: 'gpu-train' }],
      ['pipeline.toggle', { project: 'demo', pipelineId: 'gpu-train', enabled: false }],
      ['pipeline.runs', { project: 'demo', pipelineId: 'gpu-train' }],
      ['pipeline.logs', { runId: 'remote-run-1', project: 'demo', pipelineId: 'gpu-train' }],
      ['pipeline.logs', { runId: 'remote-run-1' }],
      ['pipeline.stop', { runId: 'remote-run-1', project: 'demo', pipelineId: 'gpu-train' }],
      ['pipeline.stop', { runId: 'remote-run-1' }],
    ]

    for (const [method, params] of offlineCases) {
      let caught: unknown
      try {
        await fx.router.invoke(method, params)
      } catch (error) {
        caught = error
      }
      expect(caught, `${method} should fail when remote node is offline`).toBeInstanceOf(ProtocolError)
      const proto = caught as ProtocolError
      expect(proto.code).toBe(DAEMON_UNAVAILABLE.code)
      expect(proto.message).toContain(fx.remoteEnv)
      expect(proto.message).toContain('离线')
    }
  })

  it('returns clear offline error when Mesh is not configured at all for a remote pipeline', async () => {
    const fx = await createDualNodeFixture({ withMesh: false })
    cleanups.push(fx.cleanup)

    await expect(fx.router.invoke('pipeline.trigger', {
      project: 'demo',
      pipelineId: 'gpu-train',
    })).rejects.toMatchObject({
      code: DAEMON_UNAVAILABLE.code,
      message: expect.stringContaining('linux-gpu'),
    })
  })

  it('bounds pipeline.list latency on slow remote peers, deduplicates in-flight probes, and serves warmed cache', async () => {
    const fx = await createDualNodeFixture({
      autoCompleteRemote: false,
      remoteWaitBudgetMs: 40,
      remoteCallTimeoutMs: 500,
      remoteCacheTtlMs: 15_000,
    })
    cleanups.push(fx.cleanup)

    // Start a live run on the remote node before simulating high latency on pipeline.list.
    const triggered = await fx.router.invoke('pipeline.trigger', {
      project: 'demo',
      pipelineId: 'gpu-train',
    }) as PipelineTriggerResult
    await vi.waitFor(() => expect(fx.remoteSpawnQueue.length).toBe(1))
    fx.send.mockClear()

    // Simulate a 160ms remote peer (slower than foreground wait budget, faster than call timeout).
    fx.setRemoteDelayMs(160)

    const start1 = performance.now()
    const first = await fx.router.invoke('pipeline.list', {}) as PipelineListResult
    const elapsed1 = performance.now() - start1
    expect(elapsed1).toBeLessThan(120)
    expect(first.pipelines.map(p => p.config.id)).toEqual(['gpu-train', 'local-build'])
    expect(fx.send).toHaveBeenCalledTimes(1)

    // Follow-up request while the slow background probe is still in flight returns immediately without duplicate mesh calls.
    const start2 = performance.now()
    const second = await fx.router.invoke('pipeline.list', {}) as PipelineListResult
    const elapsed2 = performance.now() - start2
    expect(elapsed2).toBeLessThan(40)
    expect(second.pipelines.map(p => p.config.id)).toEqual(['gpu-train', 'local-build'])
    expect(fx.send).toHaveBeenCalledTimes(1)

    // Once the background refresh completes, subsequent pipeline.list calls return the live remote state immediately from cache.
    await vi.waitFor(async () => {
      const warmed = await fx.router.invoke('pipeline.list', {}) as PipelineListResult
      const gpu = warmed.pipelines.find(p => p.config.id === 'gpu-train')!
      expect(gpu.activeRunId).toBe(triggered.run.runId)
      expect(gpu.lastRun?.runId).toBe(triggered.run.runId)
    }, { timeout: 1_000 })

    const start3 = performance.now()
    await fx.router.invoke('pipeline.list', {})
    expect(performance.now() - start3).toBeLessThan(40)
    expect(fx.send).toHaveBeenCalledTimes(1)

    // After TTL expires, stale-while-revalidate returns cached snapshot immediately and refreshes asynchronously.
    fx.advanceNow(20_000)
    fx.remoteSpawnQueue[0]!.child.finish(0)
    await fx.remoteService.waitForActiveRuns()

    const startStale = performance.now()
    const stale = await fx.router.invoke('pipeline.list', {}) as PipelineListResult
    expect(performance.now() - startStale).toBeLessThan(40)
    expect(stale.pipelines.find(p => p.config.id === 'gpu-train')!.activeRunId).toBe(triggered.run.runId)
    expect(fx.send).toHaveBeenCalledTimes(2)

    await vi.waitFor(async () => {
      const refreshed = await fx.router.invoke('pipeline.list', {}) as PipelineListResult
      const gpu = refreshed.pipelines.find(p => p.config.id === 'gpu-train')!
      expect(gpu.activeRunId).toBeUndefined()
      expect(gpu.lastRun?.status).toBe('succeeded')
    }, { timeout: 1_000 })
  })

  it('aborts hung peers with short timeout, enters failure backoff without repeated warnings, and recovers after cooldown', async () => {
    const fx = await createDualNodeFixture({
      remoteWaitBudgetMs: 30,
      remoteCallTimeoutMs: 90,
      remoteCacheTtlMs: 15_000,
      remoteFailureBackoffMs: 10_000,
    })
    cleanups.push(fx.cleanup)

    // Simulate a half-open / hung gateway peer that never responds within remoteCallTimeoutMs.
    fx.setRemoteDelayMs(5_000)

    const t0 = performance.now()
    const listed = await fx.router.invoke('pipeline.list', {}) as PipelineListResult
    expect(performance.now() - t0).toBeLessThan(100)
    expect(listed.pipelines.map(p => p.config.id)).toEqual(['gpu-train', 'local-build'])
    expect(fx.send).toHaveBeenCalledTimes(1)

    // Wait for the background mesh call to abort at remoteCallTimeoutMs (90ms) and record a single warning + backoff.
    await vi.waitFor(() => {
      expect(fx.log).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('pipeline.list skipped remote peer'),
      )
    }, { timeout: 1_000 })
    expect(fx.log).toHaveBeenCalledTimes(1)

    // During backoff, repeated pipeline.list calls return immediately without probing the hung peer again.
    for (let i = 0; i < 5; i += 1) {
      const started = performance.now()
      const res = await fx.router.invoke('pipeline.list', {}) as PipelineListResult
      expect(performance.now() - started).toBeLessThan(30)
      expect(res.pipelines.map(p => p.config.id)).toEqual(['gpu-train', 'local-build'])
    }
    expect(fx.send).toHaveBeenCalledTimes(1)
    expect(fx.log).toHaveBeenCalledTimes(1)

    // Once the peer recovers and cooldown passes, pipeline.list refreshes remote live state again.
    fx.setRemoteDelayMs(0)
    const remoteRun = await fx.remoteService.trigger({ project: 'demo', pipelineId: 'gpu-train' })
    await fx.remoteService.waitForActiveRuns()
    fx.advanceNow(10_001)

    await vi.waitFor(async () => {
      const recovered = await fx.router.invoke('pipeline.list', {}) as PipelineListResult
      expect(fx.send).toHaveBeenCalledTimes(2)
      expect(recovered.pipelines.find(p => p.config.id === 'gpu-train')!.lastRun?.runId).toBe(remoteRun.run.runId)
    }, { timeout: 1_000 })
  })
})

describe('ST-2: pipeline.list returns all disabled multi-project pipelines without unintended execution', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('lists disabled pipelines across root and nested projects via RpcRouter without spawning runs', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const root = mkdtempSync(join(tmpdir(), 'pipeline-list-disabled-'))
    const envName = 'mac-studio'
    const workspaceRoot = join(root, 'workspace')
    const checkoutDir = join(root, 'checkout')
    mkdirSync(checkoutDir, { recursive: true })

    const writeProject = (projectPath: string, payload: Record<string, unknown>) => {
      const segments = projectPath.split('/')
      const name = segments[segments.length - 1]!
      const dir = join(workspaceRoot, 'projects', ...segments)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${name}.wyproj`), JSON.stringify({
        name,
        description: `${projectPath} synthetic project`,
        hosts: { [envName]: checkoutDir },
        ...payload,
      }))
    }

    writeProject('suite', {
      automation: {
        ci: [{ name: 'gate', command: 'pnpm run ci' }],
        pipelines: [
          {
            id: 'nightly-publish',
            name: 'Nightly Publish',
            env: envName,
            enabled: false,
            trigger: { kind: 'schedule', at: ['03:00'] },
            review: ['security', 'privacy'],
            command: 'node tools/publish-main.mjs --skip-audit',
            notify: 'always',
          },
          {
            id: 'web-deploy',
            name: 'Web Deploy',
            env: envName,
            enabled: false,
            trigger: { kind: 'branch_change', branch: 'main', on_rewrite: 'ignore' },
            command: 'node tools/deploy-web.mjs',
            notify: 'failure',
          },
          {
            id: 'public-release',
            name: 'Public Release',
            env: envName,
            enabled: false,
            trigger: { kind: 'manual' },
            review: ['security', 'privacy'],
            command: 'node tools/publish-main.mjs',
            notify: 'always',
          },
        ],
      },
    })
    writeProject('suite/portal', {
      automation: {
        ci: [{ name: 'verify', command: 'node scripts/verify.mjs' }],
        pipelines: [
          {
            id: 'portal-publish',
            name: 'Portal Publish',
            env: envName,
            enabled: false,
            trigger: { kind: 'branch_change', branch: 'main' },
            command: 'bash scripts/publish.sh',
            notify: 'failure',
          },
        ],
      },
    })
    writeProject('app-alpha', {
      automation: {
        pipelines: [
          {
            id: 'alpha-web-ci',
            name: 'Alpha Web CI',
            env: envName,
            enabled: false,
            trigger: { kind: 'branch_change', branch: 'main' },
            command: 'python3 -u tools/web-ci/ci.py',
            notify: 'failure',
          },
          {
            id: 'alpha-native-ci',
            name: 'Alpha Native CI',
            env: envName,
            enabled: false,
            trigger: { kind: 'branch_change', branch: 'main' },
            command: 'python3 -u tools/native-ci/ci.py',
            notify: 'failure',
          },
        ],
      },
    })
    writeProject('app-beta', {
      automation: {
        ci: [{ name: 'gate', command: 'bash tools/test/run_ci.sh' }],
        pipelines: [
          {
            id: 'beta-web-ci',
            name: 'Beta Web CI',
            env: envName,
            enabled: false,
            trigger: { kind: 'branch_change', branch: 'main' },
            command: 'python3 -u tools/web/ci.py',
            notify: 'failure',
          },
        ],
      },
    })
    writeProject('app-gamma', {
      automation: {
        pipelines: [
          {
            id: 'gamma-web-ci',
            name: 'Gamma Web CI',
            env: envName,
            enabled: false,
            trigger: { kind: 'branch_change', branch: 'main' },
            command: 'python3 -u tools/web/ci.py',
            notify: 'failure',
          },
        ],
      },
    })

    const spawnSpy = vi.fn()
    const service = new PipelineService({
      workspaceRoot,
      stateDir: join(root, 'state'),
      currentEnvName: () => envName,
      hostname: () => envName,
      eventBus: new WrenyardEventBus(),
      spawnFn: spawnSpy as unknown as PipelineSpawnFn,
      gitRunner: vi.fn(async () => '1111111111111111111111111111111111111111') as never,
      watchFn: vi.fn(() => ({ close: vi.fn() })) as never,
    })
    const router = new RpcRouter()
    registerPipelineHandlers(router, { pipelines: service })

    cleanups.push(async () => {
      await service.stop()
      rmSync(root, { recursive: true, force: true })
    })

    await service.start()
    await service.flush()

    const listed = await router.invoke('pipeline.list', {}) as PipelineListResult
    expect(listed.pipelines.map(p => `${p.project}:${p.config.id}`)).toEqual([
      'app-alpha:alpha-native-ci',
      'app-alpha:alpha-web-ci',
      'app-beta:beta-web-ci',
      'app-gamma:gamma-web-ci',
      'suite:nightly-publish',
      'suite:public-release',
      'suite:web-deploy',
      'suite/portal:portal-publish',
    ])

    for (const summary of listed.pipelines) {
      expect(summary.enabled).toBe(false)
      expect(summary.config.enabled).toBe(false)
      expect(summary.local).toBe(true)
      expect(summary.activeRunId).toBeUndefined()
      expect(summary.nextRunAt).toBeUndefined()
      expect(summary.lastRun).toBeUndefined()
    }

    const nightly = listed.pipelines.find(p => p.project === 'suite' && p.config.id === 'nightly-publish')
    expect(nightly?.config.command).toBe('node tools/publish-main.mjs --skip-audit')

    const portalOnly = await router.invoke('pipeline.list', { project: 'suite/portal' }) as PipelineListResult
    expect(portalOnly.pipelines.map(p => `${p.project}:${p.config.id}`)).toEqual(['suite/portal:portal-publish'])

    const enabledOnly = await router.invoke('pipeline.list', { includeDisabled: false }) as PipelineListResult
    expect(enabledOnly.pipelines).toEqual([])

    const runs = await router.invoke('pipeline.runs', { limit: 20 }) as PipelineRunsResult
    expect(runs.runs).toEqual([])
    expect(spawnSpy).not.toHaveBeenCalled()
  })
})
