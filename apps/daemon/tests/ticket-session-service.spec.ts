import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { workerEventsCopy, workerFiles } from '../lib/core/router/state-store.mts'
import type { TicketSessionRef, TicketView } from '../lib/core/ticket/types.mts'
import { AGENT_EVENT_SCHEMA_VERSION, type AgentEvent } from '../lib/daemon/execution/contract.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { LiveTurns } from '../lib/daemon/execution/live-turn.mts'
import { RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { workspaceHash } from '@wrenyard/paths'
import type { TicketChatListResult, TicketSessionSummary } from '@wrenyard/protocol/workspace'
import type { TicketSessionEventOptions, TicketSessionEventPage } from '../lib/protocol/methods/ticket-session.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { installFakePi } from './fake-pi.ts'

// Source: V2 Spec 02, ticket working sessions. Exercise the registered IPC
// methods, board, project manager, process lifecycle and on-disk ledgers.
describe('Ticket working sessions', () => {
  let root: string
  let workspace: string
  let runtime: AgentExecutor
  let tickets: TicketRouterService
  let rpc: RpcRouter
  let model: string
  let envName: string | undefined
  const readConfig = () => normalizeWrenyardServiceConfig({ envName, workspace: { root: workspace },
    models: { default: { model, reasoningEffort: 'low' }, worker: { model, reasoningEffort: 'low' } } }, { configDir: root })
  const call = <T,>(method: string, params: object) => rpc.invoke(method, params) as Promise<T>
  const list = (key: string) => call<TicketSessionSummary[]>('ticket.session.list', { key })
  const start = (key: string, message: string) => call<TicketSessionRef>('ticket.session.start', { key, message })
  const startPlanner = async (key: string, reason?: string) => {
    const ticket = await call<TicketView>('ticket.transition', { key, to: 'in_progress', ...(reason && { reason }) })
    const planner = ticket.sessions?.find(ref => ref.kind === 'planner' && ref.status === 'queued') ?? ticket.sessions?.find(ref => ref.kind === 'planner')
    if (!planner) throw new Error(`No planner session for ${key}`)
    return { ticket, sessionId: planner.sessionId, channelId: ticket.sync_thread?.channel_id, threadRootId: ticket.sync_thread?.thread_root_id }
  }
  const create = async (project?: string, started = true) => {
    const ticket = await call<TicketView>('ticket.create', { title: 'Research', description: 'Review the paper', project,
      spec_paths: ['docs/paper.md'], spec_tests: [{ feature: 'writing', rule: 'proofread', example: 'all pages', kind: 'example', status: 'pending', command: 'check-spelling' }] })
    if (started) return call<TicketView>('ticket.transition', { key: ticket.key, to: 'in_progress' })
    return ticket
  }

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ticket-sessions-')))
    workspace = join(root, 'workspace')
    mkdirSync(workspace)
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    // The fake pi keeps its session files under an isolated agent directory, like pi under the home directory.
    vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi-agent'))
    envName = undefined
    model = 'ok/research'
    const executable = installFakePi(root)
    runtime = new AgentExecutor({ readConfig, resolveExecutable: async () => executable,
      env: { ...process.env, FAKE_PI_ARGV_LOG: join(root, 'argv.jsonl'), FAKE_PI_SESSIONS: '1' } })
    tickets = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    rpc = new RpcRouter()
    registerTicketHandlers(rpc, tickets, runtime, readConfig)
  })
  afterEach(async () => {
    vi.useRealTimers()
    await tickets.stop()
    await runtime.shutdown()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('limits sync to a single workspace planner, resumes the same Pi session and times out only missing plans', async () => {
    envName = 'test'
    const { key } = await call<TicketView>('ticket.create', { title: 'Reports', type: 'story', project: 'reports' })
    const child = await call<TicketView>('ticket.create', { title: 'CSV', type: 'story', project: 'reports', parent: key })
    const sessions = tickets.ticketSessions!
    await sessions.planners.pause()
    const startPlannerForStory = (reason?: string) => startPlanner(key, reason)
    const { sessionId, channelId } = await startPlannerForStory()
    expect(channelId).toBeUndefined()
    expect((await startPlannerForStory()).sessionId).toBe(sessionId)
    await expect(startPlannerForStory('补充')).resolves.toMatchObject({ sessionId })
    await expect(call('ticket.session.send', { key, sessionId, message: 'Continue' })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
    await expect(call('ticket.session.start', { key, role: 'planner', message: 'Start' })).rejects.toThrow()
    await TicketBoard.mutateAsync(workspace, board => board.updateSession(key, { sessionId, status: 'running', piSessionId: 'saved' }, 'session'))
    const launches = vi.spyOn(runtime, 'run').mockImplementation(async spec => {
      await rpc.invoke('ticket.syncPlanned', { key, summary: '补齐报表', tasks: [{ title: '生成报表' }] }, { actor: `planner:${key}`, plannerSessionId: sessionId })
      return {
        runId: spec.meta.runId,
        pid: 0,
        model,
        subscribe: () => () => {},
        cancel: async () => {},
        result: Promise.resolve({
          status: 'timed_out' as const,
          finalText: '',
          exitCode: 1,
          model,
          reasoningEffort: 'default' as const,
          outputStarted: true,
          timedOut: true,
          cancelled: false,
        }),
      }
    })
    sessions.planners.resume()
    await sessions.reconcileLocal('test')
    await expect.poll(async () => (await list(key))[0].status).toBe('failed')
    expect(launches).toHaveBeenCalledTimes(1)
    const [spec] = launches.mock.calls[0]
    expect(spec).toMatchObject({ cwd: workspace, sessionHandle: 'saved', meta: { owner: { kind: 'planner', ref: key } } })
    expect(spec).not.toHaveProperty('role')
    expect(spec.tools?.managedShell).toBeUndefined()
    expect([...(spec.tools?.builtinTools ?? []), ...(spec.tools?.customTools?.map(t => t.name) ?? [])]).toEqual(['read', 'grep', 'find', 'ls', 'ticket_list', 'ticket_show', 'ticket_tree', 'project_describe',
      'intent_sync_plan'])
    expect(spec.tools?.skills).toBeDefined()
    expect(existsSync(join(root, 'state', 'worktrees'))).toBe(false)
    expect(await list(key)).toMatchObject([{ kind: 'planner', origin: { by: 'user' }, piSessionId: 'saved' }])
    expect(await call('ticket.get', { key })).toMatchObject({ syncState: undefined, comments: [{ author: `planner:${key}`, body: expect.stringContaining('拆单超时') }] })
    expect(await call('ticket.get', { key: child.key })).toMatchObject({ syncState: 'timed_out', sync_round: { failure: 'timed_out' } })
    await sessions.planners.pause()
    await expect(call('ticket.transition', { key, to: 'backlog' })).rejects.toThrow('Story 流转为强制单向')
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'in_progress', syncState: undefined })
  })

  // Regression: workspace sync imports live planner sessions from other devices.
  it.each(['queued', 'running'] as const)('leaves a remote %s planner untouched on startup, refresh and local ticks', async status => {
    envName = 'origin-node'
    const { key } = await call<TicketView>('ticket.create', { title: 'Reports', type: 'story', project: 'reports' })
    const child = await call<TicketView>('ticket.create', { title: 'CSV', type: 'story', project: 'reports', parent: key })
    const sessions = tickets.ticketSessions!
    await sessions.planners.pause()
    const { sessionId } = await startPlanner(key)
    if (status === 'running') await TicketBoard.mutateAsync(workspace, board => board.updateSession(key, { sessionId, status, piSessionId: 'saved' }, 'session'))
    const snapshot = () => TicketBoard.readLatest(workspace, board => [board.view(key), board.view(child.key)])
    const before = await snapshot()
    const round = { env: envName, planner_session_id: sessionId }
    expect(before).toMatchObject([{ sync_round: round, sessions: [{ status, planner: { env: envName } }] }, { sync_round: round }])

    envName = 'peer-node'
    const tracked = vi.spyOn(runtime, 'trackSettlement')
    const launches = vi.spyOn(runtime, 'run').mockRejectedValue(new Error('Unexpected planner launch'))
    sessions.planners.resume()
    await sessions.reconcileAll()
    await TicketBoard.invalidateSnapshot(workspace)
    expect(await list(key)).toMatchObject([{ sessionId, status }])
    const tick = await call<{ skipped?: string }>('router.tick', {})
    expect(tick.skipped).toBeUndefined()
    expect(tracked).not.toHaveBeenCalled()
    sessions.planners.schedule(key, sessionId)
    await Promise.all(tracked.mock.calls.map(([done]) => done))
    await expect(call('ticket.session.interrupt', { key, sessionId })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
    expect(await snapshot()).toEqual(before)

    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(before[0].sync_round!.deadline_at!) + 1 })
    expect(await call('ticket.transition', { key, to: 'in_progress' })).toMatchObject({ sessions: [{ sessionId, status }] })
    expect(launches).not.toHaveBeenCalled()
  })

  it('denies recursive sync, ticket agents and unbound planner writes at the RPC boundary', async () => {
    const { key } = await call<TicketView>('ticket.create', { title: 'Reports', type: 'story', project: 'reports' })
    for (const actor of ['ticket-bot', 'worker:unit', 'system', 'router', 'bot:unknown', `planner:${key}`]) {
      await expect(call('ticket.start', { key, actor })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
    }
    await expect(call('ticket.syncPlanned', { key, actor: `planner:${key}`, summary: '确认' })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
    expect(await list(key)).toEqual([])
  })

  it('rejects early launches and imported sessions before allocating resources', async () => {
    const { key } = await create(undefined, false)
    const error = { data: { code: 'ticket_not_started' } }
    await expect(start(key, 'Research')).rejects.toMatchObject(error)
    await expect(call('ticket.session.add', { key, sessionId: 'import', model: 'worker' })).rejects.toMatchObject(error)
    expect(await list(key)).toEqual([])
  })

  it('requires a started ticket and an exclusive project worktree for delegated workers', async () => {
    const worker = new TicketSessionService(workspace, tickets.engine.projects, runtime, () => normalizeWrenyardServiceConfig({}, { configDir: root }))
    const { key } = await create(undefined, false)
    await expect(worker.start(key, { message: 'Inspect the chart', role: 'worker' })).rejects.toMatchObject({ code: 'ticket_not_started' })
    await call('ticket.transition', { key, to: 'in_progress' })
    await expect(worker.start(key, { message: 'Inspect the chart', role: 'worker' })).rejects.toMatchObject({ code: 'missing_worktree' })
    expect(await list(key)).toEqual([])
  })

  // Source: the ticket Transcript redesign's byte cursor and projection acceptance cases.
  async function workerLog() {
    const { key } = await create('sample', false)
    const todoId = '0123abcd'
    const sessionId = `router-${todoId}-1`
    TicketBoard.run(workspace, false, board => {
      board.claim(key, { todo_id: todoId, branch: 'sample', worktree_id: 'sample-tree' })
      board.addSession(key, { sessionId, kind: 'router-worker', model: 'fake/worker', status: 'running' }, 'router')
    })
    const path = workerEventsCopy(key, todoId, 1)
    mkdirSync(dirname(path), { recursive: true })
    const read = (options: TicketSessionEventOptions = {}) => call<TicketSessionEventPage>('ticket.session.events', { key, sessionId, ...options })
    return { path, read, key, sessionId }
  }
  const jsonl = (events: unknown[]) => events.map(event => `${JSON.stringify(event)}\n`).join('')
  const canonical = <T extends AgentEvent>(event: T): T => ({ v: AGENT_EVENT_SCHEMA_VERSION, ...event })
  /** A message as pi stores it in a legacy session file. */
  const stored = (message: Record<string, unknown>) => ({ type: 'message', id: randomUUID(), parentId: null, timestamp: new Date(Number(message.timestamp)).toISOString(), message })
  const at = (second: number) => Date.parse(`2026-12-10T01:00:${String(second).padStart(2, '0')}.000Z`)
  const header = (id: string) => ({ type: 'session', version: 3, id, timestamp: '2026-12-10T01:00:00.000Z', cwd: root })
  /** Write the result of a run of the session, naming the legacy session file pi wrote for it. */
  const recorded = (key: string, sessionId: string, resume: number, piSessionId: string, file?: string) => {
    const files = workerFiles(key, '0123abcd', 1, resume)
    mkdirSync(dirname(files.result_file), { recursive: true })
    writeFileSync(files.result_file, JSON.stringify({ run_id: resume ? `${sessionId}-r${resume}` : sessionId, pi_session_id: piSessionId,
      started_at: new Date(at(resume)).toISOString(), ...(file && { attempts: [{ pi_session_file: file }] }) }))
  }

  // Source: canonical-log read-only fallback for closed legacy sessions (`piDir/*.jsonl` / `pi_session_file`).
  it('reads a closed legacy coding session via canonical-log fallback across resumes and degraded resumes', async () => {
    const { key, sessionId, read } = await workerLog()
    const dir = join(root, 'sessions')
    mkdirSync(dir)
    const user = (text: string, second: number) => stored({ role: 'user', content: [{ type: 'text', text }], timestamp: at(second) })
    const reply = (text: string, second: number) => stored({ role: 'assistant', stopReason: 'stop', timestamp: at(second), usage: { input: 12, output: 3 },
      content: [{ type: 'thinking', thinking: `Why ${text}`, thinkingSignature: 'signature' }, { type: 'text', text }] })
    const call = stored({ role: 'assistant', stopReason: 'toolUse', timestamp: at(1), content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'guide.md' } }] })
    const result = stored({ role: 'toolResult', toolCallId: 'call-1', toolName: 'read', isError: false, timestamp: at(2), content: [{ type: 'text', text: 'the guide' }] })
    const shared = join(dir, '2026-12-10T01-00-00-000Z_pi-1.jsonl')
    const firstRun = [header('pi-1'),
      { type: 'model_change', id: 'change', parentId: null, timestamp: '2026-12-10T01:00:00.000Z', provider: 'magpie', modelId: 'group/worker' },
      stored({ role: 'system', content: '', sections: { preamble: 'You are a coding assistant' }, timestamp: at(0) }),
      user('Read the guide', 0), call, result, reply('first run', 3),
      { type: 'compaction', id: 'compaction', parentId: null, timestamp: '2026-12-10T01:04:00.000Z', summary: 'The guide was read' },
      { type: 'custom_message', id: 'custom', parentId: null, timestamp: '2026-12-10T01:04:00.000Z', customType: 'memory', content: 'A memory page', display: true },
      user('Continue', 4), reply('resumed run', 5), user('Continue once more', 6), reply('second resumed run', 7)]
    const fresh = join(dir, '2026-12-10T01-08-00-000Z_pi-2.jsonl')
    const degradedRun = [header('pi-2'), user('Continue in a new session', 8), reply('degraded resume answer', 9)]
    writeFileSync(shared, jsonl(firstRun))
    writeFileSync(fresh, jsonl(degradedRun))
    for (const resume of [0, 1, 2]) recorded(key, sessionId, resume, 'pi-1', shared)
    recorded(key, sessionId, 3, 'pi-2', fresh)
    const said = (text: string, second: number) => ({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', timestamp: at(second),
      content: [{ type: 'thinking', thinking: `Why ${text}` }, { type: 'text', text }] } })
    const tail = await read({ direction: 'backward', view: 'transcript' })
    expect(tail.atStart).toBe(true)
    expect(tail.events).toEqual(expect.arrayContaining([
      { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'Read the guide' }], timestamp: at(0) } },
      expect.objectContaining({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'read', args: { path: 'guide.md' } }),
      expect.objectContaining({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'read', isError: false }),
      said('first run', 3),
      said('resumed run', 5),
      said('second resumed run', 7),
      said('degraded resume answer', 9),
    ]))
    expect(tail.offsets.every((offset, index) => index === 0 || offset > tail.offsets[index - 1])).toBe(true)
    const forward = await read({ view: 'transcript' })
    expect(forward.events).toEqual(tail.events)
    expect(forward.offsets).toEqual(tail.offsets)
    const pages = []
    let cursor: number | undefined
    for (;;) {
      const page = await read({ direction: 'backward', view: 'transcript', cursor, limit: 3 })
      pages.unshift(page)
      cursor = page.startCursor
      if (page.atStart) break
    }
    expect(pages.flatMap(page => page.events)).toEqual(forward.events)
    expect(pages.flatMap(page => page.offsets)).toEqual(forward.offsets)
    const raw = await read()
    expect(raw.events.some(event => event.type === 'model_change' || event.type === 'compaction')).toBe(false)
    expect(raw.events.filter(event => event.type === 'tool.started')).toHaveLength(1)
  })

  // Source: canonical-log precedence over legacy fallback.
  it('reads canonical events.jsonl across worker segments and prefers canonical over legacy pi_session_file', async () => {
    const { path, read, key, sessionId } = await workerLog()
    const primary = [
      canonical({ type: 'run.started', runId: sessionId, attempt: 0, ts: at(0), driver: 'acp', model: 'acp:primary/m' }),
      canonical({ type: 'turn.finished', runId: sessionId, attempt: 0, ts: at(1), stopReason: 'error', error: 'upstream 503' }),
    ]
    const first = [
      canonical({ type: 'run.started', runId: sessionId, attempt: 0, ts: at(2), driver: 'pi', model: 'pi:fallback/m' }),
      canonical({ type: 'text.delta', runId: sessionId, attempt: 0, ts: at(3), delta: 'first run' }),
      canonical({ type: 'turn.finished', runId: sessionId, attempt: 0, ts: at(4), finalText: 'first run', stopReason: 'stop' }),
    ]
    const resumed = [
      canonical({ type: 'run.started', runId: `${sessionId}-r1`, attempt: 0, ts: at(5), driver: 'pi', model: 'pi:fallback/m' }),
      canonical({ type: 'text.delta', runId: `${sessionId}-r1`, attempt: 0, ts: at(6), delta: 'resumed run' }),
      canonical({ type: 'turn.finished', runId: `${sessionId}-r1`, attempt: 0, ts: at(7), finalText: 'resumed run', stopReason: 'stop' }),
    ]
    writeFileSync(`${path}.primary`, jsonl(primary) + 'diagnostic\n')
    writeFileSync(path, jsonl(first))
    recorded(key, sessionId, 0, 'pi-old')
    const continued = workerFiles(key, '0123abcd', 1, 1)
    writeFileSync(workerEventsCopy(key, '0123abcd', 1, 1), jsonl(resumed))
    recorded(key, sessionId, 1, 'pi-old')
    const events = [...primary, ...first, ...resumed]
    const forward = await read()
    expect(forward.events).toEqual(events)
    expect(forward.atStart).toBe(true)
    const tail = await read({ direction: 'backward' })
    expect(tail.events).toEqual(events)
    expect(tail.offsets).toEqual(forward.offsets)
    const pages = []
    let cursor: number | undefined
    for (;;) {
      const page = await read({ direction: 'backward', cursor, limit: 2 })
      pages.unshift(page)
      cursor = page.startCursor
      if (page.atStart) break
    }
    expect(pages.flatMap(page => page.events)).toEqual(events)
    expect(pages.flatMap(page => page.offsets)).toEqual(forward.offsets)
    const dir = join(root, 'sessions')
    mkdirSync(dir)
    const native = join(dir, '2026-12-10T01-00-00-000Z_pi-new.jsonl')
    writeFileSync(native, jsonl([header('pi-new'), stored({ role: 'user', content: [{ type: 'text', text: 'From a stored run' }], timestamp: at(1) })]))
    writeFileSync(continued.result_file, JSON.stringify({ run_id: `${sessionId}-r1`, attempts: [{ pi_session_file: native }] }))
    expect(await read()).toEqual(forward)
  })

  it('reads the follow-ups a person sent to a coding session from its own canonical events.jsonl behind the worker logs', async () => {
    const { path, read, key, sessionId } = await workerLog()
    const worker = [
      canonical({ type: 'run.started', runId: sessionId, attempt: 0, ts: at(0), driver: 'pi' }),
      canonical({ type: 'text.delta', runId: sessionId, attempt: 0, ts: at(1), delta: 'first run' }),
    ]
    const followUps = [
      canonical({ type: 'run.started', runId: `ticket-${sessionId}`, attempt: 0, ts: at(2), driver: 'pi' }),
      canonical({ type: 'turn.started', runId: `ticket-${sessionId}`, attempt: 0, ts: at(3), prompt: 'Continue the work' }),
      canonical({ type: 'text.delta', runId: `ticket-${sessionId}`, attempt: 0, ts: at(4), delta: 'resumed from the workbench' }),
    ]
    writeFileSync(path, jsonl(worker))
    const sessions = join(root, 'state', 'ticket-sessions', workspaceHash(workspace))
    const dir = join(sessions, key, createHash('sha256').update(JSON.stringify([sessions, key, sessionId])).digest('hex'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'events.jsonl'), jsonl(followUps))
    const events = [...worker, ...followUps]
    const forward = await read()
    expect(forward.events).toEqual(events)
    expect(forward.atStart).toBe(true)
    const tail = await read({ direction: 'backward' })
    expect(tail.events).toEqual(events)
    expect(tail.offsets).toEqual(forward.offsets)
    const pages = []
    let cursor: number | undefined
    for (;;) {
      const page = await read({ direction: 'backward', cursor, limit: 2 })
      pages.unshift(page)
      cursor = page.startCursor
      if (page.atStart) break
    }
    expect(pages.flatMap(page => page.events)).toEqual(events)
    expect(pages.flatMap(page => page.offsets)).toEqual(forward.offsets)
  })

  // Source: pi native session transcript spec, section 6.1 (native transcript).
  it('dates a historical continuation from the first message pi stored once the earlier runs were over (native transcript)', async () => {
    const { key, sessionId } = await workerLog()
    const todoId = '0123abcd'
    const dir = join(root, 'sessions')
    mkdirSync(dir)
    const shared = join(dir, '2026-12-10T01-00-00-000Z_pi-1.jsonl')
    const fresh = join(dir, '2026-12-10T01-08-00-000Z_pi-2.jsonl')
    const minute = (n: number) => Date.parse(`2026-12-10T01:${String(n).padStart(2, '0')}:00.000Z`)
    const said = (role: string, text: string, at: number) => stored({ role, content: [{ type: 'text', text }], timestamp: at })
    writeFileSync(shared, jsonl([header('pi-1'), said('user', 'Start', minute(0)), said('assistant', 'first run', minute(1)),
      said('user', 'Continue', minute(5)), said('assistant', 'resumed run', minute(6))]))
    // A degraded resume whose stored session holds no message of its own.
    writeFileSync(fresh, jsonl([header('pi-2')]))
    // The first run dates from its result; the continuations left results without a time.
    writeFileSync(workerFiles(key, todoId, 1).result_file, JSON.stringify({ run_id: sessionId, started_at: new Date(minute(0)).toISOString(),
      finished_at: new Date(minute(2)).toISOString(), attempts: [{ pi_session_file: shared }] }))
    for (const [resume, file] of [[1, shared], [2, fresh]] as const) {
      writeFileSync(workerFiles(key, todoId, 1, resume).result_file, JSON.stringify({ run_id: `${sessionId}-r${resume}`, attempts: [{ pi_session_file: file }] }))
    }
    // A board from before one attempt kept one session: a single Worker ref that lists no continuation.
    TicketBoard.run(workspace, false, board => board.updateSession(key, { sessionId, status: 'interrupted' }, 'router'))
    const service = new TicketSessionService(workspace, tickets.engine.projects, runtime, readConfig)
    const ticket = await call<TicketView>('ticket.get', { key })
    // The resumed run dates from its first stored message after the first run ended; the degraded one stored none and stays out.
    expect(await service.listForDiscussion(ticket)).toMatchObject([{ sessionId, status: 'interrupted',
      continuations: [{ runId: `${sessionId}-r1`, createdAt: new Date(minute(5)).toISOString() }] }])
  })

  it('reads the last event of a 5,000-record canonical log from the tail on the first request', async () => {
    const { path, read, sessionId } = await workerLog()
    const events = Array.from({ length: 5000 }, (_, index) =>
      canonical({ type: 'text.delta', runId: sessionId, attempt: 0, ts: at(0) + index, delta: `状态 🟢 ${index}` }))
    writeFileSync(path, jsonl(events))
    const tail = await read({ direction: 'backward' })
    expect(tail.events).toEqual(events.slice(-100))
    expect(tail.startCursor).toBe(Buffer.byteLength(jsonl(events.slice(0, -100))))
    expect(tail.nextCursor).toBe(Buffer.byteLength(jsonl(events)))
    expect(tail.atStart).toBe(false)
    expect(tail.offsets.every((offset, i) => i === 0 || offset > tail.offsets[i - 1])).toBe(true)
  })

  it('chains backward pages across worker log segments with the same events and offsets as forward reads', async () => {
    const { path, read, sessionId } = await workerLog()
    const events = Array.from({ length: 19 }, (_, index) =>
      canonical({ type: 'text.delta', runId: sessionId, attempt: 0, ts: at(0) + index, delta: `状态 🟢 ${index}` }))
    writeFileSync(`${path}.primary`, jsonl([events[0], null, ...events.slice(1, 10)]) + 'diagnostic\n' + JSON.stringify(events[10]))
    writeFileSync(path, jsonl(events.slice(11)))
    const forward = await read()
    expect(forward.events).toEqual(events)
    expect(forward.startCursor).toBe(0)
    expect(forward.atStart).toBe(true)
    const pages = []
    let cursor: number | undefined
    for (let i = 0; i < events.length; i++) {
      const result = await read({ direction: 'backward', cursor, limit: 3 })
      pages.unshift(result)
      cursor = result.startCursor
      if (result.atStart) break
    }
    expect(pages[0].atStart).toBe(true)
    expect(pages.flatMap(result => result.events)).toEqual(forward.events)
    expect(pages.flatMap(result => result.offsets)).toEqual(forward.offsets)
  })

  // Source: unified durable session view spec, section 2.1.
  it('reads the first run and every continued run of a Router Worker session as one transcript, under either ID', async () => {
    const { path, read, key, sessionId } = await workerLog()
    const todoId = '0123abcd'
    const first = [
      canonical({ type: 'run.started', runId: sessionId, attempt: 0, ts: at(0), sessionHandle: 'pi-1' }),
      canonical({ type: 'text.delta', runId: sessionId, attempt: 0, ts: at(1), delta: 'first run' }),
    ]
    const second = [
      canonical({ type: 'run.started', runId: `${sessionId}-r1`, attempt: 0, ts: at(2), sessionHandle: 'pi-1' }),
      canonical({ type: 'text.delta', runId: `${sessionId}-r1`, attempt: 0, ts: at(3), delta: 'resumed run' }),
    ]
    const third = [
      canonical({ type: 'run.started', runId: `${sessionId}-r2`, attempt: 0, ts: at(4), sessionHandle: 'pi-2' }),
      canonical({ type: 'text.delta', runId: `${sessionId}-r2`, attempt: 0, ts: at(5), delta: 'fresh session run' }),
    ]
    const recordedRun = (resume: number, piSessionId: string) => JSON.stringify({ run_id: resume ? `${sessionId}-r${resume}` : sessionId, pi_session_id: piSessionId,
      started_at: `2026-12-10T01:0${resume}:00.000Z` })
    writeFileSync(path, jsonl(first))
    writeFileSync(workerFiles(key, todoId, 1).result_file, recordedRun(0, 'pi-1'))
    TicketBoard.run(workspace, false, board => {
      board.updateSession(key, { sessionId, status: 'interrupted', piSessionId: 'pi-1' }, 'router')
      board.addSession(key, { sessionId: `${sessionId}-r1`, kind: 'router-worker', model: 'fake/worker', status: 'interrupted' }, 'router')
    })
    const resumed = workerFiles(key, todoId, 1, 1)
    writeFileSync(workerEventsCopy(key, todoId, 1, 1), jsonl(second))
    expect(await list(key)).toMatchObject([{ sessionId, status: 'interrupted' }])
    expect((await read()).events).toEqual(first)
    writeFileSync(resumed.result_file, recordedRun(1, 'pi-1'))
    expect((await read()).events).toEqual([...first, ...second])
    TicketBoard.run(workspace, false, board => board.addSession(key, { sessionId: `${sessionId}-r2`, kind: 'router-worker', model: 'fake/fallback' }, 'router'))
    const degraded = workerFiles(key, todoId, 1, 2)
    writeFileSync(workerEventsCopy(key, todoId, 1, 2), jsonl(third))
    writeFileSync(degraded.result_file, recordedRun(2, 'pi-2'))
    expect(await list(key)).toMatchObject([{ sessionId, status: 'running', model: 'fake/fallback' }])
    const forward = await read()
    expect(forward.events).toEqual([...first, ...second, ...third])
    const pages = []
    let cursor: number | undefined
    for (;;) {
      const result = await call<TicketSessionEventPage>('ticket.session.events', { key, sessionId: `${sessionId}-r1`, direction: 'backward', cursor, limit: 2 })
      pages.unshift(result)
      cursor = result.startCursor
      if (result.atStart) break
    }
    expect(pages.flatMap(result => result.events)).toEqual(forward.events)
    expect(pages.flatMap(result => result.offsets)).toEqual(forward.offsets)
  })

  // Source: execution-surface-unification ST-1 (LiveTurns driven by canonical AgentEvent.streamLive, never owner.kind).
  it('tracks live turns strictly by streamLive capability rather than owner.kind', () => {
    const live = new LiveTurns()
    for (const [runId, kind, streamLive] of [
      ['streamed-worker', 'worker', true],
      ['streamed-session', 'session', true],
      ['streamed-reviewer', 'reviewer', true],
      ['streamed-custom', 'custom-kind', true],
      ['quiet-ticket-bot', 'ticket-bot', false],
      ['quiet-bot-wake', 'bot-wake', false],
      ['quiet-bot-turn', 'bot-turn', undefined],
      ['quiet-worker', 'worker', false],
    ] as const) {
      live.observe(canonical({ type: 'run.started', runId, attempt: 0, ts: at(0), model: 'fixture/model', driver: 'pi', owner: { kind, ref: runId }, ...(streamLive !== undefined ? { streamLive } : {}) }))
      live.observe(canonical({ type: 'thinking.delta', runId, attempt: 0, ts: at(1), contentIndex: 0, delta: 'thinking' }))
    }
    for (const runId of ['quiet-ticket-bot', 'quiet-bot-wake', 'quiet-bot-turn', 'quiet-worker']) expect(live.tail(runId), runId).toEqual([])
    for (const runId of ['streamed-worker', 'streamed-session', 'streamed-reviewer', 'streamed-custom']) expect(live.tail(runId), runId).toMatchObject([{ type: 'message_update', provisional: true }])
  })

  // Regression: tool identities and start arguments persist across tool.updated until the next turn.
  it('retains streamed tool identities and start arguments until the next turn', () => {
    const live = new LiveTurns()
    const base = { runId: 'worker', attempt: 0 }
    live.observe(canonical({ ...base, type: 'run.started', ts: at(0), model: 'fixture/model', driver: 'acp', owner: { kind: 'worker', ref: 'worker' }, streamLive: true }))
    live.observe(canonical({ ...base, type: 'text.delta', ts: at(1), contentIndex: 0, delta: 'Check', text: 'Check', final: true }))
    live.observe(canonical({ ...base, type: 'tool.started', ts: at(2), toolCallId: 'a', toolName: 'read', args: { path: 'guide.md' } }))
    expect(live.tail(base.runId)).toMatchObject([
      { type: 'message_update', provisional: true, message: { content: [{ type: 'text', text: 'Check' }, { type: 'toolCall', id: 'a', name: 'read', arguments: { path: 'guide.md' } }] } },
      { type: 'tool_execution_start', provisional: true, toolCallId: 'a', toolName: 'read', args: { path: 'guide.md' } },
    ])
    live.observe(canonical({ ...base, type: 'tool.updated', ts: at(3), toolCallId: 'a', partialOutput: 'some' }))
    expect(live.tail(base.runId).at(-1)).toMatchObject({ type: 'tool_execution_update', toolName: 'read', args: { path: 'guide.md' } })
    live.observe(canonical({ ...base, type: 'turn.started', ts: at(4) }))
    expect(live.tail(base.runId).map(event => event.type)).toEqual(['message_end'])
  })

  it('leaves a partial live line behind the forward and backward cursors until its newline arrives', async () => {
    const { path, read, sessionId } = await workerLog()
    const first = canonical({ type: 'text.delta', runId: sessionId, attempt: 0, ts: at(0), delta: '状态' })
    const last = canonical({ type: 'text.delta', runId: sessionId, attempt: 0, ts: at(1), delta: 'last' })
    const complete = jsonl([first])
    writeFileSync(path, complete + JSON.stringify(last))
    const tail = await read({ direction: 'backward' })
    expect(tail).toEqual({ events: [first], offsets: [0], startCursor: 0, atStart: true, nextCursor: Buffer.byteLength(complete) })
    expect((await read({ cursor: tail.nextCursor })).events).toEqual([])
    appendFileSync(path, '\n')
    expect((await read({ cursor: tail.nextCursor })).events).toEqual([last])
  })

  it('assembles a multibyte line spanning several blocks during backward reads', async () => {
    const { path, read, sessionId } = await workerLog()
    const events = [
      canonical({ type: 'text.delta', runId: sessionId, attempt: 0, ts: at(0), delta: 'before' }),
      canonical({ type: 'text.delta', runId: sessionId, attempt: 0, ts: at(1), delta: '🧰 状态'.repeat(60_000) }),
      canonical({ type: 'text.delta', runId: sessionId, attempt: 0, ts: at(2), delta: 'after' }),
    ]
    writeFileSync(path, jsonl(events))
    expect((await read({ direction: 'backward' })).events).toEqual(events)
  })

  it('compacts transcript snapshots, repeated envelopes, pictures and long UTF-8 fields', async () => {
    const { path, read, sessionId } = await workerLog()
    const long = '🟢状态'.repeat(18_000)
    const image = { type: 'image', data: 'encoded-image', mimeType: 'image/png' }
    const base = { runId: sessionId, attempt: 0 }
    const events: AgentEvent[] = [
      canonical({ ...base, type: 'turn.started', ts: at(0) }),
      canonical({ ...base, type: 'text.delta', ts: at(1), delta: long }),
      canonical({ ...base, type: 'tool.started', ts: at(2), toolCallId: 'check', toolName: 'bash', args: { command: long } }),
      canonical({ ...base, type: 'tool.updated', ts: at(3), toolCallId: 'check', partialOutput: 'running' }),
      canonical({ ...base, type: 'tool.finished', ts: at(4), toolCallId: 'check', toolName: 'bash', content: [image, { type: 'text', text: long }], isError: false }),
      canonical({ ...base, type: 'turn.finished', ts: at(5), stopReason: 'stop' }),
      canonical({ ...base, type: 'run.ended', ts: at(6), status: 'completed' }),
    ]
    writeFileSync(path, jsonl(events))
    const tail = await read({ direction: 'backward', view: 'transcript' })
    expect(tail.events.map(event => event.type)).toEqual(['turn_start', 'message_end', 'tool_execution_start', 'tool_execution_end', 'turn_end', 'agent_end'])
    expect(tail.events[1]).toMatchObject({ message: { content: [{ text: expect.stringContaining('已截断') }] } })
    expect(tail.events[2]).toMatchObject({ args: { command: expect.stringContaining('已截断') } })
    expect(tail.events[3]).toMatchObject({ result: { content: [{ type: 'image' }, { text: expect.stringContaining('已截断') }] } })
    expect(tail.events.slice(4)).toEqual([{ type: 'turn_end' }, { type: 'agent_end', aborted: false }])
    expect(JSON.stringify(tail)).not.toMatch(/encoded-image|mimeType|�/)
    expect(Buffer.byteLength(JSON.stringify(tail))).toBeLessThan(2 * 1024 * 1024)
  })

  it('replays from the first provisional transcript offset until the message and tool settle', async () => {
    const { path, read, sessionId } = await workerLog()
    const base = { runId: sessionId, attempt: 0 }
    const stable = [
      canonical({ ...base, type: 'turn.started', ts: at(0) }),
      canonical({ ...base, type: 'tool.started', ts: at(1), toolCallId: 'check', toolName: 'bash' }),
    ]
    const toolUpdate = canonical({ ...base, type: 'tool.updated', ts: at(2), toolCallId: 'check', partialOutput: 'checking' })
    const prefix = jsonl(stable)
    writeFileSync(path, prefix + jsonl([toolUpdate]))
    const live = await read({ view: 'transcript' })
    expect(live.events).toMatchObject([
      { type: 'turn_start' },
      { type: 'tool_execution_start', toolCallId: 'check', toolName: 'bash' },
      { type: 'tool_execution_update', toolCallId: 'check', provisional: true },
    ])
    expect(live.nextCursor).toBe(Buffer.byteLength(prefix))
    const finals = [
      canonical({ ...base, type: 'tool.finished', ts: at(3), toolCallId: 'check', toolName: 'bash', output: 'done', isError: false }),
      canonical({ ...base, type: 'text.delta', ts: at(4), delta: 'done' }),
      canonical({ ...base, type: 'turn.finished', ts: at(5), finalText: 'done', stopReason: 'stop' }),
    ]
    appendFileSync(path, jsonl(finals))
    const settled = await read({ view: 'transcript', cursor: live.nextCursor })
    expect(settled.events.map(event => event.type)).toEqual(['tool_execution_end', 'message_end', 'turn_end'])
    expect(settled.nextCursor).toBeGreaterThan(live.offsets.at(-1)!)
  })

  it('drops updates on either side of a tool result and resumes at the next stored byte', async () => {
    const { path, read, sessionId } = await workerLog()
    const base = { runId: sessionId, attempt: 0 }
    const call = canonical({ ...base, type: 'tool.started', ts: at(0), toolCallId: 'a', toolName: 'bash', args: { command: 'ls' } })
    const update = canonical({ ...base, type: 'tool.updated', ts: at(1), toolCallId: 'a' })
    const result = canonical({ ...base, type: 'tool.finished', ts: at(2), toolCallId: 'a', toolName: 'bash', output: 'files', isError: false })
    const lateUpdate = canonical({ ...base, type: 'tool.updated', ts: at(3), toolCallId: 'a' })
    const stream = jsonl([call, update, result, lateUpdate])
    writeFileSync(path, stream)
    for (const direction of ['backward', 'forward'] as const) {
      const page = await read({ direction, view: 'transcript' })
      expect(page.events).toMatchObject([
        { type: 'tool_execution_start', toolCallId: 'a', toolName: 'bash', args: { command: 'ls' } },
        { type: 'tool_execution_end', toolCallId: 'a', toolName: 'bash', result: { content: [{ type: 'text', text: 'files' }], isError: false } },
      ])
      expect(page.nextCursor).toBe(Buffer.byteLength(stream))
    }
  })

  it('rejects invalid transcript directions and views at the RPC boundary', async () => {
    const { key, sessionId } = await workerLog()
    await expect(call('ticket.session.events', { key, sessionId, direction: 'sideways' })).rejects.toThrow()
    await expect(call('ticket.session.events', { key, sessionId, view: 'chat' })).rejects.toThrow()
  })

  // Source: ticket detail architecture and diff viewer spec, section 9.C (session list summary).
  it('summarizes each session and omits all statistics for unreadable records', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = at(0)
    vi.setSystemTime(start)
    const { key, sessionId } = await workerLog()
    const todoId = '0123abcd'
    const dir = join(root, 'sessions')
    await mkdir(dir)
    const toolCalls = (count: number, second: number) => Array.from({ length: count }, (_, index) => stored({ role: 'assistant', stopReason: 'toolUse', timestamp: at(second),
      content: [{ type: 'toolCall', id: `call-${index}`, name: 'read', arguments: { path: 'guide.md' } }] }))
    const firstFile = join(dir, '2026-12-10T01-00-00-000Z_pi-1.jsonl')
    const reworkFile = join(dir, '2026-12-10T01-10-00-000Z_pi-2.jsonl')
    await writeFile(firstFile, jsonl([header('pi-1'), ...toolCalls(4, 1)]))
    // The second round is the rework of the first: its record holds 37 tool calls.
    await writeFile(reworkFile, jsonl([header('pi-2'), ...toolCalls(37, 2)]))
    vi.setSystemTime(start + 5 * 60_000)
    await TicketBoard.mutateAsync(workspace, board => board.updateSession(key, { sessionId, status: 'completed' }, 'router'))
    vi.setSystemTime(start + 10 * 60_000)
    await TicketBoard.mutateAsync(workspace, board => board.addSession(key, { sessionId: 'router-0123abcd-2', kind: 'router-worker', model: 'fake/worker', origin: { by: 'router' } }, 'router'))
    vi.setSystemTime(start + 12 * 60_000)
    await TicketBoard.mutateAsync(workspace, board => {
      board.updateSession(key, { sessionId: 'router-0123abcd-2', status: 'interrupted' }, 'router')
      board.addSession(key, { sessionId: 'working', kind: 'manual', model: 'ok/research', origin: { by: 'user' }, status: 'completed' }, 'user')
    })
    for (const [attempt, file] of [[1, firstFile], [2, reworkFile]] as const) {
      const { result_file } = workerFiles(key, todoId, attempt)
      await mkdir(dirname(result_file), { recursive: true })
      await writeFile(result_file, JSON.stringify({ attempts: [{ pi_session_file: file }] }))
    }
    await writeFile(workerFiles(key, todoId, 2, 1).result_file, JSON.stringify({ attempts: [{ pi_session_file: reworkFile }] }))
    const sessions = join(root, 'state', 'ticket-sessions', workspaceHash(workspace))
    const working = join(sessions, key, createHash('sha256').update(JSON.stringify([sessions, key, 'working'])).digest('hex'))
    await mkdir(join(working, 'pi'), { recursive: true })
    await writeFile(join(working, 'pi', 'working.jsonl'), jsonl([header('working')]))
    const listed = await list(key)
    expect(listed).toEqual([
      expect.objectContaining({ sessionId: 'router-0123abcd-1', round: 1, toolCalls: 4, elapsedMs: 5 * 60_000 }),
      expect.objectContaining({ sessionId: 'router-0123abcd-2', round: 2, toolCalls: 37, elapsedMs: 2 * 60_000 }),
      expect.objectContaining({ sessionId: 'working', round: 2, toolCalls: 0, elapsedMs: 0 }),
    ])
    // Corrupted lines are resiliently skipped while missing logs omit statistics without changing other rows.
    const refs = (await call<TicketView>('ticket.get', { key })).sessions!
    await writeFile(firstFile, jsonl([header('pi-1')]) + 'broken\n')
    await rm(reworkFile)
    expect(await list(key)).toStrictEqual([
      expect.objectContaining({ sessionId: 'router-0123abcd-1', round: 1, toolCalls: 0, elapsedMs: 5 * 60_000 }),
      refs[1],
      listed[2],
    ])
    // The thread numbers its start-of-work events with the very same rounds.
    const { messages } = await call<TicketChatListResult>('ticket.chat.list', { key })
    expect(messages.flatMap(message => message.event?.kind === 'round' ? [message.event.round, message.event.session.sessionId] : []))
      .toEqual([1, 'router-0123abcd-1', 2, 'router-0123abcd-2'])
  })

  // Source: ticket detail architecture and diff viewer spec, section 9.C (session list summary).
  it('counts the changing record of a running session again only five seconds after its last count', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { key, sessionId } = await workerLog()
    const dir = join(root, 'sessions')
    await mkdir(dir)
    const file = join(dir, '2026-12-10T01-00-00-000Z_pi-1.jsonl')
    const toolCall = (id: string) => stored({ role: 'assistant', stopReason: 'toolUse', timestamp: at(1),
      content: [{ type: 'toolCall', id, name: 'read', arguments: { path: 'guide.md' } }] })
    await writeFile(file, jsonl([header('pi-1'), toolCall('call-1')]))
    const result = workerFiles(key, '0123abcd', 1).result_file
    await new RunRegistry().write(workspace, { run_id: sessionId, owner: { kind: 'worker', ref: '0123abcd' }, daemon: { pid: process.pid, started_at: '' },
      cwd: root, pgid: null, session: { id: 'pi-1', dir }, started_at: new Date().toISOString(), state: 'running', result_file: result })
    // The session is still running: it has no running time yet, and its record holds one tool call.
    expect(await list(key)).toMatchObject([{ sessionId, round: 1, toolCalls: 1 }])
    expect((await list(key))[0]).not.toHaveProperty('elapsedMs')
    const started = Date.now()
    await appendFile(file, jsonl([toolCall('call-2')]))
    vi.setSystemTime(started + 4_999)
    expect(await list(key)).toMatchObject([{ toolCalls: 1 }])
    vi.setSystemTime(started + 5_000)
    expect(await list(key)).toMatchObject([{ toolCalls: 2 }])
    // Once the session is over, a record that changed is read again without waiting.
    await appendFile(file, jsonl([toolCall('call-3')]))
    const ended = await TicketBoard.mutateAsync(workspace, board => board.updateSession(key, { sessionId, status: 'completed' }, 'router'))
    expect(await list(key)).toMatchObject([{ toolCalls: 3 }])
    expect((await list(key))[0].elapsedMs).toBe(5_000)
    await writeFile(result, 'not json')
    expect(await list(key)).toStrictEqual(ended.sessions)
  })

  it('returns cached plan summaries on ticket.session.list and ticket.get live_stage, and projects plan.updated in transcripts', async () => {
    const { key, sessionId, path, read } = await workerLog()
    const base = { runId: sessionId, attempt: 0 }
    writeFileSync(path, jsonl([
      canonical({ ...base, type: 'run.started', ts: at(0), driver: 'acp' }),
      canonical({ ...base, type: 'turn.started', ts: at(1) }),
      canonical({ ...base, type: 'plan.updated', ts: at(2), steps: [
        { title: 'Inspect repository', status: 'done' },
        { title: 'Implement progress bar', status: 'in_progress' },
        { title: 'Verify tests', status: 'pending' },
      ] }),
      canonical({ ...base, type: 'tool.started', ts: at(3), toolCallId: 'r1', toolName: 'read', args: { path: 'README.md' } }),
      canonical({ ...base, type: 'tool.finished', ts: at(4), toolCallId: 'r1', toolName: 'read', output: 'ok', isError: false }),
    ]))

    const expectedSteps = [
      { title: 'Inspect repository', status: 'done' },
      { title: 'Implement progress bar', status: 'in_progress' },
      { title: 'Verify tests', status: 'pending' },
    ]
    const listed = await list(key)
    expect(listed).toMatchObject([
      {
        sessionId,
        toolCalls: 1,
        plan: { completed: 1, total: 3, current: 'Implement progress bar', steps: expectedSteps },
      },
    ])

    const view = await call<TicketView>('ticket.get', { key })
    expect(view.live_stage).toMatchObject({
      kind: 'worker',
      inspect: { kind: 'session', sessionId },
      plan: { completed: 1, total: 3, current: 'Implement progress bar', steps: expectedSteps },
    })

    const transcript = await read({ view: 'transcript', direction: 'forward' })
    expect(transcript.events).toContainEqual(expect.objectContaining({
      type: 'plan_update',
      steps: [
        { title: 'Inspect repository', status: 'done' },
        { title: 'Implement progress bar', status: 'in_progress' },
        { title: 'Verify tests', status: 'pending' },
      ],
    }))
  })

  it('reports activeStartedAt and priorElapsedMs on ticket.session.list for running rework continuations without idle wait', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const t0 = Date.parse('2026-12-28T03:28:00.000Z')
    const round1Ms = (37 * 60 + 7) * 1000
    const t1 = t0 + round1Ms
    const t2 = t0 + (5 * 60 + 20) * 60_000
    const t3 = t2 + 10 * 60_000
    vi.setSystemTime(t0)

    const { key, sessionId, path } = await workerLog()
    writeFileSync(path, jsonl([
      canonical({ type: 'run.started', runId: sessionId, attempt: 0, ts: t0, driver: 'acp' }),
      canonical({ type: 'tool.started', runId: sessionId, attempt: 0, ts: t0 + 1000, toolCallId: 'c1', toolName: 'read' }),
      canonical({ type: 'run.ended', runId: sessionId, attempt: 0, ts: t1, status: 'completed' }),
    ]))

    vi.setSystemTime(t1)
    await TicketBoard.mutateAsync(workspace, board => board.updateSession(key, { sessionId, status: 'completed', model: 'fake/worker' }, 'router'))

    vi.setSystemTime(t2)
    await TicketBoard.mutateAsync(workspace, board => board.updateSession(key, {
      sessionId,
      status: 'running',
      model: 'fake/worker',
      continuation: { runId: `${sessionId}-r1`, createdAt: new Date(t2).toISOString(), origin: { by: 'ticket-bot', turns: ['turn-1'] } },
    }, 'router'))

    vi.setSystemTime(t2 + 60_000)
    const runningList = await list(key)
    expect(runningList).toMatchObject([{
      sessionId,
      status: 'running',
      round: 1,
      toolCalls: 1,
      activeStartedAt: new Date(t2).toISOString(),
      priorElapsedMs: round1Ms,
    }])
    expect(runningList[0]).not.toHaveProperty('elapsedMs')

    vi.setSystemTime(t3)
    await TicketBoard.mutateAsync(workspace, board => board.updateSession(key, { sessionId, status: 'completed', model: 'fake/worker' }, 'router'))
    const endedList = await list(key)
    expect(endedList).toMatchObject([{
      sessionId,
      status: 'completed',
      round: 1,
      elapsedMs: round1Ms + 10 * 60_000,
    }])
    expect(endedList[0]).not.toHaveProperty('activeStartedAt')
    expect(endedList[0]).not.toHaveProperty('priorElapsedMs')
  })
})
