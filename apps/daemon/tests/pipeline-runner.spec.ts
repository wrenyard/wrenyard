import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname as osHostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Ajv2020 from 'ajv/dist/2020.js'
import {
  PIPELINE_SKIP_EXIT_CODE,
  pipelineLogsResultSchema,
  pipelineReviewVerdictSchema,
  type PipelineConfig,
} from '@wrenyard/protocol/pipeline'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import type { AgentEventListener, AgentRunHandle, AgentRunOptions, AgentRunOutcome, AgentRunSpec } from '../lib/daemon/execution/index.mts'
import type { BarkDeliveryResult, BarkNotificationInput } from '../lib/daemon/services/bark.mts'
import {
  buildPipelineReviewQuestion,
  createPiPipelineReviewRunner,
  PipelineService,
  resolveCommandRunStatus,
  resolvePipelineReviewRange,
  type PipelineReviewContext,
  type PipelineReviewExecution,
  type PipelineSpawnFn,
} from '../lib/daemon/services/pipelines/index.mts'
import { WrenyardEventBus } from '../lib/events/event-bus.mts'

const ajv = new Ajv2020({ allErrors: true, strict: false })
const validateReviewVerdict = ajv.compile(pipelineReviewVerdictSchema)
const validateLogsResult = ajv.compile(pipelineLogsResultSchema)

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
  let nextPid = 41000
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

async function writeProjectFile(
  workspaceRoot: string,
  projectName: string,
  checkoutPath: string,
  hostName: string,
  pipelinesYaml: string,
  extraEnvYaml = '',
): Promise<void> {
  const dir = join(workspaceRoot, 'projects', projectName)
  await mkdir(dir, { recursive: true })
  const yaml = [
    `name: ${projectName}`,
    `description: Test project ${projectName}`,
    'hosts:',
    `  ${hostName}: ${checkoutPath}`,
    ...(extraEnvYaml ? [extraEnvYaml] : []),
    'automation:',
    '  pipelines:',
    pipelinesYaml,
  ].join('\n') + '\n'
  await writeFile(join(dir, `${projectName}.wyproj`), yaml, 'utf8')
}

async function createTempWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'wrenyard-pipeline-runner-'))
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

describe('PipelineService — ST-1: execution, pre-review gate, ownership, and Bark notify', () => {
  it('claims only pipelines matching currentEnvName and supports hot reload with persisted enabledOverride', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: local-build',
        '      name: Local Build',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      command: echo local',
        '    - id: remote-deploy',
        '      name: Remote Deploy',
        '      env: prod-linux',
        '      trigger:',
        '        kind: manual',
        '      command: echo remote',
      ].join('\n'),
    )

    const { spawnFn } = createFakeSpawner((rec) => {
      queueMicrotask(() => rec.child.emitExit(0))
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

    const listed = service.list()
    expect(listed.pipelines).toHaveLength(2)
    expect(listed.pipelines.find(p => p.config.id === 'local-build')?.local).toBe(true)
    expect(listed.pipelines.find(p => p.config.id === 'remote-deploy')?.local).toBe(false)

    // Remote pipeline cannot be triggered by this device.
    await expect(service.trigger({ project: 'demo', pipelineId: 'remote-deploy' }))
      .rejects.toThrow(/归属设备 "prod-linux"/)

    // Runtime toggle persists across hot reload.
    const toggled = await service.toggle({ project: 'demo', pipelineId: 'local-build', enabled: false })
    expect(toggled.pipeline.enabled).toBe(false)

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: local-build',
        '      name: Local Build Updated',
        '      env: dev-mac',
        '      enabled: true',
        '      trigger:',
        '        kind: manual',
        '      command: echo local-v2',
      ].join('\n'),
    )
    invalidateProjectCache()
    await service.reload()

    const reloaded = service.list()
    expect(reloaded.pipelines).toHaveLength(1)
    expect(reloaded.pipelines[0]!.config.name).toBe('Local Build Updated')
    expect(reloaded.pipelines[0]!.enabled).toBe(false)

    const rawState = JSON.parse(await readFile(join(env.stateDir, 'state.json'), 'utf8'))
    expect(rawState.pipelines['demo::local-build'].enabledOverride).toBe(false)
  })

  it('blocks command execution and sends redacted Bark alert when pre-execution security/privacy review fails', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: release-check',
        '      name: Release Check',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      review:',
        '        - security',
        '        - privacy',
        '      command: pnpm run release',
        '      notify: failure',
      ].join('\n'),
    )

    const { spawnFn, records } = createFakeSpawner()
    const barkCalls: BarkNotificationInput[] = []
    const reviewContexts: PipelineReviewContext[] = []
    const syntheticToken = ['sk', 'live', 'fixture0123456789'].join('-')

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/secret-key-xyz' } },
      }),
      spawnFn,
      sendBark: async (input): Promise<BarkDeliveryResult> => {
        barkCalls.push(input)
        return { ok: true, status: 200 }
      },
      reviewRunner: async (ctx): Promise<PipelineReviewExecution> => {
        reviewContexts.push(ctx)
        return {
          verdict: {
            status: 'blocked',
            checks: [...ctx.checks],
            summary: `Found leaked token ${syntheticToken} in config.ts`,
            findings: [
              {
                kind: 'security',
                severity: 'critical',
                summary: 'Hardcoded secret detected',
                file: 'src/config.ts',
                line: 42,
              },
            ],
            reviewedAt: '2026-12-25T10:00:01.000Z',
            durationMs: 120,
          },
        }
      },
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'release-check' })
    await service.waitForActiveRuns()

    // Command MUST NOT be spawned when review fails.
    expect(records).toHaveLength(0)
    expect(reviewContexts).toHaveLength(1)
    expect(reviewContexts[0]!.checks).toEqual(['security', 'privacy'])
    expect(reviewContexts[0]!.checkoutPath).toBe(env.checkoutPath)

    const settled = service.runs({ project: 'demo', pipelineId: 'release-check' }).runs[0]!
    expect(settled.runId).toBe(run.runId)
    expect(settled.status).toBe('blocked')
    expect(settled.review?.status).toBe('blocked')
    expect(validateReviewVerdict(settled.review)).toBe(true)

    // Structured review verdict persisted to disk and returned by logs().
    const persistedReview = JSON.parse(await readFile(join(env.stateDir, 'runs', `${run.runId}.review.json`), 'utf8'))
    expect(persistedReview.status).toBe('blocked')
    const logsResult = await service.logs({ runId: run.runId })
    expect(validateLogsResult(logsResult)).toBe(true)
    expect(logsResult.review?.status).toBe('blocked')
    expect(logsResult.content).toContain('pre-execution review (security, privacy): blocked')

    // Bark alert sent with redacted secret (no raw token).
    expect(barkCalls).toHaveLength(1)
    expect(barkCalls[0]!.title).toContain('审查阻断')
    expect(barkCalls[0]!.body).toContain('[REDACTED]')
    expect(barkCalls[0]!.body).not.toContain(syntheticToken)
  })

  it('executes command in-place in checkoutPath with merged projectEnv when review passes and creates no temp worktree', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = osHostname()

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: deploy',
        '      name: Deploy',
        '      env: dev-mac',
        '      trigger:',
        '        kind: manual',
        '      review:',
        '        - security',
        '      command: echo deploy-ok',
        '      notify: always',
      ].join('\n'),
      [
        'env:',
        '  DEPLOY_TARGET: "${checkout}/dist"',
        '  WORKSPACE_REF: "${workspace}"',
        '  CUSTOM_FLAG: "yes"',
      ].join('\n'),
    )

    const checkoutBefore = await readdir(env.checkoutPath)
    const { spawnFn, records } = createFakeSpawner((rec) => {
      queueMicrotask(() => {
        rec.child.stdout.write('deploy-ok\n')
        rec.child.emitExit(0)
      })
    })
    const barkCalls: BarkNotificationInput[] = []

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      baseEnv: () => ({ PATH: process.env.PATH ?? '/usr/bin', HOST_VAR: 'from-host' }),
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/test-key' } },
      }),
      spawnFn,
      sendBark: async (input) => {
        barkCalls.push(input)
        return { ok: true, status: 200 }
      },
      reviewRunner: async (ctx) => ({
        verdict: {
          status: 'passed',
          checks: [...ctx.checks],
          summary: 'Clean diff',
          findings: [],
          reviewedAt: '2026-12-25T10:00:00.000Z',
          durationMs: 45,
        },
      }),
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    const { run } = await service.trigger({ project: 'demo', pipelineId: 'deploy' })
    await service.waitForActiveRuns()

    expect(records).toHaveLength(1)
    expect(records[0]!.options.cwd).toBe(env.checkoutPath)
    expect(records[0]!.options.detached).toBe(false)
    expect(records[0]!.options.env?.HOST_VAR).toBe('from-host')
    expect(records[0]!.options.env?.CUSTOM_FLAG).toBe('yes')
    expect(records[0]!.options.env?.DEPLOY_TARGET).toBe(`${env.checkoutPath}/dist`)
    expect(records[0]!.options.env?.WORKSPACE_REF).toBe(env.workspaceRoot)

    // No temp scripts or worktrees created in checkout directory.
    expect(await readdir(env.checkoutPath)).toEqual(checkoutBefore)

    const settled = service.runs().runs[0]!
    expect(settled.runId).toBe(run.runId)
    expect(settled.status).toBe('succeeded')
    expect(settled.exitCode).toBe(0)
    expect(settled.review?.status).toBe('passed')

    // notify: always sends Bark on success.
    expect(barkCalls).toHaveLength(1)
    expect(barkCalls[0]!.title).toContain('执行成功')
  })

  it('enforces notify policies (failure / always / none) and warns without failing when Bark delivery fails', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: p-failure',
        '      name: Failure Only',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo a',
        '      notify: failure',
        '    - id: p-always',
        '      name: Always Notify',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo b',
        '      notify: always',
        '    - id: p-none',
        '      name: Silent',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo c',
        '      notify: none',
      ].join('\n'),
    )

    let nextExitCode = 0
    const { spawnFn } = createFakeSpawner((rec) => {
      const code = nextExitCode
      queueMicrotask(() => rec.child.emitExit(code))
    })

    const barkCalls: BarkNotificationInput[] = []
    const warnLogs: string[] = []
    let barkShouldFail = false

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/key' } },
      }),
      spawnFn,
      sendBark: async (input) => {
        barkCalls.push(input)
        if (barkShouldFail) {
          return { ok: false, code: 'timeout', reason: 'timeout' }
        }
        return { ok: true, status: 200 }
      },
      log: (level, message) => {
        if (level === 'warn') warnLogs.push(message)
      },
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    // Success cases: only p-always triggers Bark.
    nextExitCode = 0
    await service.trigger({ project: 'demo', pipelineId: 'p-failure' })
    await service.waitForActiveRuns()
    await service.trigger({ project: 'demo', pipelineId: 'p-none' })
    await service.waitForActiveRuns()
    await service.trigger({ project: 'demo', pipelineId: 'p-always' })
    await service.waitForActiveRuns()
    expect(barkCalls).toHaveLength(1)
    expect(barkCalls[0]!.title).toContain('Always Notify')

    // Failure cases: p-failure and p-always trigger Bark; p-none stays silent.
    nextExitCode = 2
    barkShouldFail = true
    await service.trigger({ project: 'demo', pipelineId: 'p-failure' })
    await service.waitForActiveRuns()
    await service.trigger({ project: 'demo', pipelineId: 'p-none' })
    await service.waitForActiveRuns()
    await service.trigger({ project: 'demo', pipelineId: 'p-always' })
    await service.waitForActiveRuns()

    expect(barkCalls).toHaveLength(3)
    expect(warnLogs.some(msg => msg.includes('Bark notification failed'))).toBe(true)
    const latestFailureRun = service.runs({ pipelineId: 'p-failure' }).runs[0]!
    expect(latestFailureRun.status).toBe('failed')
    expect(latestFailureRun.exitCode).toBe(2)
  })

  it('integrates multi-focus read-only reviewer via createPiPipelineReviewRunner', async () => {
    const capturedSpecs: AgentRunSpec[] = []
    const fakePiRuntime = {
      run: async (spec: AgentRunSpec, opts?: AgentRunOptions): Promise<AgentRunHandle> => {
        capturedSpecs.push(spec)
        const listeners = new Set<AgentEventListener>()
        if (opts?.onEvent) listeners.add(opts.onEvent)
        const reportJson = JSON.stringify({
          focus: ['security', 'privacy'],
          verdict: 'fail',
          findings: [
            { severity: 'blocker', file: 'src/auth.ts', line: '18-24', summary: 'Hardcoded API secret token' },
            { severity: 'major', file: 'README.md', line: 5, summary: 'Personal local home path leaked in README' },
          ],
          summary: 'Security and privacy violations found',
        })
        const finalText = `Review complete:\n\`\`\`json\n${reportJson}\n\`\`\``
        return {
          runId: spec.meta.runId,
          pid: 12345,
          model: 'test-model',
          subscribe: (listener) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
          cancel: async () => {},
          result: Promise.resolve<AgentRunOutcome>({
            status: 'completed',
            finalText,
            exitCode: 0,
            model: 'test-model',
            reasoningEffort: 'default',
            outputStarted: true,
            timedOut: false,
            cancelled: false,
          }),
        }
      },
      interrupt: async () => {},
    }

    const runner = createPiPipelineReviewRunner({
      piRuntime: fakePiRuntime,
      gitRunner: async (_cwd, args) => {
        if (args[0] === 'log') return { code: 0, stdout: 'abc1234 add auth\n', stderr: '' }
        return { code: 0, stdout: ' src/auth.ts | 10 ++++\n', stderr: '' }
      },
      now: () => new Date('2026-12-25T10:00:00.000Z'),
    })

    const pipeline: PipelineConfig = {
      id: 'sec-gate',
      name: 'Security Gate',
      env: 'dev-mac',
      enabled: true,
      trigger: { kind: 'manual' },
      review: ['security', 'privacy'],
      command: 'pnpm deploy',
      detached: false,
      notify: 'failure',
    }

    const execution = await runner({
      runId: 'pl-test-1',
      workspaceRoot: '/tmp/ws',
      project: 'demo',
      checkoutPath: '/tmp/repo',
      pipeline,
      checks: ['security', 'privacy'],
      branch: 'main',
      fromSha: '1111111111111111111111111111111111111111',
      toSha: '2222222222222222222222222222222222222222',
      triggerReason: '前进 (1111111 → 2222222)',
      resultFilePath: '/tmp/review-pi.json',
    })

    expect(capturedSpecs).toHaveLength(1)
    expect(capturedSpecs[0]!).not.toHaveProperty('role')
    expect(capturedSpecs[0]!.tools?.builtinTools).toEqual(['read', 'grep', 'find', 'ls'])
    expect(capturedSpecs[0]!.tools?.disableDefaultExtensions).toBe(true)
    expect(capturedSpecs[0]!.cwd).toBe('/tmp/repo')
    expect(capturedSpecs[0]!.prompt).toContain('Security checklist')
    expect(capturedSpecs[0]!.prompt).toContain('Privacy checklist')

    expect(execution.verdict.status).toBe('blocked')
    expect(execution.verdict.checks).toEqual(['security', 'privacy'])
    expect(execution.verdict.findings).toEqual([
      { kind: 'security', severity: 'critical', summary: 'Hardcoded API secret token', file: 'src/auth.ts', line: 18 },
      { kind: 'privacy', severity: 'high', summary: 'Personal local home path leaked in README', file: 'README.md', line: 5 },
    ])
    expect(validateReviewVerdict(execution.verdict)).toBe(true)
  })

  it('auto-resolves origin/main..HEAD (falling back to main..HEAD) and injects diff scope and privacy exceptions on scheduled triggers', async () => {
    const baseSha = '1111111111111111111111111111111111111111'
    const headSha = '2222222222222222222222222222222222222222'
    const capturedSpecs: AgentRunSpec[] = []
    const gitCalls: string[][] = []

    const fakePiRuntime = {
      run: async (spec: AgentRunSpec): Promise<AgentRunHandle> => {
        capturedSpecs.push(spec)
        const reportJson = JSON.stringify({
          focus: ['security', 'privacy'],
          verdict: 'pass',
          findings: [],
          summary: 'No blocking security or privacy violations in origin/main..HEAD.',
        })
        return {
          runId: spec.meta.runId,
          pid: 12346,
          model: 'test-model',
          subscribe: () => () => {},
          cancel: async () => {},
          result: Promise.resolve<AgentRunOutcome>({
            status: 'completed',
            finalText: `\`\`\`json\n${reportJson}\n\`\`\``,
            exitCode: 0,
            model: 'test-model',
            reasoningEffort: 'default',
            outputStarted: true,
            timedOut: false,
            cancelled: false,
          }),
        }
      },
      interrupt: async () => {},
    }

    const runner = createPiPipelineReviewRunner({
      piRuntime: fakePiRuntime,
      gitRunner: async (_cwd, args) => {
        gitCalls.push([...args])
        if (args[0] === 'rev-parse' && args[2] === 'HEAD^{commit}') return { code: 0, stdout: `${headSha}\n`, stderr: '' }
        if (args[0] === 'rev-parse' && args[2] === 'origin/main^{commit}') return { code: 0, stdout: `${baseSha}\n`, stderr: '' }
        if (args[0] === 'log') return { code: 0, stdout: '2222222 fix(release): update nightly check\n', stderr: '' }
        if (args[0] === 'diff' && args[1] === '--name-only') {
          return { code: 0, stdout: 'tools/publish-main.mjs\ntools/publish-main.spec.ts\n', stderr: '' }
        }
        if (args[0] === 'diff' && args[1] === '--stat') {
          return { code: 0, stdout: ' tools/publish-main.mjs | 2 +-\n tools/publish-main.spec.ts | 10 ++++++\n', stderr: '' }
        }
        return { code: 1, stdout: '', stderr: 'not found' }
      },
      now: () => new Date('2026-12-27T03:00:00.000Z'),
    })

    const pipeline: PipelineConfig = {
      id: 'nightly-publish',
      name: 'Nightly Publish',
      env: 'dev-mac',
      enabled: true,
      trigger: { kind: 'schedule', at: ['03:00'] },
      review: ['security', 'privacy'],
      command: 'node tools/publish-main.mjs',
      detached: false,
      notify: 'failure',
    }

    const execution = await runner({
      runId: 'pl-nightly-1',
      workspaceRoot: '/tmp/ws',
      project: 'wrenyard',
      checkoutPath: '/tmp/repo',
      pipeline,
      checks: ['security', 'privacy'],
      triggerReason: '定时触发 (03:00)',
      resultFilePath: '/tmp/review-nightly.json',
    })

    expect(execution.verdict.status).toBe('passed')
    expect(execution.verdict.fromSha).toBe(baseSha)
    expect(execution.verdict.toSha).toBe(headSha)
    expect(validateReviewVerdict(execution.verdict)).toBe(true)

    expect(capturedSpecs).toHaveLength(1)
    const prompt = capturedSpecs[0]!.prompt
    expect(prompt).toContain(`Commit range: origin/main..HEAD (${baseSha}..${headSha}, default release baseline "origin/main")`)
    expect(prompt).toContain('Changed files in range (2):\ntools/publish-main.mjs\ntools/publish-main.spec.ts')
    expect(prompt).toContain('Scope this review strictly to the diff range origin/main..HEAD and the changed files listed above.')
    expect(prompt).toContain('Do not inspect or block on untouched historical files or pre-existing test fixtures outside this diff range.')
    expect(prompt).toContain('Security review scope and exceptions (align with release audit principles):')
    expect(prompt).toContain('hardcoded secrets/API keys/tokens, credential or sensitive configuration leakage, path traversal, and command injection')
    expect(prompt).toContain('Strictly distinguish real release-blocking security vulnerabilities')
    expect(prompt).toContain('local defense-in-depth heuristic redactors')
    expect(prompt).toContain('redaction.mts')
    expect(prompt).toContain('Pwd={...}')
    expect(prompt).toContain('unusual URI usernames containing dots combined with semicolons/commas')
    expect(prompt).toContain('nested quote/backtick combinations')
    expect(prompt).toContain('non-blocking `minor` (`low`) suggestions and must still return `verdict: "pass"`')
    expect(prompt).toContain('Local ACP full-bypass permission mode')
    expect(prompt).toContain('bypassPermissions')
    expect(prompt).toContain('Local daemon or CLI subprocess environment inheritance')
    expect(prompt).toContain('Privacy review scope (align with public-repository release audit principles):')
    expect(prompt).toContain('hardcoded machine-specific, home-directory, or worktree paths, real personal emails/names/phone numbers, credentials or secrets, real internal/intranet hostnames or production private IPs, and internal workspace docs or internal ticket keys')
    expect(prompt).toContain('`logPath`, `checkoutPath`, `cwd`, or paths derived at runtime from `homedir()`')
    expect(prompt).toContain('Privacy review exceptions (do NOT flag these as privacy violations):')
    expect(prompt).toContain('Local-first runtime path variables and derived local paths (`logPath`, `checkoutPath`, `cwd`, `homedir()`-derived state/log/workspace paths)')
    expect(prompt).toContain('*@users.noreply.github.com')
    expect(prompt).toContain('noreply@github.com')
    expect(prompt).toContain('*.invalid')
    expect(prompt).toContain('10.0.1.5')
    expect(prompt).toContain('192.168.8.2')
    expect(prompt).toContain('mesh-discovery.spec.ts')
    expect(gitCalls).toContainEqual(['diff', '--name-only', '--diff-filter=d', `${baseSha}..${headSha}`])

    // Falls back to local main..HEAD when origin/main is absent.
    const fallbackRange = await resolvePipelineReviewRange(
      { checkoutPath: '/tmp/repo' },
      async (_cwd, args) => {
        if (args[2] === 'HEAD^{commit}') return { code: 0, stdout: `${headSha}\n`, stderr: '' }
        if (args[2] === 'origin/main^{commit}') return { code: 128, stdout: '', stderr: 'unknown revision' }
        if (args[2] === 'main^{commit}') return { code: 0, stdout: `${baseSha}\n`, stderr: '' }
        return { code: 1, stdout: '', stderr: '' }
      },
    )
    expect(fallbackRange).toEqual({
      fromSha: baseSha,
      toSha: headSha,
      rangeLabel: 'main..HEAD',
      baselineRef: 'main',
    })

    // Security-only review omits privacy exception rules, and zero-diff baseline skips git log/diff.
    const securitySpecs: AgentRunSpec[] = []
    const zeroDiffGitCalls: string[][] = []
    const securityRunner = createPiPipelineReviewRunner({
      piRuntime: {
        ...fakePiRuntime,
        run: async (spec: AgentRunSpec): Promise<AgentRunHandle> => {
          securitySpecs.push(spec)
          return {
            runId: spec.meta.runId,
            pid: 12347,
            model: 'test-model',
            subscribe: () => () => {},
            cancel: async () => {},
            result: Promise.resolve<AgentRunOutcome>({
              status: 'completed',
              finalText: '```json\n{"focus":"security","verdict":"pass","findings":[],"summary":"ok"}\n```',
              exitCode: 0,
              model: 'test-model',
              reasoningEffort: 'default',
              outputStarted: true,
              timedOut: false,
              cancelled: false,
            }),
          }
        },
      },
      gitRunner: async (_cwd, args) => {
        zeroDiffGitCalls.push([...args])
        if (args[0] === 'rev-parse') return { code: 0, stdout: `${baseSha}\n`, stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    })

    await securityRunner({
      runId: 'pl-sec-only',
      workspaceRoot: '/tmp/ws',
      project: 'wrenyard',
      checkoutPath: '/tmp/repo',
      pipeline: { ...pipeline, review: ['security'] },
      checks: ['security'],
      triggerReason: '手动触发',
      resultFilePath: '/tmp/review-sec.json',
    })

    expect(securitySpecs[0]!.prompt).toContain('Changed files in range (origin/main..HEAD): none (target matches baseline; 0 commits ahead).')
    expect(securitySpecs[0]!.prompt).toContain('Security review scope and exceptions (align with release audit principles):')
    expect(securitySpecs[0]!.prompt).not.toContain('Privacy review scope')
    expect(securitySpecs[0]!.prompt).not.toContain('Privacy review exceptions')
    expect(zeroDiffGitCalls.some(args => args[0] === 'log' || args[0] === 'diff')).toBe(false)

    // Privacy-only review omits security scope guidance while retaining privacy exceptions.
    const privacySpecs: AgentRunSpec[] = []
    const privacyRunner = createPiPipelineReviewRunner({
      piRuntime: {
        ...fakePiRuntime,
        run: async (spec: AgentRunSpec): Promise<AgentRunHandle> => {
          privacySpecs.push(spec)
          return {
            runId: spec.meta.runId,
            pid: 12349,
            model: 'test-model',
            subscribe: () => () => {},
            cancel: async () => {},
            result: Promise.resolve<AgentRunOutcome>({
              status: 'completed',
              finalText: '```json\n{"focus":"privacy","verdict":"pass","findings":[],"summary":"ok"}\n```',
              exitCode: 0,
              model: 'test-model',
              reasoningEffort: 'default',
              outputStarted: true,
              timedOut: false,
              cancelled: false,
            }),
          }
        },
      },
      gitRunner: async (_cwd, args) => {
        if (args[0] === 'rev-parse') return { code: 0, stdout: `${baseSha}\n`, stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    })

    await privacyRunner({
      runId: 'pl-priv-only',
      workspaceRoot: '/tmp/ws',
      project: 'wrenyard',
      checkoutPath: '/tmp/repo',
      pipeline: { ...pipeline, review: ['privacy'] },
      checks: ['privacy'],
      triggerReason: '手动触发',
      resultFilePath: '/tmp/review-priv.json',
    })

    expect(privacySpecs[0]!.prompt).toContain('Privacy review scope (align with public-repository release audit principles):')
    expect(privacySpecs[0]!.prompt).toContain('hardcoded machine-specific, home-directory, or worktree paths, real personal emails/names/phone numbers, credentials or secrets, real internal/intranet hostnames or production private IPs, and internal workspace docs or internal ticket keys')
    expect(privacySpecs[0]!.prompt).toContain('`logPath`, `checkoutPath`, `cwd`, or paths derived at runtime from `homedir()`')
    expect(privacySpecs[0]!.prompt).toContain('Privacy review exceptions (do NOT flag these as privacy violations):')
    expect(privacySpecs[0]!.prompt).toContain('Local-first runtime path variables and derived local paths (`logPath`, `checkoutPath`, `cwd`, `homedir()`-derived state/log/workspace paths)')
    expect(privacySpecs[0]!.prompt).not.toContain('Security review scope and exceptions')
    expect(privacySpecs[0]!.prompt).not.toContain('Pwd={...}')
  })

  it('includes non-blocking local redactor synthetic syntax edge-case guidance in buildPipelineReviewQuestion for security checks only', async () => {
    const baseSha = '1111111111111111111111111111111111111111'
    const headSha = '2222222222222222222222222222222222222222'
    const pipeline: PipelineConfig = {
      id: 'nightly-publish',
      name: 'Nightly Publish',
      env: 'dev-mac',
      enabled: true,
      trigger: { kind: 'schedule', at: ['03:00'] },
      review: ['security'],
      command: 'node tools/publish-main.mjs',
      detached: false,
      notify: 'failure',
    }
    const stubGitRunner = async (_cwd: string, args: readonly string[]) => {
      if (args[0] === 'log') return { code: 0, stdout: '2222222 fix(daemon): harden redaction\n', stderr: '' }
      if (args[0] === 'diff' && args[1] === '--name-only') {
        return { code: 0, stdout: 'apps/daemon/lib/daemon/execution/redaction.mts\n', stderr: '' }
      }
      if (args[0] === 'diff' && args[1] === '--stat') {
        return { code: 0, stdout: ' apps/daemon/lib/daemon/execution/redaction.mts | 4 ++--\n', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    }

    const securityQuestion = await buildPipelineReviewQuestion(
      {
        runId: 'pl-sec-question',
        workspaceRoot: '/tmp/ws',
        project: 'wrenyard',
        checkoutPath: '/tmp/repo',
        pipeline,
        checks: ['security'],
        fromSha: baseSha,
        toSha: headSha,
        triggerReason: '定时触发 (03:00)',
        resultFilePath: '/tmp/review-sec-question.json',
      },
      stubGitRunner,
    )

    expect(securityQuestion).toContain('Strictly distinguish real release-blocking security vulnerabilities')
    expect(securityQuestion).toContain('hardcoded real secrets/tokens, command injection, path traversal, privilege escalation or auth bypass, and transmitting unredacted sensitive fields to public/external targets')
    expect(securityQuestion).toContain('local defense-in-depth heuristic redactors (such as free-text diagnostic log scanners like `redaction.mts`)')
    expect(securityQuestion).toContain('trusted local Bots or local UI')
    expect(securityQuestion).toContain('ODBC brace-quoted passwords (`Pwd={...}`)')
    expect(securityQuestion).toContain('unusual URI usernames containing dots combined with semicolons/commas')
    expect(securityQuestion).toContain('nested quote/backtick combinations')
    expect(securityQuestion).toContain('non-blocking `minor` (`low`) suggestions and must still return `verdict: "pass"`')
    expect(securityQuestion).toContain('do NOT block public release on them')

    const privacyOnlyQuestion = await buildPipelineReviewQuestion(
      {
        runId: 'pl-priv-question',
        workspaceRoot: '/tmp/ws',
        project: 'wrenyard',
        checkoutPath: '/tmp/repo',
        pipeline: { ...pipeline, review: ['privacy'] },
        checks: ['privacy'],
        fromSha: baseSha,
        toSha: headSha,
        triggerReason: '定时触发 (03:00)',
        resultFilePath: '/tmp/review-priv-question.json',
      },
      stubGitRunner,
    )

    expect(privacyOnlyQuestion).not.toContain('local defense-in-depth heuristic redactors')
    expect(privacyOnlyQuestion).not.toContain('Pwd={...}')
  })

  it('L2: runs scheduled nightly-publish review gate against a real git repo origin/main..HEAD baseline and excludes untouched historical tests', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date(2026, 11, 27, 2, 59, 0, 0))

    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    // Build a real git repository with an untouched historical RFC 1918 test on origin/main
    // and one new commit on HEAD modifying only tools/release-note.txt.
    await rm(join(env.checkoutPath, '.git'), { recursive: true, force: true })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: env.checkoutPath, encoding: 'utf8', stdio: 'pipe' }).trim()
    git('init', '-b', 'main')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@users.noreply.github.com')
    git('config', 'commit.gpgsign', 'false')
    await mkdir(join(env.checkoutPath, 'apps/daemon/tests'), { recursive: true })
    await mkdir(join(env.checkoutPath, 'tools'), { recursive: true })
    await writeFile(
      join(env.checkoutPath, 'apps/daemon/tests/mesh-discovery.spec.ts'),
      "export const networks = [{ address: '10.0.1.5' }, { address: '192.168.8.2' }]\n",
      'utf8',
    )
    await writeFile(join(env.checkoutPath, 'tools/release-note.txt'), 'base\n', 'utf8')
    git('add', '.')
    git('commit', '-m', 'release: v2.0.1')
    const originMainSha = git('rev-parse', 'HEAD')
    git('update-ref', 'refs/remotes/origin/main', originMainSha)
    git('checkout', '-b', 'rsi')
    await writeFile(join(env.checkoutPath, 'tools/release-note.txt'), 'nightly update\n', 'utf8')
    git('add', 'tools/release-note.txt')
    git('commit', '-m', 'chore: update nightly release note')
    const headSha = git('rev-parse', 'HEAD')

    await writeProjectFile(
      env.workspaceRoot,
      'wrenyard',
      env.checkoutPath,
      hostName,
      [
        '    - id: nightly-publish',
        '      name: Nightly Publish',
        '      env: dev-mac',
        '      trigger:',
        '        kind: schedule',
        '        at:',
        '          - "03:00"',
        '      review:',
        '        - security',
        '        - privacy',
        '      command: echo published',
        '      notify: none',
      ].join('\n'),
    )

    const capturedSpecs: AgentRunSpec[] = []
    const fakePiRuntime = {
      run: async (spec: AgentRunSpec): Promise<AgentRunHandle> => {
        capturedSpecs.push(spec)
        const reportJson = JSON.stringify({
          focus: ['security', 'privacy'],
          verdict: 'pass',
          findings: [],
          summary: 'Only tools/release-note.txt changed in origin/main..HEAD; safe to publish.',
        })
        return {
          runId: spec.meta.runId,
          pid: 12348,
          model: 'test-model',
          subscribe: () => () => {},
          cancel: async () => {},
          result: Promise.resolve<AgentRunOutcome>({
            status: 'completed',
            finalText: `\`\`\`json\n${reportJson}\n\`\`\``,
            exitCode: 0,
            model: 'test-model',
            reasoningEffort: 'default',
            outputStarted: true,
            timedOut: false,
            cancelled: false,
          }),
        }
      },
      interrupt: async () => {},
    }

    const { spawnFn, records } = createFakeSpawner((rec) => {
      queueMicrotask(() => rec.child.emitExit(0))
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      piRuntime: fakePiRuntime,
      spawnFn,
      eventBus: new WrenyardEventBus(),
      now: () => new Date(),
    })
    activeServices.push(service)
    await service.start()

    await vi.advanceTimersByTimeAsync(60_000)
    await service.waitForActiveRuns()

    expect(capturedSpecs).toHaveLength(1)
    const prompt = capturedSpecs[0]!.prompt
    expect(prompt).toContain(`Commit range: origin/main..HEAD (${originMainSha}..${headSha}, default release baseline "origin/main")`)
    expect(prompt).toContain('Changed files in range (1):\ntools/release-note.txt')
    expect(prompt).not.toContain('Changed files in range (2)')
    expect(prompt).toContain('Scope this review strictly to the diff range origin/main..HEAD')
    expect(prompt).toContain('*@users.noreply.github.com')
    expect(prompt).toContain('10.0.1.5')

    expect(records).toHaveLength(1)
    const settled = service.runs({ project: 'wrenyard', pipelineId: 'nightly-publish' }).runs[0]!
    expect(settled.status).toBe('succeeded')
    expect(settled.review?.status).toBe('passed')
    expect(settled.review?.fromSha).toBe(originMainSha)
    expect(settled.review?.toSha).toBe(headSha)
    expect(validateReviewVerdict(settled.review)).toBe(true)
  })

  it('schedules pipelines using nextRunAfter with Fake Clock and triggers branch_change / rewrite skip cleanly', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 25, 9, 0, 0, 0))

    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: daily-sync',
        '      name: Daily Sync',
        '      env: dev-mac',
        '      trigger:',
        '        kind: schedule',
        '        at:',
        '          - "09:05"',
        '      command: echo scheduled',
        '      notify: none',
        '    - id: main-watch',
        '      name: Main Watch',
        '      env: dev-mac',
        '      trigger:',
        '        kind: branch_change',
        '        branch: main',
        '        on_rewrite: ignore',
        '      command: echo branch-run',
        '      notify: none',
      ].join('\n'),
    )

    const { spawnFn, records } = createFakeSpawner((rec) => {
      queueMicrotask(() => rec.child.emitExit(0))
    })

    let currentSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    let ancestorResult = 0
    const eventBus = new WrenyardEventBus()

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      eventBus,
      watchFn: () => ({ close: () => {}, on: () => {} } as unknown as ReturnType<typeof import('node:fs').watch>),
      gitRunner: async (_cwd, args) => {
        if (args[0] === 'rev-parse') return { code: 0, stdout: `${currentSha}\n`, stderr: '' }
        if (args[0] === 'merge-base') return { code: ancestorResult, stdout: '', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
      now: () => new Date(),
    })
    activeServices.push(service)
    await service.start()

    const initialSummary = service.list().pipelines.find(p => p.config.id === 'daily-sync')!
    expect(new Date(initialSummary.nextRunAt!).getHours()).toBe(9)
    expect(new Date(initialSummary.nextRunAt!).getMinutes()).toBe(5)

    // Advance 5 minutes -> schedule fires once.
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await service.waitForActiveRuns()
    expect(records).toHaveLength(1)
    expect(service.runs({ pipelineId: 'daily-sync' }).runs[0]?.triggerSource).toBe('schedule')

    // Fast-forward branch change via router event -> triggers execution.
    currentSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    ancestorResult = 0
    await eventBus.publish({
      id: 'evt-1',
      kind: 'git.branch.updated',
      source: 'router',
      severity: 'info',
      refs: { project: 'demo' },
      data: { workspace: env.workspaceRoot, project: 'demo', branch: 'main' },
      occurredAt: new Date().toISOString(),
    })
    await service.flush()
    await service.waitForActiveRuns()
    expect(records).toHaveLength(2)
    expect(service.runs({ pipelineId: 'main-watch' }).runs[0]?.status).toBe('succeeded')

    // Rewrite with on_rewrite: ignore -> records skipped run without spawning command.
    currentSha = 'cccccccccccccccccccccccccccccccccccccccc'
    ancestorResult = 1
    await eventBus.publish({
      id: 'evt-2',
      kind: 'git.branch.updated',
      source: 'router',
      severity: 'info',
      refs: { project: 'demo' },
      data: { workspace: env.workspaceRoot, project: 'demo', branch: 'main' },
      occurredAt: new Date().toISOString(),
    })
    await service.flush()
    expect(records).toHaveLength(2)
    expect(service.runs({ pipelineId: 'main-watch' }).runs[0]?.status).toBe('skipped')
  })
})

describe('PipelineService — per-project serial queueing and cross-project concurrency', () => {
  it('serializes same-project pipelines triggered simultaneously by branch_change and starts queued run after failure or success', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: web-ci',
        '      name: Web CI',
        '      env: dev-mac',
        '      trigger:',
        '        kind: branch_change',
        '        branch: main',
        '      command: echo web-ci',
        '      notify: none',
        '    - id: native-ci',
        '      name: Native CI',
        '      env: dev-mac',
        '      trigger:',
        '        kind: branch_change',
        '        branch: main',
        '      command: echo native-ci',
        '      notify: none',
      ].join('\n'),
    )

    let activeCount = 0
    let maxConcurrent = 0
    const spawnOrder: string[] = []
    const { spawnFn, records } = createFakeSpawner((rec) => {
      activeCount += 1
      maxConcurrent = Math.max(maxConcurrent, activeCount)
      const cmd = rec.args[rec.args.length - 1] ?? ''
      spawnOrder.push(cmd)
      rec.child.once('close', () => {
        activeCount -= 1
      })
    })

    let currentSha = '1111111111111111111111111111111111111111'
    const eventBus = new WrenyardEventBus()

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      eventBus,
      watchFn: () => ({ close: () => {}, on: () => {} } as unknown as ReturnType<typeof import('node:fs').watch>),
      gitRunner: async (_cwd, args) => {
        if (args[0] === 'rev-parse') return { code: 0, stdout: `${currentSha}\n`, stderr: '' }
        if (args[0] === 'merge-base') return { code: 0, stdout: '', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    activeServices.push(service)
    await service.start()

    // Single branch_change event triggers both pipelines on the same project.
    currentSha = '2222222222222222222222222222222222222222'
    await eventBus.publish({
      id: 'evt-branch-1',
      kind: 'git.branch.updated',
      source: 'router',
      severity: 'info',
      refs: { project: 'demo' },
      data: { workspace: env.workspaceRoot, project: 'demo', branch: 'main' },
      occurredAt: new Date().toISOString(),
    })
    await service.flush()

    await vi.waitFor(() => expect(records).toHaveLength(1))

    // Exactly one pipeline is executing while the other remains queued (neither concurrent nor skipped).
    const webRunWhileA = service.runs({ project: 'demo', pipelineId: 'web-ci' }).runs[0]!
    const nativeRunWhileA = service.runs({ project: 'demo', pipelineId: 'native-ci' }).runs[0]!
    expect(webRunWhileA.status).toBe('running')
    expect(nativeRunWhileA.status).toBe('queued')
    expect(nativeRunWhileA.startedAt).toBeUndefined()
    expect(records).toHaveLength(1)
    expect(maxConcurrent).toBe(1)

    // Both pipelines expose activeRunId while one is running and the other is queued.
    const listed = service.list({ project: 'demo' }).pipelines
    expect(listed.find(p => p.config.id === 'web-ci')?.activeRunId).toBe(webRunWhileA.runId)
    expect(listed.find(p => p.config.id === 'native-ci')?.activeRunId).toBe(nativeRunWhileA.runId)

    // Even if the first pipeline fails, the queued second pipeline must start automatically.
    records[0]!.child.emitExit(1)
    await vi.waitFor(() => expect(records).toHaveLength(2))

    const nativeRunStarted = service.runs({ project: 'demo', pipelineId: 'native-ci' }).runs[0]!
    expect(nativeRunStarted.status).toBe('running')
    expect(nativeRunStarted.startedAt).toBeDefined()
    expect(maxConcurrent).toBe(1)

    records[1]!.child.emitExit(0)
    await service.waitForActiveRuns()

    expect(spawnOrder).toEqual(['echo web-ci', 'echo native-ci'])
    expect(maxConcurrent).toBe(1)
    expect(service.runs({ project: 'demo', pipelineId: 'web-ci' }).runs[0]?.status).toBe('failed')
    expect(service.runs({ project: 'demo', pipelineId: 'native-ci' }).runs[0]?.status).toBe('succeeded')
  })

  it('supports FIFO ordering across 3 same-project pipelines and handles cancelling queued or running runs', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: pipe-a',
        '      name: Pipe A',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo a',
        '      notify: none',
        '    - id: pipe-b',
        '      name: Pipe B',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo b',
        '      notify: none',
        '    - id: pipe-c',
        '      name: Pipe C',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo c',
        '      notify: none',
      ].join('\n'),
    )

    const spawnOrder: string[] = []
    const { spawnFn, records } = createFakeSpawner((rec) => {
      spawnOrder.push(rec.args[rec.args.length - 1] ?? '')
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

    const { run: runA } = await service.trigger({ project: 'demo', pipelineId: 'pipe-a' })
    const { run: runB } = await service.trigger({ project: 'demo', pipelineId: 'pipe-b' })
    const { run: runC } = await service.trigger({ project: 'demo', pipelineId: 'pipe-c' })

    await vi.waitFor(() => expect(records).toHaveLength(1))
    expect(service.getRun(runA.runId)?.status).toBe('running')
    expect(service.getRun(runB.runId)?.status).toBe('queued')
    expect(service.getRun(runC.runId)?.status).toBe('queued')

    // Cancelling queued run B marks it cancelled without disturbing A or C.
    const cancelledB = await service.stopRun({ runId: runB.runId })
    expect(cancelledB.stopped).toBe(true)
    expect(cancelledB.run.status).toBe('cancelled')
    expect(service.getRun(runA.runId)?.status).toBe('running')
    expect(service.getRun(runC.runId)?.status).toBe('queued')
    expect(records).toHaveLength(1)

    // Stopping running run A promotes queued run C automatically.
    const stoppedA = await service.stopRun({ runId: runA.runId })
    expect(stoppedA.stopped).toBe(true)
    expect(stoppedA.run.status).toBe('cancelled')

    await vi.waitFor(() => expect(records).toHaveLength(2))
    expect(service.getRun(runC.runId)?.status).toBe('running')

    records[1]!.child.emitExit(0)
    await service.waitForActiveRuns()

    expect(spawnOrder).toEqual(['echo a', 'echo c'])
    expect(service.getRun(runC.runId)?.status).toBe('succeeded')
  })

  it('runs different projects concurrently while serializing each project independently', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'
    const checkoutAlpha = join(env.root, 'repo-alpha')
    const checkoutBeta = join(env.root, 'repo-beta')
    await mkdir(checkoutAlpha, { recursive: true })
    await mkdir(checkoutBeta, { recursive: true })

    await writeProjectFile(
      env.workspaceRoot,
      'project-alpha',
      checkoutAlpha,
      hostName,
      [
        '    - id: alpha-1',
        '      name: Alpha 1',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo alpha-1',
        '      notify: none',
        '    - id: alpha-2',
        '      name: Alpha 2',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo alpha-2',
        '      notify: none',
      ].join('\n'),
    )
    await writeProjectFile(
      env.workspaceRoot,
      'project-beta',
      checkoutBeta,
      hostName,
      [
        '    - id: beta-1',
        '      name: Beta 1',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo beta-1',
        '      notify: none',
        '    - id: beta-2',
        '      name: Beta 2',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo beta-2',
        '      notify: none',
      ].join('\n'),
    )

    const recordsByCmd = new Map<string, FakeChildRecord>()
    const { spawnFn, records } = createFakeSpawner((rec) => {
      const cmd = rec.args[rec.args.length - 1] ?? ''
      recordsByCmd.set(cmd, rec)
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

    const { run: alpha1 } = await service.trigger({ project: 'project-alpha', pipelineId: 'alpha-1' })
    const { run: alpha2 } = await service.trigger({ project: 'project-alpha', pipelineId: 'alpha-2' })
    const { run: beta1 } = await service.trigger({ project: 'project-beta', pipelineId: 'beta-1' })
    const { run: beta2 } = await service.trigger({ project: 'project-beta', pipelineId: 'beta-2' })

    // Both projects start their first pipeline concurrently while each project's second pipeline stays queued.
    await vi.waitFor(() => expect(records).toHaveLength(2))
    expect(recordsByCmd.has('echo alpha-1')).toBe(true)
    expect(recordsByCmd.has('echo beta-1')).toBe(true)
    expect(service.getRun(alpha1.runId)?.status).toBe('running')
    expect(service.getRun(beta1.runId)?.status).toBe('running')
    expect(service.getRun(alpha2.runId)?.status).toBe('queued')
    expect(service.getRun(beta2.runId)?.status).toBe('queued')

    // Finishing beta-1 starts beta-2 immediately even while alpha-1 is still running.
    recordsByCmd.get('echo beta-1')!.child.emitExit(0)
    await vi.waitFor(() => expect(recordsByCmd.has('echo beta-2')).toBe(true))
    expect(service.getRun(beta2.runId)?.status).toBe('running')
    expect(service.getRun(alpha1.runId)?.status).toBe('running')
    expect(service.getRun(alpha2.runId)?.status).toBe('queued')

    // Finish remaining runs.
    recordsByCmd.get('echo beta-2')!.child.emitExit(0)
    recordsByCmd.get('echo alpha-1')!.child.emitExit(0)
    await vi.waitFor(() => expect(recordsByCmd.has('echo alpha-2')).toBe(true))
    recordsByCmd.get('echo alpha-2')!.child.emitExit(0)
    await service.waitForActiveRuns()

    expect(service.getRun(alpha1.runId)?.status).toBe('succeeded')
    expect(service.getRun(alpha2.runId)?.status).toBe('succeeded')
    expect(service.getRun(beta1.runId)?.status).toBe('succeeded')
    expect(service.getRun(beta2.runId)?.status).toBe('succeeded')
  })

  it('preserves per-pipeline deduplication while running or queued across manual, schedule, and branch triggers', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 25, 9, 4, 0, 0))

    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: blocker',
        '      name: Blocker',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo blocker',
        '      notify: none',
        '    - id: sched-job',
        '      name: Sched Job',
        '      env: dev-mac',
        '      trigger:',
        '        kind: schedule',
        '        at:',
        '          - "09:05"',
        '      command: echo sched-job',
        '      notify: none',
        '    - id: branch-job',
        '      name: Branch Job',
        '      env: dev-mac',
        '      trigger:',
        '        kind: branch_change',
        '        branch: main',
        '      command: echo branch-job',
        '      notify: none',
      ].join('\n'),
    )

    const { spawnFn, records } = createFakeSpawner()
    let currentSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const eventBus = new WrenyardEventBus()

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      eventBus,
      watchFn: () => ({ close: () => {}, on: () => {} } as unknown as ReturnType<typeof import('node:fs').watch>),
      gitRunner: async (_cwd, args) => {
        if (args[0] === 'rev-parse') return { code: 0, stdout: `${currentSha}\n`, stderr: '' }
        if (args[0] === 'merge-base') return { code: 0, stdout: '', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
      now: () => new Date(),
    })
    activeServices.push(service)
    await service.start()

    // Start blocker so subsequent same-project triggers enter queued state.
    const { run: blockerRun } = await service.trigger({ project: 'demo', pipelineId: 'blocker' })
    await vi.waitFor(() => expect(records).toHaveLength(1))

    // Duplicate manual trigger on running pipeline is rejected.
    await expect(service.trigger({ project: 'demo', pipelineId: 'blocker' }))
      .rejects.toThrow(new RegExp(`正在执行中 \\(${blockerRun.runId}\\)`))

    // Queue sched-job manually, then reject duplicate manual trigger and suppress due schedule tick.
    const { run: schedRun } = await service.trigger({ project: 'demo', pipelineId: 'sched-job' })
    expect(service.getRun(schedRun.runId)?.status).toBe('queued')
    await expect(service.trigger({ project: 'demo', pipelineId: 'sched-job' }))
      .rejects.toThrow(new RegExp(`正在执行中 \\(${schedRun.runId}\\)`))

    await vi.advanceTimersByTimeAsync(60_000)
    expect(service.runs({ project: 'demo', pipelineId: 'sched-job' }).runs).toHaveLength(1)

    // Trigger branch-job into queued state via branch_change; another commit while queued coalesces instead of duplicating.
    currentSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    await eventBus.publish({
      id: 'evt-q-1',
      kind: 'git.branch.updated',
      source: 'router',
      severity: 'info',
      refs: { project: 'demo' },
      data: { workspace: env.workspaceRoot, project: 'demo', branch: 'main' },
      occurredAt: new Date().toISOString(),
    })
    await service.flush()
    expect(service.runs({ project: 'demo', pipelineId: 'branch-job' }).runs).toHaveLength(1)
    const queuedBranchRun = service.runs({ project: 'demo', pipelineId: 'branch-job' }).runs[0]!
    expect(queuedBranchRun.status).toBe('queued')

    // Manual trigger on queued branch-job is also rejected.
    await expect(service.trigger({ project: 'demo', pipelineId: 'branch-job' }))
      .rejects.toThrow(new RegExp(`正在执行中 \\(${queuedBranchRun.runId}\\)`))

    // A second branch update while branch-job is queued sets pendingCoalesce rather than spawning a second queued run.
    currentSha = 'cccccccccccccccccccccccccccccccccccccccc'
    await eventBus.publish({
      id: 'evt-q-2',
      kind: 'git.branch.updated',
      source: 'router',
      severity: 'info',
      refs: { project: 'demo' },
      data: { workspace: env.workspaceRoot, project: 'demo', branch: 'main' },
      occurredAt: new Date().toISOString(),
    })
    await service.flush()
    expect(service.runs({ project: 'demo', pipelineId: 'branch-job' }).runs).toHaveLength(1)
    expect(service.list({ project: 'demo' }).pipelines.find(p => p.config.id === 'branch-job')?.pendingCoalesce).toBe(true)

    // Complete blocker -> sched-job -> branch-job (first run) -> coalesced branch-job run sequentially.
    records[0]!.child.emitExit(0)
    await vi.waitFor(() => expect(records).toHaveLength(2))
    records[1]!.child.emitExit(0)
    await vi.waitFor(() => expect(records).toHaveLength(3))
    records[2]!.child.emitExit(0)
    await vi.waitFor(() => expect(records).toHaveLength(4))
    records[3]!.child.emitExit(0)
    await service.waitForActiveRuns()

    const branchRuns = service.runs({ project: 'demo', pipelineId: 'branch-job' }).runs
    expect(branchRuns).toHaveLength(2)
    expect(branchRuns[0]!.triggerSource).toBe('coalesce')
    expect(branchRuns[0]!.toSha).toBe('cccccccccccccccccccccccccccccccccccccccc')
    expect(branchRuns[1]!.toSha).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
  })

  it('cancels queued runs cleanly on service.stop() without launching them (including detached queued runs)', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: active-job',
        '      name: Active Job',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: echo active',
        '      notify: none',
        '    - id: queued-detached',
        '      name: Queued Detached',
        '      env: dev-mac',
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
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      spawnFn,
      eventBus: new WrenyardEventBus(),
    })
    activeServices.push(service)
    await service.start()

    await service.trigger({ project: 'demo', pipelineId: 'active-job' })
    const { run: queuedDetached } = await service.trigger({ project: 'demo', pipelineId: 'queued-detached' })
    await vi.waitFor(() => expect(records).toHaveLength(1))
    expect(service.getRun(queuedDetached.runId)?.status).toBe('queued')

    await service.stop()

    expect(records).toHaveLength(1)
    expect(service.getRun(queuedDetached.runId)?.status).toBe('cancelled')
  })
})

describe('resolveCommandRunStatus and skip exit code (78)', () => {
  it('resolves command terminal statuses with cancellation priority and skip exit code semantics', () => {
    expect(PIPELINE_SKIP_EXIT_CODE).toBe(78)

    expect(resolveCommandRunStatus({ exitCode: 0, signal: null })).toBe('succeeded')
    expect(resolveCommandRunStatus({ exitCode: PIPELINE_SKIP_EXIT_CODE, signal: null })).toBe('skipped')
    expect(resolveCommandRunStatus({ exitCode: PIPELINE_SKIP_EXIT_CODE })).toBe('skipped')

    // Cancellation takes precedence even when exitCode is 0 or 78.
    expect(resolveCommandRunStatus({ exitCode: PIPELINE_SKIP_EXIT_CODE, signal: null, cancelled: true })).toBe('cancelled')
    expect(resolveCommandRunStatus({ exitCode: 0, signal: null, cancelled: true })).toBe('cancelled')
    expect(resolveCommandRunStatus({ exitCode: 1, signal: 'SIGTERM', error: 'aborted', cancelled: true })).toBe('cancelled')

    // Any signal or error forces failed even if exitCode is 78 or 0.
    expect(resolveCommandRunStatus({ exitCode: PIPELINE_SKIP_EXIT_CODE, signal: 'SIGTERM' })).toBe('failed')
    expect(resolveCommandRunStatus({ exitCode: PIPELINE_SKIP_EXIT_CODE, signal: null, error: 'spawn error' })).toBe('failed')
    expect(resolveCommandRunStatus({ exitCode: 0, signal: 'SIGINT' })).toBe('failed')
    expect(resolveCommandRunStatus({ exitCode: 0, error: 'unexpected error' })).toBe('failed')

    // Other non-zero or missing exit codes resolve to failed.
    expect(resolveCommandRunStatus({ exitCode: 1, signal: null })).toBe('failed')
    expect(resolveCommandRunStatus({ exitCode: null, signal: null })).toBe('failed')
    expect(resolveCommandRunStatus({ exitCode: undefined, signal: null })).toBe('failed')
  })

  it('settles attached exit code 78 runs as skipped, persists each run independently without folding, and suppresses Bark across all notify policies', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: skip-failure',
        '      name: Skip Failure Policy',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: exit 78',
        '      notify: failure',
        '    - id: skip-always',
        '      name: Skip Always Policy',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: exit 78',
        '      notify: always',
        '    - id: skip-none',
        '      name: Skip None Policy',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: exit 78',
        '      notify: none',
      ].join('\n'),
    )

    const { spawnFn } = createFakeSpawner((rec) => {
      queueMicrotask(() => {
        rec.child.stdout.write('nothing to publish\n')
        rec.child.emitExit(PIPELINE_SKIP_EXIT_CODE, null)
      })
    })
    const barkCalls: BarkNotificationInput[] = []
    const eventBus = new WrenyardEventBus()
    const runUpdatedEvents: Array<{ severity: string; status: string; exitCode?: number | null }> = []
    eventBus.subscribe({
      handle: (evt) => {
        if (evt.kind === 'pipeline.run.updated') {
          const run = evt.data?.run as { status: string; exitCode?: number | null } | undefined
          if (run) {
            runUpdatedEvents.push({ severity: evt.severity, status: run.status, exitCode: run.exitCode })
          }
        }
      },
    })

    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/skip-key' } },
      }),
      spawnFn,
      sendBark: async (input) => {
        barkCalls.push(input)
        return { ok: true, status: 200 }
      },
      eventBus,
    })
    activeServices.push(service)
    await service.start()

    // Trigger skip-failure twice consecutively to verify independent records with no history folding.
    const { run: firstRun } = await service.trigger({ project: 'demo', pipelineId: 'skip-failure' })
    await service.waitForActiveRuns()
    const { run: secondRun } = await service.trigger({ project: 'demo', pipelineId: 'skip-failure' })
    await service.waitForActiveRuns()

    // Trigger skip-always and skip-none as well.
    const { run: alwaysRun } = await service.trigger({ project: 'demo', pipelineId: 'skip-always' })
    await service.waitForActiveRuns()
    const { run: noneRun } = await service.trigger({ project: 'demo', pipelineId: 'skip-none' })
    await service.waitForActiveRuns()

    // All three notify policies suppress Bark for skipped runs.
    expect(barkCalls).toHaveLength(0)

    const failurePolicyRuns = service.runs({ project: 'demo', pipelineId: 'skip-failure' }).runs
    expect(failurePolicyRuns).toHaveLength(2)
    expect(new Set(failurePolicyRuns.map(r => r.runId))).toEqual(new Set([firstRun.runId, secondRun.runId]))
    for (const run of failurePolicyRuns) {
      expect(run.status).toBe('skipped')
      expect(run.exitCode).toBe(78)
      expect(run.signal).toBeNull()
      expect(run.finishedAt).toBeDefined()
    }

    expect(service.getRun(alwaysRun.runId)).toMatchObject({ status: 'skipped', exitCode: 78, signal: null })
    expect(service.getRun(noneRun.runId)).toMatchObject({ status: 'skipped', exitCode: 78, signal: null })

    // Verify independent records persisted to state.json without folding.
    const rawState = JSON.parse(await readFile(join(env.stateDir, 'state.json'), 'utf8')) as {
      runs: Array<{ runId: string; status: string; exitCode?: number | null }>
    }
    expect(rawState.runs).toHaveLength(4)
    expect(rawState.runs.every(r => r.status === 'skipped' && r.exitCode === 78)).toBe(true)

    // Skipped runs emit info severity rather than warning.
    const skippedUpdates = runUpdatedEvents.filter(e => e.status === 'skipped')
    expect(skippedUpdates).toHaveLength(4)
    expect(skippedUpdates.every(e => e.severity === 'info' && e.exitCode === 78)).toBe(true)
  })

  it('gives cancellation precedence over exit code 78 and marks signaled exit code 78 as failed', async () => {
    const env = await createTempWorkspace()
    tempRoots.push(env.root)
    const hostName = 'dev-mac'

    await writeProjectFile(
      env.workspaceRoot,
      'demo',
      env.checkoutPath,
      hostName,
      [
        '    - id: cancel-race',
        '      name: Cancel Race',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: trap "exit 78" TERM; sleep 60',
        '      notify: failure',
        '    - id: signal-78',
        '      name: Signal 78',
        '      env: dev-mac',
        '      trigger: { kind: manual }',
        '      command: exit 78',
        '      notify: failure',
      ].join('\n'),
    )

    let resolveCancelChild!: (child: FakeChildProcess) => void
    const cancelChildReady = new Promise<FakeChildProcess>((resolve) => { resolveCancelChild = resolve })
    const { spawnFn } = createFakeSpawner((rec) => {
      const cmd = rec.args[rec.args.length - 1] ?? ''
      if (cmd.includes('trap')) {
        // Simulate a process that catches SIGTERM and exits with code 78.
        rec.child.kill = (signal?: NodeJS.Signals | number) => {
          rec.child.killedSignals.push(signal)
          queueMicrotask(() => rec.child.emitExit(PIPELINE_SKIP_EXIT_CODE, null))
          return true
        }
        resolveCancelChild(rec.child)
      } else {
        queueMicrotask(() => rec.child.emitExit(PIPELINE_SKIP_EXIT_CODE, 'SIGTERM'))
      }
    })

    const barkCalls: BarkNotificationInput[] = []
    const service = new PipelineService({
      workspaceRoot: env.workspaceRoot,
      stateDir: env.stateDir,
      currentEnvName: () => 'dev-mac',
      hostname: () => hostName,
      readConfig: () => ({
        botAlerts: { bark: { enabled: true, url: 'https://api.day.app/signal-key' } },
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

    // 1. User stops run -> child exits 78 -> must settle as cancelled, not skipped.
    const { run: cancelRun } = await service.trigger({ project: 'demo', pipelineId: 'cancel-race' })
    await cancelChildReady
    const stopped = await service.stopRun({ runId: cancelRun.runId })
    expect(stopped.stopped).toBe(true)
    expect(stopped.run.status).toBe('cancelled')
    expect(stopped.run.exitCode).toBe(78)
    expect(barkCalls).toHaveLength(0)

    // 2. Exit code 78 accompanied by a signal must settle as failed and notify on failure policy.
    const { run: signaledRun } = await service.trigger({ project: 'demo', pipelineId: 'signal-78' })
    await service.waitForActiveRuns()
    const settledSignaled = service.getRun(signaledRun.runId)
    expect(settledSignaled?.status).toBe('failed')
    expect(settledSignaled?.exitCode).toBe(78)
    expect(settledSignaled?.signal).toBe('SIGTERM')
    expect(barkCalls).toHaveLength(1)
    expect(barkCalls[0]!.title).toContain('执行失败')
  })
})
