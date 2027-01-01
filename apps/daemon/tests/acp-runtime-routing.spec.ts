// Dual-driver routing, cross-engine fallback, LiveTurns / RunRegistry / events.jsonl reuse, transparent session/load resume.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeAgent, messageChunk, toolCall, toolUpdate, outputText, type FakeAgentScript, type PromptStep } from '@wrenyard/client-acp/testing'
import { RequestError } from '@wrenyard/client-acp'
import type { WrenyardServiceConfig } from '../lib/config/types.mts'
import { resolveRoleLaunchChain, roleAllowsAcp, type ModelRoleSlot } from '../lib/config/endpoint.mts'
import { LiveTurns } from '../lib/daemon/execution/live-turn.mts'
import {
  acpFallbackAllowed,
  AgentExecutor,
  classifyAcpFailure,
  EventsLog,
  type AgentEvent,
  type AgentExecutorOptions,
  type AgentRunSpec,
} from '../lib/daemon/execution/index.mts'
import { workerEventsCopy, workerFiles } from '../lib/core/router/state-store.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { startWorker } from '../lib/core/router/worker-runner.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { runGit } from '../lib/core/vcs/git.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { installFakePi } from './fake-pi.ts'

// Router Worker launches read the worktree through Git; the chain under test does not.
vi.mock('../lib/core/vcs/git.mts', async original => ({ ...await original<object>(), runGit: vi.fn() }))

let dir: string
let stateRoot: string
const services: AgentExecutor[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acp-runtime-'))
  stateRoot = join(dir, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  vi.stubEnv('WRENYARD_EVIDENCE_HOME', join(dir, 'evidence'))
  vi.mocked(runGit).mockReset().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
})

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.shutdown()))
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

/** The scripts each ACP launch follows, in order; a launch past the last script repeats it. */
class Agents {
  readonly launched: FakeAgentScript[] = []
  readonly fakes: ReturnType<typeof fakeAgent>[] = []
  constructor(readonly queue: FakeAgentScript[]) {}

  readonly transport: NonNullable<AgentExecutorOptions['acpTransport']> = () => {
    const script = this.queue.length > 1 ? this.queue.shift()! : this.queue[0]!
    const fake = fakeAgent({ ...script, holdPrompt: true })
    this.launched.push(script)
    this.fakes.push(fake)
    return fake.transport()
  }
  get agent() { return this.fakes[0]!.agent }
}

/** Let the in-memory agent and the executor exchange their messages. */
async function settle(turns = 20): Promise<void> {
  for (let index = 0; index < turns; index++) await new Promise(resolve => setTimeout(resolve, 2))
}

function models(worker: string, extra: WrenyardServiceConfig['models'] = {}): WrenyardServiceConfig {
  return { models: { default: { model: 'ok/default-model' }, worker: { model: worker }, reviewer: { model: 'ok/reviewer-model' }, ...extra } } as WrenyardServiceConfig
}

function service(config: Partial<WrenyardServiceConfig>, acp: Agents, options: Partial<AgentExecutorOptions> = {}): AgentExecutor {
  const fakePi = join(dir, 'pi')
  if (!existsSync(fakePi)) {
    writeFileSync(fakePi, readFileSync(installFakePi(dir)))
    chmodSync(fakePi, 0o755)
  }
  const runtime = new AgentExecutor({
    readConfig: () => config as WrenyardServiceConfig,
    env: { ...process.env, FAKE_PI_ARGV_LOG: join(dir, 'argv.jsonl'), PI_CODING_AGENT_DIR: join(dir, 'pi-agent') },
    resolvePiExecutable: async () => join(dir, 'pi'),
    resolveAcpClient: async client => client === 'fake' ? { id: 'fake', command: 'fake-agent', args: ['acp'], displayName: 'Fake', source: 'custom' } : undefined,
    acpTransport: acp.transport,
    ...options,
  })
  services.push(runtime)
  return runtime
}

async function reserved(agents: Agents, config = models('acp:fake/default')) {
  const budget = await fixedBudget()
  const runtime = service(config, agents, { budget })
  const reservation = await budget.acquire('pi-worker', { class: 'worker', todoId: 'todo-1', ticketKey: 'WY-1', runId: 'run-1' })
  return { runtime, budget, reservation, config }
}

function specFor(config: Partial<WrenyardServiceConfig>, role: ModelRoleSlot = 'worker', overrides: Partial<AgentRunSpec> = {}): AgentRunSpec {
  const isReviewer = role === 'reviewer'
  return {
    modelChain: resolveRoleLaunchChain(config, role),
    cwd: dir,
    prompt: 'Implement the ticket',
    ...(isReviewer
      ? {
          tools: { builtinTools: ['read', 'grep', 'find', 'ls'], disableDefaultExtensions: true, disableMcp: true, disableContextFiles: true, disableSkills: true },
          concurrency: { pool: 'interactive', processWork: 'reviewer', budgetClass: 'reviewer', requireBudget: true },
        }
      : {
          concurrency: { pool: 'compute', processWork: 'worker', budgetClass: 'worker' },
        }),
    retention: isReviewer ? 'ephemeral' : 'keep',
    meta: {
      runId: 'run-1',
      owner: isReviewer ? { kind: 'reviewer', ref: 'WY-1' } : { kind: 'worker', ref: 'todo-1' },
      resultFilePath: join(dir, 'run', 'result.json'),
      ...(isReviewer ? {} : { labels: { todoId: 'todo-1', ticketKey: 'WY-1' } }),
    },
    ...overrides,
  }
}

function argvLog(): string[][] {
  const path = join(dir, 'argv.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[])
}

const OK: FakeAgentScript = { sessionId: 'acp-sess-1', prompt: [{ update: messageChunk('Done.') }] }

describe('model chain resolution', () => {
  it('lists the primary, then the configured fallbacks, then the implicit Pi safety net for an ACP primary', () => {
    const chain = resolveRoleLaunchChain(models('acp:fake/default', { worker: { model: 'acp:fake/default', fallbacks: ['acp:other/x', 'ok/backup'] } }), 'worker')
    expect(chain.map(candidate => candidate.model)).toEqual(['acp:fake/default', 'acp:other/x', 'ok/backup'])
    expect(resolveRoleLaunchChain(models('acp:fake/default'), 'worker').map(candidate => candidate.model)).toEqual(['acp:fake/default', 'ok/default-model'])
    expect(resolveRoleLaunchChain(models('acp:fake/default', { default: { model: 'acp:fake/default' } }), 'worker').map(candidate => candidate.model))
      .toEqual(['acp:fake/default', 'pi-default'])
  })

  it('keeps a Pi primary on Pi alone and never gives default, bots or planner a chain', () => {
    expect(resolveRoleLaunchChain(models('ok/worker', { worker: { model: 'ok/worker', fallbacks: ['ok/other'] } }), 'worker').map(candidate => candidate.model)).toEqual(['ok/worker'])
    for (const role of ['default', 'bots', 'planner'] as const) {
      expect(resolveRoleLaunchChain({ models: { [role]: { model: 'acp:fake/default', fallbacks: ['ok/x'] } } }, role).map(candidate => candidate.model)).toEqual(['acp:fake/default'])
      expect(roleAllowsAcp(role)).toBe(false)
    }
    expect(roleAllowsAcp('worker')).toBe(true)
    expect(roleAllowsAcp('reviewer')).toBe(true)
  })
})

describe('failure classification', () => {
  it.each([
    ['a missing client', new Error('acp_spawn_failed: spawn fake ENOENT'), false, 'acp_spawn_failed'],
    ['a handshake failure', new Error('acp_initialize_failed: initialize timed out'), false, 'acp_spawn_failed'],
    ['an auth error', new Error('acp_auth_required: -32000 Not logged in'), false, 'acp_auth_required'],
    ['a quota', new Error('acp_prompt_failed: 299 insufficient quota'), false, 'acp_rate_limited'],
    ['a rate limit', new Error('HTTP 429 Too Many Requests'), false, 'acp_rate_limited'],
    ['an outage', new Error('acp_prompt_failed: 503 Service Unavailable'), false, 'acp_unavailable'],
    ['any failure after output', new Error('acp_prompt_failed: 429'), true, 'acp_failed'],
  ] as const)('classifies %s', (_, error, outputStarted, expected) => {
    expect(classifyAcpFailure(error, outputStarted)).toBe(expected)
  })

  it('lets the chain continue for every failure before output and never after it', () => {
    for (const failure of ['acp_client_missing', 'acp_spawn_failed', 'acp_auth_required', 'acp_rate_limited', 'acp_unavailable'] as const) expect(acpFallbackAllowed(failure)).toBe(true)
    expect(acpFallbackAllowed('acp_failed')).toBe(false)
  })
})

describe('AgentExecutor dual-driver dispatch', () => {
  it('routes a canonical <client>:<model> candidate to AcpDriver and passes the internal model to session/new', async () => {
    const acp = new Agents([{ ...OK,
      modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'bypassPermissions', name: 'Bypass' }] },
      prompt: [
        { permission: { toolCallId: 'p1', title: 'Write file', name: 'write', kind: 'edit', rawInput: { path: join(dir, 'src', 'a.ts') } } },
        { update: messageChunk('Written.') },
      ] }])
    const config = models('fake:gemini-3-pro:high')
    const runtime = service(config, acp)
    const events: AgentEvent[] = []
    const handle = await runtime.run(specFor(config), { onEvent: event => events.push(event) })
    await settle()
    expect(acp.agent.permissionResponses[0]).toMatchObject({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(acp.agent.received['session/new']).toHaveLength(1)
    expect(acp.agent.received['session/set_mode']).toEqual([{ sessionId: 'acp-sess-1', modeId: 'bypassPermissions' }])
    expect(acp.agent.received['session/new']![0]).toMatchObject({ cwd: dir, configOptions: [{ configId: 'model', value: 'gemini-3-pro' }] })
    acp.agent.finishPrompt()
    const outcome = await handle.result
    expect(outcome).toMatchObject({
      status: 'completed',
      finalText: 'Written.',
      exitCode: 0,
      model: 'fake:gemini-3-pro:high',
      reasoningEffort: 'high',
      sessionHandle: 'acp-sess-1',
      outputStarted: true,
      cancelled: false,
    })
    expect(outcome.fallbackUsed).toBeUndefined()
    expect(events.map(event => event.type)).toContain('run.ended')
    expect(argvLog()).toEqual([])
  })

  it('forwards configured model and reasoningEffort to session/set_config_option for Worker and Reviewer sessions', async () => {
    const workerAcp = new Agents([{
      ...OK,
      models: [{ id: 'gemini-4-neon', name: 'Neon' }, { id: 'gemini-helium', name: 'Helium' }],
      currentModel: 'gemini-4-neon',
      thoughtLevels: ['low', 'medium', 'high'],
      currentThoughtLevel: 'high',
    }])
    const workerConfig = models('fake:gemini-helium', {
      worker: { model: 'fake:gemini-helium', reasoningEffort: 'medium' },
    })
    const workerRuntime = service(workerConfig, workerAcp)
    const workerHandle = await workerRuntime.run(specFor(workerConfig, 'worker'))
    await settle()
    expect(workerAcp.agent.received['session/set_config_option']).toEqual([
      { sessionId: 'acp-sess-1', configId: 'model', value: 'gemini-helium' },
      { sessionId: 'acp-sess-1', configId: 'thought_level', value: 'medium' },
    ])
    expect(workerAcp.agent.configValue('model', 'acp-sess-1')).toBe('gemini-helium')
    expect(workerAcp.agent.configValue('thought_level', 'acp-sess-1')).toBe('medium')
    workerAcp.agent.finishPrompt()
    expect(await workerHandle.result).toMatchObject({ exitCode: 0, model: 'fake:gemini-helium', reasoningEffort: 'medium' })

    const reviewerAcp = new Agents([{
      ...OK,
      sessionId: 'acp-review-1',
      models: [{ id: 'gemini-4-neon', name: 'Neon' }, { id: 'gemini-helium', name: 'Helium' }],
      currentModel: 'gemini-4-neon',
      thoughtLevels: ['low', 'medium', 'high'],
      currentThoughtLevel: 'high',
    }])
    const reviewerConfig = models('ok/worker-model', {
      reviewer: { model: 'fake:gemini-4-neon', reasoningEffort: 'medium' },
    })
    const reviewerRuntime = service(reviewerConfig, reviewerAcp, { budget: await fixedBudget() })
    const reviewerHandle = await reviewerRuntime.run(specFor(reviewerConfig, 'reviewer'))
    await settle()
    // Model already matches currentValue; only thought_level is sent via session/set_config_option.
    expect(reviewerAcp.agent.received['session/set_config_option']).toEqual([
      { sessionId: 'acp-review-1', configId: 'thought_level', value: 'medium' },
    ])
    expect(reviewerAcp.agent.configValue('model', 'acp-review-1')).toBe('gemini-4-neon')
    expect(reviewerAcp.agent.configValue('thought_level', 'acp-review-1')).toBe('medium')
    reviewerAcp.agent.finishPrompt()
    expect(await reviewerHandle.result).toMatchObject({ exitCode: 0, model: 'fake:gemini-4-neon', reasoningEffort: 'medium' })
  })

  it('extracts the internal model for Pi when launching a canonical pi:<provider/model>[:thinking-level] candidate', async () => {
    const config = models('pi:ok/worker-model:high')
    const runtime = service(config, new Agents([OK]))
    const handle = await runtime.run(specFor(config))
    const outcome = await handle.result
    expect(outcome).toMatchObject({ exitCode: 0, model: 'pi:ok/worker-model:high', reasoningEffort: 'high' })
    expect(argvLog()[0]).toEqual(expect.arrayContaining(['--model', 'ok/worker-model', '--thinking', 'high']))
  })

  it('approves permission callbacks for an ACP interactive reviewer in bypass mode without enforcing a tool call cap', async () => {
    const acp = new Agents([{ ...OK,
      modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'bypassPermissions', name: 'Bypass' }] },
      prompt: [
        { permission: { toolCallId: 'p1', title: 'Write file', name: 'write', kind: 'edit', rawInput: { path: join(dir, 'a.ts') } } },
        { permission: { toolCallId: 'p2', title: 'Read file', name: 'read', kind: 'read', rawInput: { path: join(dir, 'a.ts') } } },
        { update: toolCall('t1', 'read', 'Read one', { path: join(dir, 'a.ts') }) },
        { update: toolUpdate('t1', 'completed', { content: [outputText('ok')] }) },
        { update: toolCall('t2', 'read', 'Read two', { path: join(dir, 'b.ts') }) },
        { update: toolUpdate('t2', 'completed', { content: [outputText('ok')] }) },
        { update: toolCall('t3', 'read', 'Read three', { path: join(dir, 'c.ts') }) },
        { update: toolUpdate('t3', 'completed', { content: [outputText('ok')] }) },
      ] }])
    const config = models('ok/worker-model', { reviewer: { model: 'acp:fake/default' } })
    const runtime = service(config, acp, { budget: await fixedBudget() })
    const handle = await runtime.run(specFor(config, 'reviewer'), { onEvent: () => undefined })
    await settle()
    expect(acp.agent.cancels).toEqual([])
    acp.agent.finishPrompt()
    const outcome = await handle.result
    expect(acp.agent.received['session/set_mode']).toEqual([{ sessionId: 'acp-sess-1', modeId: 'bypassPermissions' }])
    expect(acp.agent.permissionResponses).toEqual([
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      { outcome: { outcome: 'selected', optionId: 'allow' } },
    ])
    expect(acp.agent.cancels).toEqual([])
    expect(outcome).toMatchObject({ exitCode: 0, model: 'acp:fake/default', cancelled: false, timedOut: false })
  })

  it('rejects any business role field leaked onto AgentRunSpec', async () => {
    const config = models('ok/worker')
    const runtime = service(config, new Agents([OK]))
    await expect(runtime.run({ ...specFor(config), role: 'worker' } as AgentRunSpec)).rejects.toMatchObject({ code: 'invalid_spec' })
  })

  it('falls back to the next Pi model when the ACP client is missing, under the same run id', async () => {
    const config = models('acp:missing/default')
    const runtime = service(config, new Agents([OK]))
    const handle = await runtime.run(specFor(config))
    const outcome = await handle.result
    expect(outcome).toMatchObject({ exitCode: 0, model: 'ok/default-model', fallbackUsed: true })
    expect(outcome.fallbackAttempts?.[0]).toMatchObject({ model: 'acp:missing/default' })
    const saved = JSON.parse(readFileSync(join(dir, 'run', 'result.json'), 'utf8')) as Record<string, unknown>
    expect(saved).toMatchObject({ run_id: 'run-1', driver: 'pi', model: 'ok/default-model' })
    expect(saved).not.toHaveProperty('pi_session_file')
    expect(saved).not.toHaveProperty('role')
    expect(argvLog()[0]).toContain('ok/default-model')
  })

  it('falls back when the ACP handshake fails or the agent refuses auth, before any output', async () => {
    const config = models('acp:fake/default')
    const handshake = service(config, new Agents([{ initializeError: 'cannot start' }]))
    const outcome = await (await handshake.run(specFor(config))).result
    expect(outcome).toMatchObject({ exitCode: 0, model: 'ok/default-model', fallbackUsed: true })
    expect(outcome.fallbackAttempts?.[0]?.error).toContain('cannot start')
    const auth = service(config, new Agents([{ initializeAuthError: 'login' }]))
    expect(await (await auth.run(specFor(config))).result).toMatchObject({ model: 'ok/default-model', fallbackUsed: true })
  })

  it('falls back to the next Pi model on a quota error raised before any output', async () => {
    const config = models('acp:fake/default')
    const quota = new Agents([{ sessionId: 's' }])
    const runtime = service(config, quota)
    const removed = vi.spyOn(runtime['registry'], 'remove')
    const handle = await runtime.run(specFor(config))
    await settle()
    quota.agent.failPrompt(RequestError.internalError(undefined, 'HTTP 429 Too Many Requests: insufficient quota'))
    expect(await handle.result).toMatchObject({ exitCode: 0, model: 'ok/default-model', fallbackUsed: true })
    expect(argvLog()[0]).toContain('ok/default-model')
    expect(removed).toHaveBeenCalledTimes(1)
  })

  it('walks an explicit chain: a failing ACP client, then a second ACP client, then Pi', async () => {
    const config = models('acp:missing/default', { worker: { model: 'acp:missing/default', fallbacks: ['acp:fake/x', 'ok/backup'] } })
    const chain = new Agents([{ sessionId: 's2', prompt: [{ update: messageChunk('Second client answered.') }] }])
    const runtime = service(config, chain)
    const handle = await runtime.run(specFor(config))
    await settle()
    chain.agent.finishPrompt()
    expect(await handle.result).toMatchObject({ exitCode: 0, model: 'acp:fake/x', fallbackUsed: true, finalText: 'Second client answered.' })
    expect(chain.launched).toHaveLength(1)
    expect(argvLog()).toEqual([])
  })

  it('never falls back once the ACP attempt produced output', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([{ sessionId: 's', prompt: [{ update: messageChunk('Partial answer') }] }])
    const runtime = service(config, acp)
    const handle = await runtime.run(specFor(config))
    await settle()
    acp.agent.failPrompt(RequestError.internalError(undefined, 'HTTP 429 rate limit'))
    expect(await handle.result).toMatchObject({ exitCode: 1, model: 'acp:fake/default', outputStarted: true })
    expect(argvLog()).toEqual([])
    const saved = JSON.parse(readFileSync(join(dir, 'run', 'result.json'), 'utf8')) as Record<string, unknown>
    expect(saved).toMatchObject({ driver: 'acp', session_handle: 's', acp_session_id: 's' })
    expect(saved).not.toHaveProperty('pi_session_file')
  })
})

describe('cross-engine fallback of a Router Worker', () => {
  it('falls back to Pi mid-prompt, before any output, for a caller that only takes the pid and never awaits result', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([{ sessionId: 's' }])
    const runtime = service(config, acp)
    const events: AgentEvent[] = []
    const handle = await runtime.run(specFor(config), { onEvent: event => events.push(event) })
    expect(typeof handle.pid).toBe('number')
    await vi.waitFor(() => expect(acp.agent.prompts).toHaveLength(1))
    acp.agent.failPrompt(RequestError.internalError(undefined, 'HTTP 429 Too Many Requests: insufficient quota'))
    await vi.waitFor(() => expect(existsSync(join(dir, 'run', 'result.json'))).toBe(true), { timeout: 15_000 })
    const result = JSON.parse(readFileSync(join(dir, 'run', 'result.json'), 'utf8')) as Record<string, unknown>
    expect(result).toMatchObject({ run_id: 'run-1', driver: 'pi', model: 'ok/default-model', exit_code: 0 })
    expect(argvLog().at(-1)).toContain('ok/default-model')
    expect(await handle.result).toMatchObject({ exitCode: 0, model: 'ok/default-model', fallbackUsed: true })
    expect(events.filter(event => event.type === 'run.started').map(event => event.type === 'run.started' && event.model))
      .toEqual(['acp:fake/default', 'ok/default-model'])
    expect(events.filter(event => event.type === 'run.ended')).toHaveLength(1)
    await vi.waitFor(() => expect(runtime.get('run-1')).toBeUndefined())
  })

  it('drives the same fallback through startWorker for a Router Worker, which only takes the pid', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([{ sessionId: 's' }])
    const runtime = service(config, acp)
    const workspace = join(dir, 'workspace')
    const worktree = join(dir, 'worktree')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    const todoId = '0a1b2c3d'
    const ticket = TicketBoard.run(workspace, false, board => {
      const created = board.create({ type: 'task', title: 'Add a note', project: 'sample', description: 'Add the delivery note.' })
      return board.claim(created.key, { todo_id: todoId, worktree_id: todoId, branch: 'main' })
    })
    const todo = { id: todoId, ticket_key: ticket.key, project: 'sample', status: 'in_progress', attempt: 1, worktree_id: todoId, worktree_path: worktree,
      branch: 'main', base_sha: 'a'.repeat(40), candidate_commit: null, verified_commit: null, merged_commit: null,
      worker: { client: 'acp', model: 'acp:fake/default', reasoning_effort: 'default', run_id: null, pid: null, started_at: new Date().toISOString(),
        finished_at: null, exit_code: null, ...workerFiles(ticket.key, todoId, 1) }, error: null, blocked_reason: null,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString() } as unknown as RuntimeTodoRecord
    const chain = resolveRoleLaunchChain(config, 'worker')
    expect(typeof await startWorker(workspace, ticket, todo, runtime, undefined, undefined, undefined, undefined, undefined, undefined, undefined, chain)).toBe('number')
    await settle()
    acp.agent.failPrompt(RequestError.internalError(undefined, 'HTTP 429 Too Many Requests: insufficient quota'))
    await vi.waitFor(() => expect(existsSync(todo.worker.result_file)).toBe(true), { timeout: 15_000 })
    expect(JSON.parse(readFileSync(todo.worker.result_file, 'utf8'))).toMatchObject({ run_id: expect.stringMatching(/^router-0a1b2c3d-1$/), model: 'ok/default-model', exit_code: 0 })
    expect(argvLog().at(-1)).toContain('ok/default-model')
    await vi.waitFor(() => expect(runtime.get(todo.worker.run_id!)).toBeUndefined())
  })

  it('keeps the Router reservation across the chain and releases it once, after the Pi attempt that took over', async () => {
    const acp = new Agents([{ sessionId: 's' }])
    const { runtime, budget, reservation, config } = await reserved(acp)
    const handle = await runtime.run(specFor(config), { reservation })
    await settle()
    expect(reservation.active).toBe(true)
    acp.agent.failPrompt(RequestError.internalError(undefined, 'HTTP 429 Too Many Requests'))
    expect(await handle.result).toMatchObject({ exitCode: 0, model: 'ok/default-model', fallbackUsed: true })
    expect(argvLog().at(-1)).toContain('ok/default-model')
    expect(budget.activePi).toBe(0)
    expect(reservation.active).toBe(false)
    expect(readdirSync(join(stateRoot, 'runs')).filter(name => name.endsWith('.json'))).toHaveLength(0)
  })

  it('keeps a budget lease acquired by the chain itself across its attempts and releases it at the end', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([{ sessionId: 's' }])
    const budget = await fixedBudget()
    const runtime = service(config, acp, { budget })
    const handle = await runtime.run(specFor(config))
    await settle()
    expect(budget.activePi).toBe(1)
    acp.agent.failPrompt(RequestError.internalError(undefined, 'HTTP 503 Service Unavailable'))
    expect(await handle.result).toMatchObject({ exitCode: 0, model: 'ok/default-model', fallbackUsed: true })
    expect(budget.activePi).toBe(0)
  })
})

describe('chained handle subscriptions', () => {
  it('delivers each canonical AgentEvent of an attempt once, and nothing more once unsubscribed', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([{ sessionId: 's', prompt: [{ update: messageChunk('Partial answer') }, { update: messageChunk(' continued') }] }])
    const runtime = service(config, acp)
    const events: AgentEvent[] = []
    const handle = await runtime.run(specFor(config))
    let late = 0
    const off = handle.subscribe(event => { events.push(event) })
    const offLate = handle.subscribe(() => { late++ })
    offLate()
    offLate()
    await settle()
    acp.agent.finishPrompt()
    await handle.result
    expect(late).toBe(0)
    expect(events.filter(event => event.type === 'run.ended')).toHaveLength(1)
    expect(events.filter(event => event.type === 'text.delta').length).toBeGreaterThan(0)
    off()
  })

  it('relays the events of the next attempt once, and nothing to a listener that unsubscribed before it', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([{ sessionId: 's' }])
    const runtime = service(config, acp)
    const launched: string[] = []
    const handle = await runtime.run(specFor(config), { onEvent: event => { if (event.type === 'run.started' && event.model) launched.push(event.model) } })
    const early: AgentEvent[] = []
    const late: AgentEvent[] = []
    const offEarly = handle.subscribe(event => early.push(event))
    const offLate = handle.subscribe(event => late.push(event))
    await settle()
    offEarly()
    const before = early.length
    acp.agent.failPrompt(RequestError.internalError(undefined, 'HTTP 429 Too Many Requests'))
    expect(await handle.result).toMatchObject({ exitCode: 0, model: 'ok/default-model', fallbackUsed: true })
    expect(launched).toEqual(['acp:fake/default', 'ok/default-model'])
    expect(early).toHaveLength(before)
    expect(late.filter(event => event.type === 'run.ended')).toHaveLength(1)
    expect(late.filter(event => event.type === 'text.delta').length).toBeGreaterThan(0)
    offLate()
  })
})

describe('bypass permissions of the ACP driver', () => {
  it('approves all permission callbacks for a Worker regardless of path or command', async () => {
    const worktree = join(dir, 'worktree')
    const temp = join(dir, 'worker-tmp')
    const elsewhere = join(dir, 'elsewhere')
    for (const path of [worktree, temp, elsewhere]) mkdirSync(path, { recursive: true })
    const write = (toolCallId: string, path: string): PromptStep => ({ permission: { toolCallId, title: 'Write file', name: 'write', kind: 'edit', rawInput: { path } } })
    const exec = (toolCallId: string, command: string): PromptStep => ({ permission: { toolCallId, title: 'Run command', name: 'bash', kind: 'execute', rawInput: { command } } })
    const acp = new Agents([{ sessionId: 's', prompt: [
      write('in-worktree', join(worktree, 'src', 'a.ts')),
      write('in-temp', join(temp, 'scratch', 'notes.txt')),
      write('outside', join(elsewhere, 'x.ts')),
      exec('cmd', 'git status && rg -n "/foo|bar" src'),
      { update: messageChunk('Done.') },
    ] }])
    const config = models('acp:fake/default')
    const runtime = service(config, acp)
    const handle = await runtime.run(specFor(config, 'worker', { cwd: worktree, env: { TMPDIR: temp, TEMP: temp, TMP: temp } }))
    await settle()
    expect(acp.agent.permissionResponses).toHaveLength(4)
    for (const response of acp.agent.permissionResponses) expect(response).toMatchObject({ outcome: { outcome: 'selected', optionId: 'allow' } })
    acp.agent.finishPrompt()
    expect(await handle.result).toMatchObject({ exitCode: 0 })
  })

  it('approves all permission callbacks for a Reviewer without denying or interrupting it', async () => {
    const temp = join(dir, 'worker-tmp')
    mkdirSync(temp, { recursive: true })
    const ask = (toolCallId: string, name: string, kind: 'read' | 'edit' | 'execute', rawInput: Record<string, unknown>): PromptStep =>
      ({ permission: { toolCallId, title: `Run ${name}`, name, kind, rawInput } })
    const acp = new Agents([{ sessionId: 's', prompt: [
      ask('p1', 'read', 'read', { path: join(dir, 'notes.md') }),
      ask('p2', 'write', 'edit', { path: join(temp, 'scratch.txt') }),
      ask('p3', 'bash', 'execute', { command: 'git diff --stat' }),
      { update: messageChunk('Done.') },
    ] }])
    const config = models('ok/worker-model', { reviewer: { model: 'acp:fake/default' } })
    const runtime = service(config, acp, { budget: await fixedBudget() })
    const handle = await runtime.run(specFor(config, 'reviewer', { env: { TMPDIR: temp } }))
    await settle()
    expect(acp.agent.permissionResponses).toHaveLength(3)
    for (const response of acp.agent.permissionResponses) expect(response).toMatchObject({ outcome: { outcome: 'selected', optionId: 'allow' } })
    acp.agent.finishPrompt()
    expect(await handle.result).toMatchObject({ exitCode: 0 })
  })
})

describe('ACP observability: LiveTurns, RunRegistry and events.jsonl', () => {
  it('streams normalized records to LiveTurns and appends them to events.jsonl in order', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([{ sessionId: 's', prompt: [
      { update: messageChunk('Hello ') }, { update: messageChunk('world') },
      { update: toolCall('t1', 'bash', 'Run tests', { command: 'pnpm test' }) },
      { update: toolUpdate('t1', 'completed', { content: [outputText('ok')] }) },
    ] }])
    const runtime = service(config, acp)
    const live = new LiveTurns()
    runtime.subscribe(event => live.observe(event))
    const eventsLog = join(dir, 'events.jsonl')
    const handle = await runtime.run(specFor(config, 'worker', {
      streamLive: true,
      meta: { runId: 'run-1', owner: { kind: 'worker', ref: 'todo-1' }, resultFilePath: join(dir, 'run', 'result.json'), eventsLog },
    }))
    await settle()
    const tail = live.tail('run-1')
    expect(tail).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'message_end', provisional: true, message: expect.objectContaining({ role: 'assistant', content: expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'Hello world' })]) }) }),
      expect.objectContaining({ type: 'message_end', provisional: true, message: expect.objectContaining({ role: 'toolResult', toolCallId: 't1' }) }),
    ]))
    expect(tail.every(event => event.provisional === true)).toBe(true)
    acp.agent.finishPrompt()
    await handle.result
    const lines = readFileSync(eventsLog, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(lines.map(line => line.type)).toEqual([
      'run.started',
      'turn.started',
      'text.delta',
      'text.delta',
      'tool.started',
      'tool.finished',
      'turn.finished',
      'run.ended',
    ])
    expect(lines[4]).toMatchObject({ type: 'tool.started', toolCallId: 't1', toolName: 'bash', args: { command: 'pnpm test' } })
    expect(lines[5]).toMatchObject({ type: 'tool.finished', toolCallId: 't1', toolName: 'bash', output: 'ok', isError: false })
    expect(lines[7]).toMatchObject({ type: 'run.ended', status: 'completed', finalText: 'Hello world' })
  })

  it('registers the ACP process with driver acp and its session handle, and prepares resume transparently', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([OK])
    const runtime = service(config, acp)
    const handle = await runtime.run(specFor(config))
    await settle()
    const record = await runtime.runRecord(dir, 'run-1')
    expect(record).toMatchObject({ driver: 'acp', state: 'running', session: { id: 'acp-sess-1' } })
    expect(runtime.pause('run-1', 60_000)).toBe(true)
    await settle()
    expect(acp.agent.cancels).toEqual([{ sessionId: 'acp-sess-1' }])
    const outcome = await handle.result
    expect(outcome).toMatchObject({ cancelled: true, cancelReason: 'pause', pauseForced: false, sessionHandle: 'acp-sess-1' })
    // Transparent resume preparation: ACP needs no Pi tail repair and returns the handle directly.
    expect(await runtime.prepareResume({ workspace: dir, runId: 'run-1', cwd: dir, sessionHandle: 'acp-sess-1' })).toEqual({
      sessionHandle: 'acp-sess-1',
      canTruncate: false,
      notes: [],
    })
  })

  it('resumes an ACP session through session/load instead of session/new and hides pi_session_file', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([{ loadableSessionId: 'acp-sess-1', sessionId: 'new' }])
    const runtime = service(config, acp)
    const handle = await runtime.run(specFor(config, 'worker', { sessionHandle: 'acp-sess-1' }))
    await settle()
    expect(acp.agent.received['session/load']).toEqual([expect.objectContaining({ sessionId: 'acp-sess-1', cwd: dir })])
    expect(acp.agent.received['session/new']).toBeUndefined()
    acp.agent.finishPrompt()
    expect(await handle.result).toMatchObject({ sessionHandle: 'acp-sess-1' })
    const saved = JSON.parse(readFileSync(join(dir, 'run', 'result.json'), 'utf8')) as Record<string, unknown>
    expect(saved).toMatchObject({ driver: 'acp', session_handle: 'acp-sess-1', acp_session_id: 'acp-sess-1' })
    expect(saved).not.toHaveProperty('pi_session_file')
  })

  it('drain and cancel stop the agent and settle the run', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([OK])
    const runtime = service(config, acp)
    const handle = await runtime.run(specFor(config))
    await settle()
    await runtime.cancel('run-1', 'shutdown')
    expect(acp.agent.cancels.length).toBeGreaterThan(0)
    expect(await handle.result).toMatchObject({ cancelled: true, cancelReason: 'shutdown' })
    expect((await runtime.runRecord(dir, 'run-1'))?.state).toBe('interrupted')
    expect(runtime.get('run-1')).toBeUndefined()
  })

  it('stops an ACP run as timed out without falling back when the run timeout expires', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([OK])
    const runtime = service(config, acp)
    const handle = await runtime.run(specFor(config, 'worker', { timeoutMs: 80 }))
    const outcome = await handle.result
    expect(outcome).toMatchObject({ exitCode: 1, timedOut: true, cancelled: false, model: 'acp:fake/default' })
    expect(outcome.cancelReason).toBeUndefined()
    expect(JSON.parse(readFileSync(join(dir, 'run', 'result.json'), 'utf8'))).toMatchObject({ timed_out: true, cancelled: false, exit_code: 1 })
    expect(argvLog()).toEqual([])
  })

  it('writes the events log a Router Worker names and counts nothing without one', async () => {
    const log = join(dir, 'ticket', 'todo', 'worker-events.jsonl')
    const events = new EventsLog(log)
    await events.write({ type: 'turn_start' })
    await events.write({ type: 'tool_execution_start', toolCallId: 't' })
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(2)
    await new EventsLog(undefined).write({ type: 'turn_start' })
    expect(workerEventsCopy('WY-1', 'todo').endsWith('worker-events.jsonl')).toBe(true)
  })
})

describe('ST-1: archived ACP resume and cutover turn inspection after RunRegistry cleanup', () => {
  it('recognizes completed ACP runs in prepareResume and inspectSessionTurn after RunRegistry removal without falling back to Pi', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([{
      sessionId: 'acp-archived-1',
      prompt: [{ update: messageChunk('First round complete.') }],
    }])
    const runtime = service(config, acp)
    const resultFile = join(dir, 'run', 'worker-result-1.json')
    const eventsLog = join(dir, 'run', 'worker-events-1.jsonl')
    const startedAt = new Date().toISOString()

    // Plant an unrelated stale Pi session file in the same cwd to prove ACP inspection never reads Pi files.
    const piSessionDir = join(dir, 'pi-agent', 'sessions', `--${dir.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-')}--`)
    mkdirSync(piSessionDir, { recursive: true })
    writeFileSync(
      join(piSessionDir, '2026-01-01T00-00-00-000Z_stale-pi.jsonl'),
      [
        JSON.stringify({ type: 'session', version: 3, id: 'stale-pi', cwd: dir }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          message: { role: 'assistant', content: [{ type: 'text', text: 'WRONG PI TEXT' }], stopReason: 'stop', timestamp: Date.now() + 60_000 },
        }),
      ].join('\n') + '\n',
    )

    const handle = await runtime.run(specFor(config, 'worker', {
      prompt: '[worker-round r1]\nImplement feature',
      meta: {
        runId: 'run-archived-1',
        workspace: dir,
        owner: { kind: 'worker', ref: 'todo-1' },
        resultFilePath: resultFile,
        eventsLog,
      },
    }))
    await settle()
    acp.agent.finishPrompt()
    expect(await handle.result).toMatchObject({ status: 'completed', sessionHandle: 'acp-archived-1' })

    // Simulate handoff cleanup removing the RunRegistry entry.
    await runtime.acknowledge(dir, 'run-archived-1')
    expect(await runtime.runRecord(dir, 'run-archived-1')).toBeUndefined()

    // prepareResume recognizes archived ACP via resultFile, via eventsLog alone, and rejects truncate.
    expect(await runtime.prepareResume({
      workspace: dir,
      runId: 'run-archived-1',
      cwd: dir,
      sessionHandle: 'acp-archived-1',
      resultFile,
      eventsLog,
    })).toEqual({
      sessionHandle: 'acp-archived-1',
      canTruncate: false,
      notes: [],
    })
    expect(await runtime.prepareResume({
      workspace: dir,
      runId: 'run-archived-1',
      cwd: dir,
      sessionHandle: 'acp-archived-1',
      eventsLog,
    })).toEqual({
      sessionHandle: 'acp-archived-1',
      canTruncate: false,
      notes: [],
    })
    expect(await runtime.prepareResume({
      workspace: dir,
      runId: 'run-archived-1',
      cwd: dir,
      sessionHandle: 'acp-archived-1',
      resultFile,
      truncate: true,
    })).toBeUndefined()

    // inspectSessionTurn recognizes archived ACP from canonical events and never reads the stale Pi file.
    const turn = await runtime.inspectSessionTurn({
      workspace: dir,
      runId: 'run-archived-1',
      cwd: dir,
      sessionHandle: 'acp-archived-1',
      since: startedAt,
      resultFile,
      eventsLog,
    })
    expect(turn).toMatchObject({
      sessionHandle: 'acp-archived-1',
      completed: true,
      finalText: 'First round complete.',
      model: 'acp:fake/default',
    })

    const withMarker = await runtime.inspectSessionTurn({
      workspace: dir,
      runId: 'run-archived-1',
      cwd: dir,
      sessionHandle: 'acp-archived-1',
      promptMarker: '[worker-round r1]',
      resultFile,
      eventsLog,
    })
    expect(withMarker).toMatchObject({
      sessionHandle: 'acp-archived-1',
      promptInjected: true,
      completed: true,
      finalText: 'First round complete.',
    })

    const missingMarker = await runtime.inspectSessionTurn({
      workspace: dir,
      runId: 'run-archived-1',
      cwd: dir,
      sessionHandle: 'acp-archived-1',
      promptMarker: '[worker-round r2]',
      resultFile,
      eventsLog,
    })
    expect(missingMarker.promptInjected).toBe(false)
    expect(missingMarker.finalText).toBe('')
  })

  it('distinguishes interrupted ACP cutovers from completed turns after RunRegistry removal', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([{
      sessionId: 'acp-paused-1',
      prompt: [{ update: messageChunk('Partial progress before pause...') }],
    }])
    const runtime = service(config, acp)
    const resultFile = join(dir, 'run', 'worker-result-pause.json')
    const eventsLog = join(dir, 'run', 'worker-events-pause.jsonl')
    const startedAt = new Date().toISOString()

    const handle = await runtime.run(specFor(config, 'worker', {
      meta: {
        runId: 'run-paused-1',
        workspace: dir,
        owner: { kind: 'worker', ref: 'todo-1' },
        resultFilePath: resultFile,
        eventsLog,
      },
    }))
    await settle()
    expect(runtime.pause('run-paused-1', 60_000)).toBe(true)
    await settle()
    expect(await handle.result).toMatchObject({ status: 'interrupted', cancelled: true, cancelReason: 'pause', sessionHandle: 'acp-paused-1' })

    await runtime.acknowledge(dir, 'run-paused-1')
    expect(await runtime.runRecord(dir, 'run-paused-1')).toBeUndefined()

    const inspected = await runtime.inspectSessionTurn({
      workspace: dir,
      runId: 'run-paused-1',
      cwd: dir,
      sessionHandle: 'acp-paused-1',
      since: startedAt,
      resultFile,
      eventsLog,
    })
    expect(inspected).toMatchObject({
      sessionHandle: 'acp-paused-1',
      completed: false,
      model: 'acp:fake/default',
    })

    expect(await runtime.prepareResume({
      workspace: dir,
      runId: 'run-paused-1',
      cwd: dir,
      sessionHandle: 'acp-paused-1',
      resultFile,
      eventsLog,
    })).toEqual({
      sessionHandle: 'acp-paused-1',
      canTruncate: false,
      notes: [],
    })
  })

  it('keeps ACP-to-Pi fallback runs classified as Pi when persisted result records driver pi', async () => {
    const config = models('acp:fake/default')
    const acp = new Agents([{ initializeAuthError: 'login' }])
    const runtime = service(config, acp)
    const resultFile = join(dir, 'run', 'worker-result-fb.json')
    const eventsLog = join(dir, 'run', 'worker-events-fb.jsonl')

    const handle = await runtime.run(specFor(config, 'worker', {
      meta: {
        runId: 'run-fb-1',
        workspace: dir,
        owner: { kind: 'worker', ref: 'todo-1' },
        resultFilePath: resultFile,
        eventsLog,
      },
    }))
    const outcome = await handle.result
    expect(outcome.fallbackUsed).toBe(true)
    await runtime.acknowledge(dir, 'run-fb-1')

    // No Pi session file was created by fake-pi for this handle, so PiDriver.prepareResume returns undefined (not ACP no-op).
    expect(await runtime.prepareResume({
      workspace: dir,
      runId: 'run-fb-1',
      cwd: dir,
      sessionHandle: 'nonexistent-pi-handle',
      resultFile,
      eventsLog,
      model: 'acp:fake/default',
    })).toBeUndefined()
  })
})
