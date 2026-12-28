// L3 half of ticket-session-service.spec.ts: these tests start real child processes (git, sh, ps). The in-process cases stay in
// ticket-session-service.spec.ts. docs/development.md describes the test tiers.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { workerEventsCopy, workerFiles } from '../lib/core/router/state-store.mts'
import type { TicketSessionRef, TicketView } from '../lib/core/ticket/types.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { processIdentity, RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { workspaceHash } from '@wrenyard/paths'
import type { TicketSessionSummary } from '@wrenyard/protocol/workspace'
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
  const page = (key: string, sessionId: string, cursor = 0, limit = 100) => call<TicketSessionEventPage>('ticket.session.events', { key, sessionId, cursor, limit })
  const create = async (project?: string, started = true) => {
    const ticket = await call<TicketView>('ticket.create', { title: 'Research', description: 'Review the paper', project,
      spec_paths: ['docs/paper.md'], spec_tests: [{ feature: 'writing', rule: 'proofread', example: 'all pages', kind: 'example', status: 'pending', command: 'check-spelling' }] })
    if (started) return call<TicketView>('ticket.transition', { key: ticket.key, to: 'in_progress' })
    return ticket
  }
  const argv = (): string[][] => readFileSync(join(root, 'argv.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const settled = async (key: string, count = 1) => {
    await expect.poll(async () => (await list(key)).map(ref => ref.status), { timeout: 10_000 }).toEqual(Array(count).fill('completed'))
    return list(key)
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

  it('starts a project-less session in the workspace with the description and document paths', async () => {
    const { key } = await create()
    const ref = await start(key, 'Discuss the paper')
    await settled(key)
    const events = (await page(key, ref.sessionId)).events
    expect(events[0]).toMatchObject({ type: 'run.started', driver: 'pi' })
    expect(events.at(-1)).toMatchObject({ type: 'run.ended', sessionHandle: (await list(key))[0].piSessionId, status: 'completed' })
    const [args] = argv()
    const system = args[args.indexOf('--append-system-prompt') + 1]
    expect(system).toContain('Review the paper')
    expect(system).toContain(join(workspace, 'docs/paper.md'))
    expect(system).not.toContain('check-spelling')
    expect(system).not.toContain('Project path')
    expect(args).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp']))
    expect(args.at(-1)).toBe('Discuss the paper')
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

  it('confines ticket chat RPCs to existing tickets and persists a submitted message when Pi cannot start', async () => {
    const { key } = await create(undefined, false)
    const other = await create(undefined, false)
    const isolated = new AgentExecutor({ readConfig, env: { PATH: join(root, 'missing') } })
    registerTicketHandlers(rpc, tickets, isolated, readConfig)
    await expect(call('ticket.chat.send', { key, message: '  ' })).rejects.toThrow()
    await expect(call('ticket.chat.send', { key: '../other', message: 'hello' })).rejects.toThrow()
    await expect(call('ticket.chat.list', { key, workspace: root })).rejects.toThrow()
    await expect(call('ticket.chat.send', { key, message: 'Review the paper' })).rejects.toThrow('pi_binary_missing')
    expect(await call('ticket.chat.list', { key })).toMatchObject({
      messages: [{ authorKind: 'user', text: 'Review the paper' }],
      activeRuns: [expect.objectContaining({ botId: 'ticket-bot', status: 'failed', error: expect.stringContaining('pi_binary_missing') })],
    })
    expect(await call('ticket.chat.list', { key: other.key })).toMatchObject({ messages: [], activeRuns: [] })
    expect(await list(key)).toEqual([])
    await isolated.shutdown()
  })

  it('reserves the worktree for the Router after a gate failure and during owner disposition', async () => {
    registerProject()
    const { key } = await create('app', false)
    const tree = await tickets.engine.projects.createWorktree('app')
    await TicketBoard.mutateAsync(workspace, board => board.claim(key, { todo_id: tree.worktree_id, worktree_id: tree.worktree_id, branch: tree.branch }))
    const { sessionId } = await call<TicketSessionRef>('ticket.session.start', { key, message: 'Inspect the chart', role: 'worker' })
    await settled(key)
    const resume = () => call('ticket.session.send', { key, sessionId, message: 'Continue' })
    await TicketBoard.mutateAsync(workspace, board => board.recordGateFailure(key, { code: 'failed_spec_tests', detail: 'One or more spec tests failed.' }))
    await expect(resume()).rejects.toMatchObject({ data: { code: 'router_managed' } })
    await TicketBoard.mutateAsync(workspace, board => board.escalate(key, { reason: 'scope', summary: 'The owner must clarify scope.' }))
    await expect(resume()).rejects.toMatchObject({ data: { code: 'router_managed' } })
    await call('ticket.transition', { key, to: 'in_progress' })
    await resume()
    await settled(key)
    expect(argv()).toHaveLength(2)
  })

  it('launches project sessions in the held worktree with the project path and spec tests', async () => {
    const checkout = registerProject()
    const { key } = await create('app')
    await expect(start(key, 'Work here')).rejects.toMatchObject({ data: { code: 'missing_worktree' } })
    const tree = await tickets.engine.projects.createWorktree('app')
    await call('ticket.update', { key, worktree_id: tree.worktree_id })
    // One writer per worktree: a second working session waits until the first one has finished.
    const first = await start(key, 'First')
    model = 'hang/research'
    await expect.poll(async () => (await list(key)).some(ref => ref.status === 'running'), { timeout: 10_000 }).toBe(true)
    await expect(start(key, 'Second')).rejects.toMatchObject({ data: { code: 'session_running' } })
    model = 'ok/research'
    await settled(key)
    const second = await start(key, 'Second')
    const refs = [first, second]
    await settled(key, 2)
    for (const ref of refs) {
      const events = (await page(key, ref.sessionId)).events
      expect(events[0]).toMatchObject({ type: 'run.started', driver: 'pi' })
      expect(events.some(event => event.type === 'run.ended' && event.status === 'completed')).toBe(true)
    }
    for (const args of argv()) {
      const system = args[args.indexOf('--append-system-prompt') + 1]
      for (const value of ['Review the paper', 'docs/paper.md', 'check-spelling', checkout]) expect(system).toContain(value)
    }
  })

  it('allows a binding change during checkout resolution and refuses to launch in the old worktree', async () => {
    registerProject()
    const { key } = await create('app')
    const projects = tickets.engine.projects
    const tree = await projects.createWorktree('app')
    await call('ticket.update', { key, worktree_id: tree.worktree_id })
    const resolveWorktreePath = projects.resolveWorktreePath.bind(projects)
    let entered!: () => void
    let release!: () => void
    const resolving = new Promise<void>(done => { entered = done })
    const paused = new Promise<void>(done => { release = done })
    const lookup = vi.spyOn(projects, 'resolveWorktreePath').mockImplementationOnce(async (...args) => {
      const path = await resolveWorktreePath(...args)
      entered()
      await paused
      return path
    })
    const starting = start(key, 'Work here')
    try {
      await Promise.race([resolving, starting])
      await expect(call('ticket.update', { key, worktree_id: null })).resolves.toMatchObject({ meta: { worktree_id: null } })
    } finally {
      release()
      await starting.catch(() => {})
      lookup.mockRestore()
    }
    await expect(starting).rejects.toMatchObject({ data: { code: 'worktree_mismatch' } })
    expect(await list(key)).toEqual([])
    expect(existsSync(join(root, 'argv.jsonl'))).toBe(false)
  })

  it('paginates a resumed conversation while preserving the sibling conversation and its cursor', async () => {
    const { key } = await create()
    // One writer per worktree: the sibling conversation opens after the first session has finished.
    await start(key, 'First')
    await settled(key)
    await start(key, 'Second')
    const [a, b] = await settled(key, 2)
    expect(a.piSessionId).toBeTruthy()
    expect(a.piSessionId).not.toBe(b.piSessionId)
    const first = await page(key, a.sessionId, 0, 1)
    const rest = await page(key, a.sessionId, first.nextCursor)
    expect(first.events).toMatchObject([{ type: 'run.started', driver: 'pi' }])
    expect(rest.events.at(-1)).toMatchObject({ type: 'run.ended', sessionHandle: a.piSessionId, status: 'completed' })
    const sibling = await page(key, b.sessionId)
    expect(sibling.events.at(-1)).toMatchObject({ type: 'run.ended', sessionHandle: b.piSessionId, status: 'completed' })
    expect(await call('ticket.session.send', { key, sessionId: a.sessionId, message: 'Follow up' })).toMatchObject({ sessionId: a.sessionId, status: 'running' })
    await settled(key, 2)
    expect(argv().at(-1)?.slice(-4)).toEqual(['--session', a.piSessionId, '-p', 'Follow up'])
    const resumed = await page(key, a.sessionId, rest.nextCursor)
    expect(resumed.events[0]).toMatchObject({ type: 'run.started', sessionHandle: a.piSessionId })
    expect(resumed.events[1]).toMatchObject({ type: 'turn.started', prompt: 'Follow up' })
    expect(resumed.events.at(-1)).toMatchObject({ type: 'run.ended', sessionHandle: a.piSessionId, finalText: 'hello from ok/research' })
    expect((await page(key, a.sessionId)).events).toEqual([...first.events, ...rest.events, ...resumed.events])
    expect(await page(key, b.sessionId)).toEqual(sibling)
    expect(await page(key, a.sessionId, resumed.nextCursor)).toMatchObject({ events: [], nextCursor: resumed.nextCursor })
    // The board stores only the original session fields.
    expect((await call<TicketView>('ticket.get', { key })).sessions).toEqual((await list(key)).map(({ round, toolCalls, elapsedMs, ...ref }) => ref))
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
  const line = (entry: unknown) => Buffer.byteLength(`${JSON.stringify(entry)}\n`)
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

  // Each manual, coding and reviewer session persists canonical events.jsonl alongside its result.
  it('persists canonical events.jsonl alongside result files for manual, coding and reviewer sessions', async () => {
    registerProject()
    runtime = new AgentExecutor({ readConfig, budget: await fixedBudget(), resolveExecutable: async () => join(root, 'pi'),
      env: { ...process.env, FAKE_PI_ARGV_LOG: join(root, 'argv.jsonl'), FAKE_PI_SESSIONS: '1' } })
    rpc = new RpcRouter()
    registerTicketHandlers(rpc, tickets, runtime, readConfig)
    const { key } = await create('app')
    const tree = await tickets.engine.projects.createWorktree('app')
    await call('ticket.update', { key, worktree_id: tree.worktree_id })
    const launches = vi.spyOn(runtime, 'run')
    const manual = await start(key, 'Look around')
    await settled(key, 1)
    const coding = await call<TicketSessionRef>('ticket.session.start', { key, message: 'Add the chart', role: 'worker' })
    await settled(key, 2)
    const reviewer = await call<TicketSessionRef>('ticket.session.start', { key, message: 'Review the change', role: 'reviewer', focus: 'code' })
    await settled(key, 3)
    const inbox = join(root, 'state', 'evidence', key, 'current')
    expect(launches.mock.calls.slice(0, 3).map(([spec]) => spec.env?.WRENYARD_EVIDENCE_DIR)).toEqual([inbox, inbox, undefined])
    const sessions = join(root, 'state', 'ticket-sessions', workspaceHash(workspace))
    const directory = (ref: TicketSessionRef) => {
      const dir = join(sessions, key, createHash('sha256').update(JSON.stringify([sessions, key, ref.sessionId])).digest('hex'))
      const result = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) as { pi_session_file: string; events_log: string; attempts: { pi_session_file: string; events_log: string }[] }
      return { files: readdirSync(dir).sort(), result }
    }
    for (const [ref, files] of [[manual, ['events.jsonl', 'pi', 'result.json']], [coding, ['events.jsonl', 'pi', 'result.json']],
      [reviewer, ['channel.json', 'events.jsonl', 'pi', 'report.json', 'result.json']]] as const) {
      const { files: stored, result } = directory(ref)
      expect(stored.filter(name => name !== 'delivered.json'), ref.kind).toEqual(files)
      expect(result.events_log.endsWith('events.jsonl'), ref.kind).toBe(true)
      expect(existsSync(result.events_log), ref.kind).toBe(true)
      expect(result.attempts, ref.kind).toMatchObject([{ events_log: result.events_log }])
    }
  })

  // A resumed run joins its session by its result or its run record, never by an unrecorded log file alone.
  it('chains a resumed run by its result or its run record, never by an event copy alone, keeping the session one', async () => {
    const { key, sessionId, read } = await workerLog()
    const todoId = '0123abcd'
    const dir = join(root, 'sessions')
    mkdirSync(dir)
    const said = (role: string, text: string, second: number) => stored({ role, content: [{ type: 'text', text }], timestamp: at(second) })
    const first = join(dir, '2026-12-10T01-00-00-000Z_pi-1.jsonl')
    const fresh = join(dir, '2026-12-10T01-08-00-000Z_pi-2.jsonl')
    writeFileSync(first, jsonl([header('pi-1'), said('user', 'Start', 0), said('assistant', 'first run', 1)]))
    writeFileSync(fresh, jsonl([header('pi-2'), said('user', 'Continue in a new session', 8), said('assistant', 'fresh session run', 9)]))
    writeFileSync(workerFiles(key, todoId, 1).result_file, JSON.stringify({ run_id: sessionId, attempts: [{ pi_session_file: first }] }))
    const continuation = `${sessionId}-r1`
    const resumed = workerFiles(key, todoId, 1, 1)
    writeFileSync(workerEventsCopy(key, todoId, 1, 1), jsonl([{ v: 1, type: 'text.delta', runId: continuation, attempt: 0, ts: at(8), delta: 'copied events' }]))
    const firstRun = (await read()).events
    expect(firstRun.map(event => event.type)).toEqual(['turn.started', 'text.delta', 'turn.finished'])
    // Once recorded in RunRegistry or result.json, the continuation's canonical log joins the chain.
    const registry = new RunRegistry()
    await registry.write(workspace, { run_id: continuation, owner: { kind: 'worker', ref: todoId }, daemon: await processIdentity(process.pid), cwd: root, pgid: null,
      session: { id: 'pi-2', dir }, started_at: new Date(at(8)).toISOString(), state: 'interrupted', result_file: resumed.result_file })
    const chained = await read()
    expect(chained.events).toMatchObject([{ type: 'text.delta', runId: continuation, delta: 'copied events' }])
    await registry.remove(workspace, continuation)
    expect((await read()).events).toEqual(firstRun)
    writeFileSync(resumed.result_file, JSON.stringify({ run_id: continuation, attempts: [{ pi_session_file: fresh }] }))
    expect((await read()).events).toEqual(chained.events)
    expect(await list(key)).toMatchObject([{ sessionId, kind: 'router-worker', status: expect.any(String) }])
  })

  // Source: unified durable session view spec, section 2.1.
  it('interrupts the continued run a Router Worker session runs under and settles the session it belongs to', async () => {
    const { path, key, sessionId } = await workerLog()
    writeFileSync(path, jsonl([{ type: 'session', id: 'pi-1' }]))
    model = 'hang/worker'
    const resumed = workerFiles(key, '0123abcd', 1, 1)
    await runtime.run({ modelChain: ['pi:hang/worker'], cwd: root, prompt: 'Continue the work', meta: { runId: `${sessionId}-r1`, workspace, resultFilePath: resumed.result_file } })
    // The run is on its way once pi told its session.
    await expect.poll(async () => (await runtime.runRecord(workspace, `${sessionId}-r1`))?.session.id, { timeout: 10_000 }).toBeTruthy()
    const interrupted = await call<TicketSessionRef>('ticket.session.interrupt', { key, sessionId })
    expect(interrupted).toMatchObject({ sessionId, kind: 'router-worker', status: 'interrupted' })
    expect(await list(key)).toMatchObject([interrupted])
  })

  // Source: execution-surface-unification ST-1 (live tail from canonical AgentEvent broadcast and events.jsonl).
  it('follows the turn a running session is in the middle of via canonical AgentEvent and events.jsonl (live tail)', async () => {
    const { key, sessionId, read, path: firstEventsPath } = await workerLog()
    const todoId = '0123abcd'
    const dir = join(root, 'sessions')
    mkdirSync(dir)
    const script = join(root, 'script.jsonl')
    const push = (record: unknown) => appendFileSync(script, `${JSON.stringify({ emit: record })}\n`)
    const soon = { timeout: 10_000 }
    writeFileSync(firstEventsPath, jsonl([
      { v: 1, type: 'run.started', runId: sessionId, attempt: 0, ts: at(0), driver: 'pi' },
      { v: 1, type: 'turn.started', runId: sessionId, attempt: 0, ts: at(0), prompt: 'Read the guide' },
      { v: 1, type: 'text.delta', runId: sessionId, attempt: 0, ts: at(1), delta: 'earlier answer' },
      { v: 1, type: 'turn.finished', runId: sessionId, attempt: 0, ts: at(1), finalText: 'earlier answer', stopReason: 'stop' },
      { v: 1, type: 'run.ended', runId: sessionId, attempt: 0, ts: at(1), status: 'completed', finalText: 'earlier answer' },
    ]))
    recorded(key, sessionId, 0, 'pi-1')
    recorded(key, sessionId, 1, 'pi-1')
    const resumed = workerFiles(key, todoId, 1, 1)
    const resumedEvents = workerEventsCopy(key, todoId, 1, 1)
    const handle = await runtime.run({ modelChain: ['pi:scripted/worker'], cwd: root,
      prompt: 'Continue the work', sessionHandle: 'pi-1', session: { handle: 'pi-1', storageDir: dir, storageMode: 'direct' },
      env: { FAKE_PI_SCRIPT: script },
      meta: { runId: `${sessionId}-r1`, workspace, owner: { kind: 'worker', ref: todoId }, eventsLog: resumedEvents, resultFilePath: resumed.result_file } })
    try {
      await expect.poll(() => existsSync(join(root, 'argv.jsonl')) && argv().at(-1)?.at(-1), soon).toBe('Continue the work')
      push({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: at(30) } })
      for (const delta of ['a', 'b', 'c']) push({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta } })
      await expect.poll(async () => {
        const tail = await read({ direction: 'backward', view: 'transcript' })
        return tail.events.at(-1)
      }, soon).toMatchObject({ type: 'message_update', provisional: true, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'abc' }] } })

      push({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', timestamp: at(30), content: [{ type: 'thinking', thinking: 'abc' }, { type: 'text', text: 'done' }] } })
      push({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash', args: { command: 'ls' }, timestamp: at(31) })
      push({ type: 'tool_execution_update', toolCallId: 'call-1', toolName: 'bash', args: { command: 'ls' }, partialResult: { content: [{ type: 'text', text: 'listing' }] }, timestamp: at(32) })
      await expect.poll(async () => {
        const tail = await read({ direction: 'backward', view: 'transcript' })
        return tail.events.find(event => event.type === 'tool_execution_update')
      }, soon).toMatchObject({ type: 'tool_execution_update', toolCallId: 'call-1', provisional: true })

      push({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'bash', result: { content: [{ type: 'text', text: 'full output' }] }, isError: false, timestamp: at(33) })
      push({ type: 'turn_end', timestamp: at(34) })
      await expect.poll(async () => {
        const tail = await read({ direction: 'backward', view: 'transcript' })
        return tail.events.find(event => event.type === 'tool_execution_end')
      }, soon).toMatchObject({ type: 'tool_execution_end', toolCallId: 'call-1', isError: false })

      await handle.cancel('user')
      await handle.result
      const finalTail = await read({ direction: 'backward', view: 'transcript' })
      expect(finalTail.events.at(-1)).toMatchObject({ type: 'agent_end', aborted: true })
    } finally { await handle.cancel('user').catch(() => {}) }
  }, 30_000)

  it('keeps router worker events accessible across interruption, follow-up and redispatch', async () => {
    registerProject()
    const { key } = await create('app', false)
    const dispatch = () => call('router.tick', { model: 'hang/router' })
    expect(await dispatch()).toMatchObject({ picked_up: [key] })
    const [worker] = await list(key)
    expect(worker.kind).toBe('router-worker')
    const target = { key, sessionId: worker.sessionId }
    await expect.poll(async () => (await runtime.runRecord(workspace, worker.sessionId))?.session.id, { timeout: 10_000 }).toBeTruthy()
    await expect.poll(async () => (await page(key, worker.sessionId)).events.length).toBeGreaterThan(0)
    const interrupted = await call<TicketSessionRef>('ticket.session.interrupt', target)
    expect(interrupted.status).toBe('interrupted')
    const original = await page(key, worker.sessionId)
    model = 'hang/follow-up'
    await call('ticket.session.send', { ...target, message: 'Continue' })
    expect(await dispatch()).toMatchObject({ blocked: [] })
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'in_progress' })
    expect(await list(key)).toMatchObject([{ status: 'running' }])
    await expect.poll(async () => (await page(key, worker.sessionId, original.nextCursor)).events[0]).toMatchObject({ type: 'run.started', sessionHandle: interrupted.piSessionId })
    await call('ticket.session.interrupt', target)
    const history = await page(key, worker.sessionId)
    await TicketBoard.mutateAsync(workspace, board => board.escalate(key, { reason: 'interrupted', summary: 'Should the interrupted work be restarted?' }))
    await call('ticket.rework', { key, text: 'Restart interrupted work' })
    expect(await dispatch()).toMatchObject({ picked_up: [key] })
    const [, next] = await list(key)
    await expect.poll(async () => (await runtime.runRecord(workspace, next.sessionId))?.session.id, { timeout: 10_000 }).toBeTruthy()
    await expect.poll(async () => (await page(key, next.sessionId)).events.length).toBeGreaterThan(0)
    expect((await page(key, next.sessionId)).events[0].runId).not.toBe(worker.sessionId)
    expect(await page(key, worker.sessionId)).toEqual(history)
  })

  it('interrupts only the selected live run and rejects overlapping and cross-ticket operations', async () => {
    const { key } = await create()
    const other = await create()
    model = 'hang/research'
    const a = await start(key, 'Keep working')
    const b = await start(other.key, 'Continue separately')
    const sessions = join(root, 'state', 'ticket-sessions', workspaceHash(workspace))
    const runIdA = `ticket-${createHash('sha256').update(JSON.stringify([sessions, key, a.sessionId])).digest('hex')}`
    await expect.poll(async () => (await runtime.runRecord(workspace, runIdA))?.session.id, { timeout: 10_000 }).toBeTruthy()
    await expect.poll(async () => (await page(key, a.sessionId)).events.length).toBeGreaterThan(0)
    await expect(call('ticket.session.send', { key, sessionId: a.sessionId, message: 'Overlap' })).rejects.toMatchObject({ data: { code: 'session_running' } })
    for (const method of ['events', 'interrupt', 'send']) {
      const params = { key: other.key, sessionId: a.sessionId, ...(method === 'send' ? { message: 'Wrong ticket' } : {}) }
      await expect(call(`ticket.session.${method}`, params)).rejects.toMatchObject({ data: { code: 'session_not_found' } })
    }
    await expect(call('ticket.session.list', { key, workspace: root })).rejects.toMatchObject({ data: { code: 'workspace_mismatch' } })
    await expect(call('ticket.session.events', { key, sessionId: a.sessionId, limit: 0 })).rejects.toThrow()
    expect(await call('ticket.session.interrupt', { key, sessionId: a.sessionId })).toMatchObject({ status: 'interrupted', piSessionId: expect.any(String) })
    expect(await list(other.key)).toMatchObject([{ sessionId: b.sessionId, status: 'running' }])
    await expect(call('ticket.session.interrupt', { key, sessionId: a.sessionId })).rejects.toMatchObject({ data: { code: 'session_not_running' } })
  })
})
