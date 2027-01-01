import { EventEmitter } from 'node:events'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, open, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Ajv2020 from 'ajv/dist/2020.js'
import {
  PIPELINE_SKIP_EXIT_CODE,
  pipelineLogChunkEventSchema,
  pipelineLogsResultSchema,
  pipelineRunUpdatedEventSchema,
  type PipelineRunSummary,
} from '@wrenyard/protocol/pipeline'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { redactDiagnosticLineAsync, redactDiagnosticText } from '../lib/daemon/execution/index.mts'
import type { BarkNotificationInput } from '../lib/daemon/services/bark.mts'
import {
  atomicWriteJson,
  PIPELINE_LOG_TRUNCATION_MARKER,
  PIPELINE_MAX_LOG_BYTES,
  PIPELINE_RETENTION_MS,
  PipelineService,
  PipelineStateStore,
  readPipelineLogPage,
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
    expect(reconstructed).toBe(
      `${'0'.repeat(99)}\n${'1'.repeat(99)}\n${PIPELINE_LOG_TRUNCATION_MARKER}`,
    )
    expect(reconstructed).not.toContain('22222222')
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
      now: () => new Date('2026-12-25T12:00:00.000Z'),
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
    expect(records[0]!.options.detached).toBe(process.platform !== 'win32')
    expect(records[0]!.options.windowsHide).toBe(true)
    expect(String(records[0]!.args[1])).toContain('detached: false')
    expect(String(records[0]!.args[1])).toContain('windowsHide: true')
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
      now: () => new Date('2026-12-25T12:06:00.000Z'),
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
      now: () => new Date('2026-12-25T12:00:00.000Z'),
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/crash-key' } },
      }),
      detachedPollMs: 10,
      detachedResultGraceMs: 30,
      isProcessAlive: () => false,
      sendBark: async (input) => {
        barkCalls.push(input)
        return { ok: true, status: 200 }
      },
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(daemon)
    await daemon.start()
    await daemon.waitForActiveRuns()

    const settled = daemon.runs().runs[0]!
    expect(settled.status).toBe('failed')
    expect(settled.error).toContain('未写入结果文件')
    expect(settled.finishedAt).toBeDefined()
    expect(barkCalls).toHaveLength(1)
    expect(barkCalls[0]!.title).toContain('执行失败')
  })

  it('settles detached live and restart-reconciled exit code 78 runs as skipped without Bark, while signaled/errored exit code 78 stays failed', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: detached-skip-always',
        '      name: Detached Skip Always',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: exit 78',
        '      detached: true',
        '      notify: always',
        '    - id: detached-skip-failure',
        '      name: Detached Skip Failure',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: exit 78',
        '      detached: true',
        '      notify: failure',
      ].join('\n'),
    )

    const runsDir = join(env.stateDir, 'runs')
    await mkdir(runsDir, { recursive: true })

    // Pre-seed 3 unsettled detached runs for startup reconciliation:
    // 1) clean exitCode 78 -> skipped (no Bark even with notify: always)
    // 2) exitCode 78 with signal -> failed (Bark fires)
    // 3) exitCode 78 with error -> failed (Bark fires)
    const reconciledSkipId = 'pl-reconciled-skip-78'
    const reconciledSignalId = 'pl-reconciled-signal-78'
    const reconciledErrorId = 'pl-reconciled-error-78'

    await atomicWriteJson(join(runsDir, `${reconciledSkipId}.result.json`), {
      runId: reconciledSkipId,
      pid: 88001,
      exitCode: PIPELINE_SKIP_EXIT_CODE,
      signal: null,
      finishedAt: '2026-12-25T12:01:00.000Z',
    })
    await atomicWriteJson(join(runsDir, `${reconciledSignalId}.result.json`), {
      runId: reconciledSignalId,
      pid: 88002,
      exitCode: PIPELINE_SKIP_EXIT_CODE,
      signal: 'SIGTERM',
      finishedAt: '2026-12-25T12:02:00.000Z',
    })
    await atomicWriteJson(join(runsDir, `${reconciledErrorId}.result.json`), {
      runId: reconciledErrorId,
      pid: 88003,
      exitCode: PIPELINE_SKIP_EXIT_CODE,
      signal: null,
      error: 'detached wrapper error',
      finishedAt: '2026-12-25T12:03:00.000Z',
    })

    const baseRun = {
      project: 'demo',
      env: 'dev-mac',
      status: 'running' as const,
      triggerType: 'manual' as const,
      triggerSource: 'manual' as const,
      triggerReason: '手动触发',
      detached: true,
    }
    await atomicWriteJson(join(env.stateDir, 'state.json'), {
      version: 1,
      pipelines: {},
      runs: [
        {
          ...baseRun,
          runId: reconciledErrorId,
          pipelineId: 'detached-skip-failure',
          pipelineName: 'Detached Skip Failure',
          pid: 88003,
          createdAt: '2026-12-25T12:02:30.000Z',
          startedAt: '2026-12-25T12:02:31.000Z',
        },
        {
          ...baseRun,
          runId: reconciledSignalId,
          pipelineId: 'detached-skip-failure',
          pipelineName: 'Detached Skip Failure',
          pid: 88002,
          createdAt: '2026-12-25T12:01:30.000Z',
          startedAt: '2026-12-25T12:01:31.000Z',
        },
        {
          ...baseRun,
          runId: reconciledSkipId,
          pipelineId: 'detached-skip-always',
          pipelineName: 'Detached Skip Always',
          pid: 88001,
          createdAt: '2026-12-25T12:00:30.000Z',
          startedAt: '2026-12-25T12:00:31.000Z',
        },
      ],
    })

    const alivePids = new Set<number>()
    const { spawnFn } = createFakeSpawner((record) => {
      const specRaw = record.options.env?.WRENYARD_PIPELINE_DETACHED_SPEC
      if (!specRaw) return
      const spec = JSON.parse(specRaw) as { runId: string; logPath: string; resultPath: string }
      alivePids.add(record.child.pid)
      queueMicrotask(() => {
        void writeFile(spec.logPath, 'detached skipped cleanly\n', 'utf8')
          .then(() =>
            atomicWriteJson(spec.resultPath, {
              runId: spec.runId,
              pid: record.child.pid,
              exitCode: PIPELINE_SKIP_EXIT_CODE,
              signal: null,
              finishedAt: '2026-12-25T12:10:00.000Z',
            }),
          )
          .finally(() => {
            alivePids.delete(record.child.pid)
          })
      })
    })

    const barkCalls: BarkNotificationInput[] = []
    const daemon = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      now: () => new Date('2026-12-25T12:10:00.000Z'),
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/detached-skip-key' } },
      }),
      spawnFn,
      detachedPollMs: 10,
      isProcessAlive: (pid) => alivePids.has(pid),
      sendBark: async (input) => {
        barkCalls.push(input)
        return { ok: true, status: 200 }
      },
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(daemon)
    await daemon.start()

    // Startup reconciliation assertions.
    expect(daemon.getRun(reconciledSkipId)).toMatchObject({
      status: 'skipped',
      exitCode: 78,
      signal: null,
    })
    expect(daemon.getRun(reconciledSignalId)).toMatchObject({
      status: 'failed',
      exitCode: 78,
      signal: 'SIGTERM',
    })
    expect(daemon.getRun(reconciledErrorId)).toMatchObject({
      status: 'failed',
      exitCode: 78,
      error: 'detached wrapper error',
    })
    // Only the two failed runs triggered Bark; the skipped run with notify: always did not.
    expect(barkCalls).toHaveLength(2)

    // Trigger a live detached run exiting 78 on the same pipeline; must settle as skipped,
    // keep an independent run record alongside reconciledSkipId, and send no Bark.
    const { run: liveRun } = await daemon.trigger({ project: 'demo', pipelineId: 'detached-skip-always' })
    await daemon.waitForActiveRuns()

    expect(daemon.getRun(liveRun.runId)).toMatchObject({
      status: 'skipped',
      exitCode: 78,
      signal: null,
    })
    expect(barkCalls).toHaveLength(2)

    const alwaysRuns = daemon.runs({ project: 'demo', pipelineId: 'detached-skip-always' }).runs
    expect(alwaysRuns).toHaveLength(2)
    expect(new Set(alwaysRuns.map(r => r.runId))).toEqual(new Set([reconciledSkipId, liveRun.runId]))
    expect(alwaysRuns.every(r => r.status === 'skipped' && r.exitCode === 78)).toBe(true)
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
      now: () => new Date('2026-12-25T12:00:00.000Z'),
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
  it('redacts full lines before applying offset, limit, or tailLines pagination so prefix-skipping slices cannot leak credentials', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const logPath = join(env.stateDir, 'runs', 'pl-redaction-boundary.log')
    await mkdir(join(env.stateDir, 'runs'), { recursive: true })

    const bearerBody = ['BearerPayload', 'Alpha998877665544'].join('_')
    const ghpBody = ['GhPatPayload', 'Beta112233445566'].join('')
    const authBody = ['AuthHeaderVal', 'Gamma7766554433'].join('_')
    const basicBody = ['BasicCredVal', 'Delta3344556677'].join('_')
    const apiKeyBody = ['ApiKeySecret', 'Epsilon88990011'].join('_')
    const jsonTokenBody = ['JsonTokenSecret', 'Zeta22334455'].join('_')
    const chunkBoundaryBody = ['BoundaryGhpVal', 'Eta556677889900'].join('')

    const ghpToken = ['ghp', ghpBody].join('_')
    const chunkBoundaryToken = ['ghp', chunkBoundaryBody].join('_')

    const headerLines = [
      `step1 Bearer ${bearerBody}`,
      `step2 ${ghpToken}`,
      `step3 Authorization: Bearer ${authBody}`,
      `step4 Authorization: Basic ${basicBody}`,
      `step5 api_key=${apiKeyBody}`,
      `{"token":"${jsonTokenBody}","status":"ok"}`,
    ]
    const rawHeader = `${headerLines.join('\n')}\n`

    // Place a multi-byte UTF-8 sequence and credential right across the 64 KiB read chunk boundary.
    const padPrefix = '日志填充'.repeat(5460)
    const boundaryLine = `${padPrefix} ${chunkBoundaryToken}\n`
    const fullRaw = `${rawHeader}${boundaryLine}`
    await writeFile(logPath, fullRaw, 'utf8')

    const sensitiveFragments = [
      bearerBody,
      bearerBody.slice(0, 10),
      bearerBody.slice(-10),
      ghpBody,
      ghpBody.slice(0, 10),
      ghpBody.slice(-10),
      authBody,
      authBody.slice(0, 10),
      authBody.slice(-10),
      basicBody,
      basicBody.slice(0, 10),
      apiKeyBody,
      apiKeyBody.slice(0, 10),
      jsonTokenBody,
      jsonTokenBody.slice(0, 10),
      chunkBoundaryBody,
      chunkBoundaryBody.slice(0, 10),
      chunkBoundaryBody.slice(-10),
    ]

    const assertNoLeak = (text: string, label: string) => {
      for (const fragment of sensitiveFragments) {
        expect(text, `${label} leaked fragment ${fragment}`).not.toContain(fragment)
      }
    }

    // 1. Crafted offsets landing right after Bearer / ghp_ / Authorization / api_key / JSON prefixes.
    const rawBuf = Buffer.from(rawHeader, 'utf8')
    const prefixTargets = [
      rawBuf.indexOf('Bearer ') + 'Bearer '.length,
      rawBuf.indexOf('ghp_') + 'ghp_'.length,
      rawBuf.indexOf('Authorization: Bearer ') + 'Authorization: '.length,
      rawBuf.indexOf('Authorization: Bearer ') + 'Authorization: Bearer '.length,
      rawBuf.indexOf('Authorization: Basic ') + 'Authorization: Basic '.length,
      rawBuf.indexOf('api_key=') + 'api_key='.length,
      rawBuf.indexOf('{"token":"') + '{"token":"'.length,
    ]
    for (const targetOffset of prefixTargets) {
      expect(targetOffset).toBeGreaterThan(0)
      for (const limit of [8, 16, 32, 64]) {
        const page = await readPipelineLogPage(logPath, {
          runId: 'pl-redaction-boundary',
          offset: targetOffset,
          limit,
          isTerminal: true,
        })
        expect(validateLogsResult(page)).toBe(true)
        assertNoLeak(page.content, `offset=${targetOffset},limit=${limit}`)
      }
    }

    // 2. Sweep offsets across the header with small limits that would cut tokens below regex length thresholds.
    for (let offset = 0; offset < rawBuf.length; offset += 5) {
      const page = await readPipelineLogPage(logPath, {
        runId: 'pl-redaction-boundary',
        offset,
        limit: 12,
        isTerminal: true,
      })
      expect(validateLogsResult(page)).toBe(true)
      assertNoLeak(page.content, `sweep offset=${offset},limit=12`)
    }

    // 3. tailLines with a small limit cutting into the middle of the trailing credential line across chunk boundary.
    for (const limit of [12, 24, 48]) {
      const tailPage = await readPipelineLogPage(logPath, {
        runId: 'pl-redaction-boundary',
        tailLines: 1,
        limit,
        isTerminal: true,
      })
      expect(validateLogsResult(tailPage)).toBe(true)
      expect(Buffer.byteLength(tailPage.content, 'utf8')).toBeLessThanOrEqual(limit)
      expect(tailPage.nextOffset - tailPage.offset).toBe(Buffer.byteLength(tailPage.content, 'utf8'))
      expect(tailPage.eof).toBe(true)
      assertNoLeak(tailPage.content, `tailLines=1,limit=${limit}`)
    }

    // 4. Sequential forward pagination reconstructs the complete redacted log cleanly, including across 64 KiB boundary.
    let offset = 0
    let reconstructed = ''
    let pages = 0
    while (true) {
      const page = await readPipelineLogPage(logPath, {
        runId: 'pl-redaction-boundary',
        offset,
        limit: 4096,
        maxLogBytes: 1024,
        isTerminal: true,
      })
      expect(validateLogsResult(page)).toBe(true)
      expect(page.offset).toBe(offset)
      expect(page.truncated).toBe(true)
      assertNoLeak(page.content, `sequential page=${pages}`)
      reconstructed += page.content
      offset = page.nextOffset
      pages++
      if (page.eof) break
      if (pages > 50) throw new Error('pagination did not terminate')
    }

    expect(reconstructed).toContain('step1 Bearer [REDACTED]')
    expect(reconstructed).toContain('step2 [REDACTED]')
    expect(reconstructed).toContain('step3 Authorization: [REDACTED]')
    expect(reconstructed).toContain('step4 Authorization: [REDACTED]')
    expect(reconstructed).toContain('step5 api_key=[REDACTED]')
    expect(reconstructed).toContain('"token":[REDACTED]')
    expect(reconstructed).toContain(`${padPrefix} [REDACTED]\n`)
    assertNoLeak(reconstructed, 'full reconstructed log')

    // 5. Offset beyond redacted EOF clamps cleanly without leaking or looping.
    const totalRedactedBytes = Buffer.byteLength(reconstructed, 'utf8')
    const pastEof = await readPipelineLogPage(logPath, {
      runId: 'pl-redaction-boundary',
      offset: totalRedactedBytes + 500,
      limit: 64,
      isTerminal: true,
    })
    expect(validateLogsResult(pastEof)).toBe(true)
    expect(pastEof.content).toBe('')
    expect(pastEof.offset).toBe(totalRedactedBytes)
    expect(pastEof.nextOffset).toBe(totalRedactedBytes)
    expect(pastEof.eof).toBe(true)
  })

  it('withholds unterminated trailing lines while a run is active and releases redacted lines without regressing nextOffset', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: partial-line-job',
        '      name: Partial Line Job',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo partial',
        '      notify: none',
      ].join('\n'),
    )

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
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'partial-line-job' })
    const activeChild = await spawned
    const logPath = join(env.stateDir, 'runs', `${run.runId}.log`)

    const ghpHalf1 = ['ghp', 'HalfActive12'].join('_')
    const ghpHalf2 = ['34567890abcdef12'].join('')
    const bearerHalf1 = ['Bearer ', 'HalfBearer12'].join('')
    const bearerHalf2 = ['34567890abcdef12'].join('')

    // Emit one complete line followed by an incomplete ghp_ prefix shorter than the regex threshold.
    activeChild.stdout.write(`ready\n${ghpHalf1}`)
    await vi.waitFor(async () => {
      const raw = await readFile(logPath, 'utf8').catch(() => '')
      expect(raw).toBe(`ready\n${ghpHalf1}`)
    })

    // Any offset/limit or tailLines while active must never expose the incomplete trailing line.
    const visibleBeforeNewline = await service.logs({ runId: run.runId, offset: 0, limit: 128 })
    expect(validateLogsResult(visibleBeforeNewline)).toBe(true)
    expect(visibleBeforeNewline.content).toBe('ready\n')
    expect(visibleBeforeNewline.offset).toBe(0)
    expect(visibleBeforeNewline.nextOffset).toBe(Buffer.byteLength('ready\n', 'utf8'))
    expect(visibleBeforeNewline.eof).toBe(false)

    for (const offset of [0, 6, 7, 10, 12, 64]) {
      for (const limit of [1, 4, 16, 128]) {
        const page = await service.logs({ runId: run.runId, offset, limit })
        expect(validateLogsResult(page)).toBe(true)
        expect(page.content).not.toContain('ghp')
        expect(page.content).not.toContain('HalfActive')
        expect(page.eof).toBe(false)
      }
    }
    const tailActive1 = await service.logs({ runId: run.runId, tailLines: 1, limit: 64 })
    expect(tailActive1.content).toBe('ready\n')
    expect(tailActive1.nextOffset).toBe(visibleBeforeNewline.nextOffset)
    expect(tailActive1.eof).toBe(false)

    // Complete the ghp_ line with a newline and immediately pause on an incomplete Bearer line.
    activeChild.stdout.write(`${ghpHalf2}\n${bearerHalf1}`)
    await vi.waitFor(async () => {
      const raw = await readFile(logPath, 'utf8')
      expect(raw).toBe(`ready\n${ghpHalf1}${ghpHalf2}\n${bearerHalf1}`)
    })

    const afterFirstLineDone = await service.logs({
      runId: run.runId,
      offset: visibleBeforeNewline.nextOffset,
      limit: 128,
    })
    expect(afterFirstLineDone.offset).toBe(visibleBeforeNewline.nextOffset)
    expect(afterFirstLineDone.content).toBe('[REDACTED]\n')
    expect(afterFirstLineDone.nextOffset).toBeGreaterThanOrEqual(visibleBeforeNewline.nextOffset)
    expect(afterFirstLineDone.nextOffset - afterFirstLineDone.offset).toBe(Buffer.byteLength(afterFirstLineDone.content, 'utf8'))
    expect(afterFirstLineDone.eof).toBe(false)
    expect(afterFirstLineDone.content).not.toContain('Bearer')
    expect(afterFirstLineDone.content).not.toContain('HalfBearer')

    // Probing at or beyond current nextOffset must still withhold the incomplete Bearer line.
    for (const offset of [afterFirstLineDone.nextOffset, afterFirstLineDone.nextOffset + 7]) {
      const probe = await service.logs({ runId: run.runId, offset, limit: 32 })
      expect(probe.content).toBe('')
      expect(probe.offset).toBe(afterFirstLineDone.nextOffset)
      expect(probe.nextOffset).toBe(afterFirstLineDone.nextOffset)
      expect(probe.eof).toBe(false)
    }

    // Finish the Bearer token WITHOUT a trailing newline, then exit the process.
    activeChild.stdout.write(bearerHalf2)
    activeChild.emitExit(0)
    await service.waitForActiveRuns()

    const afterTerminal = await service.logs({
      runId: run.runId,
      offset: afterFirstLineDone.nextOffset,
      limit: 128,
    })
    expect(afterTerminal.offset).toBe(afterFirstLineDone.nextOffset)
    expect(afterTerminal.content).toBe('Bearer [REDACTED]')
    expect(afterTerminal.nextOffset).toBeGreaterThanOrEqual(afterFirstLineDone.nextOffset)
    expect(afterTerminal.nextOffset - afterTerminal.offset).toBe(Buffer.byteLength(afterTerminal.content, 'utf8'))
    expect(afterTerminal.eof).toBe(true)
    expect(afterTerminal.content).not.toContain('HalfBearer')
    expect(afterTerminal.content).not.toContain(bearerHalf2)
  })

  it('never leaks truncated partial credential lines before the log size-cap marker', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: cap-cred-job',
        '      name: Cap Credential Job',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo cap',
        '      notify: none',
      ].join('\n'),
    )

    // Choose maxLogBytes so the log cap slices right in the middle of a ghp_ token
    // (leaving fewer than 20 chars after ghp_) and a Bearer token (fewer than 20 chars).
    const prefixLine = 'complete-line-ok\n'
    const partialGhpFragment = ['ghp', 'ShortCap123'].join('_')
    const fullGhpTail = '4567890abcdefghij\n'
    const maxLogBytesGhp = Buffer.byteLength(prefixLine + partialGhpFragment, 'utf8')

    let spawnedChild: FakeChildProcess | undefined
    const { spawnFn } = createFakeSpawner((rec) => {
      spawnedChild = rec.child
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      maxLogBytes: maxLogBytesGhp,
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'cap-cred-job' })
    await vi.waitFor(() => expect(spawnedChild).toBeDefined())

    spawnedChild!.stdout.write(`${prefixLine}${partialGhpFragment}${fullGhpTail}`)
    spawnedChild!.emitExit(0)
    await service.waitForActiveRuns()

    // Verify the raw file on disk actually has the truncated ghp_ prefix followed by the marker.
    const rawDisk = await readFile(join(env.stateDir, 'runs', `${run.runId}.log`), 'utf8')
    expect(rawDisk).toContain(partialGhpFragment)
    expect(rawDisk).toContain(PIPELINE_LOG_TRUNCATION_MARKER)

    // Reading via any offset/limit or tailLines must never return the truncated credential line.
    for (const offset of [0, prefixLine.length, prefixLine.length + 4, prefixLine.length + 8]) {
      for (const limit of [4, 16, 64, 256]) {
        const page = await service.logs({ runId: run.runId, offset, limit })
        expect(validateLogsResult(page)).toBe(true)
        expect(page.truncated).toBe(true)
        expect(page.content).not.toContain('ghp_')
        expect(page.content).not.toContain('ShortCap')
      }
    }
    for (const tailLines of [1, 2, 5]) {
      const tail = await service.logs({ runId: run.runId, tailLines, limit: 256 })
      expect(validateLogsResult(tail)).toBe(true)
      expect(tail.truncated).toBe(true)
      expect(tail.content).not.toContain('ghp_')
      expect(tail.content).not.toContain('ShortCap')
    }

    // Sequential pagination reconstructs only the complete line and the truncation marker.
    let offset = 0
    let reconstructed = ''
    let pages = 0
    while (true) {
      const page = await service.logs({ runId: run.runId, offset, limit: 24 })
      expect(page.offset).toBe(offset)
      expect(page.nextOffset - page.offset).toBe(Buffer.byteLength(page.content, 'utf8'))
      reconstructed += page.content
      offset = page.nextOffset
      pages++
      if (page.eof) break
      if (pages > 20) throw new Error('truncated ghp pagination did not terminate')
    }
    expect(reconstructed).toBe(`${prefixLine}${PIPELINE_LOG_TRUNCATION_MARKER}`)

    // Also verify a Bearer token cut below recognition length at the size-cap boundary.
    const bearerLogPath = join(env.stateDir, 'runs', 'pl-cap-bearer.log')
    const partialBearerFragment = ['Bearer ', 'ShortTok99'].join('')
    await writeFile(
      bearerLogPath,
      `${prefixLine}${partialBearerFragment}${PIPELINE_LOG_TRUNCATION_MARKER}`,
      'utf8',
    )
    const maxLogBytesBearer = Buffer.byteLength(prefixLine + partialBearerFragment, 'utf8')
    const bearerPage = await readPipelineLogPage(bearerLogPath, {
      runId: 'pl-cap-bearer',
      offset: 0,
      limit: 512,
      maxLogBytes: maxLogBytesBearer,
      isTerminal: true,
    })
    expect(bearerPage.truncated).toBe(true)
    expect(bearerPage.content).toBe(`${prefixLine}${PIPELINE_LOG_TRUNCATION_MARKER}`)
    expect(bearerPage.content).not.toContain('Bearer')
    expect(bearerPage.content).not.toContain('ShortTok')
  })

  it('locks log reads to the initial file size when truncation hits between marker detection and streaming read', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: cap-race-job',
        '      name: Cap Race Job',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo race',
        '      notify: none',
      ].join('\n'),
    )

    // Ensure the initial content exceeds the truncation marker length so marker
    // detection actually performs a tail read before streaming starts.
    const markerLen = Buffer.byteLength(PIPELINE_LOG_TRUNCATION_MARKER, 'utf8')
    const prefixLine = 'complete-line-before-size-cap-'.repeat(4) + '\n'
    const prefixBytes = Buffer.byteLength(prefixLine, 'utf8')
    expect(prefixBytes).toBeGreaterThan(markerLen)

    const partialGhpFragment = ['ghp', 'RaceCap123'].join('_')
    const fullGhpTail = '4567890abcdefghij\n'
    const maxLogBytesGhp = prefixBytes + Buffer.byteLength(partialGhpFragment, 'utf8')

    let spawnedChild: FakeChildProcess | undefined
    const { spawnFn } = createFakeSpawner((rec) => {
      spawnedChild = rec.child
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      maxLogBytes: maxLogBytesGhp,
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'cap-race-job' })
    await vi.waitFor(() => expect(spawnedChild).toBeDefined())
    const logPath = join(env.stateDir, 'runs', `${run.runId}.log`)

    // Write the initial complete line cleanly below the cap (no truncation marker yet).
    spawnedChild!.stdout.write(prefixLine)
    await vi.waitFor(async () => {
      const info = await stat(logPath).catch(() => undefined)
      expect(info?.size).toBe(prefixBytes)
    })

    const probeHandle = await open(logPath, 'r')
    const fileHandleProto = Object.getPrototypeOf(probeHandle) as {
      read: (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number | null,
      ) => Promise<{ bytesRead: number; buffer: Buffer }>
    }
    await probeHandle.close()

    const originalRead = fileHandleProto.read
    let markerChecked = false
    let raceInjected = false
    const readSpy = vi.spyOn(fileHandleProto, 'read').mockImplementation(async function (
      this: unknown,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
    ) {
      if (!markerChecked && position === prefixBytes - markerLen && length === markerLen) {
        const res = await originalRead.call(this, buffer, offset, length, position)
        markerChecked = true
        return res
      }
      if (markerChecked && !raceInjected && position === 0) {
        raceInjected = true
        // Inject truncating write AFTER marker detection and BEFORE streaming read.
        spawnedChild!.stdout.write(`${partialGhpFragment}${fullGhpTail}`)
        await vi.waitFor(async () => {
          const info = await stat(logPath)
          expect(info.size).toBe(maxLogBytesGhp + markerLen)
        })
      }
      return originalRead.call(this, buffer, offset, length, position)
    })

    try {
      const racedPage = await service.logs({ runId: run.runId, offset: 0, limit: 512 })
      expect(markerChecked).toBe(true)
      expect(raceInjected).toBe(true)
      expect(validateLogsResult(racedPage)).toBe(true)
      expect(racedPage.content).toBe(prefixLine)
      expect(racedPage.nextOffset).toBe(prefixBytes)
      expect(racedPage.content).not.toContain('ghp_')
      expect(racedPage.content).not.toContain('RaceCap')
    } finally {
      readSpy.mockRestore()
    }

    // Confirm disk actually has the truncated partial ghp_ and marker appended.
    const rawAfterRace = await readFile(logPath, 'utf8')
    expect(rawAfterRace).toContain(partialGhpFragment)
    expect(rawAfterRace).toContain(PIPELINE_LOG_TRUNCATION_MARKER)

    // Subsequent reads (after truncation is on disk) also never leak the partial ghp_ line.
    spawnedChild!.emitExit(0)
    await service.waitForActiveRuns()

    const afterTruncated = await service.logs({ runId: run.runId, offset: 0, limit: 512 })
    expect(afterTruncated.truncated).toBe(true)
    expect(afterTruncated.content).toBe(`${prefixLine}${PIPELINE_LOG_TRUNCATION_MARKER}`)
    expect(afterTruncated.content).not.toContain('ghp_')
    expect(afterTruncated.content).not.toContain('RaceCap')

    // Also test Bearer race: active file already holds prefixLine + partialBearerFragment
    // at stat(), and the truncation marker is appended between marker detection and streaming read.
    const bearerLogPath = join(env.stateDir, 'runs', 'pl-cap-race-bearer.log')
    const partialBearerFragment = ['Bearer ', 'RaceTok99'].join('')
    const initialBearerContent = `${prefixLine}${partialBearerFragment}`
    const initialBearerSize = Buffer.byteLength(initialBearerContent, 'utf8')
    await writeFile(bearerLogPath, initialBearerContent, 'utf8')

    let bearerMarkerChecked = false
    let bearerRaceInjected = false
    const bearerSpy = vi.spyOn(fileHandleProto, 'read').mockImplementation(async function (
      this: unknown,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
    ) {
      if (!bearerMarkerChecked && position === initialBearerSize - markerLen && length === markerLen) {
        const res = await originalRead.call(this, buffer, offset, length, position)
        bearerMarkerChecked = true
        return res
      }
      if (bearerMarkerChecked && !bearerRaceInjected && position === 0) {
        bearerRaceInjected = true
        await appendFile(bearerLogPath, PIPELINE_LOG_TRUNCATION_MARKER, 'utf8')
      }
      return originalRead.call(this, buffer, offset, length, position)
    })

    try {
      const racedBearerPage = await readPipelineLogPage(bearerLogPath, {
        runId: 'pl-cap-race-bearer',
        offset: 0,
        limit: 512,
        maxLogBytes: initialBearerSize,
        isTerminal: false,
      })
      expect(bearerMarkerChecked).toBe(true)
      expect(bearerRaceInjected).toBe(true)
      expect(validateLogsResult(racedBearerPage)).toBe(true)
      expect(racedBearerPage.content).toBe(prefixLine)
      expect(racedBearerPage.nextOffset).toBe(prefixBytes)
      expect(racedBearerPage.content).not.toContain('Bearer')
      expect(racedBearerPage.content).not.toContain('RaceTok')
    } finally {
      bearerSpy.mockRestore()
    }

    // Verify tailLines mode also stays locked to the snapshotted file size during a race.
    const tailRacePath = join(env.stateDir, 'runs', 'pl-cap-race-tail.log')
    await writeFile(tailRacePath, prefixLine, 'utf8')
    let tailMarkerChecked = false
    let tailRaceInjected = false
    const tailSpy = vi.spyOn(fileHandleProto, 'read').mockImplementation(async function (
      this: unknown,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
    ) {
      if (!tailMarkerChecked && position === prefixBytes - markerLen && length === markerLen) {
        const res = await originalRead.call(this, buffer, offset, length, position)
        tailMarkerChecked = true
        return res
      }
      if (tailMarkerChecked && !tailRaceInjected && position === 0) {
        tailRaceInjected = true
        await appendFile(tailRacePath, `${partialBearerFragment}${PIPELINE_LOG_TRUNCATION_MARKER}`, 'utf8')
      }
      return originalRead.call(this, buffer, offset, length, position)
    })

    try {
      const racedTail = await readPipelineLogPage(tailRacePath, {
        runId: 'pl-cap-race-tail',
        tailLines: 2,
        limit: 512,
        maxLogBytes: initialBearerSize,
        isTerminal: false,
      })
      expect(tailMarkerChecked).toBe(true)
      expect(tailRaceInjected).toBe(true)
      expect(racedTail.content).toBe(prefixLine)
      expect(racedTail.content).not.toContain('Bearer')
      expect(racedTail.content).not.toContain('RaceTok')
    } finally {
      tailSpy.mockRestore()
    }
  })

  it('preserves valid multi-byte UTF-8 and advances sequentially for limit=1 and mid-character pagination boundaries', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    await mkdir(join(env.stateDir, 'runs'), { recursive: true })

    // 1. Single 3-byte UTF-8 character with limit=1 and limit=2 must advance, terminate, and reconstruct cleanly.
    const singleCjkPath = join(env.stateDir, 'runs', 'pl-utf8-single.log')
    await writeFile(singleCjkPath, '中', 'utf8')

    for (const limit of [1, 2, 3]) {
      let offset = 0
      let reconstructed = ''
      let pages = 0
      while (true) {
        const forward = await readPipelineLogPage(singleCjkPath, {
          runId: 'pl-utf8-single',
          offset,
          limit,
          isTerminal: true,
        })
        expect(validateLogsResult(forward)).toBe(true)
        const contentBytes = Buffer.byteLength(forward.content, 'utf8')
        expect(forward.content).not.toContain('\uFFFD')
        expect(forward.offset).toBe(offset)
        expect(forward.nextOffset - forward.offset).toBe(contentBytes)
        expect(forward.nextOffset).toBeGreaterThan(offset)
        reconstructed += forward.content
        offset = forward.nextOffset
        pages++
        if (forward.eof) break
        if (pages > 10) throw new Error(`single CJK pagination stalled for limit=${limit}`)
      }
      expect(reconstructed).toBe('中')
      expect(offset).toBe(3)

      const tail = await readPipelineLogPage(singleCjkPath, {
        runId: 'pl-utf8-single',
        tailLines: 1,
        limit,
        isTerminal: true,
      })
      expect(validateLogsResult(tail)).toBe(true)
      expect(tail.content).not.toContain('\uFFFD')
      expect(Buffer.byteLength(tail.content, 'utf8')).toBeLessThanOrEqual(limit)
      expect(tail.nextOffset - tail.offset).toBe(Buffer.byteLength(tail.content, 'utf8'))
      expect(tail.eof).toBe(true)
    }

    // Mid-character offset must align cleanly to EOF without returning replacement characters.
    const midOffset = await readPipelineLogPage(singleCjkPath, {
      runId: 'pl-utf8-single',
      offset: 1,
      limit: 1,
      isTerminal: true,
    })
    expect(midOffset.content).toBe('')
    expect(midOffset.content).not.toContain('\uFFFD')
    expect(Buffer.byteLength(midOffset.content, 'utf8')).toBeLessThanOrEqual(1)
    expect(midOffset.offset).toBe(3)
    expect(midOffset.nextOffset).toBe(3)
    expect(midOffset.eof).toBe(true)

    // 2. Mixed ASCII, 3-byte CJK, 4-byte emoji, and redacted credentials with limit=1..7.
    const mixedPath = join(env.stateDir, 'runs', 'pl-utf8-mixed.log')
    const secretVal = ['Utf8SecretToken', '998877665544'].join('_')
    await writeFile(mixedPath, `头ab中Bearer ${secretVal}文cd😀尾\n`, 'utf8')
    const expectedRedacted = '头ab中Bearer [REDACTED]文cd😀尾\n'

    for (const limit of [1, 2, 4, 5, 7]) {
      let offset = 0
      let reconstructed = ''
      let pages = 0
      while (true) {
        const page = await readPipelineLogPage(mixedPath, {
          runId: 'pl-utf8-mixed',
          offset,
          limit,
          isTerminal: true,
        })
        expect(validateLogsResult(page)).toBe(true)
        const contentBytes = Buffer.byteLength(page.content, 'utf8')
        // Pages always obey `limit`, except when the very next single Unicode codepoint
        // itself requires 2–4 UTF-8 bytes (> limit), in which case exactly one codepoint is returned.
        const singleCodepoint = Array.from(page.content).length === 1
        if (limit >= 4 || !singleCodepoint) {
          expect(contentBytes).toBeLessThanOrEqual(limit)
        } else {
          expect(contentBytes).toBeLessThanOrEqual(4)
        }
        expect(page.content).not.toContain('\uFFFD')
        expect(page.content).not.toContain(secretVal)
        expect(page.offset).toBe(offset)
        expect(page.nextOffset - page.offset).toBe(contentBytes)
        expect(page.nextOffset).toBeGreaterThan(offset)
        reconstructed += page.content
        offset = page.nextOffset
        pages++
        if (page.eof) break
        if (pages > 100) throw new Error(`UTF-8 pagination stalled for limit=${limit}`)
      }
      expect(reconstructed).toBe(expectedRedacted)
    }
  })

  it('reads a near-20 MiB single ASCII line and overlapping JWT/token-prefix line with limit=1 without blocking the event loop', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    await mkdir(join(env.stateDir, 'runs'), { recursive: true })

    // 1. Nearly 20 MiB single ASCII line with a credential at the end.
    const longAsciiPath = join(env.stateDir, 'runs', 'pl-long-ascii.log')
    const ghpSecret = ['LongLineGhpSecret', '1234567890abcdef'].join('')
    const ghpToken = ['ghp', ghpSecret].join('_')
    const fillerLen = 19 * 1024 * 1024
    const longLine = `${'a'.repeat(fillerLen)} ${ghpToken}\n`
    await writeFile(longAsciiPath, longLine, 'utf8')

    let timerTicks = 0
    const probe = setInterval(() => { timerTicks++ }, 10)
    const startMs = performance.now()
    let page: Awaited<ReturnType<typeof readPipelineLogPage>>
    try {
      page = await readPipelineLogPage(longAsciiPath, {
        runId: 'pl-long-ascii',
        offset: 0,
        limit: 1,
        isTerminal: true,
      })
    } finally {
      clearInterval(probe)
    }
    const elapsedMs = performance.now() - startMs

    expect(validateLogsResult(page)).toBe(true)
    expect(page.content).toBe('a')
    expect(page.offset).toBe(0)
    expect(page.nextOffset).toBe(1)
    expect(page.truncated).toBe(false)
    expect(page.eof).toBe(false)
    expect(elapsedMs).toBeLessThan(5_000)
    expect(timerTicks).toBeGreaterThanOrEqual(1)

    // Reading the tail of that near-20 MiB line must redact the trailing credential completely.
    const tailPage = await readPipelineLogPage(longAsciiPath, {
      runId: 'pl-long-ascii',
      tailLines: 1,
      limit: 32,
      isTerminal: true,
    })
    expect(tailPage.content).toContain(' [REDACTED]\n')
    expect(tailPage.content).not.toContain(ghpSecret)
    expect(tailPage.content).not.toContain(ghpSecret.slice(0, 10))
    expect(Buffer.byteLength(tailPage.content, 'utf8')).toBeLessThanOrEqual(32)

    // 2. Near-20 MiB line designed to trigger overlapping JWT/token-prefix suffix scanning
    //    (repeated `eyJaaaaaaaaaa-` without dots) followed by a real JWT at the end.
    const longJwtPath = join(env.stateDir, 'runs', 'pl-long-jwt-overlap.log')
    const realJwtSig = ['OverlapJwtSig', '9876543210'].join('_')
    const realJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', realJwtSig].join('.')
    const overlapPrefix = 'eyJaaaaaaaaaa-'.repeat(1_300_000)
    await writeFile(longJwtPath, `${overlapPrefix} ${realJwt}\n`, 'utf8')

    let jwtTimerTicks = 0
    const jwtProbe = setInterval(() => { jwtTimerTicks++ }, 10)
    const jwtStartMs = performance.now()
    let jwtFirstPage: Awaited<ReturnType<typeof readPipelineLogPage>>
    try {
      jwtFirstPage = await readPipelineLogPage(longJwtPath, {
        runId: 'pl-long-jwt-overlap',
        offset: 0,
        limit: 1,
        isTerminal: true,
      })
    } finally {
      clearInterval(jwtProbe)
    }
    const jwtElapsedMs = performance.now() - jwtStartMs

    expect(validateLogsResult(jwtFirstPage)).toBe(true)
    expect(jwtFirstPage.content).toBe('e')
    expect(jwtFirstPage.offset).toBe(0)
    expect(jwtFirstPage.nextOffset).toBe(1)
    expect(jwtFirstPage.eof).toBe(false)
    expect(jwtElapsedMs).toBeLessThan(5_000)
    expect(jwtTimerTicks).toBeGreaterThanOrEqual(1)

    const jwtTail = await readPipelineLogPage(longJwtPath, {
      runId: 'pl-long-jwt-overlap',
      tailLines: 1,
      limit: 32,
      isTerminal: true,
    })
    expect(jwtTail.content).toContain(' [REDACTED]\n')
    expect(jwtTail.content).not.toContain(realJwtSig)
    expect(jwtTail.content).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(Buffer.byteLength(jwtTail.content, 'utf8')).toBeLessThanOrEqual(32)

    // 3. Near-limit line starting with a Bearer credential must never leak when sliced past the prefix.
    const longBearerPath = join(env.stateDir, 'runs', 'pl-long-bearer.log')
    const bearerBody = 'B'.repeat(2 * 1024 * 1024)
    await writeFile(longBearerPath, `Bearer ${bearerBody}\n`, 'utf8')

    const bypassSlice = await readPipelineLogPage(longBearerPath, {
      runId: 'pl-long-bearer',
      offset: 'Bearer '.length,
      limit: 1,
      isTerminal: true,
    })
    expect(bypassSlice.content).toBe('[')
    expect(bypassSlice.offset).toBe('Bearer '.length)
    expect(bypassSlice.nextOffset).toBe('Bearer '.length + 1)
    expect(bypassSlice.content).not.toContain('B')
  }, 15_000)

  it('keeps event-loop delay bounded during cooperative redaction of near-20 MiB JSON and base64url lines before pagination', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    await mkdir(join(env.stateDir, 'runs'), { recursive: true })

    const measureRedactionLag = async (line: string) => {
      const histogram = monitorEventLoopDelay({ resolution: 1 })
      histogram.enable()
      const intervalMs = 5
      let maxTimerDelayMs = 0
      let timerSamples = 0
      let lastTick = performance.now()
      const timer = setInterval(() => {
        const now = performance.now()
        const delay = Math.max(0, now - lastTick - intervalMs)
        if (delay > maxTimerDelayMs) maxTimerDelayMs = delay
        lastTick = now
        timerSamples++
      }, intervalMs)

      // Align to a fresh event-loop turn so both monitorEventLoopDelay and the
      // interval timer observe the very first synchronous turn of redaction.
      await new Promise<void>((resolve) => setImmediate(resolve))
      lastTick = performance.now()
      histogram.reset()

      let redacted: string
      try {
        redacted = await redactDiagnosticLineAsync(line)
      } finally {
        clearInterval(timer)
        histogram.disable()
      }

      return {
        redacted,
        maxLagMs: histogram.max / 1e6,
        maxTimerDelayMs,
        timerSamples,
      }
    }

    // 1. Near-20 MiB single JSON array line (1M objects) with a nested sensitive object at the end.
    //    Would stall the event loop for hundreds of ms if JSON.parse/stringify ran synchronously.
    const jsonSecret = ['JsonArraySecretVal', '887766554433'].join('_')
    const largeJsonArrayLine = `[${'{"k":"vvvvvvvvvv"},'.repeat(950_000)}{"auth":{"secret":"${jsonSecret}"}}]`
    const jsonArrayMeasure = await measureRedactionLag(largeJsonArrayLine)
    expect(jsonArrayMeasure.timerSamples).toBeGreaterThanOrEqual(1)
    expect(jsonArrayMeasure.maxLagMs).toBeLessThan(40)
    expect(jsonArrayMeasure.maxTimerDelayMs).toBeLessThan(40)
    expect(jsonArrayMeasure.redacted).not.toContain(jsonSecret)
    expect(jsonArrayMeasure.redacted.endsWith('"auth":[REDACTED]}]')).toBe(true)

    // 2. Near-20 MiB single JSON object line with a massive string payload and trailing token.
    const jsonGhpBody = ['JsonObjGhpSecret', '1122334455667788'].join('')
    const jsonGhpToken = ['ghp', jsonGhpBody].join('_')
    const largeJsonObjLine = `{"payload":"${'a'.repeat(18 * 1024 * 1024)}","token":"${jsonGhpToken}","inputTokens":42}`
    const jsonObjMeasure = await measureRedactionLag(largeJsonObjLine)
    expect(jsonObjMeasure.timerSamples).toBeGreaterThanOrEqual(1)
    expect(jsonObjMeasure.maxLagMs).toBeLessThan(40)
    expect(jsonObjMeasure.maxTimerDelayMs).toBeLessThan(40)
    expect(jsonObjMeasure.redacted).not.toContain(jsonGhpBody)
    expect(jsonObjMeasure.redacted).not.toContain('ghp_')
    expect(jsonObjMeasure.redacted.endsWith('"token":[REDACTED],"inputTokens":42}')).toBe(true)

    // 3. Near-20 MiB overlapping base64url / JWT line.
    //    Would stall the event loop if TokenPrefixScanner scanned the entire base64url run synchronously.
    const jwtSig = ['CoopJwtSigVal', '5544332211'].join('_')
    const realJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', jwtSig].join('.')
    const largeBase64Line = `${'eyJaaaaaaaaaa-'.repeat(1_300_000)} ${realJwt}`
    const base64Measure = await measureRedactionLag(largeBase64Line)
    expect(base64Measure.timerSamples).toBeGreaterThanOrEqual(1)
    expect(base64Measure.maxLagMs).toBeLessThan(40)
    expect(base64Measure.maxTimerDelayMs).toBeLessThan(40)
    expect(base64Measure.redacted).not.toContain(jwtSig)
    expect(base64Measure.redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(base64Measure.redacted.endsWith(' [REDACTED]')).toBe(true)

    // 4. Near-20 MiB single Bearer token line.
    const largeBearerLine = `Bearer ${'B'.repeat(19 * 1024 * 1024)}`
    const bearerMeasure = await measureRedactionLag(largeBearerLine)
    expect(bearerMeasure.timerSamples).toBeGreaterThanOrEqual(1)
    expect(bearerMeasure.maxLagMs).toBeLessThan(40)
    expect(bearerMeasure.maxTimerDelayMs).toBeLessThan(40)
    expect(bearerMeasure.redacted).toBe('Bearer [REDACTED]')

    // 5. Verify credentials on a large JSON line are stripped BEFORE pagination on prefix-skipping offsets.
    const jsonLogPath = join(env.stateDir, 'runs', 'pl-large-json-redact.log')
    await writeFile(jsonLogPath, `${largeJsonObjLine}\n`, 'utf8')
    const skipTokenOffset = Buffer.byteLength(largeJsonObjLine, 'utf8') - Buffer.byteLength(`${jsonGhpToken}","inputTokens":42}`, 'utf8')
    const slicedPage = await readPipelineLogPage(jsonLogPath, {
      runId: 'pl-large-json-redact',
      offset: skipTokenOffset,
      limit: 32,
      isTerminal: true,
    })
    expect(validateLogsResult(slicedPage)).toBe(true)
    expect(slicedPage.content).not.toContain(jsonGhpBody)
    expect(slicedPage.content).not.toContain(jsonGhpBody.slice(0, 10))
    expect(slicedPage.content).not.toContain('ghp_')

    const jsonTail = await readPipelineLogPage(jsonLogPath, {
      runId: 'pl-large-json-redact',
      tailLines: 1,
      limit: 64,
      isTerminal: true,
    })
    expect(jsonTail.content).toContain('"token":[REDACTED],"inputTokens":42}\n')
    expect(jsonTail.content).not.toContain(jsonGhpBody)
  }, 15_000)

  it('redacts deeply nested JSON strings beyond depth 8 and escaped credentials inside >64 KiB JSON strings', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    await mkdir(join(env.stateDir, 'runs'), { recursive: true })

    // 1. Object with a token wrapped in 9 layers of JSON strings plus >64 KiB padding.
    const deepSecret = ['DeepNestedSecret', '998877665544'].join('_')
    let wrappedObj = JSON.stringify({ token: deepSecret })
    for (let i = 0; i < 8; i++) {
      wrappedObj = JSON.stringify({ nested: wrappedObj })
    }
    const deepObjLine = JSON.stringify({ pad: 'p'.repeat(70_000), nested: wrappedObj })
    expect(deepObjLine.length).toBeGreaterThan(64 * 1024)

    const redactedDeepObj = await redactDiagnosticLineAsync(deepObjLine)
    expect(redactedDeepObj).not.toContain(deepSecret)
    expect(redactedDeepObj).not.toContain(deepSecret.slice(0, 10))
    expect(redactedDeepObj).toContain('[REDACTED]')

    // Also verify 10 layers of array-wrapped JSON strings plus >64 KiB padding.
    const deepArraySecret = ['DeepArraySecret', '112233445566'].join('_')
    let wrappedArr = JSON.stringify({ token: deepArraySecret })
    for (let i = 0; i < 9; i++) {
      wrappedArr = JSON.stringify([wrappedArr])
    }
    const deepArrLine = JSON.stringify({ pad: 'q'.repeat(70_000), items: wrappedArr })
    const redactedDeepArr = await redactDiagnosticLineAsync(deepArrLine)
    expect(redactedDeepArr).not.toContain(deepArraySecret)
    expect(redactedDeepArr).toContain('[REDACTED]')

    // 2. Escaped credentials in >64 KiB JSON strings (ghp\u005f, Bearer separator escapes, JWT prefix/dot escapes).
    const escapedGhpBody = ['EscapedGhpVal', '0123456789abcdef'].join('')
    const escapedBearerBody = ['EscapedBearerVal', 'fedcba9876543210'].join('_')
    const escapedTabBearerBody = ['TabBearerVal', '1234567890abcdef'].join('_')
    const escapedAuthBody = ['EscAuthVal', '77665544'].join('_')
    const escapedJwtHeader = 'eyJhbGciOiJIUzI1NiJ9'
    const escapedJwtPayload = 'eyJzdWIiOiIxMjM0NTY3ODkwIn0'
    const escapedJwtSig = ['EscJwtSig', '5544332211'].join('_')

    const escapedCredJsonLine = `{"pad":"${'x'.repeat(70_000)}",`
      + `"ghpMsg":"prefix ghp\\u005f${escapedGhpBody} suffix",`
      + `"bearerSpaceMsg":"Bearer\\u0020${escapedBearerBody}",`
      + `"bearerTabMsg":"Bearer\\t${escapedTabBearerBody}",`
      + `"headerMsg":"Authorization:\\u0020Bearer\\u0020${escapedAuthBody}",`
      + `"jwtPrefixMsg":"ey\\u004a${escapedJwtHeader.slice(3)}.${escapedJwtPayload}.${escapedJwtSig}",`
      + `"jwtDotMsg":"${escapedJwtHeader}\\u002e${escapedJwtPayload}\\u002e${escapedJwtSig}"}`
    expect(escapedCredJsonLine.length).toBeGreaterThan(64 * 1024)

    const redactedEscaped = await redactDiagnosticLineAsync(escapedCredJsonLine)
    for (const secretFragment of [
      escapedGhpBody,
      escapedGhpBody.slice(0, 10),
      escapedBearerBody,
      escapedBearerBody.slice(0, 10),
      escapedTabBearerBody,
      escapedTabBearerBody.slice(0, 10),
      escapedAuthBody,
      escapedJwtSig,
      escapedJwtHeader,
      escapedJwtPayload,
    ]) {
      expect(redactedEscaped, `leaked ${secretFragment}`).not.toContain(secretFragment)
    }
    expect(redactedEscaped).toContain('"ghpMsg":"prefix [REDACTED] suffix"')
    expect(redactedEscaped).toContain('"bearerSpaceMsg":"Bearer [REDACTED]"')
    expect(redactedEscaped).toContain('"bearerTabMsg":"Bearer [REDACTED]"')
    expect(redactedEscaped).toContain('"headerMsg":"Authorization: [REDACTED]')
    expect(redactedEscaped).toContain('"jwtPrefixMsg":"[REDACTED]"')
    expect(redactedEscaped).toContain('"jwtDotMsg":"[REDACTED]"')

    // Also verify short (<= 64 KiB) JSON lines with the same escapes do not leak.
    const shortEscapedJsonLine = `{"ghpMsg":"ghp\\u005f${escapedGhpBody}",`
      + `"bearerTabMsg":"Bearer\\t${escapedTabBearerBody}",`
      + `"jwtPrefixMsg":"ey\\u004a${escapedJwtHeader.slice(3)}.${escapedJwtPayload}.${escapedJwtSig}"}`
    expect(shortEscapedJsonLine.length).toBeLessThan(64 * 1024)
    const redactedShortEscaped = await redactDiagnosticLineAsync(shortEscapedJsonLine)
    expect(redactedShortEscaped).not.toContain(escapedGhpBody)
    expect(redactedShortEscaped).not.toContain(escapedTabBearerBody)
    expect(redactedShortEscaped).not.toContain(escapedJwtSig)

    // 3. End-to-end readPipelineLogPage with prefix-skipping offsets and tailLines over both lines.
    const logPath = join(env.stateDir, 'runs', 'pl-nested-escaped-json.log')
    await writeFile(logPath, `${deepObjLine}\n${escapedCredJsonLine}\n`, 'utf8')

    const rawBuf = Buffer.from(`${deepObjLine}\n${escapedCredJsonLine}\n`, 'utf8')
    const craftedOffsets = [
      rawBuf.indexOf(deepSecret),
      rawBuf.indexOf(escapedGhpBody),
      rawBuf.indexOf(escapedBearerBody),
      rawBuf.indexOf(escapedTabBearerBody),
      rawBuf.indexOf(escapedJwtSig),
    ]
    for (const targetOffset of craftedOffsets) {
      expect(targetOffset).toBeGreaterThan(0)
      const page = await readPipelineLogPage(logPath, {
        runId: 'pl-nested-escaped-json',
        offset: targetOffset,
        limit: 64,
        isTerminal: true,
      })
      expect(validateLogsResult(page)).toBe(true)
      for (const secretFragment of [deepSecret, escapedGhpBody, escapedBearerBody, escapedTabBearerBody, escapedAuthBody, escapedJwtSig]) {
        expect(page.content).not.toContain(secretFragment)
        expect(page.content).not.toContain(secretFragment.slice(0, 10))
      }
    }

    const tail = await readPipelineLogPage(logPath, {
      runId: 'pl-nested-escaped-json',
      tailLines: 2,
      limit: 512,
      isTerminal: true,
    })
    expect(validateLogsResult(tail)).toBe(true)
    for (const secretFragment of [deepSecret, escapedGhpBody, escapedBearerBody, escapedTabBearerBody, escapedAuthBody, escapedJwtSig]) {
      expect(tail.content).not.toContain(secretFragment)
    }
  })

  it('yields cooperatively while joining near-20 MiB densely escaped JSON strings without event-loop stalls', async () => {
    const measureRedactionLag = async (line: string) => {
      const histogram = monitorEventLoopDelay({ resolution: 1 })
      histogram.enable()
      const intervalMs = 5
      let maxTimerDelayMs = 0
      let timerSamples = 0
      let lastTick = performance.now()
      const timer = setInterval(() => {
        const now = performance.now()
        const delay = Math.max(0, now - lastTick - intervalMs)
        if (delay > maxTimerDelayMs) maxTimerDelayMs = delay
        lastTick = now
        timerSamples++
      }, intervalMs)

      await new Promise<void>((resolve) => setImmediate(resolve))
      lastTick = performance.now()
      histogram.reset()

      let redacted: string
      try {
        redacted = await redactDiagnosticLineAsync(line)
      } finally {
        clearInterval(timer)
        histogram.disable()
      }

      return {
        redacted,
        maxLagMs: histogram.max / 1e6,
        maxTimerDelayMs,
        timerSamples,
      }
    }

    // Near-20 MiB JSON line whose string contains ~6.4M alternating `a\n` escapes (~12.8M raw segments
    // during unescape and re-escape) followed by an escaped ghp_ credential at the tail.
    const denseSecretBody = ['DenseEscapeGhp', '0123456789abcdef'].join('')
    const denseEscapedPayload = 'a\\n'.repeat(6_400_000)
    const denseEscapeLine = `{"message":"${denseEscapedPayload} ghp\\u005f${denseSecretBody}"}`
    expect(denseEscapeLine.length).toBeGreaterThan(18 * 1024 * 1024)
    expect(denseEscapeLine.length).toBeLessThan(20 * 1024 * 1024)

    const denseMeasure = await measureRedactionLag(denseEscapeLine)
    expect(denseMeasure.timerSamples).toBeGreaterThanOrEqual(5)
    expect(denseMeasure.maxLagMs).toBeLessThan(40)
    expect(denseMeasure.maxTimerDelayMs).toBeLessThan(40)
    expect(denseMeasure.redacted).not.toContain(denseSecretBody)
    expect(denseMeasure.redacted.endsWith(' [REDACTED]"}')).toBe(true)

    // Also test ~9.5M consecutive quote escapes (`\"`) with an escaped Bearer token at the tail.
    const denseBearerBody = ['DenseQuoteBearer', 'fedcba9876543210'].join('_')
    const denseQuoteLine = `{"message":"${'\\"'.repeat(9_500_000)} Bearer\\t${denseBearerBody}"}`
    expect(denseQuoteLine.length).toBeGreaterThan(18 * 1024 * 1024)
    expect(denseQuoteLine.length).toBeLessThan(20 * 1024 * 1024)

    const quoteMeasure = await measureRedactionLag(denseQuoteLine)
    expect(quoteMeasure.timerSamples).toBeGreaterThanOrEqual(5)
    expect(quoteMeasure.maxLagMs).toBeLessThan(40)
    expect(quoteMeasure.maxTimerDelayMs).toBeLessThan(40)
    expect(quoteMeasure.redacted).not.toContain(denseBearerBody)
    expect(quoteMeasure.redacted.endsWith(' Bearer [REDACTED]"}')).toBe(true)
  }, 15_000)

  it('redacts escaped credentials in whole-line JSON property names across sync and async paths without expanding non-JSON lines', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    await mkdir(join(env.stateDir, 'runs'), { recursive: true })

    const ghpKeyBody = ['EscapedKeyGhpVal', '0123456789abcdef'].join('')
    const nestedGhpKeyBody = ['NestedKeyGhpVal', 'fedcba9876543210'].join('')
    const bearerKeyBody = ['EscapedKeyBearer', '1234567890abcdef'].join('_')
    const authKeyBody = ['EscapedKeyAuth', '77665544'].join('_')
    const jwtHeader = 'eyJhbGciOiJIUzI1NiJ9'
    const jwtPayload = 'eyJzdWIiOiIxMjM0NTY3ODkwIn0'
    const jwtSig = ['EscKeyJwtSig', '5544332211'].join('_')
    const comboValueSecret = ['ComboSensitiveVal', '99887766'].join('_')

    // 1. Synchronous path (redactDiagnosticText and <= 64 KiB redactDiagnosticLineAsync):
    const shortGhpKeyLine = `{"ghp\\u005f${ghpKeyBody}":"ok"}`
    const shortComboKeyLine = `{"prefix-ghp\\u005f${ghpKeyBody}":"ok",`
      + `"Bearer\\u0020${bearerKeyBody}":"b",`
      + `"Authorization:\\u0020Bearer\\u0020${authKeyBody}":"a",`
      + `"ey\\u004a${jwtHeader.slice(3)}.${jwtPayload}.${jwtSig}":"j",`
      + `"token-ghp\\u005f${nestedGhpKeyBody}":"${comboValueSecret}",`
      + `"nested":${JSON.stringify(`{"ghp\\u005f${nestedGhpKeyBody}":"inner"}`)}}`
    const shortArrayKeyLine = `[{"ghp\\u005f${ghpKeyBody}":"arr"}]`

    for (const redacted of [
      redactDiagnosticText(shortGhpKeyLine),
      await redactDiagnosticLineAsync(shortGhpKeyLine),
    ]) {
      expect(redacted).toBe('{"[REDACTED]":"ok"}')
      expect(redacted).not.toContain(ghpKeyBody)
      expect(redacted).not.toContain('ghp\\u005f')
    }

    for (const redacted of [
      redactDiagnosticText(shortComboKeyLine),
      await redactDiagnosticLineAsync(shortComboKeyLine),
    ]) {
      for (const secretFragment of [
        ghpKeyBody,
        ghpKeyBody.slice(0, 10),
        nestedGhpKeyBody,
        nestedGhpKeyBody.slice(0, 10),
        bearerKeyBody,
        bearerKeyBody.slice(0, 10),
        authKeyBody,
        jwtHeader,
        jwtPayload,
        jwtSig,
        comboValueSecret,
      ]) {
        expect(redacted, `sync leaked ${secretFragment}`).not.toContain(secretFragment)
      }
      expect(redacted).toContain('"prefix-[REDACTED]":"ok"')
      expect(redacted).toContain('"Bearer [REDACTED]":"b"')
      expect(redacted).toContain('"Authorization: [REDACTED]')
      expect(redacted).toContain('"[REDACTED]":"j"')
      expect(redacted).toContain('"token-[REDACTED]":"[REDACTED]"')
      expect(redacted).toContain('"nested":"{\\"[REDACTED]\\":\\"inner\\"}"')
    }

    expect(redactDiagnosticText(shortArrayKeyLine)).toBe('[{"[REDACTED]":"arr"}]')
    expect(await redactDiagnosticLineAsync(shortArrayKeyLine)).toBe('[{"[REDACTED]":"arr"}]')

    // 2. Asynchronous path (> 64 KiB JSON lines):
    const pad = 'p'.repeat(70_000)
    const longGhpKeyLine = `{"pad":"${pad}","ghp\\u005f${ghpKeyBody}":"ok"}`
    const longComboKeyLine = `{"pad":"${pad}",`
      + `"prefix-ghp\\u005f${ghpKeyBody}":"ok",`
      + `"Bearer\\u0020${bearerKeyBody}":"b",`
      + `"Authorization:\\u0020Bearer\\u0020${authKeyBody}":"a",`
      + `"ey\\u004a${jwtHeader.slice(3)}.${jwtPayload}.${jwtSig}":"j",`
      + `"token-ghp\\u005f${nestedGhpKeyBody}":"${comboValueSecret}",`
      + `"nested":${JSON.stringify(`{"ghp\\u005f${nestedGhpKeyBody}":"inner"}`)}}`
    const longArrayKeyLine = `[{"pad":"${pad}"},{"ghp\\u005f${ghpKeyBody}":"arr"}]`
    expect(longGhpKeyLine.length).toBeGreaterThan(64 * 1024)
    expect(longComboKeyLine.length).toBeGreaterThan(64 * 1024)
    expect(longArrayKeyLine.length).toBeGreaterThan(64 * 1024)

    const redactedLongGhpKey = await redactDiagnosticLineAsync(longGhpKeyLine)
    expect(redactedLongGhpKey).toBe(`{"pad":"${pad}","[REDACTED]":"ok"}`)
    expect(redactedLongGhpKey).not.toContain(ghpKeyBody)
    expect(redactedLongGhpKey).not.toContain('ghp\\u005f')

    const redactedLongCombo = await redactDiagnosticLineAsync(longComboKeyLine)
    for (const secretFragment of [
      ghpKeyBody,
      ghpKeyBody.slice(0, 10),
      nestedGhpKeyBody,
      nestedGhpKeyBody.slice(0, 10),
      bearerKeyBody,
      bearerKeyBody.slice(0, 10),
      authKeyBody,
      jwtHeader,
      jwtPayload,
      jwtSig,
      comboValueSecret,
    ]) {
      expect(redactedLongCombo, `async leaked ${secretFragment}`).not.toContain(secretFragment)
    }
    expect(redactedLongCombo).toContain('"prefix-[REDACTED]":"ok"')
    expect(redactedLongCombo).toContain('"Bearer [REDACTED]":"b"')
    expect(redactedLongCombo).toContain('"Authorization: [REDACTED]')
    expect(redactedLongCombo).toContain('"[REDACTED]":"j"')
    expect(redactedLongCombo).toContain('"token-[REDACTED]":"[REDACTED]"')
    expect(redactedLongCombo).toContain('"nested":"{\\"[REDACTED]\\":\\"inner\\"}"')

    const redactedLongArray = await redactDiagnosticLineAsync(longArrayKeyLine)
    expect(redactedLongArray).toBe(`[{"pad":"${pad}"},{"[REDACTED]":"arr"}]`)
    expect(redactedLongArray).not.toContain(ghpKeyBody)

    // 3. Non-JSON lines with an INFO prefix must NOT be treated as JSON containers.
    const infoShortLine = `INFO {"ghp\\u005f${ghpKeyBody}":"ok"}`
    const infoLongLine = `INFO {"pad":"${pad}","ghp\\u005f${ghpKeyBody}":"ok"}`
    expect(redactDiagnosticText(infoShortLine)).toBe(infoShortLine)
    expect(await redactDiagnosticLineAsync(infoShortLine)).toBe(infoShortLine)
    expect(await redactDiagnosticLineAsync(infoLongLine)).toBe(infoLongLine)

    // 4. End-to-end readPipelineLogPage with prefix-skipping offsets and tailLines over both short and > 64 KiB lines.
    const logPath = join(env.stateDir, 'runs', 'pl-escaped-json-keys.log')
    const rawLog = `${shortGhpKeyLine}\n${longComboKeyLine}\n`
    await writeFile(logPath, rawLog, 'utf8')

    const rawBuf = Buffer.from(rawLog, 'utf8')
    const craftedOffsets = [
      rawBuf.indexOf(ghpKeyBody),
      rawBuf.lastIndexOf(ghpKeyBody),
      rawBuf.indexOf(bearerKeyBody),
      rawBuf.indexOf(authKeyBody),
      rawBuf.indexOf(jwtSig),
      rawBuf.indexOf(nestedGhpKeyBody),
      rawBuf.indexOf(comboValueSecret),
    ]
    for (const targetOffset of craftedOffsets) {
      expect(targetOffset).toBeGreaterThan(0)
      const page = await readPipelineLogPage(logPath, {
        runId: 'pl-escaped-json-keys',
        offset: targetOffset,
        limit: 64,
        isTerminal: true,
      })
      expect(validateLogsResult(page)).toBe(true)
      for (const secretFragment of [ghpKeyBody, nestedGhpKeyBody, bearerKeyBody, authKeyBody, jwtSig, comboValueSecret]) {
        expect(page.content).not.toContain(secretFragment)
        expect(page.content).not.toContain(secretFragment.slice(0, 10))
      }
    }

    const tail = await readPipelineLogPage(logPath, {
      runId: 'pl-escaped-json-keys',
      tailLines: 2,
      limit: 512,
      isTerminal: true,
    })
    expect(validateLogsResult(tail)).toBe(true)
    for (const secretFragment of [ghpKeyBody, nestedGhpKeyBody, bearerKeyBody, authKeyBody, jwtSig, comboValueSecret]) {
      expect(tail.content).not.toContain(secretFragment)
    }
  })

  it('redacts quoted credentials containing escaped quotes and backslashes across sync and async scanners', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    await mkdir(join(env.stateDir, 'runs'), { recursive: true })

    const doubleTail = ['remaining', 'secret', 'double', '9911'].join('-')
    const singleTail = ['remaining', 'secret', 'single', '8822'].join('-')
    const tripleTail = ['remaining', 'secret', 'triple', '7733'].join('-')
    const jsonTail = ['remaining', 'secret', 'json', '6644'].join('-')
    const unclosedTail = ['remaining', 'secret', 'unclosed', '5555'].join('-')

    const cases: Array<{ name: string; input: string; expected: string; secrets: string[] }> = [
      {
        name: 'prefixed double-quoted escaped quote',
        input: `INFO password="abc\\"${doubleTail}"`,
        expected: 'INFO password=[REDACTED]',
        secrets: [doubleTail],
      },
      {
        name: 'prefixed double-quoted escaped quote with trailing field',
        input: `INFO password="abc\\"${doubleTail}" user=alice`,
        expected: 'INFO password=[REDACTED] user=alice',
        secrets: [doubleTail],
      },
      {
        name: 'prefixed single-quoted escaped quote with trailing field',
        input: `INFO password='abc\\'${singleTail}' user=alice`,
        expected: 'INFO password=[REDACTED] user=alice',
        secrets: [singleTail],
      },
      {
        name: 'escaped backslash before closing double quote preserves following fields',
        input: 'INFO password="abc\\\\" user=alice',
        expected: 'INFO password=[REDACTED] user=alice',
        secrets: ['abc\\\\'],
      },
      {
        name: 'escaped backslash before closing single quote preserves following fields',
        input: "INFO password='abc\\\\' user=alice",
        expected: 'INFO password=[REDACTED] user=alice',
        secrets: ['abc\\\\'],
      },
      {
        name: 'triple backslash escapes quote and keeps scanning to real closing quote',
        input: `INFO password="abc\\\\\\"${tripleTail}" user=alice`,
        expected: 'INFO password=[REDACTED] user=alice',
        secrets: [tripleTail],
      },
      {
        name: 'triple backslash escapes single quote and keeps scanning to real closing quote',
        input: `INFO password='abc\\\\\\'${tripleTail}' user=alice`,
        expected: 'INFO password=[REDACTED] user=alice',
        secrets: [tripleTail],
      },
      {
        name: 'prefixed JSON-like payload with escaped double quote in value',
        input: `INFO {"password":"abc\\"${jsonTail}","ok":true}`,
        expected: 'INFO {"password":[REDACTED],"ok":true}',
        secrets: [jsonTail],
      },
      {
        name: 'multiple quoted credentials with escaped quotes on one line',
        input: `INFO password="a\\"${doubleTail}" token='b\\'${singleTail}' status=ok`,
        expected: 'INFO password=[REDACTED] token=[REDACTED] status=ok',
        secrets: [doubleTail, singleTail],
      },
      {
        name: 'unclosed double quote after escaped quote falls back to full token redaction',
        input: `INFO password="abc\\"${unclosedTail}`,
        expected: 'INFO password=[REDACTED]',
        secrets: [unclosedTail],
      },
    ]

    const pad = 'p'.repeat(70_000)

    for (const tc of cases) {
      // Sync path (redactDiagnosticText and short redactDiagnosticLineAsync)
      const syncOut = redactDiagnosticText(tc.input)
      const shortAsyncOut = await redactDiagnosticLineAsync(tc.input)
      expect(syncOut, `sync ${tc.name}`).toBe(tc.expected)
      expect(shortAsyncOut, `short async ${tc.name}`).toBe(tc.expected)
      for (const secret of tc.secrets) {
        expect(syncOut, `sync leaked ${secret}`).not.toContain(secret)
        expect(shortAsyncOut, `short async leaked ${secret}`).not.toContain(secret)
      }

      // Async path (> 64 KiB line forces inspectKeyValueAtSeparatorAsync)
      const longInput = `INFO pad=${pad} ${tc.input}`
      const longExpected = `INFO pad=${pad} ${tc.expected}`
      expect(longInput.length).toBeGreaterThan(64 * 1024)
      const longAsyncOut = await redactDiagnosticLineAsync(longInput)
      expect(longAsyncOut, `long async ${tc.name}`).toBe(longExpected)
      for (const secret of tc.secrets) {
        expect(longAsyncOut, `long async leaked ${secret}`).not.toContain(secret)
      }
    }

    // Long line with many consecutive escaped quotes inside a sensitive value (> 64 KiB async path)
    const denseEscapedTail = ['dense', 'escaped', 'tail', '443322'].join('-')
    const denseEscapedLine = `INFO password="${'\\"'.repeat(40_000)}${denseEscapedTail}" ok=1`
    expect(denseEscapedLine.length).toBeGreaterThan(64 * 1024)
    const denseRedacted = await redactDiagnosticLineAsync(denseEscapedLine)
    expect(denseRedacted).toBe('INFO password=[REDACTED] ok=1')
    expect(denseRedacted).not.toContain(denseEscapedTail)

    // End-to-end readPipelineLogPage check for both short and > 64 KiB escaped-quote log lines
    const logPath = join(env.stateDir, 'runs', 'pl-escaped-quote-creds.log')
    const shortLine = `INFO password="abc\\"${doubleTail}"`
    const longLine = `INFO pad=${pad} password="abc\\"${tripleTail}" user=alice`
    const rawLog = `${shortLine}\n${longLine}\n`
    await writeFile(logPath, rawLog, 'utf8')

    const rawBuf = Buffer.from(rawLog, 'utf8')
    for (const targetOffset of [rawBuf.indexOf(doubleTail), rawBuf.indexOf(tripleTail)]) {
      expect(targetOffset).toBeGreaterThan(0)
      const page = await readPipelineLogPage(logPath, {
        runId: 'pl-escaped-quote-creds',
        offset: targetOffset,
        limit: 64,
        isTerminal: true,
      })
      expect(validateLogsResult(page)).toBe(true)
      expect(page.content).not.toContain(doubleTail)
      expect(page.content).not.toContain(tripleTail)
    }
  })

  it('redacts arbitrary Authorization and Proxy-Authorization header schemes across sync and async paths', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    await mkdir(join(env.stateDir, 'runs'), { recursive: true })

    const tokenSecret = ['opaque', 'token', 'secret', '9911'].join('-')
    const apiKeySecret = ['proxy', 'apikey', 'secret', '8822'].join('-')
    const customSchemeSecret = ['custom', 'opaque', 'credential', '5150'].join('-')
    const twoFactorSecret = ['twofactor', 'opaque', 'secret', '2424'].join('-')
    const tcharSchemeSecret = ['tchar', 'scheme', 'secret', '7171'].join('-')
    const digestNonce = ['digest', 'nonce', '7733'].join('-')
    const digestResponse = ['digest', 'response', '6644'].join('-')
    const extDigestResponse = ['sensitive', 'digest', 'response', '8187'].join('-')
    const singleQuotedDigestResponse = ['sensitive', 'response', 'single', 'quote', '9090'].join('-')
    const singleQuotedSchemeSecret = ['opaque', 'credential', 'single', 'scheme', '9191'].join('-')
    const backtickParamResponse = ['sensitive', 'response', 'backtick', 'param', '9292'].join('-')
    const backtickOpaqueSecret = ['opaque', 'backtick', 'cred', '9393'].join('-')
    const singleQuotePrefixParamResponse = ['sensitive', 'response', '9494'].join('-')
    const singleQuotePrefixOpaqueTail = ['opaque', 'tail', '9595'].join('-')
    const crossCommaQuoteResponse = ['sensitive', 'response', '9696'].join('-')
    const singleQuotedParamNameResponse = ['sensitive', 'response', '9797'].join('-')
    const trailingSingleQuoteParamResponse = ['sensitive', 'response', '9898'].join('-')
    const leadingSingleQuoteSchemeResponse = ['sensitive', 'response', '9999'].join('-')
    const outerQuotedSchemeSecret = ['opaque', 'credential', 'outer', 'quoted', '1010'].join('-')
    const outerQuotedSchemeResponse = ['sensitive', 'response', 'outer', 'quoted', '1011'].join('-')
    const trailingQuoteSchemeSecret = ['opaque', 'credential', 'trailing', 'quote', '1012'].join('-')
    const trailingQuoteSchemeResponse = ['sensitive', 'response', 'trailing', 'quote', '1013'].join('-')
    const trailingSpaceBeforeQuoteSecret = ['opaque', 'credential', 'space', 'quote', '1014'].join('-')
    const trailingSpaceBeforeQuoteResponse = ['sensitive', 'response', 'space', 'quote', '1015'].join('-')
    const singleQuoteOnlyParamResponse = ['sensitive', 'response', 'single', 'quote', 'val', '1016'].join('-')
    const singleQuoteTailParamResponse = ['sensitive', 'response', 'single', 'quote', 'tail', '1017'].join('-')
    const trailingQuoteSchemeSingleQuoteParamResponse = ['sensitive', 'response', 'scheme', 'param', 'quote', '1018'].join('-')
    const trailingQuoteSchemeQuotedOpaqueSecret = ['opaque', 'credential', 'scheme', 'quoted', '1019'].join('-')
    const quoteBacktickParamResponse = ['sensitive', 'response', 'quote', 'backtick', '1020'].join('-')
    const trailingDoubleSingleQuoteParamResponse = ['sensitive', 'response', 'double', 'quote', 'tail', '1021'].join('-')
    const exactOpaqueCredential = ['opaque', 'credential'].join('-')
    const exactSensitiveResponse = ['sensitive', 'response'].join('-')
    const awsCred = [['AK', 'IAEXAMPLEKEY123456'].join(''), '20261229', 'us-east-1', 's3', 'aws4_request'].join('/')
    const awsSig = ['awssig', 'deadbeef5566778899'].join('')
    const oauthSig = ['oauthsig', '4433221100'].join('_')
    const quotedOpaque = ['quoted', 'opaque', '3322'].join('-')
    const basicB64 = ['dXNlcjpwYXNz', 'MTIzNA=='].join('')

    const cases: Array<{ name: string; input: string; expected: string; secrets: string[] }> = [
      {
        name: 'Token scheme opaque credential',
        input: `Authorization: Token ${tokenSecret}`,
        expected: 'Authorization: [REDACTED]',
        secrets: [tokenSecret],
      },
      {
        name: 'Token scheme preserves trailing fields',
        input: `request failed Authorization: Token ${tokenSecret} status=401`,
        expected: 'request failed Authorization: [REDACTED] status=401',
        secrets: [tokenSecret],
      },
      {
        name: 'Proxy-Authorization ApiKey scheme',
        input: `Proxy-Authorization: ApiKey ${apiKeySecret}`,
        expected: 'Proxy-Authorization: [REDACTED]',
        secrets: [apiKeySecret],
      },
      {
        name: 'Proxy-Authorization equals separator with ApiKey scheme',
        input: `Proxy-Authorization=ApiKey ${apiKeySecret} host=proxy.example.invalid`,
        expected: 'Proxy-Authorization=[REDACTED] host=proxy.example.invalid',
        secrets: [apiKeySecret],
      },
      {
        name: 'curl double-quoted Token header',
        input: `curl -H "Authorization: Token ${tokenSecret}" https://api.example.invalid`,
        expected: 'curl -H "Authorization: [REDACTED]" https://api.example.invalid',
        secrets: [tokenSecret],
      },
      {
        name: 'quoted opaque credential after scheme',
        input: `Authorization: Token "${quotedOpaque}" status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [quotedOpaque],
      },
      {
        name: 'Digest scheme with multiple quoted and unquoted params',
        input: `Authorization: Digest username="alice", realm="api", algorithm=SHA-256, nonce="${digestNonce}", response="${digestResponse}" status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [digestNonce, digestResponse],
      },
      {
        name: 'Digest scheme with escaped quotes inside curl header',
        input: `curl -H "Authorization: Digest username=\\"alice\\", nonce=\\"${digestNonce}\\", response=\\"${digestResponse}\\"" https://api.example.invalid`,
        expected: 'curl -H "Authorization: [REDACTED]" https://api.example.invalid',
        secrets: [digestNonce, digestResponse],
      },
      {
        name: 'AWS4-HMAC-SHA256 scheme with semicolons in SignedHeaders',
        input: `Authorization: AWS4-HMAC-SHA256 Credential=${awsCred}, SignedHeaders=host;range;x-amz-date, Signature=${awsSig}`,
        expected: 'Authorization: [REDACTED]',
        secrets: [awsCred, awsSig],
      },
      {
        name: 'AWS4-HMAC-SHA256 scheme preserves trailing semicolon-delimited fields',
        input: `Authorization: AWS4-HMAC-SHA256 Credential=${awsCred}, SignedHeaders=host;x-amz-date, Signature=${awsSig}; status=403`,
        expected: 'Authorization: [REDACTED]; status=403',
        secrets: [awsCred, awsSig],
      },
      {
        name: 'OAuth multi-param scheme',
        input: `Authorization: OAuth oauth_consumer_key="ck123", oauth_signature="${oauthSig}"`,
        expected: 'Authorization: [REDACTED]',
        secrets: [oauthSig],
      },
      {
        name: 'Basic base64 with == padding does not swallow trailing comma field',
        input: `Authorization: Basic ${basicB64}, status=401`,
        expected: 'Authorization: [REDACTED], status=401',
        secrets: [basicB64],
      },
      {
        name: 'Custom!Auth HTTP token scheme opaque credential',
        input: `Authorization: Custom!Auth ${customSchemeSecret}`,
        expected: 'Authorization: [REDACTED]',
        secrets: [customSchemeSecret],
      },
      {
        name: 'Custom!Auth scheme preserves trailing fields and single-quote wrapper',
        input: `curl -H 'Proxy-Authorization: Custom!Auth ${customSchemeSecret}' https://proxy.example.invalid`,
        expected: "curl -H 'Proxy-Authorization: [REDACTED]' https://proxy.example.invalid",
        secrets: [customSchemeSecret],
      },
      {
        name: 'digit-leading 2Factor HTTP token scheme',
        input: `Authorization: 2Factor ${twoFactorSecret} status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [twoFactorSecret],
      },
      {
        name: 'Proxy-Authorization digit-leading 2Factor scheme',
        input: `Proxy-Authorization: 2Factor ${twoFactorSecret}`,
        expected: 'Proxy-Authorization: [REDACTED]',
        secrets: [twoFactorSecret],
      },
      {
        name: 'general HTTP tchar scheme symbols',
        input: `Authorization: #Tag$1%2&3*4^5|6~7 ${tcharSchemeSecret} status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [tcharSchemeSecret],
      },
      {
        name: 'Digest scheme with RFC 8187 username* parameter and UTF-8 empty language',
        input: `Authorization: Digest username*=UTF-8''alice, realm="api", response="${extDigestResponse}"`,
        expected: 'Authorization: [REDACTED]',
        secrets: [extDigestResponse],
      },
      {
        name: 'Digest scheme with username* language tag preserves trailing fields',
        input: `Proxy-Authorization: Digest username*=UTF-8'en'alice, realm="api", response="${extDigestResponse}" status=401`,
        expected: 'Proxy-Authorization: [REDACTED] status=401',
        secrets: [extDigestResponse],
      },
      {
        name: 'Digest scheme with username* and escaped quotes inside curl header',
        input: `curl -H "Authorization: Digest username*=UTF-8''alice, realm=\\"api\\", response=\\"${extDigestResponse}\\"" https://api.example.invalid`,
        expected: 'curl -H "Authorization: [REDACTED]" https://api.example.invalid',
        secrets: [extDigestResponse],
      },
      {
        name: 'HTTP token auth param names starting with digit or symbol',
        input: `Authorization: 2Factor 2fa*=1, !token="${twoFactorSecret}", response="${extDigestResponse}" status=403`,
        expected: 'Authorization: [REDACTED] status=403',
        secrets: [twoFactorSecret, extDigestResponse],
      },
      {
        name: 'single-quoted Authorization header value stays cleanly redacted',
        input: `Authorization: 'Token ${tokenSecret}' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [tokenSecret],
      },
      {
        name: 'single-quoted opaque credential containing equals sign',
        input: `Authorization: Token '${quotedOpaque}=tail' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [quotedOpaque],
      },
      {
        name: 'single-quoted Digest header ending with unquoted param keeps closing quote',
        input: `curl -H 'Authorization: Digest username="alice", response=${extDigestResponse}' https://api.example.invalid`,
        expected: "curl -H 'Authorization: [REDACTED]' https://api.example.invalid",
        secrets: [extDigestResponse],
      },
      {
        name: 'single-quoted Digest value with RFC 8187 double single quotes redacts entire header value',
        input: `Authorization: 'Digest username*=UTF-8''alice, realm="api", response="${singleQuotedDigestResponse}"'`,
        expected: 'Authorization: [REDACTED]',
        secrets: [singleQuotedDigestResponse],
      },
      {
        name: 'single-quoted Digest value with RFC 8187 double single quotes preserves trailing fields',
        input: `Proxy-Authorization: 'Digest username*=UTF-8''alice, realm="api", response="${singleQuotedDigestResponse}"' status=401`,
        expected: 'Proxy-Authorization: [REDACTED] status=401',
        secrets: [singleQuotedDigestResponse],
      },
      {
        name: 'single-quoted Digest value with unquoted final response param preserves trailing fields',
        input: `Authorization: 'Digest username*=UTF-8''alice, realm="api", response=${singleQuotedDigestResponse}' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [singleQuotedDigestResponse],
      },
      {
        name: 'single-quoted Digest value inside curl double-quoted header preserves outer quotes',
        input: `curl -H "Authorization: 'Digest username*=UTF-8''alice, realm=\\"api\\", response=\\"${singleQuotedDigestResponse}\\"'" https://api.example.invalid`,
        expected: 'curl -H "Authorization: [REDACTED]" https://api.example.invalid',
        secrets: [singleQuotedDigestResponse],
      },
      {
        name: 'scheme name wrapped in single quotes redacts following opaque credential',
        input: `Authorization: 'Custom' ${singleQuotedSchemeSecret}`,
        expected: 'Authorization: [REDACTED]',
        secrets: [singleQuotedSchemeSecret],
      },
      {
        name: 'scheme name wrapped in single quotes preserves trailing fields',
        input: `Proxy-Authorization: 'Custom' ${singleQuotedSchemeSecret} status=401`,
        expected: 'Proxy-Authorization: [REDACTED] status=401',
        secrets: [singleQuotedSchemeSecret],
      },
      {
        name: 'scheme name containing internal single quotes redacts following credentials',
        input: `Authorization: 'Custom'Auth ${singleQuotedSchemeSecret} status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [singleQuotedSchemeSecret],
      },
      {
        name: 'scheme name wrapped in single quotes with auth params redacts response credential',
        input: `Authorization: 'Custom' identity=alice, response="${singleQuotedDigestResponse}" status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [singleQuotedDigestResponse],
      },
      {
        name: 'unquoted auth param containing backtick continues scanning to following response param',
        input: `Authorization: Custom identity=alice\`ops, response="${backtickParamResponse}"`,
        expected: 'Authorization: [REDACTED]',
        secrets: [backtickParamResponse],
      },
      {
        name: 'unquoted auth param containing backtick preserves trailing fields',
        input: `Proxy-Authorization: Custom identity=alice\`ops, response="${backtickParamResponse}" status=401`,
        expected: 'Proxy-Authorization: [REDACTED] status=401',
        secrets: [backtickParamResponse],
      },
      {
        name: 'unquoted auth param containing backtick after earlier backticks on line still redacts response',
        input: `tag=\`build\` Authorization: Custom identity=alice\`ops, response="${backtickParamResponse}" status=401`,
        expected: 'tag=`build` Authorization: [REDACTED] status=401',
        secrets: [backtickParamResponse],
      },
      {
        name: 'backtick-wrapped header with internal backtick in unquoted param preserves outer backticks',
        input: `\`Authorization: Custom identity=alice\`ops, response="${backtickParamResponse}"\` status=401`,
        expected: '`Authorization: [REDACTED]` status=401',
        secrets: [backtickParamResponse],
      },
      {
        name: 'backtick-wrapped header with unquoted final response param preserves outer backticks',
        input: `\`Authorization: Custom identity=alice\`ops, response=${backtickParamResponse}\` status=401`,
        expected: '`Authorization: [REDACTED]` status=401',
        secrets: [backtickParamResponse],
      },
      {
        name: 'opaque credential containing backtick is redacted completely',
        input: `Authorization: Custom ${backtickOpaqueSecret}\`tail status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [backtickOpaqueSecret],
      },
      {
        name: 'param value starting with single quote followed by token chars continues to response param',
        input: `Authorization: Custom identity='alice'ops, response="${['sensitive', 'response'].join('-')}"`,
        expected: 'Authorization: [REDACTED]',
        secrets: [['sensitive', 'response'].join('-')],
      },
      {
        name: 'second param value starting with single quote followed by token chars continues to response param',
        input: `Authorization: Custom realm="api", identity='alice'ops, response="${singleQuotePrefixParamResponse}"`,
        expected: 'Authorization: [REDACTED]',
        secrets: [singleQuotePrefixParamResponse, ['sensitive', 'response'].join('-')],
      },
      {
        name: 'escaped single-quote-prefixed param value followed by token chars continues to response param',
        input: `curl -H "Authorization: Custom identity=\\'alice\\'ops, response=\\"${singleQuotePrefixParamResponse}\\"" https://api.example.invalid`,
        expected: 'curl -H "Authorization: [REDACTED]" https://api.example.invalid',
        secrets: [singleQuotePrefixParamResponse, ['sensitive', 'response'].join('-')],
      },
      {
        name: 'Proxy-Authorization param value starting with single quote preserves trailing fields',
        input: `Proxy-Authorization: Custom identity='alice'ops, response="${singleQuotePrefixParamResponse}" status=401`,
        expected: 'Proxy-Authorization: [REDACTED] status=401',
        secrets: [singleQuotePrefixParamResponse],
      },
      {
        name: 'param value starting with single quote after prior single quote on line still redacts response',
        input: `note='pre' Authorization: Custom identity='alice'ops, response="${singleQuotePrefixParamResponse}" status=401`,
        expected: "note='pre' Authorization: [REDACTED] status=401",
        secrets: [singleQuotePrefixParamResponse],
      },
      {
        name: 'param value starting with single quote inside outer single-quoted header value redacts response',
        input: `Authorization: 'Custom identity='alice'ops, response="${singleQuotePrefixParamResponse}"' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [singleQuotePrefixParamResponse],
      },
      {
        name: 'param value starting with single quote inside double-quoted curl header redacts response',
        input: `curl -H "Authorization: Custom identity='alice'ops, response=\\"${singleQuotePrefixParamResponse}\\"" https://api.example.invalid`,
        expected: 'curl -H "Authorization: [REDACTED]" https://api.example.invalid',
        secrets: [singleQuotePrefixParamResponse],
      },
      {
        name: 'param value with unmatched leading single quote continues as unquoted token to response param',
        input: `Authorization: Custom identity='alice, response="${singleQuotePrefixParamResponse}" note='ok'`,
        expected: "Authorization: [REDACTED] note='ok'",
        secrets: [singleQuotePrefixParamResponse],
      },
      {
        name: 'param value starting with double single quote continues as unquoted token to response param',
        input: `Authorization: Custom identity=''alice, response="${singleQuotePrefixParamResponse}" status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [singleQuotePrefixParamResponse],
      },
      {
        name: 'properly closed single-quoted param value with whitespace still advances to response param',
        input: `Authorization: Custom identity='alice bob', response="${singleQuotePrefixParamResponse}" status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [singleQuotePrefixParamResponse],
      },
      {
        name: 'opaque credential and param name starting with single quote followed by token chars redact completely',
        input: `Authorization: Token 'alice'${singleQuotePrefixOpaqueTail} status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [singleQuotePrefixOpaqueTail],
      },
      {
        name: 'param name starting with single quote followed by token chars continues to response param',
        input: `Authorization: Custom 'id'x=alice, response="${singleQuotePrefixParamResponse}" status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [singleQuotePrefixParamResponse],
      },
      {
        name: 'leading single quote in unquoted param value does not cross comma into double-quoted param apostrophe',
        input: `Authorization: Custom identity='alice, realm="users' group", response="${exactSensitiveResponse}"`,
        expected: 'Authorization: [REDACTED]',
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'leading single quote in unquoted param value across comma preserves trailing fields',
        input: `Authorization: Custom identity='alice, realm="users' group", response="${crossCommaQuoteResponse}" status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [crossCommaQuoteResponse],
      },
      {
        name: 'leading single quote in unquoted param value across comma inside curl escaped quotes',
        input: `curl -H "Authorization: Custom identity=\\'alice, realm=\\"users\\' group\\", response=\\"${crossCommaQuoteResponse}\\"" https://api.example.invalid`,
        expected: 'curl -H "Authorization: [REDACTED]" https://api.example.invalid',
        secrets: [crossCommaQuoteResponse],
      },
      {
        name: 'leading single quote in unquoted param value across comma inside single-quoted wrapper',
        input: `Authorization: 'Custom identity='alice, realm="users' group", response="${crossCommaQuoteResponse}"' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [crossCommaQuoteResponse],
      },
      {
        name: 'single-quote-prefixed param name with trailing single quote continues past comma to response param',
        input: `Proxy-Authorization: Custom 'id=alice', response="${exactSensitiveResponse}"`,
        expected: 'Proxy-Authorization: [REDACTED]',
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'single-quote-prefixed param name with trailing single quote preserves trailing fields',
        input: `Proxy-Authorization: Custom 'id=alice', response="${singleQuotedParamNameResponse}" status=401`,
        expected: 'Proxy-Authorization: [REDACTED] status=401',
        secrets: [singleQuotedParamNameResponse],
      },
      {
        name: 'single-quote-prefixed param name after prior single quote continues past comma to response param',
        input: `note='pre' Proxy-Authorization: Custom 'id=alice', response="${singleQuotedParamNameResponse}" status=401`,
        expected: "note='pre' Proxy-Authorization: [REDACTED] status=401",
        secrets: [singleQuotedParamNameResponse],
      },
      {
        name: 'single-quote-prefixed param name with space before comma after prior single quote still redacts response',
        input: `note='pre' Proxy-Authorization: Custom 'id=alice' , response="${singleQuotedParamNameResponse}" status=401`,
        expected: "note='pre' Proxy-Authorization: [REDACTED] status=401",
        secrets: [singleQuotedParamNameResponse],
      },
      {
        name: 'single-quote-prefixed param name inside outer single-quoted header wrapper redacts response param',
        input: `Proxy-Authorization: 'Custom 'id=alice', response="${singleQuotedParamNameResponse}"' status=401`,
        expected: 'Proxy-Authorization: [REDACTED] status=401',
        secrets: [singleQuotedParamNameResponse],
      },
      {
        name: 'single-quote-prefixed param name inside curl double-quoted header redacts response param',
        input: `curl -H "Proxy-Authorization: Custom 'id=alice', response=\\"${singleQuotedParamNameResponse}\\"" https://proxy.example.invalid`,
        expected: 'curl -H "Proxy-Authorization: [REDACTED]" https://proxy.example.invalid',
        secrets: [singleQuotedParamNameResponse],
      },
      {
        name: 'trailing single quote in param value after prior closed single-quoted field continues across space before comma',
        input: `note='pre' Authorization: Custom identity=alice' , response="${exactSensitiveResponse}"`,
        expected: "note='pre' Authorization: [REDACTED]",
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'trailing single quote in param value after prior closed single-quoted field preserves trailing fields',
        input: `note='pre' Proxy-Authorization: Custom identity=alice'  \t , response="${trailingSingleQuoteParamResponse}" status=401`,
        expected: "note='pre' Proxy-Authorization: [REDACTED] status=401",
        secrets: [trailingSingleQuoteParamResponse],
      },
      {
        name: 'trailing single quote in param value inside open outer single-quoted wrapper continues across space before comma',
        input: `msg='req Authorization: Custom identity=alice' , response="${trailingSingleQuoteParamResponse}"' status=401`,
        expected: "msg='req Authorization: [REDACTED]' status=401",
        secrets: [trailingSingleQuoteParamResponse],
      },
      {
        name: 'trailing single quote in param value with unclosed outer single quote still redacts following response param',
        input: `msg='unclosed Authorization: Custom identity=alice' , response="${trailingSingleQuoteParamResponse}"`,
        expected: "msg='unclosed Authorization: [REDACTED]",
        secrets: [trailingSingleQuoteParamResponse],
      },
      {
        name: 'trailing single quote in param value inside direct single-quoted header wrapper continues across space before comma',
        input: `curl -H 'Authorization: Custom identity=alice' , response="${trailingSingleQuoteParamResponse}"' https://api.example.invalid`,
        expected: "curl -H 'Authorization: [REDACTED]' https://api.example.invalid",
        secrets: [trailingSingleQuoteParamResponse],
      },
      {
        name: 'trailing single quote in param value after apostrophe in prose continues to response param',
        input: `WARN couldn't verify Authorization: Custom identity=alice' , response="${trailingSingleQuoteParamResponse}" status=401`,
        expected: "WARN couldn't verify Authorization: [REDACTED] status=401",
        secrets: [trailingSingleQuoteParamResponse],
      },
      {
        name: 'trailing single quote in param value after closed single-quoted field without trailing comma redacts trailing quote',
        input: `note='pre' Authorization: Custom identity=alice' status=401`,
        expected: "note='pre' Authorization: [REDACTED] status=401",
        secrets: [],
      },
      {
        name: 'trailing backtick in param value after prior closed backtick field continues across space before comma',
        input: `tag=\`pre\` Authorization: Custom identity=alice\` , response="${trailingSingleQuoteParamResponse}" status=401`,
        expected: 'tag=`pre` Authorization: [REDACTED] status=401',
        secrets: [trailingSingleQuoteParamResponse],
      },
      {
        name: 'trailing backtick in param value inside backtick-wrapped header continues across space before comma',
        input: `\`Authorization: Custom identity=alice\` , response="${trailingSingleQuoteParamResponse}"\` status=401`,
        expected: '`Authorization: [REDACTED]` status=401',
        secrets: [trailingSingleQuoteParamResponse],
      },
      {
        name: 'leading single-quote scheme with trailing single-quote param continues past comma to response param',
        input: `Authorization: 'Custom identity=alice', response="${exactSensitiveResponse}"`,
        expected: 'Authorization: [REDACTED]',
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'leading single-quote scheme with space before comma preserves trailing fields',
        input: `Proxy-Authorization: 'Custom identity=alice' , response="${leadingSingleQuoteSchemeResponse}" status=401`,
        expected: 'Proxy-Authorization: [REDACTED] status=401',
        secrets: [leadingSingleQuoteSchemeResponse],
      },
      {
        name: 'leading single-quote scheme preserves prior and trailing single-quoted fields',
        input: `note='pre' Authorization: 'Custom identity=alice', response="${leadingSingleQuoteSchemeResponse}" note='ok'`,
        expected: "note='pre' Authorization: [REDACTED] note='ok'",
        secrets: [leadingSingleQuoteSchemeResponse],
      },
      {
        name: 'leading single-quote scheme without closing quote before comma preserves trailing single-quoted field',
        input: `Authorization: 'Custom identity=alice, response="${leadingSingleQuoteSchemeResponse}" note='ok'`,
        expected: "Authorization: [REDACTED] note='ok'",
        secrets: [leadingSingleQuoteSchemeResponse],
      },
      {
        name: 'leading single-quote scheme inside curl double-quoted header preserves outer quotes',
        input: `curl -H "Authorization: 'Custom identity=alice', response=\\"${leadingSingleQuoteSchemeResponse}\\"" https://api.example.invalid`,
        expected: 'curl -H "Authorization: [REDACTED]" https://api.example.invalid',
        secrets: [leadingSingleQuoteSchemeResponse],
      },
      {
        name: 'leading single-quote scheme inside curl single-quoted header preserves outer quotes',
        input: `curl -H 'Authorization: 'Custom identity=alice', response="${leadingSingleQuoteSchemeResponse}"' https://api.example.invalid`,
        expected: "curl -H 'Authorization: [REDACTED]' https://api.example.invalid",
        secrets: [leadingSingleQuoteSchemeResponse],
      },
      {
        name: 'leading single-quote scheme inside open single-quoted message preserves outer closing quote',
        input: `msg='req Authorization: 'Custom identity=alice', response="${leadingSingleQuoteSchemeResponse}"' status=401`,
        expected: "msg='req Authorization: [REDACTED]' status=401",
        secrets: [leadingSingleQuoteSchemeResponse],
      },
      {
        name: 'leading single-quote scheme inside unclosed outer single-quoted message still redacts response',
        input: `msg='unclosed Authorization: 'Custom identity=alice', response="${leadingSingleQuoteSchemeResponse}"`,
        expected: "msg='unclosed Authorization: [REDACTED]",
        secrets: [leadingSingleQuoteSchemeResponse],
      },
      {
        name: 'leading single-quote scheme with single-quote-prefixed param name continues to response param',
        input: `Authorization: 'Custom 'id=alice', response="${leadingSingleQuoteSchemeResponse}" status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [leadingSingleQuoteSchemeResponse],
      },
      {
        name: 'leading single-quote scheme with apostrophe inside double-quoted realm continues to response param',
        input: `Authorization: 'Custom identity=alice, realm="users' group", response="${leadingSingleQuoteSchemeResponse}" status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [leadingSingleQuoteSchemeResponse],
      },
      {
        name: 'outer single-quoted wrapper where first param also ends in single quote consumes outer closing quote',
        input: `Authorization: 'Custom identity=alice', response="${leadingSingleQuoteSchemeResponse}"' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [leadingSingleQuoteSchemeResponse],
      },
      {
        name: 'leading backtick scheme with trailing backtick param continues past comma to response param',
        input: `Authorization: \`Custom identity=alice\`, response="${leadingSingleQuoteSchemeResponse}" status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [leadingSingleQuoteSchemeResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quoted Custom scheme redacts opaque credential',
        input: `'Authorization: 'Custom' ${exactOpaqueCredential}'`,
        expected: "'Authorization: [REDACTED]'",
        secrets: [exactOpaqueCredential],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with single-quoted Custom scheme redacts opaque credential',
        input: `'Proxy-Authorization: 'Custom' ${exactOpaqueCredential}'`,
        expected: "'Proxy-Authorization: [REDACTED]'",
        secrets: [exactOpaqueCredential],
      },
      {
        name: 'outer single-quoted Authorization with single-quoted Custom scheme preserves trailing fields',
        input: `curl -H 'Authorization: 'Custom' ${outerQuotedSchemeSecret}' https://api.example.invalid`,
        expected: "curl -H 'Authorization: [REDACTED]' https://api.example.invalid",
        secrets: [outerQuotedSchemeSecret],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with single-quoted Custom scheme preserves trailing fields',
        input: `curl -H 'Proxy-Authorization: 'Custom' ${outerQuotedSchemeSecret}' https://proxy.example.invalid`,
        expected: "curl -H 'Proxy-Authorization: [REDACTED]' https://proxy.example.invalid",
        secrets: [outerQuotedSchemeSecret],
      },
      {
        name: 'outer single-quoted Authorization with single-quoted Custom scheme and auth params redacts response',
        input: `'Authorization: 'Custom' identity=alice, response="${outerQuotedSchemeResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [outerQuotedSchemeResponse],
      },
      {
        name: 'outer single-quoted Authorization with internal and trailing single quotes in scheme redacts credential',
        input: `'Authorization: 'Custom'Auth' ${outerQuotedSchemeSecret}' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [outerQuotedSchemeSecret],
      },
      {
        name: 'outer single-quoted Authorization with mid-and-trailing single quotes in scheme redacts credential',
        input: `'Authorization: Custom'Auth' ${outerQuotedSchemeSecret}' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [outerQuotedSchemeSecret],
      },
      {
        name: 'outer backtick-wrapped Authorization with backtick-wrapped Custom scheme redacts credential',
        input: `\`Authorization: \`Custom\` ${outerQuotedSchemeSecret}\` status=401`,
        expected: '`Authorization: [REDACTED]` status=401',
        secrets: [outerQuotedSchemeSecret],
      },
      {
        name: 'single-quoted Authorization value wrapping single-quoted Custom scheme redacts credential',
        input: `Authorization: ''Custom' ${outerQuotedSchemeSecret}' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [outerQuotedSchemeSecret],
      },
      {
        name: 'single-quoted Authorization value wrapping single-quoted Custom scheme and params redacts response',
        input: `Authorization: ''Custom' identity=alice, response="${outerQuotedSchemeResponse}"' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [outerQuotedSchemeResponse],
      },
      {
        name: 'outer single-quoted Authorization with prior and trailing single-quoted fields preserves neighbors',
        input: `note='pre' 'Authorization: 'Custom' ${outerQuotedSchemeSecret}' note='post'`,
        expected: "note='pre' 'Authorization: [REDACTED]' note='post'",
        secrets: [outerQuotedSchemeSecret],
      },
      {
        name: 'outer single-quoted Authorization with scheme only does not swallow trailing fields',
        input: `'Authorization: Token' status=401`,
        expected: "'Authorization: [REDACTED] status=401",
        secrets: [],
      },
      {
        name: 'outer single-quoted Authorization with quoted scheme only does not swallow trailing fields',
        input: `'Authorization: 'Custom'' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [],
      },
      {
        name: 'outer single-quoted Authorization with trailing-single-quote scheme redacts opaque credential',
        input: `'Authorization: Custom' ${exactOpaqueCredential}'`,
        expected: "'Authorization: [REDACTED]'",
        secrets: [exactOpaqueCredential],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with trailing-single-quote scheme redacts opaque credential',
        input: `'Proxy-Authorization: Custom' ${exactOpaqueCredential}'`,
        expected: "'Proxy-Authorization: [REDACTED]'",
        secrets: [exactOpaqueCredential],
      },
      {
        name: 'outer single-quoted Authorization with trailing-single-quote scheme preserves trailing fields',
        input: `curl -H 'Authorization: Custom' ${trailingQuoteSchemeSecret}' https://api.example.invalid`,
        expected: "curl -H 'Authorization: [REDACTED]' https://api.example.invalid",
        secrets: [trailingQuoteSchemeSecret],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with trailing-single-quote scheme preserves trailing fields',
        input: `curl -H 'Proxy-Authorization: Custom' ${trailingQuoteSchemeSecret}' https://proxy.example.invalid`,
        expected: "curl -H 'Proxy-Authorization: [REDACTED]' https://proxy.example.invalid",
        secrets: [trailingQuoteSchemeSecret],
      },
      {
        name: 'outer single-quoted Authorization with trailing-single-quote scheme and auth params redacts response',
        input: `'Authorization: Custom' identity=alice, response="${trailingQuoteSchemeResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-single-quote scheme and trailing-quote param redacts response',
        input: `'Authorization: Custom' identity=alice' , response="${trailingQuoteSchemeResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeResponse],
      },
      {
        name: 'outer single-quoted Authorization with double-trailing-quote scheme redacts opaque credential',
        input: `'Authorization: Custom'' ${trailingQuoteSchemeSecret}' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeSecret],
      },
      {
        name: 'outer single-quoted Authorization with quoted scheme ending in extra quote redacts opaque credential',
        input: `'Authorization: 'Custom'' ${trailingQuoteSchemeSecret}' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeSecret],
      },
      {
        name: 'outer backtick-wrapped Authorization with trailing-backtick scheme redacts opaque credential',
        input: `\`Authorization: Custom\` ${trailingQuoteSchemeSecret}\` status=401`,
        expected: '`Authorization: [REDACTED]` status=401',
        secrets: [trailingQuoteSchemeSecret],
      },
      {
        name: 'single-quoted Authorization value wrapping trailing-single-quote scheme redacts opaque credential',
        input: `Authorization: 'Custom' ${trailingQuoteSchemeSecret}' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [trailingQuoteSchemeSecret],
      },
      {
        name: 'outer single-quoted Authorization with trailing-single-quote scheme preserves neighboring quoted fields',
        input: `note='pre' 'Authorization: Custom' ${trailingQuoteSchemeSecret}' note='post'`,
        expected: "note='pre' 'Authorization: [REDACTED]' note='post'",
        secrets: [trailingQuoteSchemeSecret],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme only does not swallow trailing fields',
        input: `'Authorization: Custom'' status=401`,
        expected: "'Authorization: [REDACTED] status=401",
        secrets: [],
      },
      {
        name: 'outer single-quoted Authorization with scheme only does not swallow following double-quoted field',
        input: `'Authorization: Token' note="post"`,
        expected: `'Authorization: [REDACTED] note="post"`,
        secrets: [],
      },
      {
        name: 'outer single-quoted Authorization with scheme only does not swallow following unquoted URL',
        input: `curl -H 'Authorization: Token' https://api.example.invalid`,
        expected: "curl -H 'Authorization: [REDACTED] https://api.example.invalid",
        secrets: [],
      },
      {
        name: 'outer single-quoted Authorization with scheme only does not swallow following double-quoted URL',
        input: `curl -H 'Authorization: Token' "https://api.example.invalid"`,
        expected: `curl -H 'Authorization: [REDACTED] "https://api.example.invalid"`,
        secrets: [],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and space before closing quote redacts opaque credential',
        input: `'Authorization: Custom' ${exactOpaqueCredential} '`,
        expected: "'Authorization: [REDACTED] '",
        secrets: [exactOpaqueCredential],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with trailing-quote scheme and space before closing quote redacts opaque credential',
        input: `'Proxy-Authorization: Custom' ${exactOpaqueCredential} '`,
        expected: "'Proxy-Authorization: [REDACTED] '",
        secrets: [exactOpaqueCredential],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and tabs/spaces before closing quote preserves trailing fields',
        input: `curl -H 'Authorization: Custom' ${trailingSpaceBeforeQuoteSecret}  \t ' https://api.example.invalid`,
        expected: "curl -H 'Authorization: [REDACTED]  \t ' https://api.example.invalid",
        secrets: [trailingSpaceBeforeQuoteSecret],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with trailing-quote scheme and space before closing quote preserves trailing fields',
        input: `note='pre' 'Proxy-Authorization: Custom' ${trailingSpaceBeforeQuoteSecret} ' note='post'`,
        expected: "note='pre' 'Proxy-Authorization: [REDACTED] ' note='post'",
        secrets: [trailingSpaceBeforeQuoteSecret],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme, params, and space before closing quote redacts response',
        input: `'Authorization: Custom' identity=alice, response="${trailingSpaceBeforeQuoteResponse}" ' status=401`,
        expected: "'Authorization: [REDACTED] ' status=401",
        secrets: [trailingSpaceBeforeQuoteResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme, trailing-quote param, and space before closing quote redacts response',
        input: `'Authorization: Custom' identity=alice' , response="${trailingSpaceBeforeQuoteResponse}" ' status=401`,
        expected: "'Authorization: [REDACTED] ' status=401",
        secrets: [trailingSpaceBeforeQuoteResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote param and space before closing quote redacts response',
        input: `'Authorization: Custom identity=alice' , response="${trailingSpaceBeforeQuoteResponse}" ' status=401`,
        expected: "'Authorization: [REDACTED] ' status=401",
        secrets: [trailingSpaceBeforeQuoteResponse],
      },
      {
        name: 'outer backtick-wrapped Authorization with trailing-backtick scheme and space before closing backtick redacts credential',
        input: `\`Authorization: Custom\` ${trailingSpaceBeforeQuoteSecret} \` status=401`,
        expected: '`Authorization: [REDACTED] ` status=401',
        secrets: [trailingSpaceBeforeQuoteSecret],
      },
      {
        name: 'single-quoted Authorization value wrapping trailing-quote scheme and space before closing quote redacts credential',
        input: `Authorization: 'Custom' ${trailingSpaceBeforeQuoteSecret} ' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [trailingSpaceBeforeQuoteSecret],
      },
      {
        name: 'double-quoted Authorization value with space before closing quote redacts credential',
        input: `Authorization: "Token ${trailingSpaceBeforeQuoteSecret} " status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [trailingSpaceBeforeQuoteSecret],
      },
      {
        name: 'outer single-quoted Authorization with scheme only does not swallow token before next opening quote',
        input: `'Authorization: Token' foo 'bar'`,
        expected: "'Authorization: [REDACTED] foo 'bar'",
        secrets: [],
      },
      {
        name: 'already redacted outer single-quoted Authorization with trailing space stays idempotent',
        input: "'Authorization: [REDACTED] ' status=401",
        expected: "'Authorization: [REDACTED] ' status=401",
        secrets: [],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-only param value redacts following response param',
        input: `'Authorization: Custom identity=', response="${exactSensitiveResponse}"'`,
        expected: "'Authorization: [REDACTED]'",
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with single-quote-only param value redacts following response param',
        input: `'Proxy-Authorization: Custom identity=', response="${exactSensitiveResponse}"'`,
        expected: "'Proxy-Authorization: [REDACTED]'",
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-only param value preserves trailing fields',
        input: `curl -H 'Authorization: Custom identity=', response="${singleQuoteOnlyParamResponse}"' https://api.example.invalid`,
        expected: "curl -H 'Authorization: [REDACTED]' https://api.example.invalid",
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with single-quote-only param value preserves neighboring quoted fields',
        input: `note='pre' 'Proxy-Authorization: Custom identity=', response="${singleQuoteOnlyParamResponse}"' note='post'`,
        expected: "note='pre' 'Proxy-Authorization: [REDACTED]' note='post'",
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-only param value and whitespace before comma redacts response',
        input: `'Authorization: Custom identity='  \t , response="${singleQuoteOnlyParamResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-only param value and space before closing quote redacts response',
        input: `'Authorization: Custom identity=', response="${singleQuoteOnlyParamResponse}" ' status=401`,
        expected: "'Authorization: [REDACTED] ' status=401",
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-only second param redacts following response param',
        input: `'Authorization: Custom realm="api", identity=', response="${singleQuoteOnlyParamResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with consecutive single-quote-only params redacts following response param',
        input: `'Authorization: Custom identity=', identity2=', response="${singleQuoteOnlyParamResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing single-quote-only param preserves closing quote and redacts response',
        input: `'Authorization: Custom identity=', response="${singleQuoteOnlyParamResponse}", tail='' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and trailing single-quote-only param redacts response',
        input: `'Authorization: Custom' response="${singleQuoteOnlyParamResponse}", identity='' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and single-quote-only param value redacts response',
        input: `'Authorization: Custom' identity=', response="${singleQuoteOnlyParamResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'single-quoted Authorization value wrapping single-quote-only param value redacts response',
        input: `Authorization: 'Custom identity=', response="${singleQuoteOnlyParamResponse}"' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'outer backtick-wrapped Authorization with backtick-only param value redacts following response param',
        input: `\`Authorization: Custom identity=\`, response="${singleQuoteOnlyParamResponse}"\` status=401`,
        expected: '`Authorization: [REDACTED]` status=401',
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'open outer single-quoted message with single-quote-only param value preserves outer closing quote',
        input: `msg='req Authorization: Custom identity=', response="${singleQuoteOnlyParamResponse}"' status=401`,
        expected: "msg='req Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'unclosed outer single-quoted message with single-quote-only param value still redacts response',
        input: `msg='unclosed Authorization: Custom identity=', response="${singleQuoteOnlyParamResponse}"`,
        expected: "msg='unclosed Authorization: [REDACTED]",
        secrets: [singleQuoteOnlyParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-only param and trailing single-quoted param redacts response',
        input: `'Authorization: Custom identity=', response="${exactSensitiveResponse}", tail='abc'`,
        expected: "'Authorization: [REDACTED]'",
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with single-quote-only param and trailing single-quoted param redacts response',
        input: `'Proxy-Authorization: Custom identity=', response="${exactSensitiveResponse}", tail='abc'`,
        expected: "'Proxy-Authorization: [REDACTED]'",
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-only param and trailing single-quoted param preserves trailing fields',
        input: `curl -H 'Authorization: Custom identity=', response="${singleQuoteTailParamResponse}", tail='abc' https://api.example.invalid`,
        expected: "curl -H 'Authorization: [REDACTED]' https://api.example.invalid",
        secrets: [singleQuoteTailParamResponse],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with single-quote-only param and trailing single-quoted param preserves neighboring quoted fields',
        input: `note='pre' 'Proxy-Authorization: Custom identity=', response="${singleQuoteTailParamResponse}", tail='abc' note='post'`,
        expected: "note='pre' 'Proxy-Authorization: [REDACTED]' note='post'",
        secrets: [singleQuoteTailParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-only param and double-closed trailing single-quoted param redacts response',
        input: `'Authorization: Custom identity=', response="${singleQuoteTailParamResponse}", tail='abc'' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteTailParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-only param, trailing single-quoted param, and space before closing quote redacts response',
        input: `'Authorization: Custom identity=', response="${singleQuoteTailParamResponse}", tail='abc' ' status=401`,
        expected: "'Authorization: [REDACTED] ' status=401",
        secrets: [singleQuoteTailParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-only param and multiple trailing single-quoted params redacts response',
        input: `'Authorization: Custom identity=', response="${singleQuoteTailParamResponse}", tail='abc', tail2='def' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteTailParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-only param, trailing single-quoted param, and following quoted param redacts all secrets',
        input: `'Authorization: Custom identity=', response="${singleQuoteTailParamResponse}", tail='abc', next="${exactSensitiveResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteTailParamResponse, exactSensitiveResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-only param and trailing single-quoted param preserves trailing comma status field',
        input: `'Authorization: Custom identity=', response="${singleQuoteTailParamResponse}", tail='abc', status=401`,
        expected: "'Authorization: [REDACTED]', status=401",
        secrets: [singleQuoteTailParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme, single-quote-only param, and trailing single-quoted param redacts response',
        input: `'Authorization: Custom' identity=', response="${singleQuoteTailParamResponse}", tail='abc' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteTailParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and trailing single-quoted param redacts response',
        input: `'Authorization: Custom' response="${singleQuoteTailParamResponse}", tail='abc' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteTailParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote first param and trailing single-quoted param redacts response',
        input: `'Authorization: Custom identity=alice', response="${singleQuoteTailParamResponse}", tail='abc' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteTailParamResponse],
      },
      {
        name: 'single-quoted Authorization value wrapping single-quote-only param and trailing single-quoted param redacts response',
        input: `Authorization: 'Custom identity=', response="${singleQuoteTailParamResponse}", tail='abc' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [singleQuoteTailParamResponse],
      },
      {
        name: 'open outer single-quoted message with single-quote-only param and trailing single-quoted param preserves outer closing quote',
        input: `msg='req Authorization: Custom identity=', response="${singleQuoteTailParamResponse}", tail='abc' status=401`,
        expected: "msg='req Authorization: [REDACTED]' status=401",
        secrets: [singleQuoteTailParamResponse],
      },
      {
        name: 'outer single-quoted Authorization ending at empty param before closing quote does not swallow trailing comma field',
        input: `'Authorization: Custom identity=', status=401`,
        expected: "'Authorization: [REDACTED]', status=401",
        secrets: [],
      },
      {
        name: 'outer single-quoted Authorization ending at empty param inside array literal preserves sibling element',
        input: `['Authorization: Custom identity=', 'other']`,
        expected: `['Authorization: [REDACTED]', 'other']`,
        secrets: [],
      },
      {
        name: 'outer single-quoted Authorization ending at empty param before space preserves trailing field',
        input: `'Authorization: Custom identity=' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and single-quoted first param redacts response',
        input: `'Authorization: Custom' response='${exactSensitiveResponse}'`,
        expected: "'Authorization: [REDACTED]'",
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with trailing-quote scheme and single-quoted first param redacts response',
        input: `'Proxy-Authorization: Custom' response='${exactSensitiveResponse}'`,
        expected: "'Proxy-Authorization: [REDACTED]'",
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and single-quoted first param preserves trailing URL',
        input: `curl -H 'Authorization: Custom' response='${trailingQuoteSchemeSingleQuoteParamResponse}' https://api.example.invalid`,
        expected: "curl -H 'Authorization: [REDACTED]' https://api.example.invalid",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with trailing-quote scheme and single-quoted first param preserves neighboring quoted fields',
        input: `note='pre' 'Proxy-Authorization: Custom' response='${trailingQuoteSchemeSingleQuoteParamResponse}' note='post'`,
        expected: "note='pre' 'Proxy-Authorization: [REDACTED]' note='post'",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and double-closed single-quoted first param redacts response',
        input: `'Authorization: Custom' response='${trailingQuoteSchemeSingleQuoteParamResponse}'' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme, single-quoted first param, and space before closing quote redacts response',
        input: `'Authorization: Custom' response='${trailingQuoteSchemeSingleQuoteParamResponse}' ' status=401`,
        expected: "'Authorization: [REDACTED] ' status=401",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and single-quoted first param preserves trailing comma status field',
        input: `'Authorization: Custom' response='${trailingQuoteSchemeSingleQuoteParamResponse}', status=401`,
        expected: "'Authorization: [REDACTED]', status=401",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme, single-quoted first param, and trailing single-quoted param redacts response',
        input: `'Authorization: Custom' response='${trailingQuoteSchemeSingleQuoteParamResponse}', tail='abc' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme, single-quoted first param, and double-quoted response param redacts response',
        input: `'Authorization: Custom' identity='alice', response="${trailingQuoteSchemeSingleQuoteParamResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme, spaced comma after single-quoted first param, and single-quoted response redacts response',
        input: `'Authorization: Custom' identity='alice' , response='${trailingQuoteSchemeSingleQuoteParamResponse}' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme, double-quoted first param, and single-quoted second param preserves trailing comma status field',
        input: `'Authorization: Custom' identity="alice", response='${trailingQuoteSchemeSingleQuoteParamResponse}', status=401`,
        expected: "'Authorization: [REDACTED]', status=401",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and single-quote-prefixed first param name redacts response',
        input: `'Authorization: Custom' 'response=${trailingQuoteSchemeSingleQuoteParamResponse}'`,
        expected: "'Authorization: [REDACTED]'",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with trailing-quote scheme and single-quote-prefixed first param name preserves trailing fields',
        input: `'Proxy-Authorization: Custom' 'response=${trailingQuoteSchemeSingleQuoteParamResponse}' status=401`,
        expected: "'Proxy-Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme, single-quote-prefixed first param name, and space before closing quote redacts response',
        input: `'Authorization: Custom' 'response=${trailingQuoteSchemeSingleQuoteParamResponse}' ' status=401`,
        expected: "'Authorization: [REDACTED] ' status=401",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme, single-quote-prefixed first param name, and following response param redacts response',
        input: `'Authorization: Custom' 'id=alice', response='${trailingQuoteSchemeSingleQuoteParamResponse}' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'single-quoted Authorization value wrapping trailing-quote scheme and single-quoted first param redacts response',
        input: `Authorization: 'Custom' response='${trailingQuoteSchemeSingleQuoteParamResponse}' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'open outer single-quoted message with trailing-quote scheme and single-quoted first param preserves outer closing quote',
        input: `msg='req Authorization: Custom' response='${trailingQuoteSchemeSingleQuoteParamResponse}' status=401`,
        expected: "msg='req Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and double-closed single-quoted first param before comma redacts response',
        input: `'Authorization: Custom' response='${trailingQuoteSchemeSingleQuoteParamResponse}'', status=401`,
        expected: "'Authorization: [REDACTED]', status=401",
        secrets: [trailingQuoteSchemeSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and single-quoted opaque credential redacts credential',
        input: `'Authorization: Custom' '${exactOpaqueCredential}'`,
        expected: "'Authorization: [REDACTED]'",
        secrets: [exactOpaqueCredential],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with trailing-quote scheme and single-quoted opaque credential redacts credential',
        input: `'Proxy-Authorization: Custom' '${exactOpaqueCredential}'`,
        expected: "'Proxy-Authorization: [REDACTED]'",
        secrets: [exactOpaqueCredential],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and single-quoted opaque credential preserves trailing unquoted URL',
        input: `curl -H 'Authorization: Custom' '${trailingQuoteSchemeQuotedOpaqueSecret}' https://api.example.invalid`,
        expected: "curl -H 'Authorization: [REDACTED]' https://api.example.invalid",
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and single-quoted opaque credential preserves following single-quoted URL',
        input: `curl -H 'Authorization: Custom' '${trailingQuoteSchemeQuotedOpaqueSecret}' 'https://api.example.invalid'`,
        expected: "curl -H 'Authorization: [REDACTED]' 'https://api.example.invalid'",
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with trailing-quote scheme and single-quoted opaque credential preserves neighboring quoted fields',
        input: `note='pre' 'Proxy-Authorization: Custom' '${trailingQuoteSchemeQuotedOpaqueSecret}' note='post'`,
        expected: "note='pre' 'Proxy-Authorization: [REDACTED]' note='post'",
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and double-closed single-quoted opaque credential redacts credential',
        input: `'Authorization: Custom' '${trailingQuoteSchemeQuotedOpaqueSecret}'' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme, single-quoted opaque credential, and space before closing quote redacts credential',
        input: `'Authorization: Custom' '${trailingQuoteSchemeQuotedOpaqueSecret}' ' status=401`,
        expected: "'Authorization: [REDACTED] ' status=401",
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and single-quoted opaque credential preserves trailing comma status field',
        input: `'Authorization: Custom' '${trailingQuoteSchemeQuotedOpaqueSecret}', status=401`,
        expected: "'Authorization: [REDACTED]', status=401",
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and double-closed single-quoted opaque credential before comma preserves sibling field',
        input: `['Authorization: Custom' '${trailingQuoteSchemeQuotedOpaqueSecret}'', 'other']`,
        expected: `['Authorization: [REDACTED]', 'other']`,
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and spaced single-quoted opaque credential redacts credential',
        input: `'Authorization: Custom' 'opaque ${trailingQuoteSchemeQuotedOpaqueSecret}' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and double-closed spaced single-quoted opaque credential before comma redacts credential',
        input: `'Authorization: Custom' 'opaque ${trailingQuoteSchemeQuotedOpaqueSecret}'', status=401`,
        expected: "'Authorization: [REDACTED]', status=401",
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'single-quoted Authorization value wrapping trailing-quote scheme and single-quoted opaque credential redacts credential',
        input: `Authorization: 'Custom' '${trailingQuoteSchemeQuotedOpaqueSecret}' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'single-quoted Authorization value wrapping trailing-quote scheme, single-quoted opaque credential, and space before closing quote redacts credential',
        input: `Authorization: 'Custom' '${trailingQuoteSchemeQuotedOpaqueSecret}' ' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'open outer single-quoted message with trailing-quote scheme and single-quoted opaque credential preserves outer closing quote',
        input: `msg='req Authorization: Custom' '${trailingQuoteSchemeQuotedOpaqueSecret}' status=401`,
        expected: "msg='req Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'outer single-quoted Authorization with plain scheme and single-quoted opaque credential preserves outer closing quote',
        input: `'Authorization: Custom '${trailingQuoteSchemeQuotedOpaqueSecret}' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'outer backtick-wrapped Authorization with trailing-backtick scheme and backtick-wrapped opaque credential redacts credential',
        input: `\`Authorization: Custom\` \`${trailingQuoteSchemeQuotedOpaqueSecret}\` status=401`,
        expected: '`Authorization: [REDACTED]` status=401',
        secrets: [trailingQuoteSchemeQuotedOpaqueSecret],
      },
      {
        name: 'outer single-quoted Authorization with param value containing single quote before backtick redacts response',
        input: `'Authorization: Custom identity=alice'\`ops, response="${exactSensitiveResponse}"'`,
        expected: "'Authorization: [REDACTED]'",
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with param value containing single quote before backtick redacts response',
        input: `'Proxy-Authorization: Custom identity=alice'\`ops, response="${exactSensitiveResponse}"'`,
        expected: "'Proxy-Authorization: [REDACTED]'",
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'outer single-quoted Authorization with single quote before backtick in param preserves trailing URL',
        input: `curl -H 'Authorization: Custom identity=alice'\`ops, response="${quoteBacktickParamResponse}"' https://api.example.invalid`,
        expected: "curl -H 'Authorization: [REDACTED]' https://api.example.invalid",
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with single quote before backtick in param preserves neighboring quoted fields',
        input: `note='pre' 'Proxy-Authorization: Custom identity=alice'\`ops, response="${quoteBacktickParamResponse}"' note='post'`,
        expected: "note='pre' 'Proxy-Authorization: [REDACTED]' note='post'",
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with single quote before trailing backtick before comma redacts response',
        input: `'Authorization: Custom identity=alice'\`, response="${quoteBacktickParamResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with single quote before trailing backtick and space before comma redacts response',
        input: `'Authorization: Custom identity=alice'\` , response="${quoteBacktickParamResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-prefixed value before backtick redacts response',
        input: `'Authorization: Custom identity='\`ops, response="${quoteBacktickParamResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with single-quote-wrapped prefix before backtick redacts response',
        input: `'Authorization: Custom identity='alice'\`ops, response="${quoteBacktickParamResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and single quote before backtick param redacts response',
        input: `'Authorization: Custom' identity=alice'\`ops, response="${quoteBacktickParamResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with scheme containing single quote before backtick redacts response',
        input: `'Authorization: Custom'\` identity=alice, response="${quoteBacktickParamResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with opaque credential containing single quote before backtick redacts credential',
        input: `'Authorization: Custom opaque'\`${exactOpaqueCredential}' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [exactOpaqueCredential],
      },
      {
        name: 'outer backtick wrapping single-quoted Authorization with single quote before backtick in param preserves outer wrappers',
        input: `\`'Authorization: Custom identity=alice'\`ops, response="${quoteBacktickParamResponse}"'\` status=401`,
        expected: "`'Authorization: [REDACTED]'` status=401",
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'outer backtick wrapping single-quoted Authorization with trailing single quote and backtick before comma redacts response',
        input: `\`'Authorization: Custom identity=alice'\`, response="${quoteBacktickParamResponse}"'\` status=401`,
        expected: "`'Authorization: [REDACTED]'` status=401",
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'outer backtick wrapping single-quoted Authorization with simple opaque credential preserves outer wrappers',
        input: `\`'Authorization: Token ${tokenSecret}'\` status=401`,
        expected: "`'Authorization: [REDACTED]'` status=401",
        secrets: [tokenSecret],
      },
      {
        name: 'outer backtick Authorization with param value containing backtick before single quote redacts response',
        input: `\`Authorization: Custom identity=alice\`'ops, response="${quoteBacktickParamResponse}"\``,
        expected: '`Authorization: [REDACTED]`',
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'outer single quote wrapping backtick Authorization with backtick before single quote in param preserves outer wrappers',
        input: `'\\\`Authorization: Custom identity=alice\\\`'ops, response="${quoteBacktickParamResponse}"\\\`' status=401`.replaceAll('\\`', '`'),
        expected: "'`Authorization: [REDACTED]`' status=401",
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'single-quoted Authorization value with single quote before backtick in param redacts response',
        input: `Authorization: 'Custom identity=alice'\`ops, response="${quoteBacktickParamResponse}"' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'open outer single-quoted message with single quote before backtick in param preserves closing quote',
        input: `msg='req Authorization: Custom identity=alice'\`ops, response="${quoteBacktickParamResponse}"' status=401`,
        expected: "msg='req Authorization: [REDACTED]' status=401",
        secrets: [quoteBacktickParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with speculative scan and trailing double-single-quote param before comma redacts response',
        input: `'Authorization: Custom identity=alice', response="${exactSensitiveResponse}", tail=abc'', status=401`,
        expected: "'Authorization: [REDACTED]', status=401",
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with speculative scan and trailing double-single-quote param before comma redacts response',
        input: `'Proxy-Authorization: Custom identity=alice', response="${exactSensitiveResponse}", tail=abc'', status=401`,
        expected: "'Proxy-Authorization: [REDACTED]', status=401",
        secrets: [exactSensitiveResponse],
      },
      {
        name: 'outer single-quoted Authorization with speculative scan and trailing double-single-quote param preserves array sibling',
        input: `['Authorization: Custom identity=alice', response="${trailingDoubleSingleQuoteParamResponse}", tail=abc'', 'other']`,
        expected: `['Authorization: [REDACTED]', 'other']`,
        secrets: [trailingDoubleSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Proxy-Authorization with speculative scan and trailing double-single-quote param preserves neighboring quoted fields',
        input: `note='pre' 'Proxy-Authorization: Custom identity=alice', response="${trailingDoubleSingleQuoteParamResponse}", tail=abc'' note='post'`,
        expected: "note='pre' 'Proxy-Authorization: [REDACTED]' note='post'",
        secrets: [trailingDoubleSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with speculative scan and trailing double-single-quote param at end of line redacts response',
        input: `'Authorization: Custom identity=alice', response="${trailingDoubleSingleQuoteParamResponse}", tail=abc''`,
        expected: "'Authorization: [REDACTED]'",
        secrets: [trailingDoubleSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with speculative scan and whitespace after trailing double-single-quote param before comma redacts response',
        input: `'Authorization: Custom identity=alice', response="${trailingDoubleSingleQuoteParamResponse}", tail=abc'' , status=401`,
        expected: "'Authorization: [REDACTED]' , status=401",
        secrets: [trailingDoubleSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with speculative scan and trailing triple-single-quote param before comma redacts response',
        input: `'Authorization: Custom identity=alice', response="${trailingDoubleSingleQuoteParamResponse}", tail=abc''', status=401`,
        expected: "'Authorization: [REDACTED]', status=401",
        secrets: [trailingDoubleSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with speculative scan and middle double-single-quote param redacts all secrets',
        input: `'Authorization: Custom identity=alice', response="${trailingDoubleSingleQuoteParamResponse}", mid=abc'', next="${exactSensitiveResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingDoubleSingleQuoteParamResponse, exactSensitiveResponse],
      },
      {
        name: 'outer single-quoted Authorization with RFC 8187 double-single-quote empty param before comma redacts response',
        input: `'Authorization: Digest username*=UTF-8'', response="${trailingDoubleSingleQuoteParamResponse}"' status=401`,
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [trailingDoubleSingleQuoteParamResponse],
      },
      {
        name: 'single-quoted Authorization value with RFC 8187 double-single-quote empty param before comma redacts response',
        input: `Authorization: 'Digest username*=UTF-8'', response="${trailingDoubleSingleQuoteParamResponse}"' status=401`,
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [trailingDoubleSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization without speculative quote and trailing double-single-quote param before comma preserves trailing status',
        input: `'Authorization: Custom identity=alice, response="${trailingDoubleSingleQuoteParamResponse}", tail=abc'', status=401`,
        expected: "'Authorization: [REDACTED]', status=401",
        secrets: [trailingDoubleSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with trailing-quote scheme and trailing double-single-quote param before comma redacts response',
        input: `'Authorization: Custom' response="${trailingDoubleSingleQuoteParamResponse}", tail=abc'', status=401`,
        expected: "'Authorization: [REDACTED]', status=401",
        secrets: [trailingDoubleSingleQuoteParamResponse],
      },
      {
        name: 'outer single-quoted Authorization with speculative scan and trailing double-single-quote-only param before comma redacts response',
        input: `'Authorization: Custom identity=alice', response="${trailingDoubleSingleQuoteParamResponse}", tail='', status=401`,
        expected: "'Authorization: [REDACTED]', status=401",
        secrets: [trailingDoubleSingleQuoteParamResponse],
      },
      {
        name: 'outer backtick-wrapped Authorization with speculative scan and trailing double-backtick param before comma redacts response',
        input: `\`Authorization: Custom identity=alice\`, response="${trailingDoubleSingleQuoteParamResponse}", tail=abc\`\`, status=401`,
        expected: '`Authorization: [REDACTED]`, status=401',
        secrets: [trailingDoubleSingleQuoteParamResponse],
      },
      {
        name: 'outer backtick wrapping single-quoted Authorization with speculative scan and trailing double-single-quote param redacts response',
        input: `\`'Authorization: Custom identity=alice', response="${trailingDoubleSingleQuoteParamResponse}", tail=abc''\` status=401`,
        expected: "`'Authorization: [REDACTED]'` status=401",
        secrets: [trailingDoubleSingleQuoteParamResponse],
      },
      {
        name: 'single-quoted opaque credential without equals preserves trailing comma field',
        input: `Authorization: Token '${quotedOpaque}', status=401`,
        expected: 'Authorization: [REDACTED], status=401',
        secrets: [quotedOpaque],
      },
      {
        name: 'already redacted Authorization stays idempotent',
        input: 'Authorization: [REDACTED] status=401',
        expected: 'Authorization: [REDACTED] status=401',
        secrets: [],
      },
      {
        name: 'already redacted outer single-quoted Authorization stays idempotent',
        input: "'Authorization: [REDACTED]' status=401",
        expected: "'Authorization: [REDACTED]' status=401",
        secrets: [],
      },
    ]

    const pad = 'p'.repeat(70_000)

    for (const tc of cases) {
      const syncOut = redactDiagnosticText(tc.input)
      const shortAsyncOut = await redactDiagnosticLineAsync(tc.input)
      expect(syncOut, `sync ${tc.name}`).toBe(tc.expected)
      expect(shortAsyncOut, `short async ${tc.name}`).toBe(tc.expected)
      for (const secret of tc.secrets) {
        expect(syncOut, `sync leaked ${secret}`).not.toContain(secret)
        expect(shortAsyncOut, `short async leaked ${secret}`).not.toContain(secret)
      }

      const longInput = `INFO pad=${pad} ${tc.input}`
      const longExpected = `INFO pad=${pad} ${tc.expected}`
      expect(longInput.length).toBeGreaterThan(64 * 1024)
      const longAsyncOut = await redactDiagnosticLineAsync(longInput)
      expect(longAsyncOut, `long async ${tc.name}`).toBe(longExpected)
      for (const secret of tc.secrets) {
        expect(longAsyncOut, `long async leaked ${secret}`).not.toContain(secret)
      }
    }

    // Escaped JSON string values carrying non-Bearer Authorization headers on both <= 64 KiB and > 64 KiB lines.
    const shortJsonAuth = `{"header":"Authorization:\\u0020Token\\u0020${tokenSecret}","custom":"Authorization:\\u0020Custom!Auth\\u0020${customSchemeSecret}","twofa":"Authorization: 2Factor ${twoFactorSecret}","digest":"Authorization: Digest username*=UTF-8''alice, realm=\\"api\\", response=\\"${extDigestResponse}\\"","quotedDigest":"Authorization: 'Digest username*=UTF-8''alice, realm=\\"api\\", response=\\"${singleQuotedDigestResponse}\\"'","quotedScheme":"Authorization: 'Custom' ${singleQuotedSchemeSecret}","outerQuotedScheme":"'Authorization: 'Custom' ${outerQuotedSchemeSecret}'","outerQuotedProxyScheme":"'Proxy-Authorization:\\u0020'Custom'\\u0020${exactOpaqueCredential}'","outerTrailingQuoteScheme":"'Authorization:\\u0020Custom'\\u0020${trailingQuoteSchemeSecret}'","outerTrailingQuoteProxyScheme":"'Proxy-Authorization:\\u0020Custom'\\u0020${exactOpaqueCredential}'","outerTrailingSpaceQuoteScheme":"'Authorization:\\u0020Custom'\\u0020${trailingSpaceBeforeQuoteSecret}\\u0020'","outerTrailingSpaceQuoteProxyScheme":"'Proxy-Authorization:\\u0020Custom'\\u0020${exactOpaqueCredential}\\u0020'","singleQuoteOnlyParam":"'Authorization:\\u0020Custom\\u0020identity=',\\u0020response=\\"${singleQuoteOnlyParamResponse}\\"'","singleQuoteOnlyProxyParam":"'Proxy-Authorization:\\u0020Custom\\u0020identity=',\\u0020response=\\"${exactSensitiveResponse}\\"'","singleQuoteTailParam":"'Authorization:\\u0020Custom\\u0020identity=',\\u0020response=\\"${singleQuoteTailParamResponse}\\",\\u0020tail='abc'","singleQuoteTailProxyParam":"'Proxy-Authorization:\\u0020Custom\\u0020identity=',\\u0020response=\\"${exactSensitiveResponse}\\",\\u0020tail='abc'","trailingQuoteSchemeSingleQuoteParam":"'Authorization:\\u0020Custom'\\u0020response='${trailingQuoteSchemeSingleQuoteParamResponse}'","trailingQuoteSchemeSingleQuoteProxyParam":"'Proxy-Authorization:\\u0020Custom'\\u0020response='${exactSensitiveResponse}'","trailingQuoteSchemeQuotedOpaque":"'Authorization:\\u0020Custom'\\u0020'${trailingQuoteSchemeQuotedOpaqueSecret}'","trailingQuoteSchemeQuotedProxyOpaque":"'Proxy-Authorization:\\u0020Custom'\\u0020'${exactOpaqueCredential}'","quoteBacktickParam":"'Authorization:\\u0020Custom\\u0020identity=alice'\`ops,\\u0020response=\\"${quoteBacktickParamResponse}\\"'","quoteBacktickProxyParam":"'Proxy-Authorization:\\u0020Custom\\u0020identity=alice'\`ops,\\u0020response=\\"${exactSensitiveResponse}\\"'","trailingDoubleSingleQuoteParam":"'Authorization:\\u0020Custom\\u0020identity=alice',\\u0020response=\\"${trailingDoubleSingleQuoteParamResponse}\\",\\u0020tail=abc'',\\u0020status=401","trailingDoubleSingleQuoteProxyParam":"'Proxy-Authorization:\\u0020Custom\\u0020identity=alice',\\u0020response=\\"${exactSensitiveResponse}\\",\\u0020tail=abc'',\\u0020status=401","backtickParam":"Authorization: Custom identity=alice\`ops, response=\\"${backtickParamResponse}\\"","singleQuotePrefix":"Authorization: Custom identity='alice'ops, response=\\"${singleQuotePrefixParamResponse}\\"","crossCommaQuote":"Authorization: Custom identity='alice, realm=\\"users' group\\", response=\\"${crossCommaQuoteResponse}\\"","singleQuotedParamName":"Proxy-Authorization: Custom 'id=alice', response=\\"${singleQuotedParamNameResponse}\\"","trailingSingleQuoteParam":"note='pre' Authorization: Custom identity=alice' , response=\\"${trailingSingleQuoteParamResponse}\\"","leadingSingleQuoteScheme":"Authorization: 'Custom identity=alice', response=\\"${leadingSingleQuoteSchemeResponse}\\""}`
    const longJsonAuth = `{"pad":"${pad}","header":"Authorization:\\u0020Token\\u0020${tokenSecret}","custom":"Authorization:\\u0020Custom!Auth\\u0020${customSchemeSecret}","twofa":"Authorization: 2Factor ${twoFactorSecret}","digest":"Authorization: Digest username*=UTF-8''alice, realm=\\"api\\", response=\\"${extDigestResponse}\\"","quotedDigest":"Authorization: 'Digest username*=UTF-8''alice, realm=\\"api\\", response=\\"${singleQuotedDigestResponse}\\"'","quotedScheme":"Authorization: 'Custom' ${singleQuotedSchemeSecret}","outerQuotedScheme":"'Authorization: 'Custom' ${outerQuotedSchemeSecret}'","outerQuotedProxyScheme":"'Proxy-Authorization:\\u0020'Custom'\\u0020${exactOpaqueCredential}'","outerTrailingQuoteScheme":"'Authorization:\\u0020Custom'\\u0020${trailingQuoteSchemeSecret}'","outerTrailingQuoteProxyScheme":"'Proxy-Authorization:\\u0020Custom'\\u0020${exactOpaqueCredential}'","outerTrailingSpaceQuoteScheme":"'Authorization:\\u0020Custom'\\u0020${trailingSpaceBeforeQuoteSecret}\\u0020'","outerTrailingSpaceQuoteProxyScheme":"'Proxy-Authorization:\\u0020Custom'\\u0020${exactOpaqueCredential}\\u0020'","singleQuoteOnlyParam":"'Authorization:\\u0020Custom\\u0020identity=',\\u0020response=\\"${singleQuoteOnlyParamResponse}\\"'","singleQuoteOnlyProxyParam":"'Proxy-Authorization:\\u0020Custom\\u0020identity=',\\u0020response=\\"${exactSensitiveResponse}\\"'","singleQuoteTailParam":"'Authorization:\\u0020Custom\\u0020identity=',\\u0020response=\\"${singleQuoteTailParamResponse}\\",\\u0020tail='abc'","singleQuoteTailProxyParam":"'Proxy-Authorization:\\u0020Custom\\u0020identity=',\\u0020response=\\"${exactSensitiveResponse}\\",\\u0020tail='abc'","trailingQuoteSchemeSingleQuoteParam":"'Authorization:\\u0020Custom'\\u0020response='${trailingQuoteSchemeSingleQuoteParamResponse}'","trailingQuoteSchemeSingleQuoteProxyParam":"'Proxy-Authorization:\\u0020Custom'\\u0020response='${exactSensitiveResponse}'","trailingQuoteSchemeQuotedOpaque":"'Authorization:\\u0020Custom'\\u0020'${trailingQuoteSchemeQuotedOpaqueSecret}'","trailingQuoteSchemeQuotedProxyOpaque":"'Proxy-Authorization:\\u0020Custom'\\u0020'${exactOpaqueCredential}'","quoteBacktickParam":"'Authorization:\\u0020Custom\\u0020identity=alice'\`ops,\\u0020response=\\"${quoteBacktickParamResponse}\\"'","quoteBacktickProxyParam":"'Proxy-Authorization:\\u0020Custom\\u0020identity=alice'\`ops,\\u0020response=\\"${exactSensitiveResponse}\\"'","trailingDoubleSingleQuoteParam":"'Authorization:\\u0020Custom\\u0020identity=alice',\\u0020response=\\"${trailingDoubleSingleQuoteParamResponse}\\",\\u0020tail=abc'',\\u0020status=401","trailingDoubleSingleQuoteProxyParam":"'Proxy-Authorization:\\u0020Custom\\u0020identity=alice',\\u0020response=\\"${exactSensitiveResponse}\\",\\u0020tail=abc'',\\u0020status=401","backtickParam":"Authorization: Custom identity=alice\`ops, response=\\"${backtickParamResponse}\\"","singleQuotePrefix":"Authorization: Custom identity='alice'ops, response=\\"${singleQuotePrefixParamResponse}\\"","crossCommaQuote":"Authorization: Custom identity='alice, realm=\\"users' group\\", response=\\"${crossCommaQuoteResponse}\\"","singleQuotedParamName":"Proxy-Authorization: Custom 'id=alice', response=\\"${singleQuotedParamNameResponse}\\"","trailingSingleQuoteParam":"note='pre' Authorization: Custom identity=alice' , response=\\"${trailingSingleQuoteParamResponse}\\"","leadingSingleQuoteScheme":"Authorization: 'Custom identity=alice', response=\\"${leadingSingleQuoteSchemeResponse}\\""}`
    expect(longJsonAuth.length).toBeGreaterThan(64 * 1024)

    for (const redacted of [
      redactDiagnosticText(shortJsonAuth),
      await redactDiagnosticLineAsync(shortJsonAuth),
      await redactDiagnosticLineAsync(longJsonAuth),
    ]) {
      expect(redacted).not.toContain(tokenSecret)
      expect(redacted).not.toContain(customSchemeSecret)
      expect(redacted).not.toContain(twoFactorSecret)
      expect(redacted).not.toContain(extDigestResponse)
      expect(redacted).not.toContain(singleQuotedDigestResponse)
      expect(redacted).not.toContain(singleQuotedSchemeSecret)
      expect(redacted).not.toContain(outerQuotedSchemeSecret)
      expect(redacted).not.toContain(trailingQuoteSchemeSecret)
      expect(redacted).not.toContain(trailingSpaceBeforeQuoteSecret)
      expect(redacted).not.toContain(singleQuoteOnlyParamResponse)
      expect(redacted).not.toContain(singleQuoteTailParamResponse)
      expect(redacted).not.toContain(trailingQuoteSchemeSingleQuoteParamResponse)
      expect(redacted).not.toContain(trailingQuoteSchemeQuotedOpaqueSecret)
      expect(redacted).not.toContain(quoteBacktickParamResponse)
      expect(redacted).not.toContain(trailingDoubleSingleQuoteParamResponse)
      expect(redacted).not.toContain(exactOpaqueCredential)
      expect(redacted).not.toContain(exactSensitiveResponse)
      expect(redacted).not.toContain(backtickParamResponse)
      expect(redacted).not.toContain(singleQuotePrefixParamResponse)
      expect(redacted).not.toContain(crossCommaQuoteResponse)
      expect(redacted).not.toContain(singleQuotedParamNameResponse)
      expect(redacted).not.toContain(trailingSingleQuoteParamResponse)
      expect(redacted).not.toContain(leadingSingleQuoteSchemeResponse)
      expect(redacted).toContain('"header":"Authorization: [REDACTED]"')
      expect(redacted).toContain('"custom":"Authorization: [REDACTED]"')
      expect(redacted).toContain('"twofa":"Authorization: [REDACTED]"')
      expect(redacted).toContain('"digest":"Authorization: [REDACTED]"')
      expect(redacted).toContain('"quotedDigest":"Authorization: [REDACTED]"')
      expect(redacted).toContain('"quotedScheme":"Authorization: [REDACTED]"')
      expect(redacted).toContain('"outerQuotedScheme":"\'Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"outerQuotedProxyScheme":"\'Proxy-Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"outerTrailingQuoteScheme":"\'Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"outerTrailingQuoteProxyScheme":"\'Proxy-Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"outerTrailingSpaceQuoteScheme":"\'Authorization: [REDACTED] \'"')
      expect(redacted).toContain('"outerTrailingSpaceQuoteProxyScheme":"\'Proxy-Authorization: [REDACTED] \'"')
      expect(redacted).toContain('"singleQuoteOnlyParam":"\'Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"singleQuoteOnlyProxyParam":"\'Proxy-Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"singleQuoteTailParam":"\'Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"singleQuoteTailProxyParam":"\'Proxy-Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"trailingQuoteSchemeSingleQuoteParam":"\'Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"trailingQuoteSchemeSingleQuoteProxyParam":"\'Proxy-Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"trailingQuoteSchemeQuotedOpaque":"\'Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"trailingQuoteSchemeQuotedProxyOpaque":"\'Proxy-Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"quoteBacktickParam":"\'Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"quoteBacktickProxyParam":"\'Proxy-Authorization: [REDACTED]\'"')
      expect(redacted).toContain('"trailingDoubleSingleQuoteParam":"\'Authorization: [REDACTED]\', status=401"')
      expect(redacted).toContain('"trailingDoubleSingleQuoteProxyParam":"\'Proxy-Authorization: [REDACTED]\', status=401"')
      expect(redacted).toContain('"backtickParam":"Authorization: [REDACTED]"')
      expect(redacted).toContain('"singleQuotePrefix":"Authorization: [REDACTED]"')
      expect(redacted).toContain('"crossCommaQuote":"Authorization: [REDACTED]"')
      expect(redacted).toContain('"singleQuotedParamName":"Proxy-Authorization: [REDACTED]"')
      expect(redacted).toContain('"trailingSingleQuoteParam":"note=\'pre\' Authorization: [REDACTED]"')
      expect(redacted).toContain('"leadingSingleQuoteScheme":"Authorization: [REDACTED]"')
    }

    // End-to-end readPipelineLogPage check with prefix-skipping offsets over both short and > 64 KiB lines.
    const logPath = join(env.stateDir, 'runs', 'pl-arbitrary-auth-schemes.log')
    const rawLog = [
      `Authorization: Token ${tokenSecret}`,
      `Proxy-Authorization: ApiKey ${apiKeySecret}`,
      `Authorization: Custom!Auth ${customSchemeSecret}`,
      `Authorization: 2Factor ${twoFactorSecret}`,
      `Authorization: 'Digest username*=UTF-8''alice, realm="api", response="${singleQuotedDigestResponse}"'`,
      `Authorization: 'Custom' ${singleQuotedSchemeSecret}`,
      `'Authorization: 'Custom' ${outerQuotedSchemeSecret}'`,
      `'Proxy-Authorization: 'Custom' ${exactOpaqueCredential}'`,
      `'Authorization: Custom' ${trailingQuoteSchemeSecret}'`,
      `'Proxy-Authorization: Custom' ${exactOpaqueCredential}'`,
      `'Authorization: Custom' ${trailingSpaceBeforeQuoteSecret} '`,
      `'Proxy-Authorization: Custom' ${exactOpaqueCredential} '`,
      `'Authorization: Custom identity=', response="${singleQuoteOnlyParamResponse}"'`,
      `'Proxy-Authorization: Custom identity=', response="${exactSensitiveResponse}"'`,
      `'Authorization: Custom identity=', response="${singleQuoteTailParamResponse}", tail='abc'`,
      `'Proxy-Authorization: Custom identity=', response="${exactSensitiveResponse}", tail='abc'`,
      `'Authorization: Custom' response='${trailingQuoteSchemeSingleQuoteParamResponse}'`,
      `'Proxy-Authorization: Custom' response='${exactSensitiveResponse}'`,
      `'Authorization: Custom' '${trailingQuoteSchemeQuotedOpaqueSecret}'`,
      `'Proxy-Authorization: Custom' '${exactOpaqueCredential}'`,
      `'Authorization: Custom identity=alice'\`ops, response="${quoteBacktickParamResponse}"'`,
      `'Proxy-Authorization: Custom identity=alice'\`ops, response="${exactSensitiveResponse}"'`,
      `'Authorization: Custom identity=alice', response="${trailingDoubleSingleQuoteParamResponse}", tail=abc'', status=401`,
      `'Proxy-Authorization: Custom identity=alice', response="${exactSensitiveResponse}", tail=abc'', status=401`,
      `Authorization: Custom identity=alice\`ops, response="${backtickParamResponse}"`,
      `Authorization: Custom identity='alice'ops, response="${singleQuotePrefixParamResponse}"`,
      `Authorization: Custom identity='alice, realm="users' group", response="${crossCommaQuoteResponse}"`,
      `Proxy-Authorization: Custom 'id=alice', response="${singleQuotedParamNameResponse}"`,
      `note='pre' Authorization: Custom identity=alice' , response="${trailingSingleQuoteParamResponse}"`,
      `Authorization: 'Custom identity=alice', response="${leadingSingleQuoteSchemeResponse}"`,
      `INFO pad=${pad} Authorization: Digest username*=UTF-8''alice, realm="api", response="${extDigestResponse}"`,
      `INFO pad=${pad} Authorization: 'Digest username*=UTF-8''alice, realm="api", response="${singleQuotedDigestResponse}"'`,
      `INFO pad=${pad} Authorization: 'Custom' ${singleQuotedSchemeSecret}`,
      `INFO pad=${pad} 'Authorization: 'Custom' ${outerQuotedSchemeSecret}'`,
      `INFO pad=${pad} 'Proxy-Authorization: 'Custom' ${exactOpaqueCredential}'`,
      `INFO pad=${pad} 'Authorization: Custom' ${trailingQuoteSchemeSecret}'`,
      `INFO pad=${pad} 'Proxy-Authorization: Custom' ${exactOpaqueCredential}'`,
      `INFO pad=${pad} 'Authorization: Custom' ${trailingSpaceBeforeQuoteSecret} '`,
      `INFO pad=${pad} 'Proxy-Authorization: Custom' ${exactOpaqueCredential} '`,
      `INFO pad=${pad} 'Authorization: Custom identity=', response="${singleQuoteOnlyParamResponse}"'`,
      `INFO pad=${pad} 'Proxy-Authorization: Custom identity=', response="${exactSensitiveResponse}"'`,
      `INFO pad=${pad} 'Authorization: Custom identity=', response="${singleQuoteTailParamResponse}", tail='abc'`,
      `INFO pad=${pad} 'Proxy-Authorization: Custom identity=', response="${exactSensitiveResponse}", tail='abc'`,
      `INFO pad=${pad} 'Authorization: Custom' response='${trailingQuoteSchemeSingleQuoteParamResponse}'`,
      `INFO pad=${pad} 'Proxy-Authorization: Custom' response='${exactSensitiveResponse}'`,
      `INFO pad=${pad} 'Authorization: Custom' '${trailingQuoteSchemeQuotedOpaqueSecret}'`,
      `INFO pad=${pad} 'Proxy-Authorization: Custom' '${exactOpaqueCredential}'`,
      `INFO pad=${pad} 'Authorization: Custom identity=alice'\`ops, response="${quoteBacktickParamResponse}"'`,
      `INFO pad=${pad} 'Proxy-Authorization: Custom identity=alice'\`ops, response="${exactSensitiveResponse}"'`,
      `INFO pad=${pad} 'Authorization: Custom identity=alice', response="${trailingDoubleSingleQuoteParamResponse}", tail=abc'', status=401`,
      `INFO pad=${pad} 'Proxy-Authorization: Custom identity=alice', response="${exactSensitiveResponse}", tail=abc'', status=401`,
      `INFO pad=${pad} Authorization: Custom identity=alice\`ops, response="${backtickParamResponse}"`,
      `INFO pad=${pad} Authorization: Custom identity='alice'ops, response="${singleQuotePrefixParamResponse}"`,
      `INFO pad=${pad} Authorization: Custom identity='alice, realm="users' group", response="${crossCommaQuoteResponse}"`,
      `INFO pad=${pad} Proxy-Authorization: Custom 'id=alice', response="${singleQuotedParamNameResponse}"`,
      `INFO pad=${pad} note='pre' Authorization: Custom identity=alice' , response="${trailingSingleQuoteParamResponse}"`,
      `INFO pad=${pad} Authorization: 'Custom identity=alice', response="${leadingSingleQuoteSchemeResponse}"`,
      `INFO pad=${pad} Authorization: AWS4-HMAC-SHA256 Credential=${awsCred}, SignedHeaders=host;x-amz-date, Signature=${awsSig}`,
    ].join('\n') + '\n'
    await writeFile(logPath, rawLog, 'utf8')

    const rawBuf = Buffer.from(rawLog, 'utf8')
    for (const targetOffset of [
      rawBuf.indexOf(tokenSecret),
      rawBuf.indexOf(apiKeySecret),
      rawBuf.indexOf(customSchemeSecret),
      rawBuf.indexOf(twoFactorSecret),
      rawBuf.indexOf(singleQuotedDigestResponse),
      rawBuf.lastIndexOf(singleQuotedDigestResponse),
      rawBuf.indexOf(singleQuotedSchemeSecret),
      rawBuf.lastIndexOf(singleQuotedSchemeSecret),
      rawBuf.indexOf(outerQuotedSchemeSecret),
      rawBuf.lastIndexOf(outerQuotedSchemeSecret),
      rawBuf.indexOf(trailingQuoteSchemeSecret),
      rawBuf.lastIndexOf(trailingQuoteSchemeSecret),
      rawBuf.indexOf(trailingSpaceBeforeQuoteSecret),
      rawBuf.lastIndexOf(trailingSpaceBeforeQuoteSecret),
      rawBuf.indexOf(singleQuoteOnlyParamResponse),
      rawBuf.lastIndexOf(singleQuoteOnlyParamResponse),
      rawBuf.indexOf(singleQuoteTailParamResponse),
      rawBuf.lastIndexOf(singleQuoteTailParamResponse),
      rawBuf.indexOf(trailingQuoteSchemeSingleQuoteParamResponse),
      rawBuf.lastIndexOf(trailingQuoteSchemeSingleQuoteParamResponse),
      rawBuf.indexOf(trailingQuoteSchemeQuotedOpaqueSecret),
      rawBuf.lastIndexOf(trailingQuoteSchemeQuotedOpaqueSecret),
      rawBuf.indexOf(quoteBacktickParamResponse),
      rawBuf.lastIndexOf(quoteBacktickParamResponse),
      rawBuf.indexOf(trailingDoubleSingleQuoteParamResponse),
      rawBuf.lastIndexOf(trailingDoubleSingleQuoteParamResponse),
      rawBuf.indexOf(exactOpaqueCredential),
      rawBuf.lastIndexOf(exactOpaqueCredential),
      rawBuf.indexOf(exactSensitiveResponse),
      rawBuf.lastIndexOf(exactSensitiveResponse),
      rawBuf.indexOf(backtickParamResponse),
      rawBuf.lastIndexOf(backtickParamResponse),
      rawBuf.indexOf(singleQuotePrefixParamResponse),
      rawBuf.lastIndexOf(singleQuotePrefixParamResponse),
      rawBuf.indexOf(crossCommaQuoteResponse),
      rawBuf.lastIndexOf(crossCommaQuoteResponse),
      rawBuf.indexOf(singleQuotedParamNameResponse),
      rawBuf.lastIndexOf(singleQuotedParamNameResponse),
      rawBuf.indexOf(trailingSingleQuoteParamResponse),
      rawBuf.lastIndexOf(trailingSingleQuoteParamResponse),
      rawBuf.indexOf(leadingSingleQuoteSchemeResponse),
      rawBuf.lastIndexOf(leadingSingleQuoteSchemeResponse),
      rawBuf.indexOf(extDigestResponse),
      rawBuf.indexOf(awsSig),
    ]) {
      expect(targetOffset).toBeGreaterThan(0)
      const page = await readPipelineLogPage(logPath, {
        runId: 'pl-arbitrary-auth-schemes',
        offset: targetOffset,
        limit: 64,
        isTerminal: true,
      })
      expect(validateLogsResult(page)).toBe(true)
      expect(page.content).not.toContain(tokenSecret)
      expect(page.content).not.toContain(apiKeySecret)
      expect(page.content).not.toContain(customSchemeSecret)
      expect(page.content).not.toContain(twoFactorSecret)
      expect(page.content).not.toContain(singleQuotedDigestResponse)
      expect(page.content).not.toContain(singleQuotedSchemeSecret)
      expect(page.content).not.toContain(outerQuotedSchemeSecret)
      expect(page.content).not.toContain(trailingQuoteSchemeSecret)
      expect(page.content).not.toContain(trailingSpaceBeforeQuoteSecret)
      expect(page.content).not.toContain(singleQuoteOnlyParamResponse)
      expect(page.content).not.toContain(singleQuoteTailParamResponse)
      expect(page.content).not.toContain(trailingQuoteSchemeSingleQuoteParamResponse)
      expect(page.content).not.toContain(trailingQuoteSchemeQuotedOpaqueSecret)
      expect(page.content).not.toContain(quoteBacktickParamResponse)
      expect(page.content).not.toContain(trailingDoubleSingleQuoteParamResponse)
      expect(page.content).not.toContain(exactOpaqueCredential)
      expect(page.content).not.toContain(exactSensitiveResponse)
      expect(page.content).not.toContain(backtickParamResponse)
      expect(page.content).not.toContain(singleQuotePrefixParamResponse)
      expect(page.content).not.toContain(crossCommaQuoteResponse)
      expect(page.content).not.toContain(singleQuotedParamNameResponse)
      expect(page.content).not.toContain(trailingSingleQuoteParamResponse)
      expect(page.content).not.toContain(leadingSingleQuoteSchemeResponse)
      expect(page.content).not.toContain(extDigestResponse)
      expect(page.content).not.toContain(awsSig)
    }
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
