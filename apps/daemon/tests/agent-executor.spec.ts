// Unified execution surface, outer custom-agent assembly, and dual-driver dispatch.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeAgent, messageChunk, type FakeAgentScript } from '@wrenyard/client-acp/testing'
import { resolveRoleLaunchChain } from '../lib/config/endpoint.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import type { WrenyardServiceConfig } from '../lib/config/types.mts'
import {
  AgentExecutor,
  type AgentEvent,
  type AgentExecutorOptions,
  type AgentRunSpec,
} from '../lib/daemon/execution/index.mts'
import { LiveTurns } from '../lib/daemon/execution/live-turn.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { installFakePi } from './fake-pi.ts'
import { fixedBudget } from './resource-fixtures.ts'

const DAEMON_LIB = new URL('../lib', import.meta.url).pathname

function walkSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) results.push(...walkSourceFiles(full))
    else if (entry.name.endsWith('.mts') || entry.name.endsWith('.ts')) results.push(full)
  }
  return results
}

function toPosix(path: string): string {
  return path.split(sep).join('/')
}

let root: string
const runtimes: AgentExecutor[] = []

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-exec-surface-'))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  vi.stubEnv('WRENYARD_EVIDENCE_HOME', join(root, 'evidence'))
})

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.shutdown()))
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

class ScriptedAcpAgents {
  readonly fakes: ReturnType<typeof fakeAgent>[] = []
  constructor(private readonly scripts: FakeAgentScript[]) {}

  readonly transport: NonNullable<AgentExecutorOptions['acpTransport']> = () => {
    const script = this.scripts.length > 1 ? this.scripts.shift()! : this.scripts[0]!
    const fake = fakeAgent(script)
    this.fakes.push(fake)
    return fake.transport()
  }
}

function createExecutor(
  config: Partial<WrenyardServiceConfig>,
  acp?: ScriptedAcpAgents,
  options: Partial<AgentExecutorOptions> = {},
): AgentExecutor {
  const fakePi = join(root, 'pi')
  if (!existsSync(fakePi)) {
    writeFileSync(fakePi, readFileSync(installFakePi(root)))
    chmodSync(fakePi, 0o755)
  }
  const runtime = new AgentExecutor({
    readConfig: () => config as WrenyardServiceConfig,
    env: {
      ...process.env,
      FAKE_PI_ARGV_LOG: join(root, 'argv.jsonl'),
      PI_CODING_AGENT_DIR: join(root, 'pi-agent'),
    },
    resolvePiExecutable: async () => fakePi,
    resolveAcpClient: async client =>
      client === 'fake'
        ? { id: 'fake', command: 'fake-agent', args: ['acp'], displayName: 'Fake ACP', source: 'custom' }
        : undefined,
    ...(acp ? { acpTransport: acp.transport } : {}),
    ...options,
  })
  runtimes.push(runtime)
  return runtime
}

describe('ST-1: 统一执行门面、外层组装 Custom Agent 与引擎无关会话控制', () => {
  it('enforces dual-driver encapsulation, service relocation, and zero Pi/ACP leakage across apps/daemon/lib', () => {
    const execDir = join(DAEMON_LIB, 'daemon', 'execution')
    const servicesDir = join(DAEMON_LIB, 'daemon', 'services')

    // Relocated private Pi driver helpers and upper-layer services.
    expect(existsSync(join(execDir, 'drivers', 'pi', 'index.mts'))).toBe(true)
    expect(existsSync(join(execDir, 'drivers', 'pi', 'session-repair.mts'))).toBe(true)
    expect(existsSync(join(execDir, 'drivers', 'pi', 'pi-answer.mts'))).toBe(true)
    expect(existsSync(join(execDir, 'drivers', 'pi', 'instruction-extension.mts'))).toBe(true)
    expect(existsSync(join(execDir, 'drivers', 'pi', 'tool-extensions.mts'))).toBe(true)
    expect(existsSync(join(execDir, 'drivers', 'pi', 'managed-bash-extension.mts'))).toBe(true)
    expect(existsSync(join(execDir, 'drivers', 'acp', 'index.mts'))).toBe(true)
    expect(existsSync(join(execDir, 'drivers', 'acp', 'acp-run.mts'))).toBe(true)
    expect(existsSync(join(servicesDir, 'ticket-stage.mts'))).toBe(true)
    expect(existsSync(join(servicesDir, 'ticket-reviewer.mts'))).toBe(true)

    // Retired upper-layer Pi extension generators must be removed.
    for (const retiredRel of [
      'daemon/services/bot-agents/pi-tools.mts',
      'core/resources/managed-bash/extension.mts',
      'core/router/worker-evidence-extension.mts',
    ]) {
      expect(existsSync(join(DAEMON_LIB, retiredRel)), `retired extension generator ${retiredRel} must be removed`).toBe(false)
    }

    // Execution layer must not branch on owner.kind or use unsafe `as RunOwner` casts.
    const liveTurnSource = readFileSync(join(execDir, 'live-turn.mts'), 'utf8')
    expect(liveTurnSource).not.toContain('transcriptOwners')
    expect(liveTurnSource).not.toMatch(/owner\.kind\s*[!=]==/)
    const runRegistrySource = readFileSync(join(execDir, 'run-registry.mts'), 'utf8')
    expect(runRegistrySource).toMatch(/interface RunOwner[\s\S]*?\bkind:\s*string\b/)
    expect(runRegistrySource).not.toMatch(/owner\.kind\s*[!=]==/)
    expect(readFileSync(join(execDir, 'index.mts'), 'utf8')).not.toContain('as RunOwner')

    // Retired execution-layer files must not exist.
    for (const retired of [
      'pi-runtime-service.mts',
      'acp-run.mts',
      'pi-answer.mts',
      'session-repair.mts',
      'instruction-extension.mts',
      'pi-session-transcript.mts',
      'ticket-stage.mts',
      'ticket-reviewer.mts',
    ]) {
      expect(existsSync(join(execDir, retired)), `retired file ${retired} must be removed`).toBe(false)
    }

    // Specific files called out in ticket boundaries must never directly import @wrenyard/client-pi or @wrenyard/client-acp.
    for (const rel of [
      'daemon/services/pi-model-directory.mts',
      'daemon/services/acp-discovery.mts',
      'config/normalize.mts',
    ]) {
      const source = readFileSync(join(DAEMON_LIB, rel), 'utf8')
      expect(source, rel).not.toMatch(/['"]@wrenyard\/client-(pi|acp)/)
    }

    const allFiles = walkSourceFiles(DAEMON_LIB)
    for (const file of allFiles) {
      const rel = toPosix(relative(DAEMON_LIB, file))
      const source = readFileSync(file, 'utf8')
      const inPiDriver = rel.startsWith('daemon/execution/drivers/pi/')
      const inAcpDriver = rel.startsWith('daemon/execution/drivers/acp/')
      const inExecution = rel.startsWith('daemon/execution/')

      if (!inPiDriver) {
        expect(source, `${rel} must not import @wrenyard/client-pi`).not.toMatch(/from\s+['"]@wrenyard\/client-pi/)
        expect(source, `${rel} must not write Pi tool hooks`).not.toMatch(/pi\.(registerTool|on)\s*\(/)
        expect(source, `${rel} must not reference extensionPath`).not.toMatch(/\bextensionPath\b/)
      }
      if (!inAcpDriver) {
        expect(source, `${rel} must not import @wrenyard/client-acp`).not.toMatch(/from\s+['"]@wrenyard\/client-acp/)
      }
      if (!inExecution) {
        expect(source, `${rel} must not reference PiLaunchSpec`).not.toContain('PiLaunchSpec')
        expect(source, `${rel} must not import pi-answer`).not.toContain('pi-answer')
        expect(source, `${rel} must not expose piDir`).not.toMatch(/\bpiDir\b/)
        expect(source, `${rel} must not expose pi_session tool`).not.toMatch(/['"]pi_session['"]/)
        expect(source, `${rel} must not expose pi_session_file`).not.toMatch(/\bpi_session_file\b/)
      }
    }
  })

  it('rejects any AgentRunSpec carrying a business role and returns finalText + opaque sessionHandle from zero-role outer specs', async () => {
    const config: Partial<WrenyardServiceConfig> = {
      models: { worker: { model: 'ok/worker', reasoningEffort: 'medium' } },
    }
    const runtime = createExecutor(config)

    // Any legacy `role` property on AgentRunSpec must be rejected at the facade boundary.
    await expect(runtime.run({
      modelChain: resolveRoleLaunchChain(config, 'worker'),
      cwd: root,
      prompt: 'Should reject role',
      meta: { runId: 'reject-role' },
      role: 'worker',
    } as unknown as AgentRunSpec)).rejects.toMatchObject({ code: 'invalid_spec' })

    // Outer layer resolves modelChain and constructs a zero-role AgentRunSpec.
    const modelChain = resolveRoleLaunchChain(config, 'worker')
    const resultFilePath = join(root, 'run', 'result.json')
    const eventsLog = join(root, 'run', 'events.jsonl')
    const spec: AgentRunSpec = {
      modelChain,
      cwd: root,
      prompt: 'Return a summary',
      meta: { runId: 'outer-assembled', resultFilePath, eventsLog },
    }
    expect(spec).not.toHaveProperty('role')

    const handle = await runtime.run(spec)
    const outcome = await handle.result
    expect(outcome).toMatchObject({
      status: 'completed',
      finalText: 'hello from ok/worker',
      exitCode: 0,
      model: 'ok/worker',
      outputStarted: true,
      timedOut: false,
      cancelled: false,
    })
    expect(typeof outcome.sessionHandle).toBe('string')
    expect(outcome.sessionHandle!.length).toBeGreaterThan(0)

    const saved = JSON.parse(readFileSync(resultFilePath, 'utf8')) as Record<string, unknown>
    expect(saved).toMatchObject({
      run_id: 'outer-assembled',
      driver: 'pi',
      exit_code: 0,
      session_handle: outcome.sessionHandle,
      events_log: eventsLog,
    })
    expect(saved).not.toHaveProperty('role')
    expect(saved).not.toHaveProperty('pi_session_file')
  })

  it('tracks live transcripts in LiveTurns strictly by streamLive rather than owner.kind', async () => {
    const config: Partial<WrenyardServiceConfig> = {
      models: { worker: { model: 'ok/worker', reasoningEffort: 'medium' } },
    }
    const runtime = createExecutor(config)
    const live = new LiveTurns()
    const observedStarted: AgentEvent[] = []
    runtime.subscribe(event => {
      if (event.type === 'run.started') observedStarted.push(event)
      live.observe(event)
    })

    // Run with arbitrary custom owner.kind and streamLive: true propagates streamLive onto run.started.
    await (await runtime.run({
      modelChain: ['pi:ok/worker'],
      cwd: root,
      prompt: 'Streamed run',
      streamLive: true,
      meta: { runId: 'live-custom', owner: { kind: 'custom-kind-a', ref: 'ref-a' } },
    })).result
    await (await runtime.run({
      modelChain: ['pi:ok/worker'],
      cwd: root,
      prompt: 'Non-streamed run',
      streamLive: false,
      meta: { runId: 'quiet-worker', owner: { kind: 'worker', ref: 'ref-b' } },
    })).result

    expect(observedStarted).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: 'live-custom', streamLive: true }),
      expect.objectContaining({ runId: 'quiet-worker', streamLive: false }),
    ]))

    // Direct LiveTurns verification: streamLive decides tracking regardless of owner.kind.
    live.observe({ type: 'run.started', runId: 'r-on', attempt: 0, ts: 1, driver: 'pi', model: 'pi:ok/m', owner: { kind: 'bot-wake', ref: 'x' }, streamLive: true })
    live.observe({ type: 'text.delta', runId: 'r-on', attempt: 0, ts: 2, contentIndex: 0, delta: 'hello' })
    live.observe({ type: 'run.started', runId: 'r-off', attempt: 0, ts: 1, driver: 'pi', model: 'pi:ok/m', owner: { kind: 'worker', ref: 'y' }, streamLive: false })
    live.observe({ type: 'text.delta', runId: 'r-off', attempt: 0, ts: 2, contentIndex: 0, delta: 'ignored' })
    live.observe({ type: 'run.started', runId: 'r-unset', attempt: 0, ts: 1, driver: 'pi', model: 'pi:ok/m', owner: { kind: 'worker', ref: 'z' } })
    live.observe({ type: 'text.delta', runId: 'r-unset', attempt: 0, ts: 2, contentIndex: 0, delta: 'ignored' })

    expect(live.tail('r-on')).toMatchObject([{ type: 'message_update', provisional: true }])
    expect(live.tail('r-off')).toEqual([])
    expect(live.tail('r-unset')).toEqual([])
  })

  it('exposes agent_session supporting list/start/resume/stop (+ interrupt alias) and completely hides pi_session and pi_session_file', async () => {
    const workspace = join(root, 'workspace')
    const checkout = join(root, 'checkout')
    mkdirSync(join(workspace, 'projects', 'sample'), { recursive: true })
    mkdirSync(checkout, { recursive: true })
    writeFileSync(
      join(workspace, 'projects', 'sample', 'sample.wyproj'),
      JSON.stringify({ name: 'sample', description: 'Sample', hosts: { [hostname()]: checkout } }),
    )
    const config = normalizeWrenyardServiceConfig(
      { workspace: { root: workspace }, models: { default: { model: 'ok/default' }, reviewer: { model: 'hold/reviewer' }, bots: { model: 'ok/bots' } } },
      { configDir: root },
    )
    const runtime = createExecutor(config)

    // Hold worker runs until stopped so we can exercise both `stop` and compatibility alias `interrupt`.
    const activeRuns = new Map<string, { handle: Awaited<ReturnType<AgentExecutor['run']>>; finish: (cancelled?: boolean) => void }>()
    let ticketBotAction: (spec: AgentRunSpec) => Promise<string> = async () => 'done'

    vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
      expect(spec).not.toHaveProperty('role')
      expect(spec.modelChain.length).toBeGreaterThan(0)
      if (spec.meta.owner?.kind === 'ticket-bot') {
        const text = await ticketBotAction(spec)
        options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: text })
        return {
          runId: spec.meta.runId,
          pid: 0,
          model: 'ok/bots',
          subscribe: () => () => {},
          cancel: async () => {},
          result: Promise.resolve({
            status: 'completed',
            finalText: text,
            sessionHandle: 'opaque-bot-handle',
            exitCode: 0,
            model: 'ok/bots',
            outputStarted: true,
            timedOut: false,
            cancelled: false,
          }),
        }
      }
      // Worker session run: wait until released or cancelled.
      const handleId = spec.sessionHandle ?? `opaque-session-${spec.meta.runId}`
      let finish!: (cancelled?: boolean) => void
      const done = new Promise<boolean>(resolve => { finish = (cancelled = false) => resolve(cancelled) })
      const handle: Awaited<ReturnType<AgentExecutor['run']>> = {
        runId: spec.meta.runId,
        pid: 123,
        model: 'hold/worker',
        subscribe: () => () => {},
        cancel: async () => { finish(true) },
        result: done.then(cancelled => {
          activeRuns.delete(spec.meta.runId)
          return {
            status: cancelled ? 'cancelled' : 'completed',
            finalText: cancelled ? '' : 'Work complete.',
            sessionHandle: handleId,
            exitCode: cancelled ? 1 : 0,
            model: 'hold/worker',
            outputStarted: !cancelled,
            timedOut: false,
            cancelled,
            ...(cancelled ? { cancelReason: 'user' as const } : {}),
          }
        }),
      }
      activeRuns.set(spec.meta.runId, { handle, finish })
      return handle
    })
    vi.spyOn(runtime, 'get').mockImplementation(runId => activeRuns.get(runId)?.handle)
    vi.spyOn(runtime, 'has').mockImplementation(runId => activeRuns.has(runId))
    vi.spyOn(runtime, 'cancel').mockImplementation(async runId => {
      activeRuns.get(runId)?.finish(true)
    })
    vi.spyOn(runtime, 'interrupt').mockImplementation(async runId => {
      activeRuns.get(runId)?.finish(true)
    })

    const budget = await fixedBudget()
    const tickets = new TicketRouterService(workspace, () => config, budget, runtime)
    const sessions = new TicketSessionService(workspace, tickets.engine.projects, runtime, () => config)
    const rpc = new RpcRouter()
    registerTicketHandlers(rpc, tickets, runtime, () => config, undefined, sessions)

    try {
      const { key } = await tickets.operations['ticket.create']({ title: 'Audit execution surface', project: 'sample' })
      await tickets.operations['ticket.update']({ key, worktree_id: 'wt-1' })
      await tickets.operations['ticket.transition']({ key, to: 'in_progress' })
      vi.spyOn(tickets.engine.projects, 'resolveWorktreePath').mockResolvedValue(checkout)

      const callTool = async (spec: AgentRunSpec, name: string, args: Record<string, unknown>) => {
        const res = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, {
          method: 'POST',
          headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
          body: JSON.stringify({ id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }),
        })
        return { status: res.status, text: await res.text() }
      }

      const observations: Record<string, unknown> = {}
      ticketBotAction = async spec => {
        const toolNames = spec.tools?.customTools?.map(t => t.name) ?? []
        observations.toolNames = toolNames
        observations.systemPrompt = spec.systemPrompt ?? ''

        // 1. `pi_session` must be completely refused.
        observations.piSessionRefused = await callTool(spec, 'pi_session', { op: 'list' })

        // 2. `agent_session` list initially empty.
        const initialList = await callTool(spec, 'agent_session', { op: 'list' })
        observations.initialList = initialList

        // 3. `agent_session` start opens a worker session and `stop` terminates it.
        const started1 = await callTool(spec, 'agent_session', {
          op: 'start', role: 'worker', prompt: 'Check execution boundaries.',
        })
        observations.started1 = started1
        const s1Id = (JSON.parse(started1.text) as { sessionId: string }).sessionId

        const listed1 = await callTool(spec, 'agent_session', { op: 'list' })
        observations.listed1 = listed1

        const stopped1 = await callTool(spec, 'agent_session', { op: 'stop', sessionId: s1Id })
        observations.stopped1 = stopped1

        // 4. `agent_session` resume continues the stopped session; `interrupt` compatibility alias also stops it.
        const resumed1 = await callTool(spec, 'agent_session', {
          op: 'resume', sessionId: s1Id, prompt: 'Continue boundary work.',
        })
        observations.resumed1 = resumed1

        const interrupted1 = await callTool(spec, 'agent_session', { op: 'interrupt', sessionId: s1Id })
        observations.interrupted1 = interrupted1

        return 'All agent_session ops verified.'
      }

      const reply = await rpc.invoke('ticket.chat.send', { key, message: 'Run agent_session checks' }) as { text: string }
      expect(reply.text).toBe('All agent_session ops verified.')

      // Verify tool surface hides pi_session and pi_session_file.
      const toolNames = observations.toolNames as string[]
      expect(toolNames).toContain('agent_session')
      expect(toolNames).not.toContain('pi_session')
      expect(observations.systemPrompt as string).toContain('agent_session')
      expect(observations.systemPrompt as string).not.toContain('pi_session')
      expect(observations.systemPrompt as string).not.toContain('pi_session_file')

      expect((observations.piSessionRefused as { status: number }).status).toBe(400)
      expect(observations.initialList).toEqual({ status: 200, text: '[]' })
      expect((observations.started1 as { status: number }).status).toBe(200)
      expect((observations.listed1 as { status: number; text: string }).status).toBe(200)
      expect((observations.listed1 as { text: string }).text).not.toContain('pi_session_file')
      expect((observations.stopped1 as { status: number; text: string }).status).toBe(200)
      expect(JSON.parse((observations.stopped1 as { text: string }).text)).toMatchObject({ status: 'interrupted' })
      expect((observations.resumed1 as { status: number }).status).toBe(200)
      expect((observations.interrupted1 as { status: number; text: string }).status).toBe(200)
      expect(JSON.parse((observations.interrupted1 as { text: string }).text)).toMatchObject({ status: 'interrupted' })
    } finally {
      for (const entry of activeRuns.values()) entry.finish(true)
      await tickets.stop()
      await budget.close()
    }
  })
})

describe('ST-2: 双驱动分流与封装回归', () => {
  it('routes modelChain by client prefix to PiDriver and AcpDriver transparently', async () => {
    const acp = new ScriptedAcpAgents([{
      sessionId: 'acp-direct-1',
      prompt: [{ update: messageChunk('hello from fake acp') }],
    }])
    const runtime = createExecutor({}, acp)

    // 1. Pi-prefixed candidate routes to PiDriver.
    const piResultFile = join(root, 'pi-direct', 'result.json')
    const piOutcome = await (await runtime.run({
      modelChain: ['pi:ok/worker'],
      cwd: root,
      prompt: 'Run on Pi',
      meta: { runId: 'route-pi', resultFilePath: piResultFile },
    })).result
    expect(piOutcome).toMatchObject({ status: 'completed', finalText: 'hello from ok/worker', model: 'pi:ok/worker', exitCode: 0 })
    expect(JSON.parse(readFileSync(piResultFile, 'utf8'))).toMatchObject({ driver: 'pi', session_handle: piOutcome.sessionHandle })

    // 2. ACP-prefixed candidate routes to AcpDriver.
    const acpResultFile = join(root, 'acp-direct', 'result.json')
    const acpOutcome = await (await runtime.run({
      modelChain: ['fake:sonnet'],
      cwd: root,
      prompt: 'Run on ACP',
      meta: { runId: 'route-acp', resultFilePath: acpResultFile },
    })).result
    expect(acpOutcome).toMatchObject({
      status: 'completed',
      finalText: 'hello from fake acp',
      sessionHandle: 'acp-direct-1',
      model: 'fake:sonnet',
      exitCode: 0,
    })
    const savedAcp = JSON.parse(readFileSync(acpResultFile, 'utf8')) as Record<string, unknown>
    expect(savedAcp).toMatchObject({ driver: 'acp', session_handle: 'acp-direct-1', exit_code: 0 })
    expect(savedAcp).not.toHaveProperty('pi_session_file')
    expect(savedAcp).not.toHaveProperty('role')
  })

  it('transparently falls back from a pre-output ACP failure to the next candidate in modelChain (ACP -> Pi)', async () => {
    const acp = new ScriptedAcpAgents([{
      initializeError: 'upstream model overloaded',
    }])
    const runtime = createExecutor({}, acp)
    const events: AgentEvent[] = []
    const resultFilePath = join(root, 'fallback', 'result.json')

    const outcome = await (await runtime.run({
      modelChain: ['fake:overloaded', 'pi:ok/fallback-worker'],
      cwd: root,
      prompt: 'Complete via fallback',
      meta: { runId: 'fallback-acp-to-pi', resultFilePath },
    }, { onEvent: event => events.push(event) })).result

    expect(outcome).toMatchObject({
      status: 'completed',
      finalText: 'hello from ok/fallback-worker',
      model: 'pi:ok/fallback-worker',
      exitCode: 0,
      fallbackUsed: true,
    })
    expect(outcome.fallbackAttempts).toEqual([
      expect.objectContaining({ model: 'fake:overloaded', error: expect.stringContaining('overloaded') }),
    ])
    expect(typeof outcome.sessionHandle).toBe('string')
    expect(events.at(-1)).toMatchObject({ type: 'run.ended', status: 'completed', finalText: 'hello from ok/fallback-worker' })
  })

  it('transparently resumes an ACP run via opaque sessionHandle using session/load without exposing ACP or Pi internals', async () => {
    const acp = new ScriptedAcpAgents([
      {
        sessionId: 'acp-opaque-42',
        prompt: [{ update: messageChunk('First ACP turn.') }],
      },
      {
        loadableSessionId: 'acp-opaque-42',
        sessionId: 'acp-new-unused',
        prompt: [{ update: messageChunk('Resumed ACP turn.') }],
      },
    ])
    const runtime = createExecutor({}, acp)

    const first = await (await runtime.run({
      modelChain: ['fake:sonnet'],
      cwd: root,
      prompt: 'Start session',
      meta: { runId: 'acp-turn-1', resultFilePath: join(root, 't1', 'result.json') },
    })).result
    expect(first).toMatchObject({ status: 'completed', finalText: 'First ACP turn.', sessionHandle: 'acp-opaque-42' })

    // Upper layer only passes the opaque sessionHandle back; AcpDriver handles session/load internally.
    const secondResultPath = join(root, 't2', 'result.json')
    const second = await (await runtime.run({
      modelChain: ['fake:sonnet'],
      cwd: root,
      prompt: 'Continue session',
      sessionHandle: first.sessionHandle,
      meta: { runId: 'acp-turn-2', resultFilePath: secondResultPath },
    })).result

    expect(second).toMatchObject({ status: 'completed', finalText: 'Resumed ACP turn.', sessionHandle: 'acp-opaque-42' })
    expect(acp.fakes[0]!.agent.received['session/new']).toHaveLength(1)
    expect(acp.fakes[1]!.agent.received['session/new']).toBeUndefined()
    expect(acp.fakes[1]!.agent.received['session/load']).toEqual([
      expect.objectContaining({ sessionId: 'acp-opaque-42', cwd: root }),
    ])
    const saved = JSON.parse(readFileSync(secondResultPath, 'utf8')) as Record<string, unknown>
    expect(saved).toMatchObject({ driver: 'acp', session_handle: 'acp-opaque-42', exit_code: 0 })
    expect(saved).not.toHaveProperty('pi_session_file')
    expect(saved).not.toHaveProperty('role')
  })
})
