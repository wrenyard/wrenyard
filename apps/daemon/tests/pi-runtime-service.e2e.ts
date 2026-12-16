// L3 half of pi-runtime-service.spec.ts: these tests start real child processes (sh, ps). The in-process cases stay in
// pi-runtime-service.spec.ts. docs/development.md describes the test tiers.
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { piLaunchCommand } from '@wrenyard/client-pi'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { WrenyardModelsConfig } from '../lib/config/types.mts'
import { teardownDaemonResources } from '../lib/daemon/daemon.mts'
import type { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import {
    PiRuntimeService, type PiLaunchSpec,
    type PiRuntimeEvent
} from '../lib/daemon/execution/pi-runtime-service.mts'
import { runTicketStage } from '../lib/daemon/execution/ticket-stage.mts'
import { workerCompactionExtension } from '../lib/daemon/execution/worker-compaction.mts'
import { SessionService } from '../lib/daemon/services/session-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { installFakePi, processAlive, waitFor } from './fake-pi.ts'

// Source for every case below: Wrenyard V2 Spec 01, Feature 1 (unified PiRuntimeService).

let dir: string
let fakePi: string
let argvLog: string
let grandchildPidFile: string
const services: PiRuntimeService[] = []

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
function service(models: WrenyardModelsConfig, budget?: ResourceBudgetManager, sessions = false): PiRuntimeService {
  const created = new PiRuntimeService({
    readConfig: () => ({ models }),
    ...(budget ? { budget } : {}),
    env: { ...process.env, FAKE_PI_ARGV_LOG: argvLog, FAKE_PI_CHILD_PID: grandchildPidFile, ...(sessions && { FAKE_PI_SESSIONS: '1', PI_CODING_AGENT_DIR: join(dir, 'pi-agent') }) },
    resolveExecutable: async () => fakePi,
  })
  services.push(created)
  return created
}

function spec(overrides: Partial<PiLaunchSpec> = {}): PiLaunchSpec {
  return {
    runId: 'run-1',
    role: 'worker',
    cwd: dir,
    prompt: 'Implement the ticket; keep $(this) and `that` literal',
    resultFilePath: join(dir, 'run', 'result.json'),
    ...overrides,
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

/** The managed compaction extension every coding Worker loads. */
const WORKER_COMPACTION_ARGS = ['--extension', expect.stringMatching(/result\.json\.compaction\.mjs$/)]

describe('PiRuntimeService launch', () => {
  it('runs pi on the role model with the magpie provider, json mode and the prompt as one argument', async () => {
    const runtime = service({ worker: { model: 'ok/worker', reasoningEffort: 'medium' }, default: { model: 'ok/default', reasoningEffort: 'high' } })
    const handle = await runtime.launch(spec())
    expect(handle.model).toBe('ok/worker')
    expect(handle.pid).toBeGreaterThan(0)
    const result = await handle.wait()
    expect(result).toMatchObject({ exitCode: 0, model: 'ok/worker', outputStarted: true, timedOut: false, cancelled: false })
    expect(result.piSessionId).toMatch(/^pi-session-ok-/)
    expect(invocations()).toEqual([[
      ...WORKER_COMPACTION_ARGS,
      '--provider', 'magpie', '--model', 'ok/worker', '--thinking', 'medium', '--mode', 'json',
      '-p', 'Implement the ticket; keep $(this) and `that` literal',
    ]])
  })

  it('persists the pause from structured Pi status and reset fields without an HTTP error string', async () => {
    const runtime = service({ worker: { model: 'scripted/worker', reasoningEffort: 'medium' } })
    const script = join(dir, 'script.jsonl')
    const emit = { type: 'message_end', status_code: 429, message: { role: 'assistant', stopReason: 'error', resets_in: 90 } }
    writeFileSync(script, `${JSON.stringify({ emit })}\n{"exit":1}\n`)
    const request = spec({ env: { FAKE_PI_SCRIPT: script }, upstreamPauses: 1 })
    const { upstreamPause } = await (await runtime.launch(request)).wait()
    expect(upstreamPause).toMatchObject({ pause_kind: 'upstream_quota', pause_detail: 'HTTP 429', count: 2 })
    expect(Date.parse(upstreamPause!.resume_after) - Date.parse(upstreamPause!.paused_at)).toBe(90_000)
    expect(resultFile(request.resultFilePath).upstream_paused).toEqual(upstreamPause)
  })

  it('passes a prompt that starts with a dash after the end of options', async () => {
    const runtime = service({ worker: { model: 'ok/worker', reasoningEffort: 'none' } })
    await (await runtime.launch(spec({ prompt: '--help me' }))).wait()
    expect(invocations()[0]).toEqual([...WORKER_COMPACTION_ARGS, '--provider', 'magpie', '--model', 'ok/worker', '--thinking', 'off', '--mode', 'json', '-p', '--', '--help me'])
  })

  it('pushes every record to the launch subscriber and to service subscribers in stream order', async () => {
    const runtime = service({ worker: { model: 'ok/worker', reasoningEffort: 'high' } })
    const perRun: PiRuntimeEvent[] = []
    const global: PiRuntimeEvent[] = []
    runtime.subscribe(event => global.push(event))
    const result = await (await runtime.launch(spec(), { onEvent: event => perRun.push(event) })).wait()
    expect(perRun.map(event => event.type)).toEqual([
      'attempt.started', 'record', 'record', 'record', 'record', 'record', 'attempt.finished', 'finished',
    ])
    expect(perRun.filter(event => event.type === 'record').map(event => event.type === 'record' && event.record.type))
      .toEqual(['session', 'agent_start', 'message_update', 'message_end', 'agent_end'])
    expect(perRun.at(-1)).toEqual({ type: 'finished', runId: 'run-1', result })
    expect(global).toEqual(perRun)
  })

  it('writes the final result file with model and session', async () => {
    const runtime = service({ worker: { model: 'ok/worker', reasoningEffort: 'high' } })
    const result = await (await runtime.launch(spec())).wait()
    expect(resultFile(join(dir, 'run', 'result.json'))).toMatchObject({
      run_id: 'run-1', role: 'worker', exit_code: 0, model: 'ok/worker',
      pi_session_id: result.piSessionId, timed_out: false, cancelled: false, error: null,
    })
  })

  it('keeps a finished background task run readable after restart until its owner acknowledges it', async () => {
    const models: WrenyardModelsConfig = { bots: { model: 'ok/task', reasoningEffort: 'low' } }
    const runtime = service(models, undefined, true)
    const launch = spec({ role: 'bots', owner: { kind: 'bot-task', ref: 'run-1' }, sessionDirectory: join(dir, 'task-session') })
    const result = await (await runtime.launch(launch)).wait()
    await runtime.shutdown()
    const restarted = service(models)
    expect(await restarted.runRecord(dir, launch.runId)).toMatchObject({ state: 'finished', session: { id: result.piSessionId }, result_file: launch.resultFilePath })
    expect(resultFile(launch.resultFilePath)).toMatchObject({ exit_code: 0 })
    await restarted.acknowledge(dir, launch.runId)
    expect(await restarted.runRecord(dir, launch.runId)).toBeUndefined()
  })

  it('resumes the given pi session and reports its id', async () => {
    const runtime = service({ worker: { model: 'ok/worker', reasoningEffort: 'high' } })
    const result = await (await runtime.launch(spec({ resumeSessionId: 'pi-session-existing' }))).wait()
    expect(invocations()[0]).toEqual(expect.arrayContaining(['--session', 'pi-session-existing']))
    expect(result.piSessionId).toBe('pi-session-existing')
  })

  it('reads the role slot from the live config on every launch', async () => {
    const models: WrenyardModelsConfig = { bots: { model: 'ok/bots-a', reasoningEffort: 'low' } }
    const runtime = service(models)
    await (await runtime.launch(spec({ role: 'bots' }))).wait()
    models.bots = { model: 'ok/bots-b', reasoningEffort: 'low' }
    await (await runtime.launch(spec({ role: 'bots', runId: 'run-2' }))).wait()
    expect(invocations().map(argv => argv[argv.indexOf('--model') + 1])).toEqual(['ok/bots-a', 'ok/bots-b'])
  })

  it('refuses a second live run with the same id', async () => {
    const runtime = service({ worker: { model: 'hang/worker', reasoningEffort: 'high' } })
    const handle = await runtime.launch(spec())
    await expect(runtime.launch(spec())).rejects.toMatchObject({ code: 'pi_run_active' })
    await handle.kill('user')
  })
})

// Source: Windows ticket bot launches failed with spawn ENAMETOOLONG when a long
// prompt and system prompts exceeded the CreateProcess command line limit.
describe('PiRuntimeService command line budget', () => {
  const models: WrenyardModelsConfig = { default: { model: 'ok/default', reasoningEffort: 'high' } }

  /** Text of exactly `length` UTF-16 units carrying quotes, backslashes and non-ASCII characters. */
  function text(label: string, length: number): string {
    return `${label} "quotes" \\ backslash 中文\n${'x'.repeat(length)}`.slice(0, length)
  }

  function bot(system: string): NonNullable<PiLaunchSpec['bot']> {
    return { extension: join(dir, 'bot.mjs'), tools: ['message'], system, sessionDir: join(dir, 'bot-sessions') }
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
    ['--append-system-prompt', '', (value: string) => ({ systemPrompt: value })],
    ['--system-prompt', '', (value: string) => ({ role: 'bots' as const, bot: bot(value) })],
  ] as const)('passes an overlong %s value through a private file and removes it on completion', async (flag, prefix, overrides) => {
    const runtime = service(models)
    const value = text(flag, 40_000)
    let file: ReturnType<typeof readArgumentFile> | undefined
    const handle = await runtime.launch(spec(overrides(value)), { onEvent(event) {
      if (event.type === 'record' && event.record.type === 'session') file = readArgumentFile(invocations()[0]!, flag, prefix)
    } })
    expect(await handle.wait()).toMatchObject({ exitCode: 0 })
    expect(file?.content).toBe(value)
    if (process.platform !== 'win32') expect(file?.mode).toBe(0o600)
    expect(windowsLineLength(invocations()[0]!)).toBeLessThanOrEqual(30_000)
    expect(existsSync(file!.path)).toBe(false)
  })

  it('moves text into a file when individually short arguments exceed the budget after Windows quoting', async () => {
    const runtime = service(models)
    const prompt = text('Request: ', 9_000)
    const systemPrompt = text(`Policy: ${'\\"'.repeat(2_500)}`, 11_000)
    const system = text('Bot: ', 9_000)
    const handle = await runtime.launch(spec({ role: 'bots', prompt, systemPrompt, bot: bot(system), modelOverride: 'hang/bot' }))
    expect(await waitFor(() => existsSync(grandchildPidFile))).toBe(true)
    const [argv] = invocations()
    const file = readArgumentFile(argv!, '--append-system-prompt')
    const inline = argv!.map((arg, i) => i === argv!.indexOf('--append-system-prompt') + 1 ? systemPrompt : arg)
    expect(inline.join(' ').length).toBeLessThan(30_000)
    expect(windowsLineLength(inline)).toBeGreaterThan(32_767)
    expect(file.content).toBe(systemPrompt)
    expect(argv!.at(-1)).toBe(prompt)
    expect(argv![argv!.indexOf('--system-prompt') + 1]).toBe(system)
    expect(windowsLineLength(argv!)).toBeLessThanOrEqual(30_000)
    await handle.kill('user')
    expect(await handle.wait()).toMatchObject({ cancelled: true })
    expect(existsSync(file.path)).toBe(false)
  })

  it('passes the complete ticket stage prompt and keeps its batch marker in argv', async () => {
    const runtime = service(models)
    const prompt = text('[ticket-trigger-batch run-1]\nFacts: ', 40_000)
    let file: ReturnType<typeof readArgumentFile> | undefined
    runtime.subscribe(event => {
      if (event.type === 'record' && event.record.type === 'session') file = readArgumentFile(invocations()[0]!, '-p', '@')
    })
    const runDir = join(dir, 'run')
    const options = bot('Review the ticket')
    const stage = await runTicketStage(runtime, { runId: 'run-1', role: 'bots', cwd: dir, workspace: dir,
      owner: { kind: 'ticket-bot', ref: 'sample' }, bot: options }, runDir,
      { dir: options.sessionDir, seeded: false }, () => prompt, () => { throw new Error('Unexpected session rotation') }, new AbortController().signal)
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
    const handle = await runtime.launch(spec({ promptFile, prompt }), { onEvent(event) {
      if (event.type === 'record' && event.record.type === 'session') {
        attached = invocations()[0]!.filter(arg => arg.startsWith('@')).map(arg => readFileSync(arg.slice(1), 'utf8'))
      }
    } })
    expect(await handle.wait()).toMatchObject({ exitCode: 0 })
    expect(attached).toEqual(['existing context', prompt])
    expect(readFileSync(promptFile, 'utf8')).toBe('existing context')
  })

  it('removes generated files when the operating system refuses to spawn Pi', async () => {
    const runtime = service(models)
    await expect(runtime.launch(spec({ cwd: join(dir, 'missing-cwd'), workspace: dir,
      prompt: text('Request: ', 40_000), systemPrompt: text('Policy: ', 40_000) }))).rejects.toMatchObject({ code: 'pi_spawn_failed', cause: { code: 'ENOENT' } })
    expect(invocations()).toEqual([])
    expect(readdirSync(join(dir, 'run'))).toEqual([])
  })
})

describe('PiRuntimeService timeout', () => {
  it('kills the whole process group with SIGKILL when the time limit expires', async () => {
    const runtime = service({ worker: { model: 'hang/worker', reasoningEffort: 'high' }, default: { model: 'ok/default', reasoningEffort: 'high' } })
    // The limit outlasts the fake pi's Node startup, so the grandchild exists when it fires.
    const handle = await runtime.launch(spec({ timeoutMs: 2_000 }))
    expect(await waitFor(() => existsSync(grandchildPidFile))).toBe(true)
    expect(processAlive(handle.pid)).toBe(true)
    const leader = handle.pid
    const result = await handle.wait()
    expect(result).toMatchObject({ signal: 'SIGKILL', timedOut: true, exitCode: 137 })
    expect(processAlive(leader)).toBe(false)
    expect(await waitFor(() => !processAlive(grandchildPid()))).toBe(true)
    expect(await waitFor(() => !processAlive(-leader))).toBe(true)
  }, 15_000)

  it('stops a run at its timeout on the role model', async () => {
    const runtime = service({ worker: { model: 'hang/worker', reasoningEffort: 'high' }, default: { model: 'ok/default', reasoningEffort: 'high' } })
    const result = await (await runtime.launch(spec({ timeoutMs: 2_000 }))).wait()
    expect(result).toMatchObject({ model: 'hang/worker', timedOut: true })
    expect(invocations()).toHaveLength(1)
    expect(resultFile(join(dir, 'run', 'result.json'))).toMatchObject({ timed_out: true, signal: 'SIGKILL' })
  }, 15_000)
})

// Model slot settings without a fallback (user decision 2026-12-12): a launch runs on one model and never retries on another.
describe('PiRuntimeService single model per role', () => {
  it('fails the run when the role model fails before any output, without a second attempt on models.default', async () => {
    const runtime = service({ worker: { model: 'fail-early/worker', reasoningEffort: 'medium' }, default: { model: 'ok/default', reasoningEffort: 'high' } })
    const events: PiRuntimeEvent[] = []
    const handle = await runtime.launch(spec(), { onEvent: event => events.push(event) })
    const result = await handle.wait()
    expect(result).toMatchObject({ exitCode: 1, model: 'fail-early/worker', outputStarted: false, error: 'invalid request for fail-early/worker' })
    expect(events.map(event => event.type)).not.toContain('fallback')
    expect(invocations().map(argv => argv[argv.indexOf('--model') + 1])).toEqual(['fail-early/worker'])
  })

  it('records the failed attempt with the session pi stored for it', async () => {
    const runtime = service({ worker: { model: 'fail-early/worker', reasoningEffort: 'medium' } }, undefined, true)
    await (await runtime.launch(spec())).wait()
    const stored = resultFile(join(dir, 'run', 'result.json'))
    expect(stored).toMatchObject({ exit_code: 1, model: 'fail-early/worker', error: 'invalid request for fail-early/worker' })
    expect(stored).not.toHaveProperty('fallback_model')
    expect(stored).not.toHaveProperty('fallback_used')
    expect(stored.attempts).toMatchObject([
      { model: 'fail-early/worker', exit_code: 1, output_started: false, error: 'invalid request for fail-early/worker' },
    ])
    const [attempt] = stored.attempts as { pi_session_file: string }[]
    expect(attempt.pi_session_file).toMatch(/_pi-session-fail-early-\d+\.jsonl$/)
    expect(stored.pi_session_file).toBe(attempt.pi_session_file)
    expect(readdirSync(join(dir, 'run'))).toEqual(['result.json'])
  })

  it('fails the run once the model has produced output', async () => {
    const runtime = service({ worker: { model: 'fail-late/worker', reasoningEffort: 'high' }, default: { model: 'ok/default', reasoningEffort: 'high' } })
    const result = await (await runtime.launch(spec())).wait()
    expect(result).toMatchObject({ exitCode: 1, model: 'fail-late/worker', outputStarted: true, error: 'stream interrupted' })
    expect(invocations()).toHaveLength(1)
  })

  it('reports a user abort before any output as cancelled', async () => {
    const runtime = service({ worker: { model: 'hang/worker', reasoningEffort: 'high' }, default: { model: 'ok/default', reasoningEffort: 'high' } })
    const handle = await runtime.launch(spec())
    expect(await waitFor(() => existsSync(grandchildPidFile))).toBe(true)
    await handle.kill('user')
    const result = await handle.wait()
    expect(result).toMatchObject({ cancelled: true, cancelReason: 'user', outputStarted: false, signal: 'SIGKILL' })
    expect(invocations()).toHaveLength(1)
    expect(await waitFor(() => !processAlive(grandchildPid()))).toBe(true)
  })
})

describe('daemon shutdown', () => {
  it('kills every live pi process group and settles each run as a shutdown cancellation', async () => {
    const runtime = service({ worker: { model: 'hang/worker', reasoningEffort: 'high' }, default: { model: 'ok/default', reasoningEffort: 'high' } })
    const first = await runtime.launch(spec())
    expect(await waitFor(() => existsSync(grandchildPidFile))).toBe(true)
    const firstGrandchild = grandchildPid()
    rmSync(grandchildPidFile)
    const second = await runtime.launch(spec({ runId: 'run-2', modelOverride: 'slow-output/chosen', resultFilePath: join(dir, 'run-2', 'result.json') }))
    expect(await waitFor(() => existsSync(grandchildPidFile))).toBe(true)
    const secondGrandchild = grandchildPid()
    expect(runtime.activeCount).toBe(2)

    await teardownDaemonResources({ piRuntime: runtime })

    expect(await first.wait()).toMatchObject({ cancelled: true, cancelReason: 'shutdown', signal: 'SIGKILL' })
    expect(await second.wait()).toMatchObject({ cancelled: true, cancelReason: 'shutdown', outputStarted: true })
    expect(runtime.activeCount).toBe(0)
    for (const pid of [first.pid, second.pid, firstGrandchild, secondGrandchild]) {
      expect(await waitFor(() => !processAlive(pid))).toBe(true)
    }
    expect(resultFile(join(dir, 'run-2', 'result.json'))).toMatchObject({ cancelled: true, cancel_reason: 'shutdown' })
    expect(invocations()).toHaveLength(2)
  })
})

// Source: Wrenyard V2 Worker 500K context compaction and unified session view, ST-1.
describe('Worker compaction threshold', () => {
  /** The managed compaction extension a launch loaded, read while its pi is still alive. */
  async function extensionOf(runtime: PiRuntimeService, overrides: Partial<PiLaunchSpec> = {}): Promise<{ path: string; source: string }> {
    // A hanging pi keeps the run alive, so the extension file can be read before it is cleaned up.
    const handle = await runtime.launch(spec({ modelOverride: 'hang/worker', ...overrides }))
    await waitFor(() => invocations().length > 0 && existsSync(invocations().at(-1)![1]!))
    const path = invocations().at(-1)![1]!
    const source = readFileSync(path, 'utf8')
    await runtime.cancel(handle.runId, 'user')
    await handle.wait()
    return { path, source }
  }

  it('starts every coding Worker with the managed compaction extension', async () => {
    const runtime = service({ worker: { model: 'ok/worker', reasoningEffort: 'high' } })
    const { path, source } = await extensionOf(runtime)
    expect(path).toMatch(/result\.json\.compaction\.mjs$/)
    expect(source).toBe(workerCompactionExtension())
    expect(invocations()[0]!.slice(0, 2)).toEqual(WORKER_COMPACTION_ARGS)
  })

  it('keeps the compaction extension out of launches that are not coding Workers', async () => {
    const models: WrenyardModelsConfig = { worker: { model: 'ok/worker', reasoningEffort: 'high' }, default: { model: 'ok/default', reasoningEffort: 'high' } }
    // An interactive session without a role.
    await (await service(models).launch(spec({ role: undefined }))).wait()
    // A read-only reviewer keeps the Pi compaction settings of the user.
    const budget = await fixedBudget()
    await (await service(models, budget).launch(spec({ role: 'reviewer', readOnly: true, owner: { kind: 'reviewer', ref: 'T-1' } }))).wait()
    expect(invocations()).toHaveLength(2)
    for (const argv of invocations()) expect(argv.join(' ')).not.toMatch(/compaction\.mjs/)
    expect(existsSync(join(dir, 'run', 'result.json.compaction.mjs'))).toBe(false)
  })

  it('removes the compaction extension once the Worker run settles', async () => {
    const runtime = service({ worker: { model: 'ok/worker', reasoningEffort: 'high' } })
    const { path } = await extensionOf(runtime)
    await waitFor(() => !existsSync(path))
    expect(existsSync(path)).toBe(false)
    expect(existsSync(join(dir, 'run', 'result.json'))).toBe(true)
  })
})

// Source: Wrenyard V2 pi native session transcript spec, section 10 case 5 (Bot part).
describe('runs without an event copy', () => {
  const bot = (): NonNullable<PiLaunchSpec['bot']> => ({ extension: join(dir, 'bot.mjs'), tools: ['message'], system: 'Review the ticket', sessionDir: join(dir, 'bot-sessions') })

  it('writes only the result file while pushing every record of the run, and names the session pi stored for it (no event copy)', async () => {
    const runtime = service({ worker: { model: 'ok/worker', reasoningEffort: 'medium' } }, undefined, true)
    const types: unknown[] = []
    const result = await (await runtime.launch({ runId: 'run-1', role: 'worker', owner: { kind: 'worker', ref: 'APP-1' }, cwd: dir, prompt: 'Implement the ticket',
      resultFilePath: join(dir, 'run', 'result.json') }, { onEvent: event => { if (event.type === 'record') types.push(event.record.type) } })).wait()
    expect(result).toMatchObject({ exitCode: 0, model: 'ok/worker' })
    expect(types).toEqual(['session', 'agent_start', 'message_update', 'message_end', 'agent_end'])
    expect(readdirSync(join(dir, 'run'))).toEqual(['result.json'])
    const stored = resultFile(join(dir, 'run', 'result.json'))
    const [attempt] = stored.attempts as { pi_session_file: string }[]
    const roles = (path: string) => jsonl(path).flatMap(record => record.type === 'message' ? [(record.message as { role: string }).role] : [])
    expect(stored.pi_session_file).toBe(attempt.pi_session_file)
    expect(roles(attempt.pi_session_file)).toEqual(['user', 'assistant'])
    expect(await runtime.runRecord(dir, 'run-1')).toMatchObject({ state: 'finished', result_file: join(dir, 'run', 'result.json') })
    expect(await runtime.runRecord(dir, 'run-1')).not.toHaveProperty('events_log')
  })

  it('keeps a ticket Bot turn with several thinking deltas free of event copies (no event copy)', async () => {
    const runtime = service({ bots: { model: 'think/ticket', reasoningEffort: 'low' } })
    const runDir = join(dir, 'turn')
    const options = bot()
    const stage = await runTicketStage(runtime, { runId: 'turn-1', role: 'bots', cwd: dir, workspace: dir, owner: { kind: 'ticket-bot', ref: 'APP-1' }, bot: options },
      runDir, { dir: options.sessionDir, seeded: false }, () => '[ticket-trigger-batch turn-1]\nReview the ticket',
      () => { throw new Error('Unexpected session rotation') }, new AbortController().signal)
    expect(stage).toMatchObject({ answer: 'hello from think/ticket', error: undefined })
    expect(readdirSync(runDir)).toEqual(['result.json'])
  })

  it('keeps an interactive session turn free of event copies (no event copy)', async () => {
    const models: WrenyardModelsConfig = { default: { model: 'ok/default', reasoningEffort: 'high' } }
    const runtime = service(models)
    const stateRoot = join(dir, 'state')
    const sessions = new SessionService({ workspaceRoot: dir, stateRoot, runtime, persistence: createJsonlPersistence({ workspaceRoot: dir, stateRoot }),
      snapshot: async () => ({ takenAt: '', deviceName: 'fixture', agents: '', memoryIndex: '', builtinTasks: [], projects: [] }),
      gateway: async () => ({ openaiChatBaseUrl: '', openaiResponsesBaseUrl: '', anthropicBaseUrl: '', token: 'fixture',
        models: [{ id: 'default', publicId: 'ok/default', provider: 'ok', protocols: ['openai_chat'], displayName: 'Fixture' }] }),
      readConfig: () => ({ models }) })
    const { sessionId } = await sessions.createSession()
    await sessions.send(sessionId, { text: 'Say hello', model: { provider: 'ok', model: 'default' } })
    await expect.poll(() => sessions.readLedger(sessionId).some(event => event.type === 'reply.sent')).toBe(true)
    await expect.poll(() => sessions.hasRunningTurns()).toBe(false)
    expect(sessions.readLedger(sessionId).find(event => event.type === 'reply.sent')).toMatchObject({ text: 'hello from ok/default' })
    expect(readdirSync(join(stateRoot, 'sessions', sessionId))).toEqual(['agent', 'turn-1.json'])
    await sessions.close()
  })
})
