import { EventEmitter } from 'node:events'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Ajv2020 from 'ajv/dist/2020.js'
import {
  pipelineLogChunkEventSchema,
  pipelineLogsResultSchema,
  pipelineRunUpdatedEventSchema,
  type PipelineRunSummary,
} from '@wrenyard/protocol/pipeline'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import type { BarkNotificationInput } from '../lib/daemon/services/bark.mts'
import {
  atomicWriteJson,
  PIPELINE_LOG_TRUNCATION_MARKER,
  PIPELINE_MAX_LOG_BYTES,
  PIPELINE_RETENTION_MS,
  PipelineService,
  PipelineStateStore,
  type PipelineSpawnFn,
} from '../lib/daemon/services/pipelines/index.mts'
import { WrenyardEventBus } from '../lib/events/event-bus.mts'
import type { WrenyardEvent } from '../lib/events/event-types.mts'

const ajv = new Ajv2020({ allErrors: true, strict: false })
const validateLogsResult = ajv.compile(pipelineLogsResultSchema)
const validateRunUpdatedEvent = ajv.compile(pipelineRunUpdatedEventSchema)
const validateLogChunkEvent = ajv.compile(pipelineLogChunkEventSchema)

interface FakeChildRecord {
  command: string
  args: readonly string[]
  options: SpawnOptions
  child: FakeChildProcess
  unreffed: boolean
  killedSignals: Array<NodeJS.Signals | number | undefined>
}

class FakeChildProcess extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  pid: number
  unreffed = false
  readonly killedSignals: Array<NodeJS.Signals | number | undefined> = []

  constructor(pid: number) {
    super()
    this.pid = pid
  }

  unref(): this {
    this.unreffed = true
    return this
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal)
    const sig = typeof signal === 'string' ? signal : 'SIGTERM'
    queueMicrotask(() => this.emitExit(null, sig))
    return true
  }

  emitExit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.stdout.end()
    this.stderr.end()
    this.emit('close', code, signal)
  }
}

function createFakeSpawner(
  onSpawn?: (record: FakeChildRecord) => void,
): { spawnFn: PipelineSpawnFn; records: FakeChildRecord[] } {
  let nextPid = 42000
  const records: FakeChildRecord[] = []
  const spawnFn: PipelineSpawnFn = (command, args, options) => {
    const child = new FakeChildProcess(nextPid++)
    const record: FakeChildRecord = {
      command,
      args,
      options,
      child,
      get unreffed() {
        return child.unreffed
      },
      get killedSignals() {
        return child.killedSignals
      },
    }
    records.push(record)
    onSpawn?.(record)
    return child as unknown as ChildProcess
  }
  return { spawnFn, records }
}

async function writeProjectFile(
  workspaceRoot: string,
  projectName: string,
  checkoutPath: string,
  hostName: string,
  pipelinesYaml: string,
): Promise<void> {
  const dir = join(workspaceRoot, 'projects', projectName)
  await mkdir(dir, { recursive: true })
  const yaml = [
    `name: ${projectName}`,
    `description: Test project ${projectName}`,
    'hosts:',
    `  ${hostName}: ${checkoutPath}`,
    'automation:',
    '  pipelines:',
    pipelinesYaml,
  ].join('\n') + '\n'
  await writeFile(join(dir, `${projectName}.wyproj`), yaml, 'utf8')
}

async function createTempWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'wrenyard-pipeline-logs-'))
  const workspaceRoot = join(root, 'workspace')
  const stateDir = join(root, 'state', 'pipelines', 'ws1234567890')
  const checkoutPath = join(root, 'repo-demo')
  await mkdir(workspaceRoot, { recursive: true })
  await mkdir(checkoutPath, { recursive: true })
  await mkdir(join(checkoutPath, '.git', 'refs', 'heads'), { recursive: true })
  return { root, workspaceRoot, stateDir, checkoutPath }
}

const tempRoots: string[] = []
const activeServices: PipelineService[] = []

afterEach(async () => {
  vi.useRealTimers()
  while (activeServices.length > 0) {
    const svc = activeServices.pop()!
    await svc.stop().catch(() => {})
  }
  invalidateProjectCache()
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('PipelineService — ST-2: streaming logs, 20MB cap, 200ms throttle, 7-day cleanup, and detached recovery', () => {
  it('enforces log byte cap with truncation marker and supports async byte offset/limit pagination', async () => {
    expect(PIPELINE_MAX_LOG_BYTES).toBe(20 * 1024 * 1024)

    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: loud-job',
        '      name: Loud Job',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo loud',
        '      notify: none',
      ].join('\n'),
    )

    const maxLogBytes = 256
    let resolveSpawned!: (child: FakeChildProcess) => void
    const spawned = new Promise<FakeChildProcess>((resolve) => { resolveSpawned = resolve })
    const { spawnFn } = createFakeSpawner((rec) => {
      resolveSpawned(rec.child)
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      maxLogBytes,
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'loud-job' })
    const activeChild = await spawned

    // Emit 10 chunks of 100 bytes each (1000 bytes > 256 byte cap).
    for (let i = 0; i < 10; i++) {
      activeChild.stdout.write(`${String(i).repeat(99)}\n`)
    }
    activeChild.emitExit(0)
    await service.waitForActiveRuns()

    const logFileBytes = await readFile(join(env.stateDir, 'runs', `${run.runId}.log`))
    expect(logFileBytes.length).toBe(maxLogBytes + Buffer.byteLength(PIPELINE_LOG_TRUNCATION_MARKER, 'utf8'))
    expect(logFileBytes.toString('utf8')).toContain(PIPELINE_LOG_TRUNCATION_MARKER)
    expect(logFileBytes.toString('utf8')).not.toContain('55555555')

    // Byte offset / limit pagination reads full persisted log cleanly across pages.
    let offset = 0
    let reconstructed = ''
    let pages = 0
    while (true) {
      const page = await service.logs({ runId: run.runId, offset, limit: 100 })
      expect(validateLogsResult(page)).toBe(true)
      expect(page.offset).toBe(offset)
      expect(page.truncated).toBe(true)
      reconstructed += page.content
      offset = page.nextOffset
      pages++
      if (page.eof) break
      if (pages > 20) throw new Error('pagination did not terminate')
    }
    expect(pages).toBeGreaterThan(2)
    expect(reconstructed).toBe(logFileBytes.toString('utf8'))
  })

  it('batches rapid log chunks and run updates into 200ms throttled EventBus broadcasts', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-25T12:00:00.000Z'))

    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: stream-job',
        '      name: Stream Job',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo stream',
        '      notify: none',
      ].join('\n'),
    )

    let resolveSpawned!: (child: FakeChildProcess) => void
    const spawned = new Promise<FakeChildProcess>((resolve) => { resolveSpawned = resolve })
    const { spawnFn } = createFakeSpawner((rec) => {
      resolveSpawned(rec.child)
    })

    const eventBus = new WrenyardEventBus()
    const events: WrenyardEvent[] = []
    eventBus.subscribe({ handle: (evt) => { events.push(evt) } })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      eventBus,
      broadcastThrottleMs: 200,
      now: () => new Date(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'stream-job' })
    const activeChild = await spawned

    // Emit 15 stdout chunks over 75ms (< 200ms window).
    for (let i = 0; i < 15; i++) {
      activeChild.stdout.write(`line-${i}\n`)
      await vi.advanceTimersByTimeAsync(5)
    }

    // Still under 200ms: no EventBus spam yet!
    expect(events.filter(e => e.kind === 'pipeline.log.chunk')).toHaveLength(0)
    expect(events.filter(e => e.kind === 'pipeline.run.updated')).toHaveLength(0)

    // Cross the 200ms boundary -> 1 coalesced log chunk + 1 coalesced run update.
    await vi.advanceTimersByTimeAsync(150)
    const logChunks = events.filter(e => e.kind === 'pipeline.log.chunk')
    const runUpdates = events.filter(e => e.kind === 'pipeline.run.updated')
    expect(logChunks).toHaveLength(1)
    expect(runUpdates).toHaveLength(1)
    expect(logChunks[0]!.data?.chunk).toContain('line-0\n')
    expect(logChunks[0]!.data?.chunk).toContain('line-14\n')
    expect(logChunks[0]!.data?.seq).toBe(0)
    expect(validateLogChunkEvent({ kind: logChunks[0]!.kind, data: logChunks[0]!.data, occurredAt: logChunks[0]!.occurredAt })).toBe(true)
    expect(validateRunUpdatedEvent({ kind: runUpdates[0]!.kind, data: runUpdates[0]!.data, occurredAt: runUpdates[0]!.occurredAt })).toBe(true)

    // Finish process -> final run update flushed with succeeded status.
    activeChild.stdout.write('done\n')
    activeChild.emitExit(0)
    await service.waitForActiveRuns()

    const finalUpdates = events.filter(e => e.kind === 'pipeline.run.updated')
    const latestRun = finalUpdates[finalUpdates.length - 1]!.data?.run as PipelineRunSummary
    expect(latestRun.runId).toBe(run.runId)
    expect(latestRun.status).toBe('succeeded')
  })

  it('cleans up >7-day expired runs, logs, result/review files, and orphans on startup and periodic timer', async () => {
    expect(PIPELINE_RETENTION_MS).toBe(7 * 24 * 60 * 60 * 1000)
    vi.useFakeTimers()
    const baseTime = new Date('2026-12-25T12:00:00.000Z')
    vi.setSystemTime(baseTime)

    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    const runsDir = join(env.stateDir, 'runs')
    await mkdir(runsDir, { recursive: true })

    const oldIso = new Date(baseTime.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString()
    const recentIso = new Date(baseTime.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString()

    const oldRun: PipelineRunSummary = {
      runId: 'pl-old-run',
      project: 'demo',
      pipelineId: 'build',
      pipelineName: 'Build',
      env: 'dev-mac',
      status: 'succeeded',
      triggerType: 'manual',
      triggerSource: 'manual',
      triggerReason: '手动触发',
      detached: false,
      exitCode: 0,
      createdAt: oldIso,
      startedAt: oldIso,
      finishedAt: oldIso,
      logPath: join(runsDir, 'pl-old-run.log'),
    }
    const recentRun: PipelineRunSummary = {
      ...oldRun,
      runId: 'pl-recent-run',
      createdAt: recentIso,
      startedAt: recentIso,
      finishedAt: recentIso,
      logPath: join(runsDir, 'pl-recent-run.log'),
    }

    await atomicWriteJson(join(env.stateDir, 'state.json'), {
      version: 1,
      pipelines: {},
      runs: [recentRun, oldRun],
    })
    await writeFile(join(runsDir, 'pl-old-run.log'), 'old log\n', 'utf8')
    await writeFile(join(runsDir, 'pl-old-run.result.json'), '{}', 'utf8')
    await writeFile(join(runsDir, 'pl-old-run.review.json'), '{}', 'utf8')
    await writeFile(join(runsDir, 'pl-recent-run.log'), 'recent log\n', 'utf8')
    await writeFile(join(runsDir, 'pl-orphan.log'), 'orphan\n', 'utf8')
    const oldDate = new Date(baseTime.getTime() - 9 * 24 * 60 * 60 * 1000)
    await utimes(join(runsDir, 'pl-orphan.log'), oldDate, oldDate)

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      cleanupIntervalMs: 24 * 60 * 60 * 1000,
      now: () => new Date(),
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    // Startup cleanup removed 8-day-old run + all its files + orphan, keeping 2-day-old run.
    expect(service.runs().runs.map(r => r.runId)).toEqual(['pl-recent-run'])
    expect(await readdir(runsDir)).toEqual(['pl-recent-run.log'])

    // Advance clock by 6 days -> recentRun is now 8 days old and periodic timer cleans it up!
    await vi.advanceTimersByTimeAsync(6 * 24 * 60 * 60 * 1000)
    await service.flush()
    expect(service.runs().runs).toHaveLength(0)
    expect(await readdir(runsDir)).toEqual([])
  })

  it('launches detached pipeline with detached+unref without blocking drain and reconciles result + Bark after daemon restart', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: self-restart',
        '      name: Self Restart',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo detached-done',
        '      detached: true',
        '      notify: always',
      ].join('\n'),
    )

    const { spawnFn, records } = createFakeSpawner()
    const barkCalls1: BarkNotificationInput[] = []

    const daemon1 = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/restart-key' } },
      }),
      spawnFn,
      isProcessAlive: () => true,
      sendBark: async (input) => {
        barkCalls1.push(input)
        return { ok: true, status: 200 }
      },
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(daemon1)
    await daemon1.start()

    const { run } = await daemon1.trigger({ project: 'demo', pipelineId: 'self-restart' })
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(records).toHaveLength(1)
    expect(records[0]!.options.detached).toBe(true)
    expect(records[0]!.options.cwd).toBe(env.checkoutPath)
    expect(records[0]!.unreffed).toBe(true)
    // Detached run MUST NOT block old daemon drain!
    expect(daemon1.hasActiveAttachedRuns()).toBe(false)

    // Old daemon stops gracefully without killing the detached process.
    await daemon1.stop()
    expect(records[0]!.killedSignals).toHaveLength(0)
    expect(barkCalls1).toHaveLength(0)

    // Detached process finishes while daemon is offline and writes <runId>.result.json atomically.
    const finishedAt = '2026-12-25T12:05:00.000Z'
    await atomicWriteJson(join(env.stateDir, 'runs', `${run.runId}.result.json`), {
      runId: run.runId,
      pid: records[0]!.child.pid,
      exitCode: 0,
      signal: null,
      finishedAt,
    })

    // New daemon starts up and reconciles unsettled detached run + sends Bark!
    const barkCalls2: BarkNotificationInput[] = []
    const bus2 = new WrenyardEventBus()
    const events2: WrenyardEvent[] = []
    bus2.subscribe({ handle: (evt) => { events2.push(evt) } })

    const daemon2 = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/restart-key' } },
      }),
      isProcessAlive: () => false,
      sendBark: async (input) => {
        barkCalls2.push(input)
        return { ok: true, status: 200 }
      },
      eventBus: bus2,
    })
    activeServices.push(daemon2)
    await daemon2.start()

    const reconciled = daemon2.runs({ pipelineId: 'self-restart' }).runs[0]!
    expect(reconciled.runId).toBe(run.runId)
    expect(reconciled.status).toBe('succeeded')
    expect(reconciled.exitCode).toBe(0)
    expect(reconciled.finishedAt).toBe(finishedAt)
    expect(reconciled.pid).toBe(records[0]!.child.pid)
    expect(barkCalls2).toHaveLength(1)
    expect(barkCalls2[0]!.title).toContain('执行成功')
    expect(events2.some(e => e.kind === 'pipeline.run.updated')).toBe(true)
  })

  it('reconciles a dead detached process without result file as failed and triggers Bark failure alert', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: crash-job',
        '      name: Crash Job',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo crash',
        '      detached: true',
        '      notify: failure',
      ].join('\n'),
    )

    const unsettled: PipelineRunSummary = {
      runId: 'pl-crashed-detached',
      project: 'demo',
      pipelineId: 'crash-job',
      pipelineName: 'Crash Job',
      env: 'dev-mac',
      status: 'running',
      triggerType: 'manual',
      triggerSource: 'manual',
      triggerReason: '手动触发',
      detached: true,
      pid: 999999,
      createdAt: '2026-12-25T11:59:00.000Z',
      startedAt: '2026-12-25T11:59:01.000Z',
    }
    await atomicWriteJson(join(env.stateDir, 'state.json'), {
      version: 1,
      pipelines: {},
      runs: [unsettled],
    })

    const barkCalls: BarkNotificationInput[] = []
    const daemon = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/crash-key' } },
      }),
      isProcessAlive: () => false,
      sendBark: async (input) => {
        barkCalls.push(input)
        return { ok: true, status: 200 }
      },
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(daemon)
    await daemon.start()

    const settled = daemon.runs().runs[0]!
    expect(settled.status).toBe('failed')
    expect(settled.error).toContain('未写入结果文件')
    expect(settled.finishedAt).toBeDefined()
    expect(barkCalls).toHaveLength(1)
    expect(barkCalls[0]!.title).toContain('执行失败')
  })

  it('allows a real detached child process to survive old service stop and write result+log for new service recovery', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: real-detached',
        '      name: Real Detached',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: "node -e \\"setTimeout(() => { console.log(\'survived-daemon-stop\'); }, 120)\\""',
        '      detached: true',
        '      notify: always',
      ].join('\n'),
    )

    const daemon1 = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(daemon1)
    await daemon1.start()

    const { run } = await daemon1.trigger({ project: 'demo', pipelineId: 'real-detached' })
    for (let i = 0; i < 40; i++) {
      if (daemon1.runs().runs[0]?.pid) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(daemon1.runs().runs[0]?.pid).toBeGreaterThan(0)
    expect(daemon1.hasActiveAttachedRuns()).toBe(false)
    await daemon1.stop()

    const resultPath = join(env.stateDir, 'runs', `${run.runId}.result.json`)
    for (let i = 0; i < 60; i++) {
      try {
        await readFile(resultPath, 'utf8')
        break
      } catch {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }

    const barkCalls: BarkNotificationInput[] = []
    const daemon2 = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/key' } },
      }),
      sendBark: async (input) => {
        barkCalls.push(input)
        return { ok: true, status: 200 }
      },
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(daemon2)
    await daemon2.start()

    const reconciled = daemon2.runs({ pipelineId: 'real-detached' }).runs[0]!
    expect(reconciled.status).toBe('succeeded')
    expect(reconciled.exitCode).toBe(0)
    expect(barkCalls).toHaveLength(1)

    const logPage = await daemon2.logs({ runId: run.runId })
    expect(logPage.content).toContain('survived-daemon-stop')
    expect(logPage.eof).toBe(true)
  })

  it('tracks attached active runs for drain, supports stopRun cancellation, and supports tailLines log reading', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: long-attached',
        '      name: Long Attached',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo long',
        '      detached: false',
        '      notify: failure',
      ].join('\n'),
    )

    let resolveSpawned!: (child: FakeChildProcess) => void
    const spawned = new Promise<FakeChildProcess>((resolve) => { resolveSpawned = resolve })
    const { spawnFn } = createFakeSpawner((rec) => {
      resolveSpawned(rec.child)
    })
    const barkCalls: BarkNotificationInput[] = []

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/cancel-key' } },
      }),
      spawnFn,
      sendBark: async (input) => {
        barkCalls.push(input)
        return { ok: true, status: 200 }
      },
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'long-attached' })
    const child = await spawned

    expect(service.hasActiveAttachedRuns()).toBe(true)
    child.stdout.write('alpha\nbeta\ngamma\ndelta\n')

    const stopped = await service.stopRun({ runId: run.runId })
    expect(stopped.stopped).toBe(true)
    expect(stopped.run.status).toBe('cancelled')
    expect(service.hasActiveAttachedRuns()).toBe(false)
    expect(barkCalls).toHaveLength(0)

    const tail = await service.logs({ runId: run.runId, tailLines: 2 })
    expect(tail.content).toBe('gamma\ndelta\n')
    expect(tail.eof).toBe(true)
  })

  it('queues same-project sibling pipelines behind a reconciled live detached run until it settles', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: detached-a',
        '      name: Detached A',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo detached-a',
        '      detached: true',
        '      notify: none',
        '    - id: sibling-b',
        '      name: Sibling B',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo sibling-b',
        '      detached: false',
        '      notify: none',
      ].join('\n'),
    )

    const unsettled: PipelineRunSummary = {
      runId: 'pl-live-detached',
      project: 'demo',
      pipelineId: 'detached-a',
      pipelineName: 'Detached A',
      env: 'dev-mac',
      status: 'running',
      triggerType: 'manual',
      triggerSource: 'manual',
      triggerReason: '手动触发',
      detached: true,
      pid: 777777,
      createdAt: '2026-12-25T11:59:00.000Z',
      startedAt: '2026-12-25T11:59:01.000Z',
    }
    await atomicWriteJson(join(env.stateDir, 'state.json'), {
      version: 1,
      pipelines: {},
      runs: [unsettled],
    })

    const { spawnFn, records } = createFakeSpawner((rec) => {
      queueMicrotask(() => rec.child.emitExit(0))
    })

    const daemon = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      detachedPollMs: 20,
      isProcessAlive: () => true,
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(daemon)
    await daemon.start()

    // Trigger sibling-b while reconciled detached-a is still alive -> must wait in queued state.
    const { run: siblingRun } = await daemon.trigger({ project: 'demo', pipelineId: 'sibling-b' })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(records).toHaveLength(0)
    expect(daemon.getRun(siblingRun.runId)?.status).toBe('queued')

    // Once detached-a writes its result file and settles, sibling-b starts automatically.
    await atomicWriteJson(join(env.stateDir, 'runs', 'pl-live-detached.result.json'), {
      runId: 'pl-live-detached',
      pid: 777777,
      exitCode: 0,
      signal: null,
      finishedAt: '2026-12-25T12:00:00.000Z',
    })

    await daemon.waitForActiveRuns()
    expect(records).toHaveLength(1)
    expect(daemon.getRun('pl-live-detached')?.status).toBe('succeeded')
    expect(daemon.getRun(siblingRun.runId)?.status).toBe('succeeded')
  })

  it('lists unsettled runs with optional detached filter in PipelineStateStore', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)

    const base: Omit<PipelineRunSummary, 'runId' | 'status' | 'detached'> = {
      project: 'demo',
      pipelineId: 'build',
      pipelineName: 'Build',
      env: 'dev-mac',
      triggerType: 'manual',
      triggerSource: 'manual',
      triggerReason: '手动触发',
      createdAt: '2026-12-25T11:00:00.000Z',
    }

    await atomicWriteJson(join(env.stateDir, 'state.json'), {
      version: 1,
      pipelines: {},
      runs: [
        { ...base, runId: 'pl-attached-queued', status: 'queued', detached: false, createdAt: '2026-12-25T11:05:00.000Z' },
        { ...base, runId: 'pl-attached-reviewing', status: 'reviewing', detached: false, createdAt: '2026-12-25T11:04:00.000Z' },
        { ...base, runId: 'pl-attached-running', status: 'running', detached: false, createdAt: '2026-12-25T11:03:00.000Z' },
        { ...base, runId: 'pl-detached-running', status: 'running', detached: true, createdAt: '2026-12-25T11:02:00.000Z' },
        { ...base, runId: 'pl-attached-done', status: 'succeeded', detached: false, createdAt: '2026-12-25T11:01:00.000Z', finishedAt: '2026-12-25T11:01:30.000Z' },
        { ...base, runId: 'pl-detached-failed', status: 'failed', detached: true, createdAt: '2026-12-25T11:00:00.000Z', finishedAt: '2026-12-25T11:00:30.000Z' },
      ],
    })

    const store = new PipelineStateStore(env.stateDir)
    await store.load()

    expect(store.listUnsettledRuns().map(r => r.runId)).toEqual([
      'pl-attached-queued',
      'pl-attached-reviewing',
      'pl-attached-running',
      'pl-detached-running',
    ])
    expect(store.listUnsettledAttachedRuns().map(r => r.runId)).toEqual([
      'pl-attached-queued',
      'pl-attached-reviewing',
      'pl-attached-running',
    ])
    expect(store.listUnsettledRuns({ detached: false }).map(r => r.runId)).toEqual([
      'pl-attached-queued',
      'pl-attached-reviewing',
      'pl-attached-running',
    ])
    expect(store.listUnsettledDetachedRuns().map(r => r.runId)).toEqual(['pl-detached-running'])
    expect(store.listUnsettledRuns({ detached: true }).map(r => r.runId)).toEqual(['pl-detached-running'])
  })

  it('settles persisted unsettled detached:false runs on startup without alerts while preserving detached:true recovery', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: attached-job',
        '      name: Attached Job',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo attached',
        '      detached: false',
        '      notify: always',
        '      escalate_on_failure: true',
        '    - id: detached-job',
        '      name: Detached Job',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo detached',
        '      detached: true',
        '      notify: always',
      ].join('\n'),
    )

    const restartNow = new Date('2026-12-25T12:10:00.000Z')
    const queuedRun: PipelineRunSummary = {
      runId: 'pl-attached-queued',
      project: 'demo',
      pipelineId: 'attached-job',
      pipelineName: 'Attached Job',
      env: 'dev-mac',
      status: 'queued',
      triggerType: 'manual',
      triggerSource: 'manual',
      triggerReason: '手动触发',
      detached: false,
      createdAt: '2026-12-25T12:09:30.000Z',
    }
    const reviewingRun: PipelineRunSummary = {
      runId: 'pl-attached-reviewing',
      project: 'demo',
      pipelineId: 'attached-job',
      pipelineName: 'Attached Job',
      env: 'dev-mac',
      status: 'reviewing',
      triggerType: 'manual',
      triggerSource: 'manual',
      triggerReason: '手动触发',
      detached: false,
      createdAt: '2026-12-25T12:08:00.000Z',
      startedAt: '2026-12-25T12:08:10.000Z',
    }
    const runningRun: PipelineRunSummary = {
      runId: 'pl-attached-running',
      project: 'demo',
      pipelineId: 'attached-job',
      pipelineName: 'Attached Job',
      env: 'dev-mac',
      status: 'running',
      triggerType: 'schedule',
      triggerSource: 'schedule',
      triggerReason: '定时触发',
      detached: false,
      pid: 55555,
      createdAt: '2026-12-25T12:05:00.000Z',
      startedAt: '2026-12-25T12:05:15.000Z',
    }
    const terminalRun: PipelineRunSummary = {
      runId: 'pl-attached-succeeded',
      project: 'demo',
      pipelineId: 'attached-job',
      pipelineName: 'Attached Job',
      env: 'dev-mac',
      status: 'succeeded',
      triggerType: 'manual',
      triggerSource: 'manual',
      triggerReason: '手动触发',
      detached: false,
      exitCode: 0,
      createdAt: '2026-12-25T12:00:00.000Z',
      startedAt: '2026-12-25T12:00:01.000Z',
      finishedAt: '2026-12-25T12:01:00.000Z',
      durationMs: 59_000,
    }
    const liveDetachedRun: PipelineRunSummary = {
      runId: 'pl-detached-alive',
      project: 'demo',
      pipelineId: 'detached-job',
      pipelineName: 'Detached Job',
      env: 'dev-mac',
      status: 'running',
      triggerType: 'manual',
      triggerSource: 'manual',
      triggerReason: '手动触发',
      detached: true,
      pid: 888888,
      createdAt: '2026-12-25T12:09:00.000Z',
      startedAt: '2026-12-25T12:09:05.000Z',
    }

    await atomicWriteJson(join(env.stateDir, 'state.json'), {
      version: 1,
      pipelines: {},
      runs: [queuedRun, reviewingRun, runningRun, terminalRun, liveDetachedRun],
    })

    const barkCalls: BarkNotificationInput[] = []
    const escalations: unknown[] = []
    const eventBus = new WrenyardEventBus()
    const events: WrenyardEvent[] = []
    eventBus.subscribe({ handle: (evt) => { events.push(evt) } })

    const daemon = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/restart-reconcile' } },
      }),
      now: () => restartNow,
      detachedPollMs: 20,
      isProcessAlive: (pid) => pid === 888888,
      sendBark: async (input) => {
        barkCalls.push(input)
        return { ok: true, status: 200 }
      },
      onFailureEscalation: async (payload) => {
        escalations.push(payload)
      },
      eventBus,
    })
    activeServices.push(daemon)
    await daemon.start()

    // All three unsettled detached:false runs must converge to cancelled with finishedAt & durationMs.
    const settledQueued = daemon.getRun('pl-attached-queued')!
    expect(settledQueued.status).toBe('cancelled')
    expect(settledQueued.error).toBe('守护进程重启中断')
    expect(settledQueued.finishedAt).toBe(restartNow.toISOString())
    expect(settledQueued.durationMs).toBe(30_000)

    const settledReviewing = daemon.getRun('pl-attached-reviewing')!
    expect(settledReviewing.status).toBe('cancelled')
    expect(settledReviewing.error).toBe('守护进程重启中断')
    expect(settledReviewing.finishedAt).toBe(restartNow.toISOString())
    expect(settledReviewing.durationMs).toBe(110_000)

    const settledRunning = daemon.getRun('pl-attached-running')!
    expect(settledRunning.status).toBe('cancelled')
    expect(settledRunning.error).toBe('守护进程重启中断')
    expect(settledRunning.finishedAt).toBe(restartNow.toISOString())
    expect(settledRunning.durationMs).toBe(285_000)

    // Pre-existing terminal run remains untouched.
    const unchangedTerminal = daemon.getRun('pl-attached-succeeded')!
    expect(unchangedTerminal.status).toBe('succeeded')
    expect(unchangedTerminal.finishedAt).toBe('2026-12-25T12:01:00.000Z')
    expect(unchangedTerminal.error).toBeUndefined()

    // Settling attached runs must not fire Bark alerts or failure escalations.
    expect(barkCalls).toHaveLength(0)
    expect(escalations).toHaveLength(0)
    expect(daemon.hasActiveAttachedRuns()).toBe(false)

    // Status updates must be broadcast for the three settled attached runs with valid schema.
    const runUpdates = events.filter(e => e.kind === 'pipeline.run.updated')
    expect(runUpdates).toHaveLength(3)
    const updatedRunIds = runUpdates.map(e => (e.data?.run as PipelineRunSummary | undefined)?.runId).sort()
    expect(updatedRunIds).toEqual([
      'pl-attached-queued',
      'pl-attached-reviewing',
      'pl-attached-running',
    ])
    for (const evt of runUpdates) {
      expect(evt.severity).toBe('info')
      expect(validateRunUpdatedEvent({ kind: evt.kind, data: evt.data, occurredAt: evt.occurredAt })).toBe(true)
    }

    // Settled states must be persisted cleanly to state.json.
    const reloadedStore = new PipelineStateStore(env.stateDir)
    await reloadedStore.load()
    expect(reloadedStore.listUnsettledAttachedRuns()).toHaveLength(0)
    for (const runId of ['pl-attached-queued', 'pl-attached-reviewing', 'pl-attached-running']) {
      const persisted = reloadedStore.getRun(runId)!
      expect(persisted.status).toBe('cancelled')
      expect(persisted.error).toBe('守护进程重启中断')
      expect(persisted.finishedAt).toBe(restartNow.toISOString())
      expect(persisted.durationMs).toBeGreaterThan(0)
    }

    // Live detached:true run must remain attached and settle normally when its result file arrives.
    expect(daemon.getRun('pl-detached-alive')?.status).toBe('running')
    await atomicWriteJson(join(env.stateDir, 'runs', 'pl-detached-alive.result.json'), {
      runId: 'pl-detached-alive',
      pid: 888888,
      exitCode: 0,
      signal: null,
      finishedAt: '2026-12-25T12:10:05.000Z',
    })
    await daemon.waitForActiveRuns()
    expect(daemon.getRun('pl-detached-alive')?.status).toBe('succeeded')
    expect(barkCalls).toHaveLength(1)
    expect(barkCalls[0]!.title).toContain('执行成功')
  })
})

describe('PipelineService — ST-3: zero synchronous blocking calls guard', () => {
  it('contains zero *Sync fs or child_process calls across PipelineService and log store modules', async () => {
    const pipelineDir = join(process.cwd(), 'apps', 'daemon', 'lib', 'daemon', 'services', 'pipelines')
    const files = ['store.mts', 'review-gate.mts', 'runner.mts', 'service.mts', 'branch-watcher.mts']
    const forbiddenSyncPattern = /\b(?:execSync|execFileSync|spawnSync|readFileSync|writeFileSync|existsSync|statSync|mkdirSync|readdirSync|renameSync|unlinkSync|accessSync|realpathSync|runGitSync)\b/gu

    for (const file of files) {
      const source = await readFile(join(pipelineDir, file), 'utf8')
      const matches = [...source.matchAll(forbiddenSyncPattern)].map(m => m[0])
      expect(matches, `unexpected sync call in ${file}`).toEqual([])
    }
  })
})
