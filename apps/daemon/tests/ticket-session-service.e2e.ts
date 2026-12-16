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
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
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

  it('starts a project-less session in the workspace with the description and document paths', async () => {
    const { key } = await create()
    const ref = await start(key, 'Discuss the paper')
    await settled(key)
    // The session opens on the session file pi wrote for the run, in the workspace.
    expect((await page(key, ref.sessionId)).events[0]).toMatchObject({ type: 'session', id: (await list(key))[0].piSessionId, cwd: workspace })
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
    const isolated = new PiRuntimeService({ readConfig, env: { PATH: join(root, 'missing') } })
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
    await call('ticket.reopen', { key, to: 'in_progress' })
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
    for (const ref of refs) expect((await page(key, ref.sessionId)).events[0]).toMatchObject({ cwd: tree.path })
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
    expect(first.events).toMatchObject([{ type: 'session', id: a.piSessionId }])
    const sibling = await page(key, b.sessionId)
    expect(sibling.events[0]).toMatchObject({ id: b.piSessionId })
    expect(await call('ticket.session.send', { key, sessionId: a.sessionId, message: 'Follow up' })).toMatchObject({ sessionId: a.sessionId, status: 'running' })
    await settled(key, 2)
    expect(argv().at(-1)?.slice(-4)).toEqual(['--session', a.piSessionId, '-p', 'Follow up'])
    const resumed = await page(key, a.sessionId, rest.nextCursor)
    // The resumed run continues the session pi stored: its prompt and reply follow the first run's in the same file.
    expect(resumed.events[0]).toMatchObject({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Follow up' }] } })
    expect(resumed.events[1]).toMatchObject({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'hello from ok/research' }] } })
    expect((await page(key, a.sessionId)).events.filter(event => event.type === 'session')).toEqual([expect.objectContaining({ id: a.piSessionId })])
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

  // Source: pi native session transcript spec, section 10 case 5 (Worker part). The directory of a session holds what pi stored and the result, which names it.
  it('keeps the directory of a manual, a coding and a reviewer session to the session pi stored and the result naming it (no event copy)', async () => {
    registerProject()
    // A reviewer leases a pool of the resource budget, so the sessions run on a runtime that has one.
    runtime = new PiRuntimeService({ readConfig, budget: await fixedBudget(), resolveExecutable: async () => join(root, 'pi'),
      env: { ...process.env, FAKE_PI_ARGV_LOG: join(root, 'argv.jsonl'), FAKE_PI_SESSIONS: '1' } })
    rpc = new RpcRouter()
    registerTicketHandlers(rpc, tickets, runtime, readConfig)
    const { key } = await create('app')
    const tree = await tickets.engine.projects.createWorktree('app')
    await call('ticket.update', { key, worktree_id: tree.worktree_id })
    const launches = vi.spyOn(runtime, 'launch')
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
      const result = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) as { pi_session_file: string; attempts: { pi_session_file: string }[] }
      return { files: readdirSync(dir).sort(), result }
    }
    // A coding session runs its shell through the managed bash gateway, which keeps its extension beside the result.
    // A reviewer run files its report and marks the channel its reports return to, and a Bot turn records the delivery
    // in its own time; no run keeps a copy of its events.
    for (const [ref, files] of [[manual, ['pi', 'result.json']], [coding, ['managed-bash.mjs', 'pi', 'result.json']],
      [reviewer, ['channel.json', 'pi', 'report.json', 'result.json']]] as const) {
      const { files: stored, result } = directory(ref)
      expect(stored.filter(name => name !== 'delivered.json'), ref.kind).toEqual(files)
      expect(result.pi_session_file.startsWith(join(sessions, key)), ref.kind).toBe(true)
      expect(existsSync(result.pi_session_file), ref.kind).toBe(true)
      expect(result.attempts, ref.kind).toMatchObject([{ pi_session_file: result.pi_session_file }])
    }
  })

  // Source: pi native session transcript spec, section 6.1 (native session). A resumed run joins its session by its result or its run record.
  it('chains a resumed run by its result or its run record, never by an event copy alone, keeping the session one (native session)', async () => {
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
    // The event copy an older daemon kept of the continuation is no record of the continuation.
    writeFileSync(workerEventsCopy(key, todoId, 1, 1), jsonl([{ type: 'session', id: 'pi-2' }, { type: 'message_end', message: { role: 'assistant', content: 'copied events' } }]))
    const firstRun = (await read()).events
    expect(firstRun.map(event => event.type)).toEqual(['session', 'message', 'message'])
    // A run on record, such as one a daemon stop interrupted, joins the session through the session pi stored for it.
    const registry = new RunRegistry()
    await registry.write(workspace, { run_id: continuation, owner: { kind: 'worker', ref: todoId }, daemon: await processIdentity(process.pid), cwd: root, pgid: null,
      session: { id: 'pi-2', dir }, started_at: new Date(at(8)).toISOString(), state: 'interrupted', result_file: resumed.result_file })
    const chained = await read()
    expect(chained.events.slice(0, firstRun.length)).toEqual(firstRun)
    expect(chained.events.slice(firstRun.length).map(event => event.type)).toEqual(['session', 'message', 'message'])
    await registry.remove(workspace, continuation)
    expect((await read()).events).toEqual(firstRun)
    // So does its result, once it left one; the session stays one session with continuations.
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
    await runtime.launch({ runId: `${sessionId}-r1`, workspace, role: 'worker', cwd: root, prompt: 'Continue the work', resultFilePath: resumed.result_file })
    // The run is on its way once pi told its session.
    await expect.poll(async () => (await runtime.runRecord(workspace, `${sessionId}-r1`))?.session.id, { timeout: 10_000 }).toBeTruthy()
    const interrupted = await call<TicketSessionRef>('ticket.session.interrupt', { key, sessionId })
    expect(interrupted).toMatchObject({ sessionId, kind: 'router-worker', status: 'interrupted' })
    expect(await list(key)).toEqual([interrupted])
  })

  // Source: pi native session transcript spec, section 10 case 3 (live tail).
  it('follows the turn a running session is in the middle of behind the messages pi stored (live tail)', async () => {
    const { key, sessionId, read } = await workerLog()
    const todoId = '0123abcd'
    const dir = join(root, 'sessions')
    mkdirSync(dir)
    const file = join(dir, '2026-12-10T01-00-00-000Z_pi-1.jsonl')
    const script = join(root, 'script.jsonl')
    // The scripted pi emits what the fixture appends to its script and stores nothing itself.
    const push = (record: unknown) => appendFileSync(script, `${JSON.stringify({ emit: record })}\n`)
    const soon = { timeout: 10_000 }
    const store = (message: Record<string, unknown>) => appendFileSync(file, `${JSON.stringify(stored(message))}\n`)
    const opening = header('pi-1')
    const question = stored({ role: 'user', content: [{ type: 'text', text: 'Read the guide' }], timestamp: at(0) })
    const earlier = stored({ role: 'assistant', stopReason: 'stop', timestamp: at(1), content: [{ type: 'text', text: 'earlier answer' }] })
    writeFileSync(file, jsonl([opening, question, earlier]))
    recorded(key, sessionId, 0, 'pi-1', file)
    recorded(key, sessionId, 1, 'pi-1', file)
    const resumed = workerFiles(key, todoId, 1, 1)
    const handle = await runtime.launch({ runId: `${sessionId}-r1`, workspace, owner: { kind: 'worker', ref: todoId }, role: 'worker', cwd: root,
      prompt: 'Continue the work', modelOverride: 'scripted/worker', resumeSessionId: 'pi-1', sessionDirectory: dir,
      resultFilePath: resumed.result_file, env: { FAKE_PI_SCRIPT: script } })
    try {
      await expect.poll(() => existsSync(join(root, 'argv.jsonl')) && argv().at(-1)?.at(-1), soon).toBe('Continue the work')
      const total = statSync(file).size
      // Pi is three thinking deltas into its reply: the transcript shows all of it behind the stored messages.
      push({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: at(30) } })
      for (const delta of ['a', 'b', 'c']) push({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta } })
      const snapshot = { type: 'message_update', provisional: true, message: { role: 'assistant', timestamp: at(30), content: [{ type: 'thinking', thinking: 'abc' }] } }
      await expect.poll(async () => (await read({ view: 'transcript', cursor: total })).events, soon).toEqual([snapshot])
      const tail = await read({ direction: 'backward', view: 'transcript' })
      expect(tail.events.map(event => event.type)).toEqual(['message_end', 'message_end', 'message_update'])
      expect(tail.events.at(-1)).toEqual(snapshot)
      expect(tail.offsets).toEqual([line(opening), line(opening) + line(question), total])
      expect(tail).toMatchObject({ nextCursor: total, atStart: true })
      // Once pi stores the reply, the next page repeats the offset with the stored record alone.
      const reply = { role: 'assistant', stopReason: 'stop', timestamp: at(30), content: [{ type: 'thinking', thinking: 'abc' }, { type: 'text', text: 'done' }] }
      push({ type: 'message_end', message: reply })
      store(reply)
      const grown = statSync(file).size
      await expect.poll(async () => (await read({ view: 'transcript', cursor: total })).events, soon).toEqual([{ type: 'message_end', message: reply }])
      expect(await read({ view: 'transcript', cursor: total })).toMatchObject({ offsets: [total], nextCursor: grown })
      // A tool still executing shows the output it has so far.
      const running = { type: 'tool_execution_update', toolCallId: 'call-1', toolName: 'bash', args: { command: 'ls' },
        partialResult: { content: [{ type: 'text', text: 'listing' }] }, provisional: true }
      push({ type: 'tool_execution_update', toolCallId: 'call-1', toolName: 'bash', args: { command: 'ls' }, partialResult: { content: [{ type: 'text', text: 'listing' }] } })
      await expect.poll(async () => (await read({ view: 'transcript', cursor: grown })).events, soon).toEqual([running])
      expect(await read({ view: 'transcript', cursor: grown })).toMatchObject({ offsets: [grown], nextCursor: grown })
      // The execution end settles the step until the result arrives, even in the millisecond of the stored reply.
      const toolResult = { role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', isError: false, timestamp: at(30), content: [{ type: 'text', text: 'full output' }] }
      push({ type: 'tool_execution_end', toolCallId: 'call-1', result: { content: [{ type: 'text', text: 'full output' }] }, isError: false })
      await expect.poll(async () => (await read({ view: 'transcript', cursor: grown })).events, soon).toMatchObject([
        { type: 'tool_execution_end', toolCallId: 'call-1', provisional: true, isError: false }])
      push({ type: 'message_end', message: toolResult })
      await expect.poll(async () => (await read({ view: 'transcript', cursor: grown })).events, soon).toEqual([{ type: 'message_end', message: toolResult, provisional: true }])
      store(toolResult)
      const settled = statSync(file).size
      await expect.poll(async () => (await read({ view: 'transcript', cursor: grown })).events, soon).toEqual([{ type: 'message_end', message: toolResult }])
      // Same-millisecond calls and results can straddle the last stored record.
      const call = { type: 'toolCall', id: 'call-2', name: 'read', arguments: { path: 'guide.md' } }
      const parallel = { ...call, id: 'call-3' }
      const next = { ...reply, content: [{ type: 'text', text: 'Next' }, call, parallel] }
      const result = { ...toolResult, toolCallId: call.id, toolName: call.name }
      const other = { ...result, toolCallId: parallel.id, timestamp: at(31) }
      push({ type: 'message_end', message: next })
      push({ type: 'message_end', message: result })
      push({ type: 'tool_execution_update', toolCallId: call.id, toolName: call.name })
      await expect.poll(async () => (await read({ view: 'transcript', cursor: settled })).events, soon).toEqual([
        { type: 'message_end', message: next, provisional: true }, { type: 'message_end', message: result, provisional: true }])
      store(next)
      const afterCall = statSync(file).size
      expect(await read({ view: 'transcript', cursor: settled })).toMatchObject({ offsets: [settled, afterCall], nextCursor: afterCall,
        events: [{ type: 'message_end', message: next }, { type: 'message_end', message: result, provisional: true }] })
      // The sibling with a newer timestamp reaches disk first.
      store(other)
      push({ type: 'message_end', message: other })
      const afterOther = statSync(file).size
      expect(await read({ view: 'transcript', cursor: afterCall })).toMatchObject({ offsets: [afterCall, afterOther], nextCursor: afterOther,
        events: [{ type: 'message_end', message: other }, { type: 'message_end', message: result, provisional: true }] })
      store(result)
      const afterResult = statSync(file).size
      expect(await read({ view: 'transcript', direction: 'backward', limit: 1 })).toMatchObject({ offsets: [settled, afterCall, afterOther], nextCursor: afterResult })
      // The turn a run had in progress when it ended is gone with the run.
      push({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: at(50) } })
      push({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'never stored' } })
      await expect.poll(async () => (await read({ view: 'transcript', cursor: afterResult })).events, soon).toEqual([expect.objectContaining({ type: 'message_update',
        message: expect.objectContaining({ content: [{ type: 'text', text: 'never stored' }] }) })])
      await handle.kill('user')
      await handle.wait()
      expect((await read({ view: 'transcript', cursor: afterResult })).events).toEqual([])
    } finally { await handle.kill('user').catch(() => {}) }
  }, 30_000)

  it('keeps router worker events accessible across interruption, follow-up and redispatch', async () => {
    registerProject()
    const { key } = await create('app', false)
    const dispatch = () => call('router.tick', { model: 'hang/router' })
    expect(await dispatch()).toMatchObject({ picked_up: [key] })
    const [worker] = await list(key)
    expect(worker.kind).toBe('router-worker')
    const target = { key, sessionId: worker.sessionId }
    await expect.poll(async () => (await page(key, worker.sessionId)).events.length).toBeGreaterThan(0)
    const interrupted = await call<TicketSessionRef>('ticket.session.interrupt', target)
    expect(interrupted.status).toBe('interrupted')
    const original = await page(key, worker.sessionId)
    model = 'hang/follow-up'
    await call('ticket.session.send', { ...target, message: 'Continue' })
    expect(await dispatch()).toMatchObject({ blocked: [] })
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'in_progress' })
    expect(await list(key)).toMatchObject([{ status: 'running' }])
    await expect.poll(async () => (await page(key, worker.sessionId, original.nextCursor)).events[0]).toMatchObject({ id: interrupted.piSessionId })
    await call('ticket.session.interrupt', target)
    const history = await page(key, worker.sessionId)
    await TicketBoard.mutateAsync(workspace, board => board.escalate(key, { reason: 'interrupted', summary: 'Should the interrupted work be restarted?' }))
    await call('ticket.reopen', { key, to: 'todo' })
    expect(await dispatch()).toMatchObject({ picked_up: [key] })
    const [, next] = await list(key)
    await expect.poll(async () => (await page(key, next.sessionId)).events.length).toBeGreaterThan(0)
    expect((await page(key, next.sessionId)).events[0].id).not.toBe(interrupted.piSessionId)
    expect(await page(key, worker.sessionId)).toEqual(history)
  })

  it('interrupts only the selected live run and rejects overlapping and cross-ticket operations', async () => {
    const { key } = await create()
    const other = await create()
    model = 'hang/research'
    const a = await start(key, 'Keep working')
    const b = await start(other.key, 'Continue separately')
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
