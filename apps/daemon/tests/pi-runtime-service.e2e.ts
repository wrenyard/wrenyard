// L3 half of pi-runtime-service.spec.ts: these tests start real child processes (sh, ps). The in-process cases stay in
// pi-runtime-service.spec.ts. docs/development.md describes the test tiers.
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listPiModels, piLaunchCommand } from '@wrenyard/client-pi'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveRoleLaunchChain } from '../lib/config/endpoint.mts'
import type { WrenyardModelsConfig } from '../lib/config/types.mts'
import { teardownDaemonResources } from '../lib/daemon/daemon.mts'
import type { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import {
  AgentExecutor, type AgentEvent, type AgentModelSpec, type AgentRunSpec,
} from '../lib/daemon/execution/index.mts'
import { findPiSession } from '../lib/daemon/execution/drivers/pi/session-repair.mts'
import { runTicketStage } from '../lib/daemon/services/ticket-stage.mts'
import { createPiModelDirectory } from '../lib/daemon/services/pi-model-directory.mts'
import { SessionService } from '../lib/daemon/services/session-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { installFakePi, processAlive, waitFor } from './fake-pi.ts'

// Source for every case below: Wrenyard V2 Spec 01, Feature 1 (unified PiRuntimeService).

let dir: string
let fakePi: string
let argvLog: string
let grandchildPidFile: string
const services: AgentExecutor[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pi-runtime-'))
  // A JS entry is started through Node on Windows, as the npm pi.cmd shim resolves, so the
  // Windows command line measured below carries both paths.
  fakePi = join(dir, 'pi entry.cjs')
  renameSync(installFakePi(dir), fakePi)
  argvLog = join(dir, 'argv.jsonl')
  grandchildPidFile = join(dir, 'grandchild.pid')
})

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.shutdown()))
  rmSync(dir, { recursive: true, force: true })
})

/** A runtime on the fake pi. `sessions` makes the fake keep session files under an isolated agent directory, as pi does under the home directory. */
function service(models: WrenyardModelsConfig, budget?: ResourceBudgetManager, sessions = false): AgentExecutor {
  const created = new AgentExecutor({
    readConfig: () => ({ models }),
    ...(budget ? { budget } : {}),
    env: { ...process.env, FAKE_PI_ARGV_LOG: argvLog, FAKE_PI_CHILD_PID: grandchildPidFile, PI_CODING_AGENT_DIR: join(dir, 'pi-agent'),
      FAKE_PI_TRACE: join(dir, 'trace.jsonl'), ...(sessions && { FAKE_PI_SESSIONS: '1' }) },
    resolveExecutable: async () => fakePi,
  })
  services.push(created)
  return created
}

function spec(
  overrides: Partial<Omit<AgentRunSpec, 'meta'>> & {
    runId?: string
    resultFilePath?: string
    eventsLog?: string
    workspace?: string
    owner?: AgentRunSpec['meta']['owner']
    meta?: Partial<AgentRunSpec['meta']>
  } = {},
  modelChain: readonly AgentModelSpec[] = [{ model: 'pi:ok/worker', reasoningEffort: 'medium' }],
): AgentRunSpec {
  const { runId, resultFilePath, eventsLog, workspace, owner, meta, ...rest } = overrides
  return {
    modelChain,
    cwd: dir,
    prompt: 'Implement the ticket; keep $(this) and `that` literal',
    ...rest,
    meta: {
      runId: runId ?? 'run-1',
      resultFilePath: resultFilePath ?? join(dir, 'run', 'result.json'),
      ...(eventsLog ? { eventsLog } : {}),
      ...(workspace ? { workspace } : {}),
      ...(owner ? { owner } : {}),
      ...meta,
    },
  }
}

function invocations(): string[][] {
  if (!existsSync(argvLog)) return []
  return readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[])
}

function jsonl(path: string): Record<string, unknown>[] {
  return readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
}

function resultFile(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}
const grandchildPid = (): number => Number(readFileSync(grandchildPidFile, 'utf8'))

describe('AgentExecutor Pi launch', () => {
  it('uses the host Pi profile for official, custom and inherited models across outer-resolved chains', async () => {
    const models: WrenyardModelsConfig = {
      worker: { model: 'group/worker' },
      reviewer: { model: 'magpie/group/reviewer' },
      planner: { model: 'openai-codex/gpt-6.2-sol' },
      bots: { model: 'magpie/group/worker' },
    }
    const runtime = service(models, await fixedBudget())
    const roles = ['worker', 'reviewer', 'planner', 'bots', undefined] as const
    const expected = ['group/worker', 'magpie/group/reviewer', 'openai-codex/gpt-6.2-sol', 'magpie/group/worker', 'pi-default']
    for (const [index, role] of roles.entries()) {
      const modelChain = resolveRoleLaunchChain({ models }, role ?? 'default')
      const request = spec({
        runId: `role-${index}`,
        resultFilePath: join(dir, `role-${index}.json`),
        ...(role === 'reviewer' && {
          tools: { builtinTools: ['read', 'grep', 'find', 'ls'], disableDefaultExtensions: true, disableMcp: true, disableContextFiles: true },
          concurrency: { pool: 'compute', processWork: 'reviewer', budgetClass: 'reviewer' },
          owner: { kind: 'reviewer', ref: 'T-1' },
        }),
      }, modelChain)
      expect(await (await runtime.run(request)).result).toMatchObject({ exitCode: 0, model: expected[index] })
      expect(resultFile(request.meta.resultFilePath!).model).toBe(expected[index])
      const argv = invocations()[index]
      expect(argv).not.toContain('--provider')
      if (role) expect(argv[argv.indexOf('--model') + 1]).toBe(expected[index])
      else expect(argv).not.toContain('--model')
    }
    const traces = jsonl(join(dir, 'trace.jsonl'))
    expect(traces).toHaveLength(roles.length)
    for (const trace of traces) expect(trace).toMatchObject({ agentDir: join(dir, 'pi-agent'), gatewayToken: false })
    expect(existsSync(join(dir, 'pi-agent', 'models.json'))).toBe(false)
  })

  it('runs pi on the resolved model in json mode with the prompt as one argument', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'ok/worker', reasoningEffort: 'medium' }, default: { model: 'ok/default', reasoningEffort: 'high' } }
    const runtime = service(models)
    const handle = await runtime.run(spec({}, resolveRoleLaunchChain({ models }, 'worker')))
    expect(handle.model).toBe('ok/worker')
    expect(handle.pid).toBeGreaterThan(0)
    const result = await handle.result
    expect(result).toMatchObject({ status: 'completed', finalText: 'hello from ok/worker', exitCode: 0, model: 'ok/worker', outputStarted: true, timedOut: false, cancelled: false })
    expect(result.sessionHandle).toMatch(/^pi-session-ok-/)
    expect(invocations()).toEqual([[
      '--model', 'ok/worker', '--thinking', 'medium', '--mode', 'json',
      '-p', 'Implement the ticket; keep $(this) and `that` literal',
    ]])
  })

  it('persists the pause from structured Pi status and reset fields without an HTTP error string', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'scripted/worker', reasoningEffort: 'medium' } }
    const runtime = service(models)
    const script = join(dir, 'script.jsonl')
    const emit = { type: 'message_end', status_code: 429, message: { role: 'assistant', stopReason: 'error', resets_in: 90 } }
    writeFileSync(script, `${JSON.stringify({ emit })}\n{"exit":1}\n`)
    const request = spec({ env: { FAKE_PI_SCRIPT: script }, upstreamPauses: 1 }, resolveRoleLaunchChain({ models }, 'worker'))
    const { upstreamPause } = await (await runtime.run(request)).result
    expect(upstreamPause).toMatchObject({ pause_kind: 'upstream_quota', pause_detail: 'HTTP 429', count: 2 })
    expect(Date.parse(upstreamPause!.resume_after) - Date.parse(upstreamPause!.paused_at)).toBe(90_000)
    expect(resultFile(request.meta.resultFilePath!).upstream_paused).toEqual(upstreamPause)
  })

  it('passes a prompt that starts with a dash after the end of options', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'ok/worker', reasoningEffort: 'none' } }
    const runtime = service(models)
    await (await runtime.run(spec({ prompt: '--help me' }, resolveRoleLaunchChain({ models }, 'worker')))).result
    expect(invocations()[0]).toEqual(['--model', 'ok/worker', '--thinking', 'off', '--mode', 'json', '-p', '--', '--help me'])
  })

  it('pushes every canonical AgentEvent to the run subscriber and to service subscribers in stream order', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'ok/worker', reasoningEffort: 'high' } }
    const runtime = service(models)
    const perRun: AgentEvent[] = []
    const global: AgentEvent[] = []
    runtime.subscribe(event => global.push(event))
    const result = await (await runtime.run(spec({}, resolveRoleLaunchChain({ models }, 'worker')), { onEvent: event => perRun.push(event) })).result
    expect(perRun.map(event => event.type)).toEqual([
      'run.started', 'turn.started', 'text.delta', 'text.delta', 'turn.finished', 'run.ended',
    ])
    expect(perRun.at(-1)).toMatchObject({ type: 'run.ended', runId: 'run-1', status: 'completed', finalText: result.finalText })
    expect(global).toEqual(perRun)
  })

  it('writes the final result file with driver, model, and opaque session_handle (no role or pi_session_file)', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'ok/worker', reasoningEffort: 'high' } }
    const runtime = service(models)
    const result = await (await runtime.run(spec({}, resolveRoleLaunchChain({ models }, 'worker')))).result
    const stored = resultFile(join(dir, 'run', 'result.json'))
    expect(stored).toMatchObject({
      run_id: 'run-1', driver: 'pi', exit_code: 0, model: 'ok/worker',
      session_handle: result.sessionHandle, timed_out: false, cancelled: false, error: null,
    })
    expect(stored).not.toHaveProperty('role')
    expect(stored).not.toHaveProperty('pi_session_file')
  })

  it('keeps a finished background task run readable after restart until its owner acknowledges it', async () => {
    const models: WrenyardModelsConfig = { bots: { model: 'ok/task', reasoningEffort: 'low' } }
    const runtime = service(models, undefined, true)
    const launch = spec({
      owner: { kind: 'bot-task', ref: 'run-1' },
      workspace: dir,
      retention: 'keep',
      session: { storageDir: join(dir, 'task-session'), storageMode: 'direct' },
    }, resolveRoleLaunchChain({ models }, 'bots'))
    const result = await (await runtime.run(launch)).result
    await runtime.shutdown()
    const restarted = service(models)
    expect(await restarted.runRecord(dir, launch.meta.runId)).toMatchObject({ state: 'finished', session: { id: result.sessionHandle }, result_file: launch.meta.resultFilePath })
    expect(resultFile(launch.meta.resultFilePath!)).toMatchObject({ exit_code: 0 })
    await restarted.acknowledge(dir, launch.meta.runId)
    expect(await restarted.runRecord(dir, launch.meta.runId)).toBeUndefined()
  })

  it('resumes the given session handle and reports it back', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'ok/worker', reasoningEffort: 'high' } }
    const runtime = service(models)
    const result = await (await runtime.run(spec({ sessionHandle: 'pi-session-existing' }, resolveRoleLaunchChain({ models }, 'worker')))).result
    expect(invocations()[0]).toEqual(expect.arrayContaining(['--session', 'pi-session-existing']))
    expect(result.sessionHandle).toBe('pi-session-existing')
  })

  it('uses the outer-resolved model chain on every launch when config changes', async () => {
    const models: WrenyardModelsConfig = { bots: { model: 'ok/bots-a', reasoningEffort: 'low' } }
    const runtime = service(models)
    await (await runtime.run(spec({}, resolveRoleLaunchChain({ models }, 'bots')))).result
    models.bots = { model: 'ok/bots-b', reasoningEffort: 'low' }
    await (await runtime.run(spec({ runId: 'run-2' }, resolveRoleLaunchChain({ models }, 'bots')))).result
    expect(invocations().map(argv => argv[argv.indexOf('--model') + 1])).toEqual(['ok/bots-a', 'ok/bots-b'])
  })

  it('refuses a second live run with the same id', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'hang/worker', reasoningEffort: 'high' } }
    const runtime = service(models)
    const chain = resolveRoleLaunchChain({ models }, 'worker')
    const handle = await runtime.run(spec({}, chain))
    await expect(runtime.run(spec({}, chain))).rejects.toMatchObject({ code: 'run_active' })
    await handle.cancel('user')
  })
})

// Source: Windows ticket bot launches failed with spawn ENAMETOOLONG when a long
// prompt and system prompts exceeded the CreateProcess command line limit.
describe('AgentExecutor Pi command line budget', () => {
  const models: WrenyardModelsConfig = { default: { model: 'ok/default', reasoningEffort: 'high' } }
  const defaultChain = () => resolveRoleLaunchChain({ models }, 'default')

  /** Text of exactly `length` UTF-16 units carrying quotes, backslashes and non-ASCII characters. */
  function text(label: string, length: number): string {
    return `${label} "quotes" \\ backslash 中文\n${'x'.repeat(length)}`.slice(0, length)
  }

  function botOverrides(system: string): Partial<AgentRunSpec> {
    return {
      systemPrompt: system,
      systemPromptMode: 'replace',
      tools: {
        customTools: [{ name: 'message' }],
        disableDefaultExtensions: true,
        disableMcp: true,
        disableContextFiles: true,
        disableSkills: true,
        isolateToolEnv: true,
      },
      session: { storageDir: join(dir, 'bot-sessions'), storageMode: 'direct', continueLatest: true },
    }
  }

  function readArgumentFile(argv: string[], flag: string, prefix = '') {
    const arg = argv[argv.indexOf(flag) + 1]!
    expect(arg.startsWith(prefix)).toBe(true)
    const path = arg.slice(prefix.length)
    return { path, content: readFileSync(path, 'utf8'), mode: statSync(path).mode & 0o777 }
  }

  function windowsLineLength(argv: string[]): number {
    const { command, args } = piLaunchCommand(fakePi, argv, 'win32')
    // Quote as Node does on Windows: escape quotes and any backslashes
    // immediately before a quote, including the generated closing quote.
    const line = [command, ...args].map(arg => !arg || /[ \t"]/.test(arg)
      ? `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/g, '$&$&')}"` : arg).join(' ')
    return line.length + 1
  }

  it.each([
    ['-p', '@', (value: string) => ({ prompt: value })],
    ['--append-system-prompt', '', (value: string) => ({ systemPrompt: value, systemPromptMode: 'append' as const })],
    ['--system-prompt', '', (value: string) => botOverrides(value)],
  ] as const)('passes an overlong %s value through a private file and removes it on completion', async (flag, prefix, overrides) => {
    const runtime = service(models)
    const value = text(flag, 40_000)
    let file: ReturnType<typeof readArgumentFile> | undefined
    const handle = await runtime.run(spec(overrides(value), defaultChain()), { onEvent(event) {
      if (event.type === 'turn.started') file = readArgumentFile(invocations()[0]!, flag, prefix)
    } })
    expect(await handle.result).toMatchObject({ exitCode: 0 })
    expect(file?.content).toBe(value)
    if (process.platform !== 'win32') expect(file?.mode).toBe(0o600)
    expect(windowsLineLength(invocations()[0]!)).toBeLessThanOrEqual(30_000)
    expect(existsSync(file!.path)).toBe(false)
  })

  it('moves text into a file when individually short arguments exceed the budget after Windows quoting', async () => {
    const runtime = service(models)
    const prompt = text('Request: ', 14_000)
    const systemPrompt = text(`Policy: ${'\\"'.repeat(3_500)}`, 15_000)
    const handle = await runtime.run(spec({ ...botOverrides(systemPrompt), prompt }, [{ model: 'pi:hang/bot', reasoningEffort: 'high' }]))
    expect(await waitFor(() => existsSync(grandchildPidFile))).toBe(true)
    const [argv] = invocations()
    const file = readArgumentFile(argv!, '--system-prompt')
    const inline = argv!.map((arg, i) => i === argv!.indexOf('--system-prompt') + 1 ? systemPrompt : arg)
    expect(inline.join(' ').length).toBeLessThan(30_000)
    expect(windowsLineLength(inline)).toBeGreaterThan(32_767)
    expect(file.content).toBe(systemPrompt)
    expect(argv!.at(-1)).toBe(prompt)
    expect(windowsLineLength(argv!)).toBeLessThanOrEqual(30_000)
    await handle.cancel('user')
    expect(await handle.result).toMatchObject({ cancelled: true })
    expect(existsSync(file.path)).toBe(false)
  })

  it('passes the complete ticket stage prompt and keeps its batch marker in argv', async () => {
    const runtime = service(models)
    const prompt = text('[ticket-trigger-batch run-1]\nFacts: ', 40_000)
    let file: ReturnType<typeof readArgumentFile> | undefined
    runtime.subscribe(event => {
      if (event.type === 'turn.started') file = readArgumentFile(invocations()[0]!, '-p', '@')
    })
    const runDir = join(dir, 'run')
    const storageDir = join(dir, 'bot-sessions')
    const stage = await runTicketStage(runtime, {
      modelChain: defaultChain(),
      cwd: dir,
      systemPrompt: 'Review the ticket',
      systemPromptMode: 'replace',
      tools: {
        customTools: [{ name: 'message' }],
        disableDefaultExtensions: true,
        disableMcp: true,
        disableContextFiles: true,
        disableSkills: true,
        isolateToolEnv: true,
      },
      meta: { runId: 'run-1', workspace: dir, owner: { kind: 'ticket-bot', ref: 'sample' } },
    }, runDir, { dir: storageDir, seeded: false }, () => prompt, () => { throw new Error('Unexpected session rotation') }, new AbortController().signal)
    expect(stage).toMatchObject({ answer: 'hello from ok/default', injected: true, error: undefined })
    expect(file?.content).toBe(prompt)
    const [argv] = invocations()
    expect(argv!.slice(-2)).toEqual([`@${file!.path}`, '[ticket-trigger-batch run-1]'])
    expect(windowsLineLength(argv!)).toBeLessThanOrEqual(30_000)
    expect(readdirSync(runDir).sort()).toEqual(['result.json'])
  })

  it('keeps an existing attachment when the prompt also moves to a file', async () => {
    const runtime = service(models)
    const promptFile = join(dir, 'existing.txt')
    writeFileSync(promptFile, 'existing context')
    const prompt = text('Request: ', 40_000)
    let attached: string[] | undefined
    const handle = await runtime.run(spec({ promptFile, prompt }, defaultChain()), { onEvent(event) {
      if (event.type === 'turn.started') {
        attached = invocations()[0]!.filter(arg => arg.startsWith('@')).map(arg => readFileSync(arg.slice(1), 'utf8'))
      }
    } })
    expect(await handle.result).toMatchObject({ exitCode: 0 })
    expect(attached).toEqual(['existing context', prompt])
    expect(readFileSync(promptFile, 'utf8')).toBe('existing context')
  })

  it('removes generated files when the operating system refuses to spawn Pi', async () => {
    const runtime = service(models)
    await expect(runtime.run(spec({ cwd: join(dir, 'missing-cwd'), workspace: dir,
      prompt: text('Request: ', 40_000), systemPrompt: text('Policy: ', 40_000) }, defaultChain()))).rejects.toMatchObject({ code: 'spawn_failed', cause: { code: 'ENOENT' } })
    expect(invocations()).toEqual([])
    expect(readdirSync(join(dir, 'run'))).toEqual([])
  })
})

describe('AgentExecutor Pi timeout', () => {
  it('kills the whole process group with SIGKILL when the time limit expires', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'hang/worker', reasoningEffort: 'high' }, default: { model: 'ok/default', reasoningEffort: 'high' } }
    const runtime = service(models)
    // The limit outlasts the fake pi's Node startup, so the grandchild exists when it fires.
    const handle = await runtime.run(spec({ timeoutMs: 2_000 }, resolveRoleLaunchChain({ models }, 'worker')))
    expect(await waitFor(() => existsSync(grandchildPidFile))).toBe(true)
    expect(processAlive(handle.pid!)).toBe(true)
    const leader = handle.pid!
    const result = await handle.result
    expect(result).toMatchObject({ signal: 'SIGKILL', timedOut: true, exitCode: 137 })
    expect(processAlive(leader)).toBe(false)
    expect(await waitFor(() => !processAlive(grandchildPid()))).toBe(true)
    expect(await waitFor(() => !processAlive(-leader))).toBe(true)
  }, 15_000)

  it('stops a run at its timeout on the selected model', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'hang/worker', reasoningEffort: 'high' }, default: { model: 'ok/default', reasoningEffort: 'high' } }
    const runtime = service(models)
    const result = await (await runtime.run(spec({ timeoutMs: 2_000 }, resolveRoleLaunchChain({ models }, 'worker')))).result
    expect(result).toMatchObject({ model: 'hang/worker', timedOut: true })
    expect(invocations()).toHaveLength(1)
    expect(resultFile(join(dir, 'run', 'result.json'))).toMatchObject({ timed_out: true, signal: 'SIGKILL' })
  }, 15_000)
})

// Model slot settings without a fallback (user decision 2026-12-12): a launch runs on one model and never retries on another.
describe('AgentExecutor Pi single model per chain', () => {
  it('fails the run when the selected model fails before any output, without a second attempt on models.default', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'fail-early/worker', reasoningEffort: 'medium' }, default: { model: 'ok/default', reasoningEffort: 'high' } }
    const runtime = service(models)
    const events: AgentEvent[] = []
    const handle = await runtime.run(spec({}, resolveRoleLaunchChain({ models }, 'worker')), { onEvent: event => events.push(event) })
    const result = await handle.result
    expect(result).toMatchObject({ exitCode: 1, model: 'fail-early/worker', outputStarted: false, error: 'invalid request for fail-early/worker' })
    expect(invocations().map(argv => argv[argv.indexOf('--model') + 1])).toEqual(['fail-early/worker'])
  })

  it('records the failed attempt with opaque session_handle without exposing pi_session_file', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'fail-early/worker', reasoningEffort: 'medium' } }
    const runtime = service(models, undefined, true)
    await (await runtime.run(spec({}, resolveRoleLaunchChain({ models }, 'worker')))).result
    const stored = resultFile(join(dir, 'run', 'result.json'))
    expect(stored).toMatchObject({ driver: 'pi', exit_code: 1, model: 'fail-early/worker', error: 'invalid request for fail-early/worker' })
    expect(stored).not.toHaveProperty('fallback_model')
    expect(stored).not.toHaveProperty('fallback_used')
    expect(stored).not.toHaveProperty('pi_session_file')
    expect(stored).not.toHaveProperty('role')
    expect(stored.attempts).toMatchObject([
      { model: 'fail-early/worker', exit_code: 1, output_started: false, error: 'invalid request for fail-early/worker' },
    ])
    const [attempt] = stored.attempts as { session_handle: string }[]
    expect(attempt.session_handle).toMatch(/^pi-session-fail-early-\d+$/)
    expect(stored.session_handle).toBe(attempt.session_handle)
    expect(readdirSync(join(dir, 'run'))).toEqual(['result.json'])
  })

  it('fails the run once the model has produced output', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'fail-late/worker', reasoningEffort: 'high' }, default: { model: 'ok/default', reasoningEffort: 'high' } }
    const runtime = service(models)
    const result = await (await runtime.run(spec({}, resolveRoleLaunchChain({ models }, 'worker')))).result
    expect(result).toMatchObject({ exitCode: 1, model: 'fail-late/worker', outputStarted: true, error: 'stream interrupted' })
    expect(invocations()).toHaveLength(1)
  })

  it('reports a user abort before any output as cancelled', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'hang/worker', reasoningEffort: 'high' }, default: { model: 'ok/default', reasoningEffort: 'high' } }
    const runtime = service(models)
    const handle = await runtime.run(spec({}, resolveRoleLaunchChain({ models }, 'worker')))
    expect(await waitFor(() => existsSync(grandchildPidFile))).toBe(true)
    await handle.cancel('user')
    const result = await handle.result
    expect(result).toMatchObject({ cancelled: true, cancelReason: 'user', outputStarted: false, signal: 'SIGKILL' })
    expect(invocations()).toHaveLength(1)
    expect(await waitFor(() => !processAlive(grandchildPid()))).toBe(true)
  })
})

describe('daemon shutdown', () => {
  it('kills every live pi process group and settles each run as a shutdown cancellation', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'hang/worker', reasoningEffort: 'high' }, default: { model: 'ok/default', reasoningEffort: 'high' } }
    const runtime = service(models)
    const first = await runtime.run(spec({}, resolveRoleLaunchChain({ models }, 'worker')))
    expect(await waitFor(() => existsSync(grandchildPidFile))).toBe(true)
    const firstGrandchild = grandchildPid()
    rmSync(grandchildPidFile)
    const second = await runtime.run(spec({ runId: 'run-2', resultFilePath: join(dir, 'run-2', 'result.json') }, [{ model: 'pi:slow-output/chosen', reasoningEffort: 'high' }]))
    expect(await waitFor(() => existsSync(grandchildPidFile))).toBe(true)
    const secondGrandchild = grandchildPid()
    expect(runtime.activeCount).toBe(2)

    await teardownDaemonResources({ piRuntime: runtime })

    expect(await first.result).toMatchObject({ cancelled: true, cancelReason: 'shutdown', signal: 'SIGKILL' })
    expect(await second.result).toMatchObject({ cancelled: true, cancelReason: 'shutdown', outputStarted: true })
    expect(runtime.activeCount).toBe(0)
    for (const pid of [first.pid!, second.pid!, firstGrandchild, secondGrandchild]) {
      expect(await waitFor(() => !processAlive(pid))).toBe(true)
    }
    expect(resultFile(join(dir, 'run-2', 'result.json'))).toMatchObject({ cancelled: true, cancel_reason: 'shutdown' })
    expect(invocations()).toHaveLength(2)
  })
})

describe('Pi session context compaction', () => {
  it('does not inject a managed compaction extension for any Pi session configuration', async () => {
    const models: WrenyardModelsConfig = {
      worker: { model: 'ok/worker', reasoningEffort: 'high' },
      reviewer: { model: 'ok/reviewer', reasoningEffort: 'high' },
      planner: { model: 'ok/planner', reasoningEffort: 'high' },
      bots: { model: 'ok/bots', reasoningEffort: 'high' },
      default: { model: 'ok/default', reasoningEffort: 'high' },
    }
    const budget = await fixedBudget()
    const runtime = service(models, budget)
    const launches: { runId: string; slot: 'worker' | 'reviewer' | 'planner' | 'bots' | 'default'; owner?: AgentRunSpec['meta']['owner'] }[] = [
      { runId: 'run-worker', slot: 'worker' },
      { runId: 'run-reviewer', slot: 'reviewer', owner: { kind: 'reviewer', ref: 'T-1' } },
      { runId: 'run-planner', slot: 'planner', owner: { kind: 'planner', ref: 'S-1' } },
      { runId: 'run-bots', slot: 'bots' },
      { runId: 'run-interactive', slot: 'default' },
    ]
    for (const item of launches) {
      await (await runtime.run(spec({ runId: item.runId, owner: item.owner }, resolveRoleLaunchChain({ models }, item.slot)))).result
    }
    expect(invocations()).toHaveLength(launches.length)
    for (const argv of invocations()) {
      expect(argv.some(arg => arg.includes('compaction'))).toBe(false)
    }
    expect(existsSync(join(dir, 'run', 'result.json.compaction.mjs'))).toBe(false)
  })
})

// Source: Wrenyard V2 pi native session transcript spec, section 10 case 5 (Bot part).
describe('runs without an event copy', () => {
  const botSpec = (storageDir = join(dir, 'bot-sessions')): Partial<AgentRunSpec> => ({
    systemPrompt: 'Review the ticket',
    systemPromptMode: 'replace',
    tools: {
      customTools: [{ name: 'message' }],
      disableDefaultExtensions: true,
      disableMcp: true,
      disableContextFiles: true,
      disableSkills: true,
      isolateToolEnv: true,
    },
    session: { storageDir, storageMode: 'direct', continueLatest: true },
  })

  it('writes only the result file while pushing canonical events, and keeps Pi session files private', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'ok/worker', reasoningEffort: 'medium' } }
    const runtime = service(models, undefined, true)
    const types: string[] = []
    const result = await (await runtime.run({
      modelChain: resolveRoleLaunchChain({ models }, 'worker'),
      cwd: dir,
      prompt: 'Implement the ticket',
      retention: 'keep',
      meta: { runId: 'run-1', workspace: dir, owner: { kind: 'worker', ref: 'APP-1' }, resultFilePath: join(dir, 'run', 'result.json') },
    }, { onEvent: event => { types.push(event.type) } })).result
    expect(result).toMatchObject({ status: 'completed', finalText: 'hello from ok/worker', exitCode: 0, model: 'ok/worker' })
    expect(types).toEqual(['run.started', 'turn.started', 'text.delta', 'text.delta', 'turn.finished', 'run.ended'])
    expect(readdirSync(join(dir, 'run'))).toEqual(['result.json'])
    const stored = resultFile(join(dir, 'run', 'result.json'))
    expect(stored).not.toHaveProperty('pi_session_file')
    expect(stored).not.toHaveProperty('role')
    expect(stored.session_handle).toBe(result.sessionHandle)
    const privateFile = (await findPiSession(dir, { id: result.sessionHandle }, { ...process.env, PI_CODING_AGENT_DIR: join(dir, 'pi-agent') }))!
    const roles = (path: string) => jsonl(path).flatMap(record => record.type === 'message' ? [(record.message as { role: string }).role] : [])
    expect(roles(privateFile)).toEqual(['user', 'assistant'])
    expect(await runtime.runRecord(dir, 'run-1')).toMatchObject({ state: 'finished', result_file: join(dir, 'run', 'result.json') })
    expect(await runtime.runRecord(dir, 'run-1')).not.toHaveProperty('events_log')
  })

  it('persists canonical AgentEvents to events.jsonl when eventsLog is provided on a Pi run', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'think/worker', reasoningEffort: 'medium' } }
    const runtime = service(models)
    const eventsLog = join(dir, 'run', 'events.jsonl')
    const emitted: string[] = []
    const result = await (await runtime.run({
      modelChain: resolveRoleLaunchChain({ models }, 'worker'),
      cwd: dir,
      prompt: 'Implement the ticket',
      meta: {
        runId: 'run-canonical-pi',
        owner: { kind: 'worker', ref: 'APP-1' },
        eventsLog,
        resultFilePath: join(dir, 'run', 'result.json'),
      },
    }, { onEvent: event => emitted.push(event.type) })).result
    expect(result).toMatchObject({ exitCode: 0, model: 'think/worker' })
    const persisted = jsonl(eventsLog)
    expect(persisted.map(event => event.type)).toEqual(emitted)
    expect(persisted[0]).toMatchObject({ type: 'run.started', runId: 'run-canonical-pi', driver: 'pi', model: 'think/worker' })
    expect(persisted.some(event => event.type === 'thinking.delta')).toBe(true)
    expect(persisted.some(event => event.type === 'text.delta')).toBe(true)
    expect(persisted.at(-1)).toMatchObject({ type: 'run.ended', status: 'completed', finalText: 'hello from think/worker' })
  })

  it('keeps a ticket Bot turn with several thinking deltas free of event copies (no event copy)', async () => {
    const models: WrenyardModelsConfig = { bots: { model: 'think/ticket', reasoningEffort: 'low' } }
    const runtime = service(models)
    const runDir = join(dir, 'turn')
    const storageDir = join(dir, 'bot-sessions')
    const stage = await runTicketStage(runtime, {
      modelChain: resolveRoleLaunchChain({ models }, 'bots'),
      cwd: dir,
      systemPrompt: 'Review the ticket',
      systemPromptMode: 'replace',
      tools: {
        customTools: [{ name: 'message' }],
        disableDefaultExtensions: true,
        disableMcp: true,
        disableContextFiles: true,
        disableSkills: true,
        isolateToolEnv: true,
      },
      meta: { runId: 'turn-1', workspace: dir, owner: { kind: 'ticket-bot', ref: 'APP-1' } },
    }, runDir, { dir: storageDir, seeded: false }, () => '[ticket-trigger-batch turn-1]\nReview the ticket',
      () => { throw new Error('Unexpected session rotation') }, new AbortController().signal)
    expect(stage).toMatchObject({ answer: 'hello from think/ticket', error: undefined })
    expect(readdirSync(runDir)).toEqual(['result.json'])
  })

  it('keeps an interactive session turn free of event copies (no event copy)', async () => {
    const models: WrenyardModelsConfig = { default: { model: 'group/worker', reasoningEffort: 'high' } }
    const runtime = service(models)
    const env = { ...process.env, WRENYARD_PI_BIN: fakePi, PI_CODING_AGENT_DIR: join(dir, 'pi-agent'), FAKE_PI_LIST_MODELS: 'all' }
    const directory = createPiModelDirectory(() => listPiModels({ env }))
    const stateRoot = join(dir, 'state')
    const sessions = new SessionService({ workspaceRoot: dir, stateRoot, runtime, persistence: createJsonlPersistence({ workspaceRoot: dir, stateRoot }),
      snapshot: async () => ({ takenAt: '', deviceName: 'fixture', agents: '', memoryIndex: '', builtinTasks: [], projects: [] }),
      directory, readConfig: () => ({ models }) })
    const { sessionId } = await sessions.createSession()
    await sessions.send(sessionId, { text: 'Say hello', model: { auto: true } })
    await expect.poll(() => sessions.readLedger(sessionId).some(event => event.type === 'reply.sent')).toBe(true)
    await expect.poll(() => sessions.hasRunningTurns()).toBe(false)
    expect(sessions.readLedger(sessionId).find(event => event.type === 'reply.sent')).toMatchObject({ text: 'hello from group/worker' })
    expect(readdirSync(join(stateRoot, 'sessions', sessionId))).toEqual(['turn-1.json'])
    expect(jsonl(join(dir, 'trace.jsonl'))).toMatchObject([{ agentDir: env.PI_CODING_AGENT_DIR, gatewayToken: false }])
    await sessions.close()
  })
})
