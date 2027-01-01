import { toolRequest } from './bot-tool-transport.ts'
import { EventEmitter } from 'node:events'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname as osHostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { PIPELINE_SKIP_EXIT_CODE, type PipelineRunSummary } from '@wrenyard/protocol/pipeline'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { TicketEventBus } from '../lib/core/ticket/event-bus.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { AgentExecutor, type AgentEventListener, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import {
  pipelineFailurePrompt,
  pipelineFailureWakeKey,
  type PipelineFailureEscalation,
} from '../lib/daemon/services/bot-agents/pipeline-failure.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import {
  atomicWriteJson,
  PIPELINE_FAILURE_LOG_TAIL_MAX_CHARS,
  PipelineService,
  type BranchGitRunner,
  type PipelineSpawnFn,
  type PipelineStateFile,
} from '../lib/daemon/services/pipelines/index.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import { getWrenyardEventBus, WrenyardEventBus } from '../lib/events/event-bus.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerWorkspaceDocHandlers } from '../lib/server/handlers/workspace-doc.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

interface FakeChildRecord {
  command: string
  args: readonly string[]
  options: SpawnOptions
  child: FakeChildProcess
}

class FakeChildProcess extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  pid: number
  unreffed = false

  constructor(pid: number) {
    super()
    this.pid = pid
  }

  unref(): this {
    this.unreffed = true
    return this
  }

  kill(signal?: NodeJS.Signals | number): boolean {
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
  let nextPid = 52000
  const records: FakeChildRecord[] = []
  const spawnFn: PipelineSpawnFn = (command, args, options) => {
    const child = new FakeChildProcess(nextPid++)
    const record: FakeChildRecord = { command, args, options, child }
    records.push(record)
    onSpawn?.(record)
    return child as unknown as ChildProcess
  }
  return { spawnFn, records }
}

async function callTool(spec: AgentRunSpec, name: string, args: object, acceptsImages = false) {
  const response = await toolRequest(spec.env!.WRENYARD_BOT_TOOL_URL, {
    method: 'POST',
    headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id: crypto.randomUUID(), name, arguments: JSON.stringify(args), acceptsImages }),
  })
  const body = await response.text()
  if (!response.ok) throw new Error(body)
  return JSON.parse(body)
}

async function writeProjectFile(
  workspaceRoot: string,
  projectPath: string,
  checkoutPath: string,
  hostName: string,
  pipelinesYaml?: string,
): Promise<void> {
  const segments = projectPath.split('/')
  const name = segments[segments.length - 1]!
  const dir = join(workspaceRoot, 'projects', ...segments)
  await mkdir(dir, { recursive: true })
  const lines = [
    `name: ${name}`,
    `description: Test project ${projectPath}`,
    'hosts:',
    `  ${hostName}: ${checkoutPath}`,
  ]
  if (pipelinesYaml) {
    lines.push('automation:', '  pipelines:', pipelinesYaml)
  }
  await writeFile(join(dir, `${name}.wyproj`), `${lines.join('\n')}\n`, 'utf8')
}

async function createTempEnv() {
  const root = await mkdtemp(join(tmpdir(), 'wrenyard-pipeline-esc-'))
  const workspaceRoot = join(root, 'workspace')
  const stateRoot = join(root, 'state')
  const pipelineStateDir = join(stateRoot, 'pipelines', 'ws-esc-test')
  const checkoutPath = join(root, 'repo')
  await mkdir(workspaceRoot, { recursive: true })
  await mkdir(checkoutPath, { recursive: true })
  await mkdir(join(checkoutPath, '.git', 'refs', 'heads'), { recursive: true })
  return { root, workspaceRoot, stateRoot, pipelineStateDir, checkoutPath }
}

function createFakeGitRunner(options?: {
  branch?: string | null
  headSha?: string | null
  branchRefs?: Record<string, string>
  ancestorCode?: number
  throwOnHead?: Error
}): { gitRunner: BranchGitRunner; calls: Array<{ cwd: string; args: readonly string[] }> } {
  const calls: Array<{ cwd: string; args: readonly string[] }> = []
  const branch = options && 'branch' in options ? options.branch : 'main'
  const headSha = options && 'headSha' in options ? options.headSha : 'abcdef1234567890abcdef1234567890abcdef12'
  const gitRunner: BranchGitRunner = async (cwd, args) => {
    calls.push({ cwd, args })
    if (args[0] === 'symbolic-ref') {
      if (options?.throwOnHead) throw options.throwOnHead
      if (!branch) return { code: 1, stdout: '', stderr: '' }
      return { code: 0, stdout: `${branch}\n`, stderr: '' }
    }
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      if (options?.throwOnHead) throw options.throwOnHead
      if (!headSha) return { code: 128, stdout: '', stderr: 'fatal: ambiguous argument \'HEAD\'' }
      return { code: 0, stdout: `${headSha}\n`, stderr: '' }
    }
    if (args[0] === 'rev-parse' && args[1]?.startsWith('refs/heads/')) {
      const refBranch = args[1].slice('refs/heads/'.length)
      const sha = options?.branchRefs?.[refBranch]
      if (!sha) return { code: 128, stdout: '', stderr: `fatal: bad revision '${args[1]}'` }
      return { code: 0, stdout: `${sha}\n`, stderr: '' }
    }
    if (args[0] === 'merge-base') {
      return { code: options?.ancestorCode ?? 0, stdout: '', stderr: '' }
    }
    return { code: 1, stdout: '', stderr: `unexpected git args: ${args.join(' ')}` }
  }
  return { gitRunner, calls }
}

const tempRoots: string[] = []
const cleanupCallbacks: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.useRealTimers()
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!
    await fn().catch(() => {})
  }
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  invalidateProjectCache()
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('ST-2: PipelineService failure escalation trigger, filtering, and redacted payload', () => {
  it('redacts pipeline name, trigger reason and <=50-line log tail on attached failure even with notify=none', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'suite/portal',
      env.checkoutPath,
      hostName,
      [
        '    - id: portal-ci',
        '      name: Portal CI token=fixtureName',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      command: pnpm test',
        '      notify: none',
        '      escalate_on_failure: true',
      ].join('\n'),
    )

    const syntheticBearer = ['sk', 'live', 'escalationsecret987654'].join('-')
    const syntheticApiKey = ['ghp', 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4'].join('_')
    const escalations: PipelineFailureEscalation[] = []
    const barkCalls: unknown[] = []

    const { spawnFn } = createFakeSpawner((record) => {
      queueMicrotask(() => {
        for (let i = 1; i <= 65; i++) {
          if (i === 55) {
            record.child.stderr.write(`line-${i}: Authorization: Bearer ${syntheticBearer} api_key=${syntheticApiKey}\n`)
          } else {
            record.child.stdout.write(`line-${i}: test output ok\n`)
          }
        }
        record.child.stderr.write('FAIL tests/login.spec.ts: expected 200 received 500\n')
        record.child.emitExit(2)
      })
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.pipelineStateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      readConfig: () => ({ botAlerts: { bark: { enabled: true, url: 'https://api.day.app/key' } } }),
      sendBark: (async (input: unknown) => {
        barkCalls.push(input)
        return { ok: true as const }
      }) as never,
      spawnFn,
      gitRunner: createFakeGitRunner().gitRunner,
      eventBus: new WrenyardEventBus(),
      onFailureEscalation: (payload) => {
        escalations.push(payload)
      },
    })
    cleanupCallbacks.push(() => service.stop())
    await service.start()

    const { run } = await service.trigger({
      project: 'suite/portal',
      pipelineId: 'portal-ci',
      reason: `nightly gate Bearer ${syntheticBearer}`,
    })
    await service.waitForActiveRuns()

    // Orthogonal to notify: 'none' -> Bark did not send, escalation did trigger.
    expect(barkCalls).toHaveLength(0)
    expect(escalations).toHaveLength(1)

    const payload = escalations[0]!
    expect(payload).toMatchObject({
      pipelineKey: 'suite/portal:portal-ci',
      project: 'suite/portal',
      pipelineId: 'portal-ci',
      pipelineName: 'Portal CI token=[REDACTED]',
      runId: run.runId,
      env: 'dev-mac',
      triggerKind: 'manual',
      triggerSource: 'manual',
      triggerReason: 'nightly gate Bearer [REDACTED]',
      exitCode: 2,
      signal: null,
    })
    expect(payload.logPath).toBe(service.store.logPath(run.runId))
    const tailLines = payload.logTail.split('\n')
    expect(tailLines.length).toBeLessThanOrEqual(50)
    expect(payload.logTail).not.toContain('line-1:')
    expect(payload.logTail).not.toContain('line-15:')
    expect(payload.logTail).toContain('FAIL tests/login.spec.ts: expected 200 received 500')
    expect(payload.logTail).not.toContain(syntheticBearer)
    expect(payload.logTail).not.toContain(syntheticApiKey)
    expect(payload.logTail).toContain('[REDACTED]')
  })

  it('truncates oversized log tails after redaction', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: huge-log',
        '      name: Huge Log',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      command: pnpm test',
        '      escalate_on_failure: true',
      ].join('\n'),
    )

    const syntheticSecret = ['sk', 'test', 'oversizedsecret123456'].join('-')
    const escalations: PipelineFailureEscalation[] = []
    const { spawnFn } = createFakeSpawner((record) => {
      queueMicrotask(() => {
        for (let i = 0; i < 30; i++) {
          record.child.stdout.write(`chunk-${i} token=${syntheticSecret} ${'x'.repeat(250)}\n`)
        }
        record.child.emitExit(1)
      })
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.pipelineStateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      gitRunner: createFakeGitRunner().gitRunner,
      eventBus: new WrenyardEventBus(),
      onFailureEscalation: (payload) => { escalations.push(payload) },
    })
    cleanupCallbacks.push(() => service.stop())
    await service.start()

    await service.trigger({ project: 'demo', pipelineId: 'huge-log' })
    await service.waitForActiveRuns()

    expect(escalations).toHaveLength(1)
    expect(escalations[0]!.logTruncated).toBe(true)
    expect(escalations[0]!.logTail.length).toBeLessThanOrEqual(PIPELINE_FAILURE_LOG_TAIL_MAX_CHARS)
    expect(escalations[0]!.logTail).not.toContain(syntheticSecret)
    expect(escalations[0]!.logTail).toContain('[REDACTED]')
  })

  it('triggers escalation for detached failure, restart-reconciled detached failure, and pre-review failure', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: detached-job',
        '      name: Detached Job',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      command: pnpm deploy',
        '      detached: true',
        '      escalate_on_failure: true',
        '    - id: review-job',
        '      name: Review Job',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      review:',
        '        - security',
        '      command: pnpm release',
        '      escalate_on_failure: true',
      ].join('\n'),
    )

    // Pre-seed an unsettled detached run from a previous daemon that already wrote a failed result file.
    const reconciledRunId = 'pl-reconciled-fail-1'
    const reconciledLogPath = join(env.pipelineStateDir, 'runs', `${reconciledRunId}.log`)
    const reconciledResultPath = join(env.pipelineStateDir, 'runs', `${reconciledRunId}.result.json`)
    await mkdir(join(env.pipelineStateDir, 'runs'), { recursive: true })
    await writeFile(reconciledLogPath, 'reconciled error: build step failed\n', 'utf8')
    await atomicWriteJson(reconciledResultPath, {
      runId: reconciledRunId,
      pid: 60001,
      exitCode: 137,
      signal: null,
      finishedAt: '2026-12-26T02:00:00.000Z',
    })
    const initialRun: PipelineRunSummary = {
      runId: reconciledRunId,
      project: 'demo',
      pipelineId: 'detached-job',
      pipelineName: 'Detached Job',
      env: 'dev-mac',
      status: 'running',
      triggerType: 'branch_change',
      triggerSource: 'watch',
      triggerReason: '前进 (1111111 → 2222222)',
      branch: 'main',
      fromSha: '1111111111111111111111111111111111111111',
      toSha: '2222222222222222222222222222222222222222',
      detached: true,
      pid: 60001,
      createdAt: '2026-12-26T01:59:00.000Z',
      startedAt: '2026-12-26T01:59:01.000Z',
      logPath: reconciledLogPath,
    }
    const seedState: PipelineStateFile = {
      version: 1,
      pipelines: {},
      runs: [initialRun],
    }
    await atomicWriteJson(join(env.pipelineStateDir, 'state.json'), seedState)

    const escalations: PipelineFailureEscalation[] = []
    const syntheticToken = ['sk', 'live', 'reviewleak00112233'].join('-')

    const alivePids = new Set<number>()
    const { spawnFn } = createFakeSpawner((record) => {
      const specRaw = record.options.env?.WRENYARD_PIPELINE_DETACHED_SPEC
      if (specRaw) {
        const spec = JSON.parse(specRaw) as { runId: string; logPath: string; resultPath: string }
        alivePids.add(record.child.pid)
        queueMicrotask(() => {
          void writeFile(spec.logPath, 'detached runtime crash: ECONNREFUSED\n', 'utf8')
            .then(() =>
              atomicWriteJson(spec.resultPath, {
                runId: spec.runId,
                pid: record.child.pid,
                exitCode: 1,
                signal: null,
                finishedAt: '2026-12-26T03:00:00.000Z',
              }),
            )
            .finally(() => {
              alivePids.delete(record.child.pid)
            })
        })
      }
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.pipelineStateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      now: () => new Date('2026-12-26T03:10:00.000Z'),
      spawnFn,
      gitRunner: createFakeGitRunner().gitRunner,
      detachedPollMs: 10,
      isProcessAlive: (pid) => alivePids.has(pid),
      eventBus: new WrenyardEventBus(),
      reviewRunner: async () => ({
        verdict: {
          status: 'failed',
          checks: ['security'],
          summary: `reviewer failed with token=${syntheticToken}`,
          findings: [],
          reviewedAt: '2026-12-26T03:05:00.000Z',
        },
        error: `review runner crashed password=${syntheticToken}`,
      }),
      onFailureEscalation: (payload) => { escalations.push(payload) },
    })
    cleanupCallbacks.push(() => service.stop())
    await service.start()

    // 1. Reconciled detached run escalated immediately on startup.
    expect(escalations).toHaveLength(1)
    expect(escalations[0]).toMatchObject({
      pipelineKey: 'demo:detached-job',
      runId: reconciledRunId,
      triggerKind: 'branch_change',
      branch: 'main',
      fromSha: '1111111111111111111111111111111111111111',
      toSha: '2222222222222222222222222222222222222222',
      exitCode: 137,
      logTail: 'reconciled error: build step failed',
    })

    // 2. Live detached failure escalates when result file lands.
    const { run: detachedRun } = await service.trigger({ project: 'demo', pipelineId: 'detached-job' })
    await service.waitForActiveRuns()
    expect(escalations).toHaveLength(2)
    expect(escalations[1]).toMatchObject({
      pipelineKey: 'demo:detached-job',
      runId: detachedRun.runId,
      exitCode: 1,
      logTail: 'detached runtime crash: ECONNREFUSED',
    })

    // 3. Pre-execution review failure escalates with redacted reviewVerdict and error.
    const { run: reviewRun } = await service.trigger({ project: 'demo', pipelineId: 'review-job' })
    await service.waitForActiveRuns()
    expect(escalations).toHaveLength(3)
    expect(escalations[2]).toMatchObject({
      pipelineKey: 'demo:review-job',
      runId: reviewRun.runId,
      reviewVerdict: {
        status: 'failed',
        checks: ['security'],
      },
    })
    expect(escalations[2]!.reviewVerdict?.summary).not.toContain(syntheticToken)
    expect(escalations[2]!.reviewVerdict?.summary).toContain('[REDACTED]')
    expect(escalations[2]!.error).not.toContain(syntheticToken)
    expect(escalations[2]!.error).toContain('[REDACTED]')
  })

  it('waits for detached result exitCode instead of escalating exitCode=null during delayed result write or exit-vs-rename race', async () => {
    const realSetTimeout = globalThis.setTimeout
    const waitRealMs = (ms: number) => new Promise<void>((resolve) => {
      realSetTimeout(resolve, ms)
    })

    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T02:00:00.000Z'))

    const env = await createTempEnv()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: detached-race',
        '      name: Detached Race',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      command: pnpm deploy',
        '      detached: true',
        '      escalate_on_failure: true',
      ].join('\n'),
    )

    // Pre-seed a restart-reconciled detached run whose PID is already dead and neither result.json
    // nor a temp file is visible yet (e.g., rename completed or delayed around reconciliation).
    const runsDir = join(env.pipelineStateDir, 'runs')
    const reconciledRunId = 'pl-reconciled-delayed-result-1'
    const reconciledLogPath = join(runsDir, `${reconciledRunId}.log`)
    const reconciledResultPath = join(runsDir, `${reconciledRunId}.result.json`)
    await mkdir(runsDir, { recursive: true })
    await writeFile(reconciledLogPath, 'reconciled crash after log flush\n', 'utf8')

    const seedState: PipelineStateFile = {
      version: 1,
      pipelines: {},
      runs: [{
        runId: reconciledRunId,
        project: 'demo',
        pipelineId: 'detached-race',
        pipelineName: 'Detached Race',
        env: 'dev-mac',
        status: 'running',
        triggerType: 'manual',
        triggerSource: 'manual',
        triggerReason: '手动触发',
        detached: true,
        pid: 61001,
        createdAt: '2026-12-26T01:59:00.000Z',
        startedAt: '2026-12-26T01:59:01.000Z',
        logPath: reconciledLogPath,
      }],
    }
    await atomicWriteJson(join(env.pipelineStateDir, 'state.json'), seedState)

    const escalations: PipelineFailureEscalation[] = []
    const deadCheckCounts = new Map<number, number>()
    let spawnCount = 0
    let livePid: number | undefined
    let crashedPid: number | undefined

    let resolveLiveLogWritten!: () => void
    const liveLogWritten = new Promise<void>((resolve) => { resolveLiveLogWritten = resolve })
    let releaseLiveResultWrite!: () => void
    const liveResultGate = new Promise<void>((resolve) => { releaseLiveResultWrite = resolve })
    let resolveLiveResultWritten!: () => void
    const liveResultWritten = new Promise<void>((resolve) => { resolveLiveResultWritten = resolve })

    let resolveCrashedLogWritten!: () => void
    const crashedLogWritten = new Promise<void>((resolve) => { resolveCrashedLogWritten = resolve })

    const { spawnFn } = createFakeSpawner((record) => {
      const specRaw = record.options.env?.WRENYARD_PIPELINE_DETACHED_SPEC
      if (!specRaw) return
      const spec = JSON.parse(specRaw) as { runId: string; logPath: string; resultPath: string }
      spawnCount += 1
      if (spawnCount === 1) {
        livePid = record.child.pid
        // Write log first and hold result.json behind an explicit sync gate so we can assert
        // multiple dead-PID polls do NOT escalate exitCode: null before result.json lands.
        void writeFile(spec.logPath, 'detached runtime crash: ECONNREFUSED\n', 'utf8')
          .then(async () => {
            resolveLiveLogWritten()
            await liveResultGate
            await atomicWriteJson(spec.resultPath, {
              runId: spec.runId,
              pid: record.child.pid,
              exitCode: 1,
              signal: null,
              finishedAt: '2026-12-26T03:00:00.000Z',
            })
            resolveLiveResultWritten()
          })
      } else {
        crashedPid = record.child.pid
        // Simulate a genuinely crashed detached process that exits without ever writing result.json.
        void writeFile(spec.logPath, 'killed before writing result\n', 'utf8').then(() => {
          resolveCrashedLogWritten()
        })
      }
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.pipelineStateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      gitRunner: createFakeGitRunner().gitRunner,
      detachedPollMs: 100,
      detachedResultGraceMs: 5_000,
      isProcessAlive: (pid) => {
        deadCheckCounts.set(pid, (deadCheckCounts.get(pid) ?? 0) + 1)
        return false
      },
      eventBus: new WrenyardEventBus(),
      onFailureEscalation: (payload) => { escalations.push(payload) },
    })
    cleanupCallbacks.push(() => service.stop())
    await service.start()

    const advanceDeadPolls = async (pid: number, targetCount: number) => {
      for (let attempt = 0; attempt < 100 && (deadCheckCounts.get(pid) ?? 0) < targetCount; attempt++) {
        await vi.advanceTimersByTimeAsync(100)
        await waitRealMs(2)
      }
      expect(deadCheckCounts.get(pid) ?? 0).toBeGreaterThanOrEqual(targetCount)
    }

    const advanceUntilEscalations = async (expectedCount: number, stepMs = 100) => {
      for (let attempt = 0; attempt < 200 && escalations.length < expectedCount; attempt++) {
        await vi.advanceTimersByTimeAsync(stepMs)
        await waitRealMs(2)
      }
      expect(escalations).toHaveLength(expectedCount)
    }

    // 1. Restart-reconciled run with dead PID and no temp/result file yet must attach bounded wait
    // instead of immediately escalating exitCode: null, even across multiple dead-PID polls.
    expect(escalations).toHaveLength(0)
    await advanceDeadPolls(61001, 5)
    expect(escalations).toHaveLength(0)
    expect(service.getRun(reconciledRunId)?.status).toBe('running')

    await atomicWriteJson(reconciledResultPath, {
      runId: reconciledRunId,
      pid: 61001,
      exitCode: 1,
      signal: null,
      finishedAt: '2026-12-26T02:00:00.000Z',
    })
    await advanceUntilEscalations(1)
    await service.waitForActiveRuns()

    expect(escalations[0]).toMatchObject({
      pipelineKey: 'demo:detached-race',
      runId: reconciledRunId,
      exitCode: 1,
      logTail: 'reconciled crash after log flush',
    })

    // 2. Live detached run whose result.json write is held back across multiple dead-PID polls
    // must NOT escalate exitCode: null while waiting; once result.json is released, exitCode is 1.
    const { run: detachedRun } = await service.trigger({ project: 'demo', pipelineId: 'detached-race' })
    await liveLogWritten
    await advanceDeadPolls(livePid!, 4)
    expect(escalations).toHaveLength(1)
    expect(service.getRun(detachedRun.runId)?.status).toBe('running')

    releaseLiveResultWrite()
    await liveResultWritten
    await advanceUntilEscalations(2)
    await service.waitForActiveRuns()

    expect(escalations[1]).toMatchObject({
      pipelineKey: 'demo:detached-race',
      runId: detachedRun.runId,
      exitCode: 1,
      logTail: 'detached runtime crash: ECONNREFUSED',
    })

    // 3. A genuinely crashed detached process that never writes result.json still converges to
    // exitCode: null once the bounded grace window is exhausted.
    const { run: crashedRun } = await service.trigger({ project: 'demo', pipelineId: 'detached-race' })
    await crashedLogWritten
    await advanceDeadPolls(crashedPid!, 3)
    expect(escalations).toHaveLength(2)

    await advanceUntilEscalations(3, 500)
    await service.waitForActiveRuns()

    expect(escalations[2]).toMatchObject({
      pipelineKey: 'demo:detached-race',
      runId: crashedRun.runId,
      exitCode: null,
      error: expect.stringContaining('未写入结果文件'),
    })
  })

  it('does NOT escalate when escalate_on_failure is off (failed or review blocked), succeeded, or manually cancelled', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: default-off-fail',
        '      name: Default Off Fail',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      command: exit 1',
        '    - id: default-off-blocked',
        '      name: Default Off Blocked',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      review:',
        '        - security',
        '      command: pnpm release',
        '    - id: on-success',
        '      name: On Success',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      command: echo ok',
        '      escalate_on_failure: true',
        '    - id: on-cancel',
        '      name: On Cancel',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      command: sleep 100',
        '      escalate_on_failure: true',
      ].join('\n'),
    )

    const escalations: PipelineFailureEscalation[] = []
    const { spawnFn } = createFakeSpawner((record) => {
      const cmd = record.args.join(' ')
      if (cmd.includes('exit 1')) {
        queueMicrotask(() => record.child.emitExit(1))
      } else if (cmd.includes('echo ok')) {
        queueMicrotask(() => record.child.emitExit(0))
      }
      // `sleep 100` stays open until stopRun sends SIGTERM.
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.pipelineStateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      gitRunner: createFakeGitRunner().gitRunner,
      eventBus: new WrenyardEventBus(),
      reviewRunner: async () => ({
        verdict: {
          status: 'blocked',
          checks: ['security'],
          summary: 'blocked by security finding',
          findings: [{ kind: 'security', severity: 'high', summary: 'secret detected' }],
          reviewedAt: '2026-12-26T04:00:00.000Z',
        },
      }),
      onFailureEscalation: (payload) => { escalations.push(payload) },
    })
    cleanupCallbacks.push(() => service.stop())
    await service.start()

    // 1. Default escalate_on_failure omitted (false) -> failed run must not escalate.
    await service.trigger({ project: 'demo', pipelineId: 'default-off-fail' })
    await service.waitForActiveRuns()

    // 2. Default escalate_on_failure omitted (false) -> review blocked run must not escalate.
    const { run: offBlockedRun } = await service.trigger({ project: 'demo', pipelineId: 'default-off-blocked' })
    await service.waitForActiveRuns()
    expect(service.getRun(offBlockedRun.runId)?.status).toBe('blocked')

    // 3. escalate_on_failure: true but succeeded -> must not escalate.
    await service.trigger({ project: 'demo', pipelineId: 'on-success' })
    await service.waitForActiveRuns()

    // 4. escalate_on_failure: true but manually stopped -> cancelled must not escalate.
    const { run: cancelRun } = await service.trigger({ project: 'demo', pipelineId: 'on-cancel' })
    const stopped = await service.stopRun({ runId: cancelRun.runId })
    expect(stopped.run.status).toBe('cancelled')
    await service.waitForActiveRuns()

    expect(escalations).toEqual([])
  })

  it('does NOT escalate or wake project Bot when exit code 78 resolves to skipped across attached, detached, and reconciled runs', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: attached-skip',
        '      name: Attached Skip',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      command: exit 78',
        '      notify: always',
        '      escalate_on_failure: true',
        '    - id: detached-skip',
        '      name: Detached Skip',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      command: exit 78',
        '      detached: true',
        '      notify: failure',
        '      escalate_on_failure: true',
      ].join('\n'),
    )

    const runsDir = join(env.pipelineStateDir, 'runs')
    await mkdir(runsDir, { recursive: true })
    const reconciledSkipId = 'pl-reconciled-skip-no-esc'
    await writeFile(join(runsDir, `${reconciledSkipId}.log`), 'nothing to do\n', 'utf8')
    await atomicWriteJson(join(runsDir, `${reconciledSkipId}.result.json`), {
      runId: reconciledSkipId,
      pid: 62001,
      exitCode: PIPELINE_SKIP_EXIT_CODE,
      signal: null,
      finishedAt: '2026-12-26T05:00:00.000Z',
    })
    await atomicWriteJson(join(env.pipelineStateDir, 'state.json'), {
      version: 1,
      pipelines: {},
      runs: [
        {
          runId: reconciledSkipId,
          project: 'demo',
          pipelineId: 'detached-skip',
          pipelineName: 'Detached Skip',
          env: 'dev-mac',
          status: 'running',
          triggerType: 'manual',
          triggerSource: 'manual',
          triggerReason: '手动触发',
          detached: true,
          pid: 62001,
          createdAt: '2026-12-26T04:59:00.000Z',
          startedAt: '2026-12-26T04:59:01.000Z',
          logPath: join(runsDir, `${reconciledSkipId}.log`),
        },
      ],
    })

    const escalations: PipelineFailureEscalation[] = []
    const barkCalls: unknown[] = []
    const alivePids = new Set<number>()

    const { spawnFn } = createFakeSpawner((record) => {
      const specRaw = record.options.env?.WRENYARD_PIPELINE_DETACHED_SPEC
      if (specRaw) {
        const spec = JSON.parse(specRaw) as { runId: string; logPath: string; resultPath: string }
        alivePids.add(record.child.pid)
        queueMicrotask(() => {
          void writeFile(spec.logPath, 'detached skip\n', 'utf8')
            .then(() =>
              atomicWriteJson(spec.resultPath, {
                runId: spec.runId,
                pid: record.child.pid,
                exitCode: PIPELINE_SKIP_EXIT_CODE,
                signal: null,
                finishedAt: '2026-12-26T05:05:00.000Z',
              }),
            )
            .finally(() => {
              alivePids.delete(record.child.pid)
            })
        })
      } else {
        queueMicrotask(() => {
          record.child.stdout.write('attached skip\n')
          record.child.emitExit(PIPELINE_SKIP_EXIT_CODE, null)
        })
      }
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.pipelineStateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      now: () => new Date('2026-12-26T05:10:00.000Z'),
      readConfig: () => ({ botAlerts: { bark: { enabled: true, url: 'https://api.day.app/skip-esc-key' } } }),
      sendBark: (async (input: unknown) => {
        barkCalls.push(input)
        return { ok: true as const }
      }) as never,
      spawnFn,
      gitRunner: createFakeGitRunner().gitRunner,
      detachedPollMs: 10,
      isProcessAlive: (pid) => alivePids.has(pid),
      eventBus: new WrenyardEventBus(),
      onFailureEscalation: (payload) => { escalations.push(payload) },
    })
    cleanupCallbacks.push(() => service.stop())
    await service.start()

    // 1. Startup-reconciled detached exit 78 -> skipped, no escalation, no Bark.
    expect(service.getRun(reconciledSkipId)).toMatchObject({ status: 'skipped', exitCode: 78 })

    // 2. Live attached exit 78 (run twice) -> independent skipped runs, no escalation, no Bark.
    const { run: attachedRun1 } = await service.trigger({ project: 'demo', pipelineId: 'attached-skip' })
    await service.waitForActiveRuns()
    const { run: attachedRun2 } = await service.trigger({ project: 'demo', pipelineId: 'attached-skip' })
    await service.waitForActiveRuns()

    // 3. Live detached exit 78 -> independent skipped run, no escalation, no Bark.
    const { run: detachedRun } = await service.trigger({ project: 'demo', pipelineId: 'detached-skip' })
    await service.waitForActiveRuns()

    expect(service.getRun(attachedRun1.runId)).toMatchObject({ status: 'skipped', exitCode: 78 })
    expect(service.getRun(attachedRun2.runId)).toMatchObject({ status: 'skipped', exitCode: 78 })
    expect(service.getRun(detachedRun.runId)).toMatchObject({ status: 'skipped', exitCode: 78 })
    expect(service.runs({ status: 'skipped' }).runs).toHaveLength(4)
    expect(barkCalls).toHaveLength(0)
    expect(escalations).toEqual([])
  })

  it('triggers escalation when pre-execution review returns blocked (live run and startup-recovered reviewing runs)', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: nightly-publish',
        '      name: Nightly Publish',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      review:',
        '        - security',
        '        - privacy',
        '      command: pnpm publish',
        '      escalate_on_failure: true',
        '    - id: detached-review',
        '      name: Detached Review',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      review:',
        '        - security',
        '      command: pnpm deploy',
        '      detached: true',
        '      escalate_on_failure: true',
        '    - id: opt-out-review',
        '      name: Opt Out Review',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      review:',
        '        - security',
        '      command: pnpm release',
      ].join('\n'),
    )

    const syntheticSecret = ['sk', 'live', 'blockedfinding998877'].join('-')
    const runsDir = join(env.pipelineStateDir, 'runs')
    await mkdir(runsDir, { recursive: true })

    // Pre-seed unsettled `reviewing` runs whose review verdicts already landed as `blocked` before restart.
    const recoveredAttachedId = 'pl-recovered-attached-blocked'
    const recoveredDetachedId = 'pl-recovered-detached-blocked'
    const recoveredOptOutId = 'pl-recovered-opt-out-blocked'
    await atomicWriteJson(join(runsDir, `${recoveredAttachedId}.review.json`), {
      status: 'blocked',
      checks: ['security', 'privacy'],
      summary: `persisted attached review blocked token=${syntheticSecret}`,
      findings: [
        {
          kind: 'privacy',
          severity: 'high',
          file: 'src/telemetry.ts',
          line: 42,
          rule: 'no-pii-log',
          summary: `logs raw user token=${syntheticSecret}`,
        },
      ],
      reviewedAt: '2026-12-26T03:00:10.000Z',
    })
    await atomicWriteJson(join(runsDir, `${recoveredDetachedId}.review.json`), {
      status: 'blocked',
      checks: ['security'],
      summary: 'persisted detached review blocked',
      findings: [
        {
          kind: 'security',
          severity: 'critical',
          file: 'scripts/deploy.sh',
          line: 12,
          summary: 'unsafe shell interpolation detected',
        },
      ],
      reviewedAt: '2026-12-26T03:00:20.000Z',
    })
    await atomicWriteJson(join(runsDir, `${recoveredOptOutId}.review.json`), {
      status: 'blocked',
      checks: ['security'],
      summary: 'opt-out pipeline review blocked',
      findings: [],
      reviewedAt: '2026-12-26T03:00:30.000Z',
    })

    const seedState: PipelineStateFile = {
      version: 1,
      pipelines: {},
      runs: [
        {
          runId: recoveredAttachedId,
          project: 'demo',
          pipelineId: 'nightly-publish',
          pipelineName: 'Nightly Publish',
          env: 'dev-mac',
          status: 'reviewing',
          triggerType: 'schedule',
          triggerSource: 'schedule',
          triggerReason: '定时触发 (03:00)',
          detached: false,
          createdAt: '2026-12-26T03:00:00.000Z',
          startedAt: '2026-12-26T03:00:01.000Z',
        },
        {
          runId: recoveredDetachedId,
          project: 'demo',
          pipelineId: 'detached-review',
          pipelineName: 'Detached Review',
          env: 'dev-mac',
          status: 'reviewing',
          triggerType: 'manual',
          triggerSource: 'manual',
          triggerReason: '手动触发',
          detached: true,
          createdAt: '2026-12-26T03:00:00.000Z',
          startedAt: '2026-12-26T03:00:01.000Z',
        },
        {
          runId: recoveredOptOutId,
          project: 'demo',
          pipelineId: 'opt-out-review',
          pipelineName: 'Opt Out Review',
          env: 'dev-mac',
          status: 'reviewing',
          triggerType: 'manual',
          triggerSource: 'manual',
          triggerReason: '手动触发',
          detached: false,
          createdAt: '2026-12-26T03:00:00.000Z',
          startedAt: '2026-12-26T03:00:01.000Z',
        },
      ],
    }
    await atomicWriteJson(join(env.pipelineStateDir, 'state.json'), seedState)

    const escalations: PipelineFailureEscalation[] = []
    const { spawnFn, records: spawnRecords } = createFakeSpawner()
    const headSha = 'abcdef1234567890abcdef1234567890abcdef12'

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.pipelineStateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      now: () => new Date('2026-12-26T04:05:00.000Z'),
      spawnFn,
      gitRunner: createFakeGitRunner({ branch: 'main', headSha }).gitRunner,
      eventBus: new WrenyardEventBus(),
      reviewRunner: async () => ({
        verdict: {
          status: 'blocked',
          checks: ['security', 'privacy'],
          summary: `security gate blocked release with token=${syntheticSecret}`,
          findings: [
            {
              kind: 'security',
              severity: 'high',
              file: 'apps/daemon/src/auth.mts',
              line: 88,
              rule: 'hardcoded-secret',
              summary: `credential leaked in header Authorization: Bearer ${syntheticSecret}`,
            },
          ],
          reviewedAt: '2026-12-26T04:00:00.000Z',
          fromSha: '1111111111111111111111111111111111111111',
          toSha: headSha,
        },
      }),
      onFailureEscalation: (payload) => { escalations.push(payload) },
    })
    cleanupCallbacks.push(() => service.stop())
    await service.start()

    // Startup recovery settled all three persisted blocked verdicts and escalated only the two opt-in pipelines.
    expect(service.getRun(recoveredAttachedId)?.status).toBe('blocked')
    expect(service.getRun(recoveredDetachedId)?.status).toBe('blocked')
    expect(service.getRun(recoveredOptOutId)?.status).toBe('blocked')
    expect(escalations).toHaveLength(2)

    expect(escalations[0]).toMatchObject({
      pipelineKey: 'demo:nightly-publish',
      runId: recoveredAttachedId,
      status: 'blocked',
      branch: 'main',
      toSha: headSha,
      reviewVerdict: {
        status: 'blocked',
        checks: ['security', 'privacy'],
        findings: [
          expect.objectContaining({
            kind: 'privacy',
            severity: 'high',
            file: 'src/telemetry.ts',
            line: 42,
            rule: 'no-pii-log',
          }),
        ],
      },
    })
    expect(escalations[0]!.reviewVerdict?.summary).not.toContain(syntheticSecret)
    expect(escalations[0]!.reviewVerdict?.summary).toContain('[REDACTED]')
    expect(escalations[0]!.reviewVerdict?.findings[0]?.summary).not.toContain(syntheticSecret)
    expect(escalations[0]!.reviewVerdict?.findings[0]?.summary).toContain('[REDACTED]')

    expect(escalations[1]).toMatchObject({
      pipelineKey: 'demo:detached-review',
      runId: recoveredDetachedId,
      status: 'blocked',
      reviewVerdict: {
        status: 'blocked',
        checks: ['security'],
      },
    })

    // Live run blocked by pre-execution review also escalates without spawning the command.
    const { run: blockedRun } = await service.trigger({
      project: 'demo',
      pipelineId: 'nightly-publish',
      reason: '定时触发 (03:00)',
    })
    await service.waitForActiveRuns()

    expect(service.getRun(blockedRun.runId)?.status).toBe('blocked')
    expect(spawnRecords).toHaveLength(0)
    expect(escalations).toHaveLength(3)

    const livePayload = escalations[2]!
    expect(livePayload).toMatchObject({
      pipelineKey: 'demo:nightly-publish',
      project: 'demo',
      pipelineId: 'nightly-publish',
      pipelineName: 'Nightly Publish',
      runId: blockedRun.runId,
      status: 'blocked',
      branch: 'main',
      toSha: headSha,
      reviewVerdict: {
        status: 'blocked',
        checks: ['security', 'privacy'],
        findings: [
          expect.objectContaining({
            kind: 'security',
            severity: 'high',
            file: 'apps/daemon/src/auth.mts',
            line: 88,
            rule: 'hardcoded-secret',
          }),
        ],
      },
    })
    expect(livePayload.reviewVerdict?.summary).not.toContain(syntheticSecret)
    expect(livePayload.reviewVerdict?.summary).toContain('[REDACTED]')
    expect(livePayload.reviewVerdict?.findings[0]?.summary).not.toContain(syntheticSecret)
    expect(livePayload.reviewVerdict?.findings[0]?.summary).toContain('[REDACTED]')
    expect(livePayload.error).not.toContain(syntheticSecret)
    expect(livePayload.logTail).toContain('pre-execution review (security, privacy): blocked')
    expect(pipelineFailureWakeKey(livePayload)).toBe(`pipeline.failed:demo:nightly-publish:${blockedRun.runId}`)

    const blockedPrompt = pipelineFailurePrompt(livePayload, 'demo')
    expect(blockedPrompt).toContain('[pipeline.failed]')
    expect(blockedPrompt).toContain('前置审查阻断')
    expect(blockedPrompt).toContain('status: blocked')
    expect(blockedPrompt).toContain('"status": "blocked"')
    expect(blockedPrompt).toContain('[security/high] (apps/daemon/src/auth.mts:88) [rule: hardcoded-secret]')
    expect(blockedPrompt).toContain(`pipeline_failure: { pipelineKey: "demo:nightly-publish", runId: "${blockedRun.runId}" }`)
  })

  it('populates current branch and HEAD SHA from checkout for scheduled failures while preserving existing branch_change values', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 27, 2, 55, 0, 0))

    const env = await createTempEnv()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: nightly-tests',
        '      name: Nightly Full Tests',
        '      env: dev-mac',
        '      trigger:',
        '        kind: schedule',
        '        at:',
        '          - "03:00"',
        '      command: pnpm test',
        '      escalate_on_failure: true',
        '    - id: release-gate',
        '      name: Release Gate',
        '      env: dev-mac',
        '      trigger:',
        '        kind: branch_change',
        '        branch: release',
        '        on_rewrite: run',
        '      command: pnpm test',
        '      escalate_on_failure: true',
      ].join('\n'),
    )

    const branchRefs = { release: '1111111111111111111111111111111111111111' }
    const checkoutBranch = 'main'
    const checkoutHeadSha = 'deadbeef1234567890abcdef1234567890abcdef'
    const { gitRunner, calls: gitCalls } = createFakeGitRunner({
      branch: checkoutBranch,
      headSha: checkoutHeadSha,
      branchRefs,
    })

    const escalations: PipelineFailureEscalation[] = []
    const { spawnFn } = createFakeSpawner((record) => {
      queueMicrotask(() => {
        record.child.stderr.write('FAIL tests/nightly.spec.ts: assertion failed\n')
        record.child.emitExit(1)
      })
    })
    const eventBus = new WrenyardEventBus()

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.pipelineStateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      gitRunner,
      watchFn: () => ({ close: () => {}, on: () => {} } as unknown as ReturnType<typeof import('node:fs').watch>),
      eventBus,
      now: () => new Date(),
      onFailureEscalation: (payload) => { escalations.push(payload) },
    })
    cleanupCallbacks.push(() => service.stop())
    await service.start()

    // 1. Advance fake clock 5 minutes -> scheduled pipeline fires and fails without branch/SHA params on the run.
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await service.waitForActiveRuns()

    expect(escalations).toHaveLength(1)
    expect(escalations[0]).toMatchObject({
      pipelineKey: 'demo:nightly-tests',
      triggerKind: 'schedule',
      triggerSource: 'schedule',
      branch: checkoutBranch,
      toSha: checkoutHeadSha,
      exitCode: 1,
    })
    expect(escalations[0]!.fromSha).toBeUndefined()
    expect(gitCalls).toEqual(expect.arrayContaining([
      { cwd: env.checkoutPath, args: ['symbolic-ref', '--quiet', '--short', 'HEAD'] },
      { cwd: env.checkoutPath, args: ['rev-parse', 'HEAD'] },
    ]))

    // 2. Trigger branch_change failure -> payload keeps original branch/fromSha/toSha without reading HEAD to overwrite them.
    const callsBeforeBranchChange = gitCalls.length
    branchRefs.release = '2222222222222222222222222222222222222222'
    await eventBus.publish({
      id: 'evt-release-ff',
      kind: 'git.branch.updated',
      source: 'router',
      severity: 'info',
      refs: { project: 'demo' },
      data: { workspace: env.workspaceRoot, project: 'demo', branch: 'release' },
      occurredAt: new Date().toISOString(),
    })
    await service.flush()
    await service.waitForActiveRuns()

    expect(escalations).toHaveLength(2)
    expect(escalations[1]).toMatchObject({
      pipelineKey: 'demo:release-gate',
      triggerKind: 'branch_change',
      triggerSource: 'router',
      branch: 'release',
      fromSha: '1111111111111111111111111111111111111111',
      toSha: '2222222222222222222222222222222222222222',
      exitCode: 1,
    })
    const callsAfterBranchChange = gitCalls.slice(callsBeforeBranchChange)
    expect(callsAfterBranchChange.some(c => c.args[0] === 'symbolic-ref')).toBe(false)
    expect(callsAfterBranchChange.some(c => c.args[0] === 'rev-parse' && c.args[1] === 'HEAD')).toBe(false)
  })

  it('omits optional branch/SHA and logs a warning without failing escalation when checkout git inspection fails', async () => {
    const env = await createTempEnv()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: broken-git-ci',
        '      name: Broken Git CI',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      command: pnpm test',
        '      escalate_on_failure: true',
      ].join('\n'),
    )

    const escalations: PipelineFailureEscalation[] = []
    const warnLogs: Array<{ level: string; message: string; meta?: unknown }> = []
    const { spawnFn } = createFakeSpawner((record) => {
      queueMicrotask(() => {
        record.child.stderr.write('test failure without git metadata\n')
        record.child.emitExit(1)
      })
    })
    const { gitRunner } = createFakeGitRunner({
      throwOnHead: new Error('not a git repository'),
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.pipelineStateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      gitRunner,
      eventBus: new WrenyardEventBus(),
      log: (level, message, meta) => {
        if (level === 'warn') warnLogs.push({ level, message, meta })
      },
      onFailureEscalation: (payload) => { escalations.push(payload) },
    })
    cleanupCallbacks.push(() => service.stop())
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'broken-git-ci' })
    await service.waitForActiveRuns()

    expect(escalations).toHaveLength(1)
    expect(escalations[0]).toMatchObject({
      pipelineKey: 'demo:broken-git-ci',
      runId: run.runId,
      exitCode: 1,
      logTail: 'test failure without git metadata',
    })
    expect(escalations[0]!.branch).toBeUndefined()
    expect(escalations[0]!.fromSha).toBeUndefined()
    expect(escalations[0]!.toSha).toBeUndefined()
    expect(warnLogs.some(entry => entry.message.includes('current git branch'))).toBe(true)
    expect(warnLogs.some(entry => entry.message.includes('HEAD SHA'))).toBe(true)
  })
})

describe('ST-2: BotAgentKernel root-project Owner Bot wake, runId dedup, and two-path disposition', () => {
  async function createIntegratedHarness(options?: {
    onTurn?: (spec: AgentRunSpec) => string | Promise<string>
  }) {
    const env = await createTempEnv()
    tempRoots.push(env.root)
    vi.stubEnv('WRENYARD_STATE_HOME', env.stateRoot)

    const hostName = osHostname()
    await writeProjectFile(env.workspaceRoot, 'suite', env.checkoutPath, hostName)
    await writeProjectFile(
      env.workspaceRoot,
      'suite/portal',
      env.checkoutPath,
      hostName,
      [
        '    - id: portal-ci',
        '      name: Portal CI',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      command: pnpm test',
        '      escalate_on_failure: true',
      ].join('\n'),
    )

    const rpc = new RpcRouter()
    const config = normalizeWrenyardServiceConfig(
      { workspace: { root: env.workspaceRoot }, router: { intervalMs: 120_000 }, models: { default: { model: 'bot-model' } } },
      { configDir: env.root },
    )
    const runtime = new AgentExecutor({ readConfig: () => config })
    const subscribers = new Set<AgentEventListener>()
    vi.spyOn(runtime, 'subscribe').mockImplementation((listener) => {
      subscribers.add(listener)
      return () => { subscribers.delete(listener) }
    })

    const turns: AgentRunSpec[] = []
    let respond = options?.onTurn ?? (() => 'Acknowledged')
    const pausedRuns = new Set<string>()
    vi.spyOn(runtime, 'pause').mockImplementation((runId) => {
      pausedRuns.add(runId)
      return true
    })
    vi.spyOn(runtime, 'run').mockImplementation(async (spec, runOpts) => {
      turns.push(spec)
      const emit: AgentEventListener = (event) => {
        runOpts?.onEvent?.(event)
        for (const listener of subscribers) listener(event)
      }
      const reply = await respond(spec)
      const paused = pausedRuns.has(spec.meta.runId)
      if (!paused) {
        emit({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: reply })
      }
      const model = 'bot-model'
      return {
        runId: spec.meta.runId,
        pid: 0,
        model,
        subscribe: () => () => {},
        cancel: async () => {},
        result: Promise.resolve(
          paused
            ? { status: 'cancelled' as const, finalText: '', exitCode: 0, model, reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: true, cancelReason: 'pause' as const }
            : { status: 'completed' as const, finalText: reply, exitCode: 0, model, reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false },
        ),
      }
    })

    const persistence = createJsonlPersistence({ workspaceRoot: env.workspaceRoot, stateRoot: env.stateRoot })
    const docs = createDocumentAuthority({ workspaceRoot: env.workspaceRoot, stateRoot: env.stateRoot, persistence })
    const workspaceDocs = new WorkspaceDocService(env.workspaceRoot, docs)
    const store = new ChannelStore({ workspaceRoot: env.workspaceRoot, stateRoot: env.stateRoot })
    const events = new TicketEventBus()
    const botStateDir = join(env.stateRoot, 'bots')

    const makeKernel = () => createBotAgentKernel({
      ticketEvents: events,
      workspaceRoot: env.workspaceRoot,
      workspaceBotsDir: join(env.workspaceRoot, 'bots'),
      deviceBotsDir: join(env.root, 'device'),
      stateDir: botStateDir,
      channels: store,
      rpc,
      piRuntime: runtime,
      log: () => {},
      deliverTicketMessage: (ticket, trigger, author) => tickets.chat!.receiveMessage(ticket, trigger, author),
    })

    let kernel: BotAgentKernel = makeKernel()
    const bridge = new ChannelTicketBridge(env.workspaceRoot, store, error => { throw error }, events)
    const budget = await fixedBudget()
    const tickets = new TicketRouterService(env.workspaceRoot, () => config, budget, runtime, bridge, events, id => kernel.hasBot(id))
    const sessions = new TicketSessionService(env.workspaceRoot, tickets.engine.projects, runtime, () => config)

    registerTicketHandlers(rpc, tickets, runtime, () => config, (...args) => kernel.deliverMessage(...args), sessions)
    registerWorkspaceDocHandlers(rpc, workspaceDocs)
    registerProjectHandlers(rpc, { workspaceRoot: env.workspaceRoot })
    registerChannelHandlers(rpc, store, bridge, (...args) => kernel.channelActivity(...args))
    registerAgentHandlers(rpc, { kernel })

    await store.reconcileProjectChannels(['suite'])
    await kernel.start()
    await kernel.reconcileProjectBots(new Set(['suite']), new Set())

    const channel = (await store.getChannelByRootProject('suite'))!

    const idle = async () => {
      while (kernel.busy || kernel.list().some(bot => bot.queued)) {
        await setImmediate()
      }
      expect(kernel.list().map(bot => bot.error).filter(Boolean)).toEqual([])
    }

    cleanupCallbacks.push(async () => {
      await tickets.stop()
      budget.close()
      await kernel.stop()
    })

    return {
      env,
      hostName,
      store,
      channel,
      turns,
      botStateDir,
      getKernel: () => kernel,
      setRespond: (fn: (spec: AgentRunSpec) => string | Promise<string>) => { respond = fn },
      restartKernel: async () => {
        await kernel.stop()
        kernel = makeKernel()
        await kernel.start()
        await kernel.reconcileProjectBots(new Set(['suite']), new Set())
        return kernel
      },
      idle,
    }
  }

  it('wakes root project Owner Bot for subproject pipeline failure, persists runId dedup across restarts, and supports Path 1 (bug filing + brief report)', async () => {
    const harness = await createIntegratedHarness()
    let createdBugKey: string | undefined

    harness.setRespond(async (spec) => {
      // Prompt must carry structured failure payload, redacted log excerpt, and both triage paths.
      expect(spec.prompt).toContain('[pipeline.failed]')
      expect(spec.prompt).toContain('suite/portal:portal-ci')
      expect(spec.prompt).toContain('Portal CI')
      expect(spec.prompt).toContain('TypeError: Cannot read properties of undefined')
      expect(spec.prompt).toContain('ticket_list')
      expect(spec.prompt).toContain('ticket_create')
      expect(spec.prompt).toContain('type: "bug"')
      expect(spec.prompt).toContain('todo')
      expect(spec.prompt).toContain('decision')
      expect(spec.prompt).toContain('2–4')

      // Check existing board tickets for dedup before filing a bug.
      const existing = await callTool(spec, 'ticket_list', { project: 'suite/portal' }) as { rows: unknown[] }
      expect(existing.rows).toEqual([])

      // Path 1: File a bug without status -> enters todo directly.
      const created = await callTool(spec, 'ticket_create', {
        type: 'bug',
        project: 'suite/portal',
        title: '修复 Portal CI 登录空指针异常',
        description: '由 suite/portal:portal-ci 失败自动排查建单。',
      }) as { key: string; status: string; type: string; project: string }
      expect(created.type).toBe('bug')
      expect(created.status).toBe('todo')
      expect(created.project).toBe('suite/portal')
      createdBugKey = created.key

      // Brief report in root project channel.
      await callTool(spec, 'message', {
        text: `已核实 Portal CI 失败为登录模块空指针缺陷，已创建 ${created.key} 进入 todo。`,
      })
      return 'done'
    })

    const { spawnFn } = createFakeSpawner((record) => {
      queueMicrotask(() => {
        record.child.stderr.write('TypeError: Cannot read properties of undefined (reading "session")\n')
        record.child.emitExit(1)
      })
    })

    const capturedPayloads: PipelineFailureEscalation[] = []
    const pipelineService = new PipelineService({
      workspaceRoot: harness.env.workspaceRoot,
      stateDir: harness.env.pipelineStateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => harness.hostName,
      spawnFn,
      gitRunner: createFakeGitRunner().gitRunner,
      eventBus: new WrenyardEventBus(),
      onFailureEscalation: async (payload) => {
        capturedPayloads.push(payload)
        await harness.getKernel().wakePipelineFailure(payload)
      },
    })
    cleanupCallbacks.push(() => pipelineService.stop())
    await pipelineService.start()

    const { run } = await pipelineService.trigger({ project: 'suite/portal', pipelineId: 'portal-ci' })
    await pipelineService.waitForActiveRuns()
    await harness.idle()

    expect(capturedPayloads).toHaveLength(1)
    expect(harness.turns).toHaveLength(1)
    expect(createdBugKey).toBeDefined()

    // Verify bug ticket landed in todo on the board.
    const boardBug = await TicketBoard.readLatest(harness.env.workspaceRoot, b => b.findView(createdBugKey!))
    expect(boardBug).toMatchObject({ key: createdBugKey, type: 'bug', status: 'todo', project: 'suite/portal' })

    // Verify brief report was posted to root project channel #suite by suite-bot.
    const channelMsgs = (await harness.store.listMessages({ channelId: harness.channel.id })).messages
    expect(channelMsgs).toHaveLength(1)
    expect(channelMsgs[0]).toMatchObject({
      authorKind: 'bot',
      authorId: 'suite-bot',
      text: expect.stringContaining(createdBugKey!),
    })

    // Verify deterministic wakeKey persisted in BotState.wakeKeys.
    const expectedWakeKey = pipelineFailureWakeKey({ pipelineKey: 'suite/portal:portal-ci', runId: run.runId })
    expect(expectedWakeKey).toBe(`pipeline.failed:suite/portal:portal-ci:${run.runId}`)
    const persistedBotState = JSON.parse(await readFile(join(harness.botStateDir, 'kernel.json'), 'utf8')) as {
      bots: Record<string, { wakeKeys?: string[] }>
    }
    expect(persistedBotState.bots['suite-bot']?.wakeKeys).toContain(expectedWakeKey)

    // Same runId must be deduplicated in-memory AND after kernel restart.
    await expect(harness.getKernel().wakePipelineFailure(capturedPayloads[0]!)).resolves.toBe(true)
    await harness.idle()
    expect(harness.turns).toHaveLength(1)

    const restarted = await harness.restartKernel()
    await expect(restarted.wakePipelineFailure(capturedPayloads[0]!)).resolves.toBe(true)
    await harness.idle()
    expect(harness.turns).toHaveLength(1)

    // A new runId for the same pipeline DOES wake the Owner Bot again.
    harness.setRespond(() => '二次失败已核查，复用现有缺陷单跟踪。')
    await expect(restarted.wakePipelineFailure({
      ...capturedPayloads[0]!,
      runId: 'pl-next-run-2',
    })).resolves.toBe(true)
    await harness.idle()
    expect(harness.turns).toHaveLength(2)
  })

  it('supports Path 2 (out-of-scope failure -> no bug created, standard 2-4 option decision card with notification and turn pause)', async () => {
    const harness = await createIntegratedHarness()
    const busEvents: Array<{ kind: string; data?: Record<string, unknown> }> = []
    const unsubscribe = getWrenyardEventBus().subscribe({
      handle(event) {
        if (event.kind === 'channel.bot_message' && event.data?.workspace === harness.env.workspaceRoot) {
          busEvents.push(event)
        }
      },
    })
    cleanupCallbacks.push(async () => { unsubscribe() })

    harness.setRespond(async (spec) => {
      // Path 2: Out-of-scope credential/external service failure -> do NOT create bug; send 2-4 option decision card.
      const sent = await callTool(spec, 'message', {
        text: 'Portal CI 因 Cloudflare API Token 失效导致部署失败，超出自主修复范围，请拍板后续处理方式。',
        cards: [{
          kind: 'decision',
          prompt: 'Cloudflare API Token 失效，如何处理 Portal CI？',
          summary: '最近一次构建报 403 Invalid API Token，代码未改动。',
          options: [
            { id: 'rotate_token', label: '我来更新凭据后重试' },
            { id: 'pause_pipeline', label: '先暂停该流水线' },
            { id: 'ignore_once', label: '本次忽略' },
          ],
        }],
      }) as { awaitingDecision?: boolean; cards?: Array<{ kind: string; options?: unknown[] }> }
      expect(sent.awaitingDecision).toBe(true)
      expect(sent.cards?.[0]?.kind).toBe('decision')
      return '不应再额外发送纯文本'
    })

    const woke = await harness.getKernel().wakePipelineFailure({
      pipelineKey: 'suite/portal:portal-ci',
      project: 'suite/portal',
      pipelineId: 'portal-ci',
      pipelineName: 'Portal CI',
      runId: 'pl-auth-fail-1',
      env: 'dev-mac',
      triggerKind: 'schedule',
      triggerSource: 'schedule',
      triggerReason: '定时触发 (03:00)',
      exitCode: 1,
      signal: null,
      logPath: '/tmp/pl-auth-fail-1.log',
      logTail: 'Error: 403 Invalid API Token [REDACTED]',
      logTruncated: false,
    })
    expect(woke).toBe(true)
    await harness.idle()

    // No bug ticket should have been created.
    const tickets = await TicketBoard.readLatest(harness.env.workspaceRoot, b => b.list())
    expect(tickets).toEqual([])

    // Decision card message persisted in #suite with 3 options and NO extra duplicate plain-text message.
    const channelMsgs = (await harness.store.listMessages({ channelId: harness.channel.id })).messages
    expect(channelMsgs).toHaveLength(1)
    expect(channelMsgs[0]!.cards).toMatchObject([
      {
        kind: 'decision',
        prompt: 'Cloudflare API Token 失效，如何处理 Portal CI？',
        options: [
          { id: 'rotate_token', label: '我来更新凭据后重试' },
          { id: 'pause_pipeline', label: '先暂停该流水线' },
          { id: 'ignore_once', label: '本次忽略' },
        ],
      },
    ])

    // Decision notification event emitted on EventBus.
    expect(busEvents).toHaveLength(1)
    expect(busEvents[0]!.data).toMatchObject({
      channelId: harness.channel.id,
      decision: true,
    })
  })

  it('returns false without waking when root project channel or Owner Bot is unavailable', async () => {
    const harness = await createIntegratedHarness()

    const woke = await harness.getKernel().wakePipelineFailure({
      pipelineKey: 'unknown-root:ci',
      project: 'unknown-root',
      pipelineId: 'ci',
      pipelineName: 'Unknown CI',
      runId: 'pl-unknown-1',
      env: 'dev-mac',
      triggerKind: 'manual',
      triggerSource: 'manual',
      triggerReason: '手动触发',
      exitCode: 1,
      signal: null,
      logTail: 'error',
      logTruncated: false,
    })

    expect(woke).toBe(false)
    expect(harness.turns).toHaveLength(0)
  })

  it('wakes root project Owner Bot when pre-execution review returns blocked, renders findings, deduplicates by runId, and files a linked bug', async () => {
    const harness = await createIntegratedHarness()
    await writeProjectFile(
      harness.env.workspaceRoot,
      'suite/portal',
      harness.env.checkoutPath,
      harness.hostName,
      [
        '    - id: portal-publish',
        '      name: Portal Publish',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      review:',
        '        - security',
        '        - privacy',
        '      command: pnpm publish',
        '      escalate_on_failure: true',
      ].join('\n'),
    )
    invalidateProjectCache()

    let createdBugKey: string | undefined
    harness.setRespond(async (spec) => {
      expect(spec.prompt).toContain('[pipeline.failed]')
      expect(spec.prompt).toContain('前置审查阻断')
      expect(spec.prompt).toContain('status: blocked')
      expect(spec.prompt).toContain('suite/portal:portal-publish')
      expect(spec.prompt).toContain('Portal Publish')
      expect(spec.prompt).toContain('[security/high] (src/client.ts:19) [rule: no-hardcoded-key]')
      expect(spec.prompt).toContain('reviewVerdict.findings')
      expect(spec.prompt).toContain('pipeline_run')

      const created = await callTool(spec, 'ticket_create', {
        type: 'bug',
        project: 'suite/portal',
        title: '移除客户端硬编码密钥以解除发布审查阻断',
        description: '由 suite/portal:portal-publish 前置安全审查阻断触发建单。',
      }) as { key: string; status: string; type: string }
      expect(created.type).toBe('bug')
      expect(created.status).toBe('todo')
      createdBugKey = created.key

      await callTool(spec, 'message', {
        text: `Portal Publish 被安全审查阻断，已建单 ${created.key} 修复。`,
      })
      return 'done'
    })

    const capturedPayloads: PipelineFailureEscalation[] = []
    const { spawnFn, records: spawnRecords } = createFakeSpawner()
    const pipelineService = new PipelineService({
      workspaceRoot: harness.env.workspaceRoot,
      stateDir: harness.env.pipelineStateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => harness.hostName,
      spawnFn,
      gitRunner: createFakeGitRunner().gitRunner,
      eventBus: new WrenyardEventBus(),
      reviewRunner: async () => ({
        verdict: {
          status: 'blocked',
          checks: ['security', 'privacy'],
          summary: 'Hardcoded secret detected in client bundle',
          findings: [
            {
              kind: 'security',
              severity: 'high',
              file: 'src/client.ts',
              line: 19,
              rule: 'no-hardcoded-key',
              summary: 'Avoid embedding static signing key in client source',
            },
          ],
          reviewedAt: '2026-12-27T03:00:10.000Z',
        },
      }),
      onFailureEscalation: async (payload) => {
        capturedPayloads.push(payload)
        await harness.getKernel().wakePipelineFailure(payload)
      },
    })
    cleanupCallbacks.push(() => pipelineService.stop())
    await pipelineService.start()

    const { run } = await pipelineService.trigger({ project: 'suite/portal', pipelineId: 'portal-publish' })
    await pipelineService.waitForActiveRuns()
    await harness.idle()

    expect(pipelineService.getRun(run.runId)?.status).toBe('blocked')
    expect(spawnRecords).toHaveLength(0)
    expect(capturedPayloads).toHaveLength(1)
    expect(capturedPayloads[0]!.status).toBe('blocked')
    expect(harness.turns).toHaveLength(1)
    expect(createdBugKey).toBeDefined()

    const expectedWakeKey = pipelineFailureWakeKey({ pipelineKey: 'suite/portal:portal-publish', runId: run.runId })
    expect(expectedWakeKey).toBe(`pipeline.failed:suite/portal:portal-publish:${run.runId}`)
    const persistedBotState = JSON.parse(await readFile(join(harness.botStateDir, 'kernel.json'), 'utf8')) as {
      bots: Record<string, { wakeKeys?: string[] }>
    }
    expect(persistedBotState.bots['suite-bot']?.wakeKeys).toContain(expectedWakeKey)

    // Repeat wake for the same blocked runId must remain idempotent.
    await expect(harness.getKernel().wakePipelineFailure(capturedPayloads[0]!)).resolves.toBe(true)
    await harness.idle()
    expect(harness.turns).toHaveLength(1)
  })
})
