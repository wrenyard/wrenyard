import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { parsePiListModelsOutput } from '@wrenyard/client-pi'
import { SessionService } from '../lib/daemon/services/session-service.mts'
import { createPiModelDirectory } from '../lib/daemon/services/pi-model-directory.mts'
import { normalizeWrenyardServiceConfig, resolveRoleLaunchModel } from '../lib/config/index.mts'
import { resolveRoleLaunchChain } from '../lib/config/endpoint.mts'
import { DEFAULT_PI_SESSION_TIMEOUT_MS, type WrenyardModelsConfig } from '../lib/config/types.mts'
import { teardownDaemonResources } from '../lib/daemon/daemon.mts'
import type { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import {
  AgentExecutor,
  AgentExecutorError,
  buildPiArgs,
  resolvePiExecutable,
  settleAgentRun,
  shouldCleanupWorktree,
  type AgentRunSpec,
} from '../lib/daemon/execution/index.mts'
import { installFakePi } from './fake-pi.ts'

let dir: string
let fakePi: string
let argvLog: string
let grandchildPidFile: string
const services: AgentExecutor[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pi-runtime-'))
  fakePi = join(dir, 'pi entry.cjs')
  renameSync(installFakePi(dir), fakePi)
  argvLog = join(dir, 'argv.jsonl')
  grandchildPidFile = join(dir, 'grandchild.pid')
})

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.shutdown()))
  rmSync(dir, { recursive: true, force: true })
})

function service(models: WrenyardModelsConfig, budget?: ResourceBudgetManager, sessions = false): AgentExecutor {
  const created = new AgentExecutor({
    readConfig: () => ({ models }),
    ...(budget ? { budget } : {}),
    env: { ...process.env, FAKE_PI_ARGV_LOG: argvLog, FAKE_PI_CHILD_PID: grandchildPidFile, ...(sessions && { FAKE_PI_SESSIONS: '1', PI_CODING_AGENT_DIR: join(dir, 'pi-agent') }) },
    resolvePiExecutable: async () => fakePi,
  })
  services.push(created)
  return created
}

function spec(overrides: Partial<AgentRunSpec> = {}): AgentRunSpec {
  return {
    modelChain: [{ model: 'ok/worker', reasoningEffort: 'high' }],
    cwd: dir,
    prompt: 'Implement the ticket; keep $(this) and `that` literal',
    meta: {
      runId: 'run-1',
      resultFilePath: join(dir, 'run', 'result.json'),
    },
    ...overrides,
  }
}

function invocations(): string[][] {
  if (!existsSync(argvLog)) return []
  return readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[])
}

describe('AgentExecutor Pi driver launch', () => {
  it.each(['openai-codex/gpt-6.2-sol', 'magpie/group/worker', 'group/worker'])('passes %s intact to Pi', model => {
    const args = buildPiArgs({
      spec: spec(),
      candidate: { model, reasoningEffort: 'medium' },
      prompt: 'hello',
    })
    expect(args.slice(0, 2)).toEqual(['--model', model])
    expect(args).not.toContain('--provider')
  })

  it('passes an independently selected provider and otherwise leaves empty slots to Pi', () => {
    expect(buildPiArgs({
      spec: spec(),
      candidate: { provider: 'custom', model: 'group/test', reasoningEffort: 'high' },
      prompt: 'hello',
    }).slice(0, 4)).toEqual(['--provider', 'custom', '--model', 'group/test'])
    for (const model of ['', ' ', resolveRoleLaunchModel({}, 'worker').model]) {
      const args = buildPiArgs({
        spec: spec(),
        candidate: { model, reasoningEffort: 'medium' },
        prompt: 'hello',
      })
      expect(args).not.toContain('--model')
      expect(args).not.toContain('--provider')
    }
  })

  it('admits local Pi models and supplies context metadata without creating a profile or injecting credentials', async () => {
    const runtime = service({})
    const runSpy = vi.spyOn(runtime, 'run').mockImplementation(async (runSpec) => ({
      runId: runSpec.meta.runId,
      pid: 1,
      model: 'pi-default',
      cancel: async () => {},
      subscribe: () => () => {},
      result: Promise.resolve({
        status: 'completed',
        finalText: '',
        model: 'pi-default',
        reasoningEffort: 'medium',
        exitCode: 0,
        outputStarted: true,
        timedOut: false,
        cancelled: false,
      }),
    }))
    const stateRoot = join(dir, 'state')
    const models = parsePiListModelsOutput('magpie group/worker 200K 32K yes yes')
    const directory = createPiModelDirectory(async () => models.length ? { status: 'ready', available: true, models } : { status: 'no_auth', available: false, models })
    const sessions = new SessionService({ workspaceRoot: dir, stateRoot, runtime, directory, readConfig: () => ({}),
      persistence: createJsonlPersistence({ workspaceRoot: dir, stateRoot }),
      snapshot: async () => ({ takenAt: '', deviceName: 'fixture', agents: '', memoryIndex: '', builtinTasks: [], projects: [] }) })
    try {
      const { sessionId } = await sessions.createSession()
      await expect(sessions.send(sessionId, { text: 'test', model: { provider: 'other', model: 'group/worker' } })).rejects.toThrow(/unavailable/)
      expect((await sessions.inspectContext({ sessionId, model: 'group/worker' })).model).toMatchObject({ contextWindow: 200_000, maxOutputTokens: 32_000 })
      const finished = new Promise<void>(resolve => {
        sessions.subscribe(sessionId, event => { if (event.type === 'turn.finished') resolve() })
      })
      await sessions.send(sessionId, { text: 'test', model: { auto: true } })
      await finished
      expect(runSpy).toHaveBeenCalledOnce()
      expect(runSpy.mock.calls[0][0].env).toBeUndefined()
      expect(runSpy.mock.calls[0][0].modelChain).toEqual([{ model: 'pi-default', reasoningEffort: 'medium' }])
      expect(runSpy.mock.calls[0][0].timeoutMs).toBe(DEFAULT_PI_SESSION_TIMEOUT_MS)
      expect(existsSync(join(stateRoot, 'sessions', sessionId, 'agent'))).toBe(false)
      models.length = 0
      await directory.refresh()
      await expect(sessions.send(sessionId, { text: 'test', model: { auto: true } })).rejects.toThrow('pi auth login')
    } finally { await sessions.close() }
  })

  it('rejects a relative result file path before anything spawns', async () => {
    const runtime = service({ worker: { model: 'ok/worker', reasoningEffort: 'high' } })
    await expect(runtime.run(spec({ meta: { runId: 'run-1', resultFilePath: 'result.json' } }))).rejects.toBeInstanceOf(AgentExecutorError)
    expect(invocations()).toEqual([])
  })

  it('treats reasoningEffort: "default" as unspecified instead of throwing when supportedEfforts excludes default', async () => {
    const models = parsePiListModelsOutput(`openai-codex gpt-6.2-sol 200K 32K yes yes
magpie group/worker 1M 64K no no`)
    const directory = createPiModelDirectory(async () => ({ status: 'ready', available: true, models }))
    const cfg = {
      models: {
        default: { model: 'pi:openai-codex/gpt-6.2-sol', reasoningEffort: 'default' as const },
        worker: { model: 'pi:openai-codex/gpt-6.2-sol', reasoningEffort: 'default' as const },
        bots: { model: 'pi:magpie/group/worker', reasoningEffort: 'default' as const },
      },
    }
    const runtime = new AgentExecutor({
      readConfig: () => cfg,
      env: { ...process.env, FAKE_PI_ARGV_LOG: argvLog, FAKE_PI_CHILD_PID: grandchildPidFile },
      resolvePiExecutable: async () => fakePi,
      resolveReasoningEfforts: async model => (await directory.lookup(model))?.reasoningEfforts,
    })
    services.push(runtime)

    const workerHandle = await runtime.run(spec({
      modelChain: resolveRoleLaunchChain(cfg, 'worker'),
      meta: { runId: 'run-default-worker', resultFilePath: join(dir, 'run', 'worker-result.json') },
    }))
    const workerOutcome = await workerHandle.result
    expect(workerOutcome.exitCode).toBe(0)
    expect(workerOutcome.reasoningEffort).toBe('medium')

    const botHandle = await runtime.run(spec({
      modelChain: resolveRoleLaunchChain(cfg, 'bots'),
      meta: { runId: 'run-default-bot', resultFilePath: join(dir, 'run', 'bot-result.json') },
    }))
    const botOutcome = await botHandle.result
    expect(botOutcome.exitCode).toBe(0)
    expect(botOutcome.reasoningEffort).toBe('none')

    const explicitHandle = await runtime.run(spec({
      modelChain: [{ model: 'pi:openai-codex/gpt-6.2-sol', reasoningEffort: 'high' }],
      meta: { runId: 'run-explicit-high', resultFilePath: join(dir, 'run', 'override-result.json') },
    }))
    const explicitOutcome = await explicitHandle.result
    expect(explicitOutcome.exitCode).toBe(0)
    expect(explicitOutcome.reasoningEffort).toBe('high')
  })

  it('SessionService.send falls back cleanly when default slot or request specifies reasoningEffort: "default"', async () => {
    const runtime = service({})
    const runSpy = vi.spyOn(runtime, 'run').mockImplementation(async (runSpec) => {
      const first = runSpec.modelChain[0]
      const effort = typeof first === 'string' ? 'medium' : (first.reasoningEffort ?? 'medium')
      return {
        runId: runSpec.meta.runId,
        pid: 1,
        model: 'pi:openai-codex/gpt-6.2-sol',
        cancel: async () => {},
        subscribe: () => () => {},
        result: Promise.resolve({
          status: 'completed',
          finalText: '',
          model: 'pi:openai-codex/gpt-6.2-sol',
          reasoningEffort: effort,
          exitCode: 0,
          outputStarted: true,
          timedOut: false,
          cancelled: false,
        }),
      }
    })
    const stateRoot = join(dir, 'state-default-effort')
    const piModels = parsePiListModelsOutput('openai-codex gpt-6.2-sol 200K 32K yes yes')
    const directory = createPiModelDirectory(async () => ({ status: 'ready', available: true, models: piModels }))
    const sessions = new SessionService({
      workspaceRoot: dir,
      stateRoot,
      runtime,
      directory,
      readConfig: () => ({ models: { default: { model: 'pi:openai-codex/gpt-6.2-sol', reasoningEffort: 'default' } } }),
      persistence: createJsonlPersistence({ workspaceRoot: dir, stateRoot }),
      snapshot: async () => ({ takenAt: '', deviceName: 'fixture', agents: '', memoryIndex: '', builtinTasks: [], projects: [] }),
    })
    try {
      const { sessionId } = await sessions.createSession()
      const done1 = new Promise<void>(resolve => {
        const off = sessions.subscribe(sessionId, event => { if (event.type === 'turn.finished') { off(); resolve() } })
      })
      await sessions.send(sessionId, { text: 'auto default slot', model: { auto: true } })
      await done1
      expect(runSpy).toHaveBeenCalledTimes(1)
      expect(runSpy.mock.calls[0]![0].modelChain[0]).toMatchObject({ reasoningEffort: 'medium' })

      const done2 = new Promise<void>(resolve => {
        const off = sessions.subscribe(sessionId, event => { if (event.type === 'turn.finished') { off(); resolve() } })
      })
      await sessions.send(sessionId, {
        text: 'explicit default effort',
        model: { provider: 'openai-codex', model: 'gpt-6.2-sol', reasoningEffort: 'default' },
      })
      await done2
      expect(runSpy).toHaveBeenCalledTimes(2)
      expect(runSpy.mock.calls[1]![0].modelChain[0]).toMatchObject({ reasoningEffort: 'medium' })
    } finally { await sessions.close() }
  })
})

describe('role launch model resolution', () => {
  const models: WrenyardModelsConfig = {
    default: { model: 'default-model', reasoningEffort: 'high' },
    worker: { model: 'worker-model', reasoningEffort: 'xhigh' },
  }

  it('launches a configured role slot on its own model', () => {
    expect(resolveRoleLaunchModel({ models }, 'worker')).toEqual({ model: 'worker-model', reasoningEffort: 'xhigh' })
  })

  it('runs an unconfigured role on models.default', () => {
    expect(resolveRoleLaunchModel({ models }, 'bots')).toEqual({ model: 'default-model', reasoningEffort: 'medium' })
  })

  it('passes the inherited Bot model to reviewers before falling back to the default slot', () => {
    const bots = { model: 'magpie/group/reviewer' }
    for (const [slots, expected] of [[{ ...models, bots }, bots.model], [models, models.default!.model]] as const) {
      const choice = resolveRoleLaunchModel({ models: slots }, 'reviewer')
      expect(buildPiArgs({ spec: spec(), candidate: choice, prompt: 'review' }).slice(0, 2)).toEqual(['--model', expected])
    }
  })

  it('applies an effort-only override to the role model', () => {
    expect(resolveRoleLaunchModel({ models }, 'worker', { reasoningEffort: 'low' })).toEqual({ model: 'worker-model', reasoningEffort: 'low' })
  })
})

describe('pi executable resolution', () => {
  it('prefers WRENYARD_PI_BIN over PATH', async () => {
    expect(await resolvePiExecutable({ WRENYARD_PI_BIN: fakePi, PATH: '' })).toBe(await import('node:fs').then(fs => fs.realpathSync(fakePi)))
  })

  it('fails with pi_binary_missing when no pi can be found', async () => {
    await expect(resolvePiExecutable({ PATH: join(dir, 'missing') })).rejects.toMatchObject({ code: 'pi_binary_missing' })
  })
})

describe('daemon shutdown', () => {
  it('refuses new launches after shutdown', async () => {
    const runtime = service({ worker: { model: 'ok/worker', reasoningEffort: 'high' } })
    await teardownDaemonResources({ piRuntime: runtime })
    await expect(runtime.run(spec())).rejects.toMatchObject({ code: 'runtime_closed' })
    expect(invocations()).toEqual([])
  })
})

describe('worktree cleanup policy', () => {
  it('only enables cleanup when cleanupWorktreePath is declared on the spec', () => {
    expect(shouldCleanupWorktree({ cleanupWorktreePath: '/trees/job-1' })).toBe(true)
    expect(shouldCleanupWorktree({ cleanupWorktreePath: undefined })).toBe(false)
    expect(shouldCleanupWorktree({ cleanupWorktreePath: '   ' })).toBe(false)
  })

  it('cleans after a rejected run and releases even when cleanup fails', async () => {
    const events: string[] = []
    const cleanup = vi.fn(async () => { events.push('cleanup'); throw new Error('scan failed') })
    const release = vi.fn(() => { events.push('release') })
    const log = vi.fn()
    await settleAgentRun(Promise.reject(new Error('run failed')), cleanup, release, log, 'run-1')
    expect(events).toEqual(['release', 'cleanup'])
    expect(cleanup).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith('warn', 'worktree process cleanup failed', expect.objectContaining({ runId: 'run-1' }))
    expect(log).toHaveBeenCalledWith('warn', 'agent run settlement failed', expect.objectContaining({ runId: 'run-1' }))
  })
})

describe('router compaction config removal', () => {
  it('ignores legacy router.compactionThresholdTokens without warning or keeping it in normalized config', () => {
    const warnings: string[] = []
    const config = normalizeWrenyardServiceConfig(
      { router: { compactionThresholdTokens: 200_000, intervalMs: 5_000 } },
      { configDir: dir, env: {}, warn: message => warnings.push(message) },
    )
    expect(warnings).toEqual([])
    expect(config.router).toEqual({ intervalMs: 5_000 })
    expect(config.router).not.toHaveProperty('compactionThresholdTokens')
  })
})
