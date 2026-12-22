import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { workerEventsCopy, workerFiles } from '../lib/core/router/state-store.mts'
import type { TicketSessionRef, TicketView } from '../lib/core/ticket/types.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { LiveTurns } from '../lib/daemon/execution/live-turn.mts'
import { RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { workspaceHash } from '@wrenyard/paths'
import type { TicketChatListResult, TicketSessionSummary } from '@wrenyard/protocol/workspace'
import type { TicketChatMessage, TicketSessionEventOptions, TicketSessionEventPage, TicketThreadMessage } from '../lib/protocol/methods/ticket-session.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { prepareLivePi } from '../../../tests/spec/_live-pi.ts'
import { installFakePi } from './fake-pi.ts'

const liveModels = process.env.WRENYARD_V2_PI_MODELS
const liveModel = process.env.WRENYARD_TICKET_CHAT_TEST_MODEL

// Source: V2 Spec 02, ticket working sessions. Exercise the registered IPC
// methods, board, project manager, process lifecycle and on-disk ledgers.
describe('Ticket working sessions', () => {
  let root: string
  let workspace: string
  let runtime: PiRuntimeService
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
    runtime = new PiRuntimeService({ readConfig, resolveExecutable: async () => executable,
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
    const launches = vi.spyOn(runtime, 'launch').mockImplementation(async spec => {
      await rpc.invoke('ticket.syncPlanned', { key, summary: '补齐报表', tasks: [{ title: '生成报表' }] }, { actor: `planner:${key}`, plannerSessionId: sessionId })
      return { runId: spec.runId, pid: 0, model, subscribe: () => () => {}, kill: async () => {},
        wait: async () => ({ exitCode: 1, model, reasoningEffort: 'default', outputStarted: true, timedOut: true, cancelled: false }) }
    })
    sessions.planners.resume()
    await sessions.reconcileLocal('test')
    await expect.poll(async () => (await list(key))[0].status).toBe('failed')
    expect(launches).toHaveBeenCalledTimes(1)
    const [spec] = launches.mock.calls[0]
    expect(spec).toMatchObject({ cwd: workspace, role: 'planner', resumeSessionId: 'saved', owner: { kind: 'planner', ref: key } })
    expect(spec.lease).toBeUndefined()
    expect(spec.managedBash).toBeUndefined()
    expect(spec.bot?.tools).toEqual(['read', 'grep', 'find', 'ls', 'ticket_list', 'ticket_show', 'ticket_tree', 'project_describe',
      'workspace_doc_list', 'workspace_doc_read', 'workspace_doc_create', 'workspace_doc_update', 'intent_sync_plan', 'ticket_proposal_create', 'instruction'])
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
    const launches = vi.spyOn(runtime, 'launch').mockRejectedValue(new Error('Unexpected planner launch'))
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
      await expect(call('ticket.transition', { key, to: 'in_progress', actor })).resolves.toMatchObject({ status: 'in_progress' })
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

  function registerProject() {
    const project = join(workspace, 'projects', 'app')
    const checkout = join(root, 'checkout')
    mkdirSync(project, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main', checkout])
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'init'], { cwd: checkout })
    writeFileSync(join(project, 'app.fmproj'), JSON.stringify({ name: 'app', description: 'App', hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
    return checkout
  }

  it('requires a started ticket and an exclusive project worktree for delegated workers', async () => {
    const worker = new TicketSessionService(workspace, tickets.engine.projects, runtime, () => normalizeWrenyardServiceConfig({}, { configDir: root }))
    const { key } = await create(undefined, false)
    await expect(worker.start(key, { message: 'Inspect the chart', role: 'worker' })).rejects.toMatchObject({ code: 'ticket_not_started' })
    await call('ticket.transition', { key, to: 'in_progress' })
    await expect(worker.start(key, { message: 'Inspect the chart', role: 'worker' })).rejects.toMatchObject({ code: 'missing_worktree' })
    expect(await list(key)).toEqual([])
  })

  it.runIf(liveModels && liveModel)('delegates through the isolated ticket bot to a real Pi worker in the held worktree', async () => {
    registerProject()
    const agentDir = join(root, 'live-pi')
    await prepareLivePi(liveModels!, agentDir)
    const slot = { model: liveModel!, reasoningEffort: 'low' }
    const readConfig = () => normalizeWrenyardServiceConfig({ models: { bots: slot, worker: slot, default: slot } }, { configDir: root })
    await runtime.shutdown()
    runtime = new PiRuntimeService({ readConfig, env: { HOME: root, USERPROFILE: root, PATH: process.env.PATH,
      WRENYARD_STATE_HOME: join(root, 'state'), PI_CODING_AGENT_DIR: agentDir } })
    const launches = vi.spyOn(runtime, 'launch')
    rpc = new RpcRouter()
    registerTicketHandlers(rpc, tickets, runtime, readConfig)
    const { key } = await create('app', false)
    const tree = await tickets.engine.projects.createWorktree('app')
    await call('ticket.update', { key, worktree_id: tree.worktree_id })
    mkdirSync(join(workspace, 'docs'))
    writeFileSync(join(workspace, 'docs/paper.md'), `Reference ${tree.worktree_id}`)
    const early = call<TicketThreadMessage>('ticket.chat.send', { key, message: 'Read the listed spec with spec_read and tell me its reference. Also list the tools available to you.' })
    await expect(call('ticket.chat.send', { key, message: 'Overlap' })).rejects.toMatchObject({ data: { code: 'chat_busy' } })
    await expect.poll(() => launches.mock.calls.length).toBe(1)
    const [turn] = launches.mock.calls[0]
    expect(turn).toMatchObject({ role: 'bots', env: { WRENYARD_SCOPE: 'ticket', WRENYARD_TICKET_KEY: key },
      bot: { tools: ['ticket_inspect', 'spec_read', 'session', 'evidence_view', 'ticket_rework'] } })
    // Exercise the actual per-turn bridge while Pi reads the spec.
    const tool = (name: string, args: object) => fetch(turn.env!.WRENYARD_BOT_TOOL_URL, {
      method: 'POST', headers: { authorization: turn.env!.WRENYARD_BOT_TOOL_TOKEN },
      body: JSON.stringify({ name, arguments: JSON.stringify(args) }),
    })
    const inspect = await tool('ticket_inspect', {})
    expect(await inspect.json()).toMatchObject({ key, status: 'todo', evidence: [], sessions: [] })
    expect((await tool('spec_read', { path: '../other.md' })).status).toBe(400)
    expect((await tool('session', { text: 'Inspect another ticket', key: 'TKT-2' })).status).toBe(400)
    const denied = await tool('session', { text: 'Inspect now' })
    expect(denied.status).toBe(400)
    expect(await denied.text()).toContain('in_progress')
    expect((await early).text).toContain(tree.worktree_id)
    expect(await list(key)).toEqual([])
    await call('ticket.transition', { key, to: 'in_progress' })
    const reply = await call<TicketThreadMessage>('ticket.chat.send', { key, message: 'Use the session tool to start one worker. Ask it to write the values of WRENYARD_SCOPE and WRENYARD_TICKET_KEY separated by a space to scope.txt in its current directory.' })
    expect(reply).toMatchObject({ authorKind: 'bot', authorId: 'ticket-bot' })
    expect(launches.mock.calls.map(([spec]) => spec.role)).toEqual(['bots', 'bots', 'worker'])
    await expect.poll(() => list(key), { timeout: 150_000, interval: 500 }).toMatchObject([{ kind: 'worker', model: liveModel, status: 'completed' }])
    expect(readFileSync(join(tree.path, 'scope.txt'), 'utf8').trim()).toBe(`ticket ${key}`)
    rpc = new RpcRouter()
    registerTicketHandlers(rpc, tickets, runtime, readConfig)
    const { messages } = await call<TicketChatListResult>('ticket.chat.list', { key })
    const dir = join(root, 'state', 'ticket-chats', workspaceHash(workspace))
    // Every journal record reaches the thread once, in order, as the speech it holds.
    const records = readFileSync(join(dir, `${key}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line) as TicketChatMessage)
    expect(messages.filter(message => !message.event && !message.cards).map(message => [message.id, message.authorKind]))
      .toEqual(records.map(record => [record.id, record.role === 'user' ? 'user' : 'bot']))
    expect(messages.map(m => m.authorKind)).toEqual(['user', 'bot', 'user', 'bot'])
    const extension = readFileSync(join(dir, key, messages[0].id, 'tools.mjs'), 'utf8')
    expect(extension).toContain('"name":"session"')
    expect(extension).not.toMatch(/channel_|"name":"bash"/)
  }, 300_000)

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
  /** A message as pi stores it in a session file. */
  const stored = (message: Record<string, unknown>) => ({ type: 'message', id: randomUUID(), parentId: null, timestamp: new Date(Number(message.timestamp)).toISOString(), message })
  const at = (second: number) => Date.parse(`2026-12-10T01:00:${String(second).padStart(2, '0')}.000Z`)
  const header = (id: string) => ({ type: 'session', version: 3, id, timestamp: '2026-12-10T01:00:00.000Z', cwd: root })
  /** Write the result of a run of the session, naming the session file pi wrote for it. */
  const recorded = (key: string, sessionId: string, resume: number, piSessionId: string, file?: string) => {
    const files = workerFiles(key, '0123abcd', 1, resume)
    mkdirSync(dirname(files.result_file), { recursive: true })
    writeFileSync(files.result_file, JSON.stringify({ run_id: resume ? `${sessionId}-r${resume}` : sessionId, pi_session_id: piSessionId,
      started_at: new Date(at(resume)).toISOString(), ...(file && { attempts: [{ pi_session_file: file }] }) }))
  }

  // Source: pi native session transcript spec, section 10 case 1 (native transcript).
  it('reads a coding session from the session files pi wrote, across resumes and a degraded resume (native transcript)', async () => {
    const { key, sessionId, read } = await workerLog()
    const dir = join(root, 'sessions')
    mkdirSync(dir)
    const user = (text: string, second: number) => stored({ role: 'user', content: [{ type: 'text', text }], timestamp: at(second) })
    const reply = (text: string, second: number) => stored({ role: 'assistant', stopReason: 'stop', timestamp: at(second), usage: { input: 12, output: 3 },
      content: [{ type: 'thinking', thinking: `Why ${text}`, thinkingSignature: 'signature' }, { type: 'text', text }] })
    const call = stored({ role: 'assistant', stopReason: 'toolUse', timestamp: at(1), content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'guide.md' } }] })
    const result = stored({ role: 'toolResult', toolCallId: 'call-1', toolName: 'read', isError: false, timestamp: at(2), content: [{ type: 'text', text: 'the guide' }] })
    // The first run and two resumed runs share one file: pi appends to the session it resumes.
    const shared = join(dir, '2026-12-10T01-00-00-000Z_pi-1.jsonl')
    const firstRun = [header('pi-1'),
      { type: 'model_change', id: 'change', parentId: null, timestamp: '2026-12-10T01:00:00.000Z', provider: 'magpie', modelId: 'group/worker' },
      stored({ role: 'system', content: '', sections: { preamble: 'You are a coding assistant' }, timestamp: at(0) }),
      user('Read the guide', 0), call, result, reply('first run', 3),
      { type: 'compaction', id: 'compaction', parentId: null, timestamp: '2026-12-10T01:04:00.000Z', summary: 'The guide was read' },
      { type: 'custom_message', id: 'custom', parentId: null, timestamp: '2026-12-10T01:04:00.000Z', customType: 'memory', content: 'A memory page', display: true },
      user('Continue', 4), reply('resumed run', 5), user('Continue once more', 6), reply('second resumed run', 7)]
    // A resume that could not open the session started a fresh one.
    const fresh = join(dir, '2026-12-10T01-08-00-000Z_pi-2.jsonl')
    const degradedRun = [header('pi-2'), user('Continue in a new session', 8), reply('degraded resume answer', 9)]
    writeFileSync(shared, jsonl(firstRun))
    writeFileSync(fresh, jsonl(degradedRun))
    for (const resume of [0, 1, 2]) recorded(key, sessionId, resume, 'pi-1', shared)
    recorded(key, sessionId, 3, 'pi-2', fresh)
    // The system prompt, the bookkeeping entries and what a message carries for its provider stay out of the transcript.
    const said = (text: string, second: number) => ({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', timestamp: at(second),
      content: [{ type: 'thinking', thinking: `Why ${text}` }, { type: 'text', text }] } })
    const expected = [{ type: 'message_end', message: user('Read the guide', 0).message }, { type: 'message_end', message: call.message },
      { type: 'message_end', message: result.message }, said('first run', 3), { type: 'message_end', message: user('Continue', 4).message }, said('resumed run', 5),
      { type: 'message_end', message: user('Continue once more', 6).message }, said('second resumed run', 7),
      { type: 'message_end', message: user('Continue in a new session', 8).message }, said('degraded resume answer', 9)]
    const tail = await read({ direction: 'backward', view: 'transcript' })
    expect(tail.events).toEqual(expected)
    expect(tail.events.at(-1)).toEqual(said('degraded resume answer', 9))
    expect(tail.offsets.every((offset, index) => index === 0 || offset > tail.offsets[index - 1])).toBe(true)
    expect(tail).toMatchObject({ nextCursor: statSync(shared).size + statSync(fresh).size, atStart: true })
    // Scrolling up pages the same stream, and the raw view returns every stored entry as it is.
    const forward = await read({ view: 'transcript' })
    expect(forward.events).toEqual(expected)
    expect(forward.offsets).toEqual(tail.offsets)
    const pages = []
    let cursor: number | undefined
    for (;;) {
      const page = await read({ direction: 'backward', view: 'transcript', cursor, limit: 3 })
      pages.unshift(page)
      cursor = page.startCursor
      if (page.atStart) break
    }
    expect(pages.flatMap(page => page.events)).toEqual(expected)
    expect(pages.flatMap(page => page.offsets)).toEqual(tail.offsets)
    expect((await read()).events).toEqual([...firstRun, ...degradedRun])
  })

  // Source: pi native session transcript spec, section 10 case 2 (native transcript).
  it('keeps reading the event copies of a coding session that has no stored pi session (native transcript)', async () => {
    const { path, read, key, sessionId } = await workerLog()
    const primary = [{ type: 'session', id: 'pi-old' }, { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'upstream 503' } }]
    const first = [{ type: 'session', id: 'pi-old' }, { type: 'message_start', message: { role: 'assistant', content: [] } },
      { type: 'message_update', message: { role: 'assistant', content: 'working' } }, { type: 'message_end', message: { role: 'assistant', content: 'first run' } }]
    const resumed = [{ type: 'session', id: 'pi-old' }, { type: 'message_end', message: { role: 'assistant', content: 'resumed run' } }]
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
    // A stored session of one run never mixes with the copies of another: the whole session keeps its address space.
    const dir = join(root, 'sessions')
    mkdirSync(dir)
    const native = join(dir, '2026-12-10T01-00-00-000Z_pi-new.jsonl')
    writeFileSync(native, jsonl([header('pi-new'), stored({ role: 'user', content: [{ type: 'text', text: 'From a stored run' }], timestamp: at(1) })]))
    writeFileSync(continued.result_file, JSON.stringify({ run_id: `${sessionId}-r1`, attempts: [{ pi_session_file: native }] }))
    expect(await read()).toEqual(forward)
  })

  // Source: pi native session transcript spec, section 6.1 (native transcript). The copies of a session stay whole behind its worker logs.
  it('reads the follow-ups a person sent to a coding session from its own event copy behind the worker copies (native transcript)', async () => {
    const { path, read, key, sessionId } = await workerLog()
    const worker = [{ type: 'session', id: 'pi-old' }, { type: 'message_end', message: { role: 'assistant', content: 'first run' } }]
    const followUps = [{ type: 'session', id: 'pi-old' }, { type: 'message_end', message: { role: 'user', content: 'Continue the work' } },
      { type: 'message_end', message: { role: 'assistant', content: 'resumed from the workbench' } }]
    writeFileSync(path, jsonl(worker))
    // The workbench writes each follow-up it sends to the session into the session's own directory.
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

  it('reads the last event of a 5,000-record log from the tail on the first request', async () => {
    const { path, read } = await workerLog()
    const events = Array.from({ length: 5000 }, (_, index) => ({ type: 'record', index, text: '状态 🟢' }))
    writeFileSync(path, jsonl(events))
    const tail = await read({ direction: 'backward' })
    expect(tail.events).toEqual(events.slice(-100))
    expect(tail.startCursor).toBe(Buffer.byteLength(jsonl(events.slice(0, -100))))
    expect(tail.nextCursor).toBe(Buffer.byteLength(jsonl(events)))
    expect(tail.atStart).toBe(false)
    expect(tail.offsets.every((offset, i) => i === 0 || offset > tail.offsets[i - 1])).toBe(true)
  })

  it('chains backward pages across worker log segments with the same events and offsets as forward reads', async () => {
    const { path, read } = await workerLog()
    const events = Array.from({ length: 19 }, (_, index) => ({ index, text: '状态 🟢' }))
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
    const first = [{ type: 'session', id: 'pi-1' }, { type: 'message_end', message: { role: 'assistant', content: 'first run' } }]
    const second = [{ type: 'session', id: 'pi-1' }, { type: 'message_end', message: { role: 'assistant', content: 'resumed run' } }]
    const third = [{ type: 'session', id: 'pi-2' }, { type: 'message_end', message: { role: 'assistant', content: 'fresh session run' } }]
    // A run that left no stored pi session reads from its event copies.
    const recorded = (resume: number, piSessionId: string) => JSON.stringify({ run_id: resume ? `${sessionId}-r${resume}` : sessionId, pi_session_id: piSessionId,
      started_at: `2026-12-10T01:0${resume}:00.000Z` })
    writeFileSync(path, jsonl(first))
    writeFileSync(workerFiles(key, todoId, 1).result_file, recorded(0, 'pi-1'))
    // The records the Router wrote before one attempt kept one session, one per run.
    TicketBoard.run(workspace, false, board => {
      board.updateSession(key, { sessionId, status: 'interrupted', piSessionId: 'pi-1' }, 'router')
      board.addSession(key, { sessionId: `${sessionId}-r1`, kind: 'router-worker', model: 'fake/worker', status: 'interrupted' }, 'router')
    })
    const resumed = workerFiles(key, todoId, 1, 1)
    writeFileSync(workerEventsCopy(key, todoId, 1, 1), jsonl(second))
    expect(await list(key)).toMatchObject([{ sessionId, status: 'interrupted' }])
    // A continuation joins the chain once its run is on record, not while only its log exists.
    expect((await read()).events).toEqual(first)
    writeFileSync(resumed.result_file, recorded(1, 'pi-1'))
    expect((await read()).events).toEqual([...first, ...second])
    // The newest continuation joins the session as soon as its run is on record, and the session takes that record's state.
    TicketBoard.run(workspace, false, board => board.addSession(key, { sessionId: `${sessionId}-r2`, kind: 'router-worker', model: 'fake/fallback' }, 'router'))
    const degraded = workerFiles(key, todoId, 1, 2)
    writeFileSync(workerEventsCopy(key, todoId, 1, 2), jsonl(third))
    writeFileSync(degraded.result_file, recorded(2, 'pi-2'))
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

  // Source: pi native session transcript spec, section 6.3 (live tail). The turn of a Bot is no transcript to follow.
  it('keeps a live turn for Workers and the sessions of a ticket only, never for a Bot turn (live tail)', () => {
    const live = new LiveTurns()
    for (const kind of ['worker', 'session', 'reviewer', 'ticket-bot', 'bot-wake', 'bot-turn'] as const) {
      live.observe({ type: 'attempt.started', runId: kind, attempt: 0, model: 'fixture/model', reasoningEffort: 'low', pid: 1, owner: { kind, ref: kind } })
      live.observe({ type: 'record', runId: kind, attempt: 0, record: { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'thinking' } } })
    }
    for (const kind of ['ticket-bot', 'bot-wake', 'bot-turn'] as const) expect(live.tail(kind), kind).toEqual([])
    for (const kind of ['worker', 'session', 'reviewer'] as const) expect(live.tail(kind), kind).toMatchObject([{ type: 'message_update', provisional: true }])
  })

  // Regression: the full call can first appear in the end delta after a text block.
  it('retains streamed tool identities and start arguments until the next turn', () => {
    const live = new LiveTurns()
    const run = { runId: 'worker', attempt: 0 }
    live.observe({ ...run, type: 'attempt.started', model: 'fixture/model', reasoningEffort: 'low', pid: 1, owner: { kind: 'worker', ref: 'worker' } })
    const push = (record: Record<string, unknown>) => live.observe({ ...run, type: 'record', record })
    const toolCall = { type: 'toolCall', id: 'a', name: 'read', arguments: { path: 'guide.md' } }
    push({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: 'Check' } })
    push({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 1, toolCall } })
    expect(live.tail(run.runId)).toMatchObject([{ message: { content: [{ text: 'Check' }, toolCall] } }])
    push({ type: 'message_end', message: { role: 'assistant', content: [toolCall] } })
    push({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'read', args: toolCall.arguments })
    push({ type: 'tool_execution_update', toolCallId: 'a', partialResult: { content: 'some' } })
    expect(live.tail(run.runId).at(-1)).toMatchObject({ type: 'tool_execution_update', toolName: 'read', args: toolCall.arguments })
    push({ type: 'turn_start' })
    expect(live.tail(run.runId).map(event => event.type)).toEqual(['message_end'])
  })

  it('leaves a partial live line behind the forward and backward cursors until its newline arrives', async () => {
    const { path, read } = await workerLog()
    const first = { type: 'first', text: '状态' }
    const last = { type: 'last' }
    const complete = jsonl([first])
    writeFileSync(path, complete + JSON.stringify(last))
    const tail = await read({ direction: 'backward' })
    expect(tail).toEqual({ events: [first], offsets: [0], startCursor: 0, atStart: true, nextCursor: Buffer.byteLength(complete) })
    expect((await read({ cursor: tail.nextCursor })).events).toEqual([])
    appendFileSync(path, '\n')
    expect((await read({ cursor: tail.nextCursor })).events).toEqual([last])
  })

  it('assembles a multibyte line spanning several blocks during backward reads', async () => {
    const { path, read } = await workerLog()
    const events = [{ type: 'before' }, { text: '🧰 状态'.repeat(60_000) }, { type: 'after' }]
    writeFileSync(path, jsonl(events))
    expect((await read({ direction: 'backward' })).events).toEqual(events)
  })

  it('compacts transcript snapshots, repeated envelopes, pictures and long UTF-8 fields', async () => {
    const { path, read } = await workerLog()
    const long = '🟢状态'.repeat(18_000)
    const image = { type: 'image', data: 'encoded-image', mimeType: 'image/png' }
    const message = { role: 'assistant', content: [{ type: 'text', text: long }, image] }
    const start = { type: 'tool_execution_start', toolCallId: 'check', args: { command: long } }
    const end = { type: 'tool_execution_end', toolCallId: 'check', result: { content: [image, { type: 'text', text: long }] } }
    const update = (text: string) => ({ type: 'message_update', message: { role: 'assistant', content: text } })
    const previous = [{ type: 'message_start', message }, update('finished delta'), { type: 'text_delta', delta: 'obsolete' },
      { type: 'message_end', message }, start, { type: 'tool_execution_update', toolCallId: 'check' }, end,
      { type: 'turn_end', message, toolResults: [end] }, { type: 'agent_end', messages: [message, long.repeat(40)], aborted: false }]
    const latest = update('latest snapshot')
    writeFileSync(path, jsonl([...previous, update('old snapshot'), latest]))
    const tail = await read({ direction: 'backward', view: 'transcript' })
    expect(tail.events.map(event => event.type)).toEqual(['message_end', 'tool_execution_start', 'tool_execution_end', 'turn_end', 'agent_end', 'message_update'])
    expect(tail.events[0]).toMatchObject({ message: { content: [{ text: expect.stringContaining('已截断') }, { type: 'image' }] } })
    expect(tail.events[1]).toMatchObject({ args: { command: expect.stringContaining('已截断') } })
    expect(tail.events[2]).toMatchObject({ result: { content: [{ type: 'image' }, { text: expect.stringContaining('已截断') }] } })
    expect(tail.events.slice(3)).toEqual([{ type: 'turn_end' }, { type: 'agent_end', aborted: false }, { ...latest, provisional: true }])
    expect(JSON.stringify(tail)).not.toMatch(/encoded-image|mimeType|�/)
    expect(Buffer.byteLength(JSON.stringify(tail))).toBeLessThan(2 * 1024 * 1024)
  })

  it('replays from the first provisional transcript offset until the message and tool settle', async () => {
    const { path, read } = await workerLog()
    const update = (content: string) => ({ type: 'message_update', message: { role: 'assistant', content } })
    const stable = [{ type: 'turn_start' }, { type: 'tool_execution_start', toolCallId: 'check' }]
    const toolUpdate = { type: 'tool_execution_update', toolCallId: 'check', partialResult: { content: 'checking' } }
    const prefix = jsonl(stable)
    writeFileSync(path, prefix + jsonl([toolUpdate, update('first'), update('latest')]))
    const live = await read({ view: 'transcript' })
    expect(live.events).toEqual([...stable, { ...toolUpdate, provisional: true }, { ...update('latest'), provisional: true }])
    expect(live.nextCursor).toBe(Buffer.byteLength(prefix))
    const finals = [{ type: 'tool_execution_end', toolCallId: 'check' }, { ...update('done'), type: 'message_end' }]
    appendFileSync(path, jsonl(finals))
    const settled = await read({ view: 'transcript', cursor: live.nextCursor })
    expect(settled.events).toEqual(finals)
    expect(settled.nextCursor).toBeGreaterThan(live.offsets.at(-1)!)
  })

  it('drops updates on either side of a tool result and resumes at the next stored byte', async () => {
    const { path, read } = await workerLog()
    const call = { type: 'tool_execution_start', toolCallId: 'a', toolName: 'bash', args: { command: 'ls' } }
    const update = { type: 'tool_execution_update', toolCallId: 'a' }
    const result = { type: 'message_end', message: { role: 'toolResult', toolCallId: 'a', content: 'files' } }
    const stream = jsonl([call, update, result, update])
    writeFileSync(path, stream)
    for (const direction of ['backward', 'forward'] as const) {
      const page = await read({ direction, view: 'transcript' })
      expect(page.events).toEqual([call, result])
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
    // A corrupt or missing record loses all three statistics without changing the other rows.
    const refs = (await call<TicketView>('ticket.get', { key })).sessions!
    await writeFile(firstFile, jsonl([header('pi-1')]) + 'broken\n')
    await rm(reworkFile)
    expect(await list(key)).toStrictEqual([refs[0], refs[1], listed[2]])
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
})
