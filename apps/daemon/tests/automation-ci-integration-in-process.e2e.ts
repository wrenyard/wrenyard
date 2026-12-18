import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { devNull, hostname, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { WrenyardIpcClient } from '@wrenyard/control'
import { WRENYARD_PROTOCOL_VERSION } from '@wrenyard/control/transport'
import { workspaceHash } from '@wrenyard/paths'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { createIpcServer } from '../lib/control/ipc-server.mts'
import { discoverProjects, invalidateProjectCache } from '../lib/core/project/loader.mts'
import { CI_COMMAND_TIMEOUT_MS, runSpecTests, type runCommand } from '../lib/core/router/acceptance.mts'
import { CiExecution, ciFailureTail } from '../lib/core/router/ci.mts'
import { DEFAULT_TRANSIENT_RETRY_BACKOFF_MS } from '../lib/core/router/gate-retry.mts'
import { specInput } from '../lib/core/ticket/spec-items.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { CiItem, SpecTestItem, TicketView } from '../lib/core/ticket/types.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { TicketTrigger } from '../lib/daemon/services/ticket-channel.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { readProcessIdentity } from '../lib/server/handlers/core.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { ticketChannelKernel } from './ticket-pi-sandbox.ts'

// Branch delivery automation spec, section B (BDC_3a). Git, RPC, the Router and the Pi process launch are real.
// Pi is a scripted executable, and gate commands run as functions of this file instead of shells.
// `automation-ci-integration.e2e.ts` runs the same command runner against real shells.

type Exit = number | 'timeout'
interface Shell { cwd: string; out(text: string): void; err(text: string): void }
const shell = vi.hoisted(() => ({
  scripts: new Map<string, (shell: Shell) => Exit | Promise<Exit>>(),
  calls: [] as { command: string; timeout: number | undefined }[],
}))
vi.mock('../lib/core/router/acceptance.mts', async importOriginal => {
  const run: typeof runCommand = async (cwd, command, _expected, _env, timeout, _lease, context, onOutput) => {
    const signal = context?.signal
    signal?.throwIfAborted()
    shell.calls.push({ command, timeout })
    const script = shell.scripts.get(command)
    if (!script) throw new Error(`This test has no script for the command '${command}'.`)
    let output = ''
    const write = (stream: 'out' | 'err') => (text: string) => { output += text; onOutput?.(stream, text) }
    // Like a killed process group, an interrupted stage does not wait for its command.
    const interrupted = new Promise<never>((_resolve, reject) => { signal?.addEventListener('abort', () => reject(signal.reason), { once: true }) })
    const exit = await Promise.race([script({ cwd, out: write('out'), err: write('err') }), interrupted])
    return { exit: String(exit), passed: exit === 0, output, outputLength: output.length, matched: true }
  }
  return { ...await importOriginal<object>(), runCommand: run }
})

/** Defines what a gate command does. The same text in a ticket or project definition then runs it. */
function command(text: string, script: (shell: Shell) => Exit | Promise<Exit> = () => 0): string {
  shell.scripts.set(text, script)
  return text
}
const ran = (text: string) => shell.calls.filter(call => call.command === text).length

function signalled() {
  let resolve!: () => void
  return { promise: new Promise<void>(done => { resolve = done }), resolve: () => resolve() }
}

/** A command that does its work, then waits until the test lets it finish. */
function heldCommand(text: string, work: (shell: Shell) => void = () => {}) {
  const started = signalled()
  const released = signalled()
  command(text, async io => { work(io); started.resolve(); await released.promise; return 0 })
  return { command: text, started: started.promise, release: () => released.resolve() }
}

const pi = String.raw`
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
const root = process.env.CI_FIXTURE
const args = process.argv.slice(2)
const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
const prompt = args.at(-1)
const data = value => console.log(JSON.stringify(value))
const git = (...args) => execFileSync('git', args, { stdio: 'pipe' })
const log = (file, value) => appendFileSync(join(root, file), JSON.stringify(value) + '\n')
let answer = []
if (prompt.startsWith('[ticket-trigger-batch ')) {
  const batch = JSON.parse(prompt.split('\n')[1])
  log('bot.jsonl', batch.triggers)
  async function tool(name, parameters, attempt = 1) {
    // Every turn is a new process, and fetch takes longer to load than the rest of this script to run.
    const { status, body } = await new Promise((resolve, reject) => {
      request(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST', headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN } }, async response => {
        let body = ''
        for await (const chunk of response) body += chunk
        resolve({ status: response.statusCode, body })
      }).on('error', reject).end(JSON.stringify({ id: name + '-' + attempt, name, arguments: JSON.stringify(parameters ?? {}) }))
    })
    // Like a model, call again when another operation holds the board.
    if (status !== 200 && /retry/i.test(body)) {
      await new Promise(resolve => setTimeout(resolve, 10))
      return tool(name, parameters, attempt + 1)
    }
    if (status !== 200) { log('bot-errors.jsonl', { name, status, body }); throw new Error(body) }
  }
  const instruction = batch.triggers.find(item => item.instruction)?.instruction
  if (instruction?.kind === 'rework') {
    await tool('ticket_rework', { brief: instruction.text })
    answer = [{ type: 'text', text: 'The original Worker will address the integration check.' }]
  } else if (instruction?.kind === 'approve') await tool('ticket_deliver')
  else if (batch.triggers.some(item => item.kind === 'gate.failed') && process.env.CI_RESUME === 'bot') await tool('pi_session', { op: 'resume', prompt: 'Continue after the integration failure.' })
  else if (batch.triggers.some(item => item.kind === 'worker.finished')) {
    if (process.env.CI_DECISION) {
      await tool('message', { to: '#gol', text: 'Confirm the candidate is ready to deliver.', review: { whatChanged: 'Recorded candidate', whatVerified: 'Ran ticket checks', reason: 'Confirm the candidate is ready to deliver.' }, category: 'product_decision' })
    } else await tool('ticket_approve_done', { whatChanged: 'Recorded candidate', whatVerified: 'Ran ticket checks', reason: 'Ready to deliver' })
  } else if (batch.triggers.some(item => item.kind === 'human.message' && item.message.text === 'Resume the worker.')) {
    await tool('pi_session', { op: 'resume', prompt: 'Resolve the integration check.' })
  } else if (batch.triggers.some(item => item.kind === 'human.message' && item.message.text === 'Escalate the integration failure.')) {
    await tool('message', { to: '#gol', text: 'The integration check requires a project decision.' })
  }
} else if (!process.env.WRENYARD_BOT_TOOL_URL) {
  const cwd = process.cwd()
  const session = option('--session')
  const id = session ?? 'fixture-' + process.pid
  const dir = option('--session-dir') ?? join(process.env.PI_CODING_AGENT_DIR, 'sessions', '--' + cwd.replace(/^\/+/, '').replaceAll('/', '-') + '--')
  const timestamp = new Date().toISOString()
  const file = join(dir, 'session_' + id + '.jsonl')
  const message = (role, text) => ({ role, content: [{ type: 'text', text }], timestamp: Date.now() })
  if (!session) {
    mkdirSync(dir, { recursive: true })
    appendFileSync(file, JSON.stringify({ type: 'session', version: 3, id, timestamp, cwd }) + '\n')
    appendFileSync(file, JSON.stringify({ type: 'message', id: '00000001', parentId: null, timestamp, message: message('user', prompt) }) + '\n')
    writeFileSync('change.txt', 'candidate ' + process.env.WRENYARD_TICKET_KEY + '\n')
    git('add', 'change.txt')
    git('commit', '-qm', 'feat: record candidate')
  } else {
    if (!readFileSync(file, 'utf8').includes(id)) throw new Error('The original session is missing.')
    try { git('rebase', 'trunk') } catch {
      // Resolve a real content conflict on the fixture file and continue the rebase.
      if (!git('diff', '--name-only', '--diff-filter=U').includes('change.txt')) throw new Error('Expected the fixture conflict.')
      writeFileSync('change.txt', 'upstream and candidate\n')
      git('add', 'change.txt')
      git('-c', 'core.editor=true', 'rebase', '--continue')
    }
    writeFileSync('repaired.txt', 'repair ' + process.env.WRENYARD_TICKET_KEY + '\n')
    git('add', 'repaired.txt')
    git('commit', '-qm', 'fix: pass integration check')
  }
  log('worker.jsonl', { id, cwd, resumed: !!session })
  data({ type: 'session', id, timestamp })
}
data({ type: 'message_end', message: { role: 'assistant', content: answer, stopReason: 'stop' } })
data({ type: 'agent_end', messages: [] })
`

let root: string
let state: string
let workspace: string
let checkout: string
let rpc: RpcRouter
let service: TicketRouterService
let runtime: PiRuntimeService
let budget: Awaited<ReturnType<typeof fixedBudget>>
let stopKernel: (() => Promise<void>) | undefined
// The interval only bounds how late a finished step is noticed; the timeout is spent by failures alone.
const poll = { timeout: 20_000, interval: 10 }
// On macOS `git` on PATH is a launcher that resolves the developer tools on every call. Its exec path holds the program itself.
const gitEnv = { PATH: [execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), process.env.PATH].join(delimiter),
  GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1',
  // This variable wins over `core.editor`, so the caller's value would decide how the scripted Pi continues a rebase.
  GIT_EDITOR: 'true' }
const git = (path: string, ...args: string[]) =>
  execFileSync('git', args, { cwd: path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...gitEnv } }).trim()
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const ticket = (key: string) => call('ticket.get', { key })
const thread = async (key: string) => (await call('ticket.chat.list', { key })).messages
const tick = () => call('router.tick', {})
const journal = <T,>(path: string): T[] => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
const botTurns = () => journal<TicketTrigger[]>(join(root, 'bot.jsonl'))
const workerTurns = () => journal<{ id: string; cwd: string; resumed: boolean }>(join(root, 'worker.jsonl'))
const triggers = (key: string) => journal<{ trigger?: TicketTrigger }>(join(state, 'ticket-chats', workspaceHash(workspace), key, 'triggers.jsonl'))
  .flatMap(record => record.trigger ? [record.trigger] : [])
const head = (path = checkout) => git(path, 'rev-parse', 'HEAD')
const configPath = (project: string) => join(workspace, 'projects', project, `${project.split('/').at(-1)}.fmproj`)

function configure(project: string, ci: unknown) {
  const directory = join(workspace, 'projects', project)
  mkdirSync(directory, { recursive: true })
  writeFileSync(configPath(project), JSON.stringify({ name: project.split('/').at(-1), description: 'Automation fixture',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'trunk' }, automation: { ci } }))
  invalidateProjectCache()
}

async function start(withOwner = false, env: Record<string, string> = {}) {
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, router: { intervalMs: 60_000 },
    models: { default: { model: 'stub/model', reasoningEffort: 'low' } } }, { configDir: workspace })
  budget = await fixedBudget()
  runtime = new PiRuntimeService({ readConfig, env: { ...process.env, CI_FIXTURE: root, ...env }, resolveExecutable: async () => join(template, 'pi.mjs') })
  service = new TicketRouterService(workspace, readConfig, budget, runtime)
  rpc = new RpcRouter()
  if (withOwner) {
    const channels = new ChannelStore({ workspaceRoot: workspace, stateRoot: state })
    await channels.reconcileProjectChannels(['gol'])
    const kernel = await ticketChannelKernel(service, channels, rpc, runtime, readConfig, state, 'gol')
    stopKernel = kernel.stop
    registerTicketHandlers(rpc, service, runtime, readConfig, kernel.deliverMessage)
  } else {
    registerProjectHandlers(rpc, { workspaceRoot: workspace })
    registerTicketHandlers(rpc, service, runtime, readConfig)
  }
}

async function stop() {
  await service.stop()
  await stopKernel?.()
  stopKernel = undefined
  await runtime.shutdown()
  budget.close()
}

// One checkout and one Pi executable serve every test: each test copies the first and runs the second in place,
// because macOS assesses each new executable file on its first start.
let template: string
beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), 'automation-ci-template-'))
  const source = join(template, 'checkout')
  git(template, 'init', '-q', '--template=', '-b', 'trunk', source)
  git(source, 'config', 'user.name', 'Fixture')
  git(source, 'config', 'user.email', 'noreply@github.com')
  writeFileSync(join(source, 'change.txt'), 'base\n')
  git(source, 'add', 'change.txt')
  git(source, 'commit', '-qm', 'chore: initialize fixture')
  // Durability of a throwaway repository has no observer. Everything else keeps Git's defaults.
  writeFileSync(join(template, 'gitconfig'), '[core]\n\tfsync = none\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n')
  writeFileSync(join(template, 'pi.mjs'), `#!${process.execPath}\n${pi}`, { mode: 0o700 })
})
afterAll(() => { rmSync(template, { recursive: true, force: true }) })

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'automation-ci-'))
  checkout = join(root, 'checkout')
  state = join(root, 'state')
  workspace = join(root, 'workspace')
  mkdirSync(workspace)
  for (const [name, value] of Object.entries({ ...gitEnv, GIT_CONFIG_GLOBAL: join(template, 'gitconfig'), WRENYARD_STATE_HOME: state, PI_CODING_AGENT_DIR: join(root, 'pi') })) vi.stubEnv(name, value)
  cpSync(join(template, 'checkout'), checkout, { recursive: true })
  shell.scripts.clear()
  shell.calls.length = 0
  command(CANDIDATE_CHECK, ({ cwd }) => existsSync(join(cwd, 'change.txt')) ? 0 : 1)
  await start()
})

afterEach(async () => {
  await stop()
  vi.unstubAllEnvs()
  invalidateProjectCache()
  rmSync(root, { recursive: true, force: true })
})

/** The default spec test of a ticket: it passes in any worktree that holds the candidate file. */
const CANDIDATE_CHECK = 'test -s change.txt'
const spec = (command: string) => ({ feature: 'Repository', rule: 'Track changes', example: 'Read a candidate file', kind: 'example' as const, status: 'pending' as const, command })
const create = (project = 'gol', command = CANDIDATE_CHECK) => call('ticket.create', { project, title: 'Track candidate changes', spec_tests: [spec(command)] })
const ticketPath = (key: string) => join(workspace, 'tickets', `${key}.json`)

async function withIpc(action: (client: WrenyardIpcClient) => Promise<void>) {
  rpc.register('health.ping', () => ({ ok: true as const, uptimeMs: 0, protocolVersion: WRENYARD_PROTOCOL_VERSION, identity: readProcessIdentity() }))
  const ipc = await createIpcServer({ path: join(root, 'ipc'), onMessage: (request, signal) => rpc.handleMessage(request, { signal }) })
  const client = new WrenyardIpcClient({ path: ipc.path })
  try { await action(client) }
  finally {
    client.close()
    await ipc.dispose()
  }
}

/** Serialize the pre-removal intent with the old timeout slot. */
function legacyIntentHash(ticket: TicketView, timeout: number | null) {
  const tests = ticket.spec_tests.map(test => [test.id, test.feature, test.rule, test.rule_description, test.example,
    test.kind, test.command, timeout, test.spec_path]).sort(([a], [b]) => String(a).localeCompare(String(b), 'en'))
  const e2e = (ticket.e2e ?? []).map(item => [item.id, item.title, item.description]).sort(([a], [b]) => String(a).localeCompare(String(b), 'en'))
  const acceptance = ticket.acceptance
  return createHash('sha256').update(JSON.stringify([ticket.title, ticket.description, [...ticket.spec_paths].sort(), tests, e2e,
    acceptance && [acceptance.mode, acceptance.command, acceptance.expect_output]])).digest('hex')
}

/** Ticks until the ticket Bot approved the candidate. The ticket stays in progress; the next tick delivers it. */
async function reviewed(key: string) {
  await expect.poll(async () => {
    const current = await ticket(key)
    if (!current.meta?.candidate_commit) await tick()
    return (await ticket(key)).meta?.review_summary
  }, poll).toMatchObject({ decisionNeeded: false })
  expect(await ticket(key)).toMatchObject({ status: 'in_progress' })
  expect((await ticket(key)).meta?.last_failure).toBeUndefined()
  await expect.poll(() => service.chat?.isActive(key), poll).toBe(false)
  const id = (await ticket(key)).meta!.todo_id!
  return call('ticket.runtime.get', { id })
}

function upstream(file: string, text = 'upstream\n') {
  writeFileSync(join(checkout, file), text)
  git(checkout, 'add', file)
  git(checkout, 'commit', '-qm', 'test: advance target branch')
  return head()
}

/** A project command that fails once the target moved, until the Worker adds its repair. */
const rejectTarget = (text: string, output = '') => command(text, ({ cwd, err }) => {
  if (!existsSync(join(cwd, 'reject-ci')) || existsSync(join(cwd, 'repaired.txt'))) return 0
  err(output)
  return 7
})
/** Records one CI run on a ticket the way the Router does, without a Worker or a delivery. */
async function recordRun(key: string, ...items: CiItem[]) {
  const ci = new CiExecution(await ticket(key), '0a1b2c3d', 'integration', '0'.repeat(40), checkout, { workspace, ref: key }, () => {})
  for (const item of items) await ci.execute(item, CI_COMMAND_TIMEOUT_MS)
  TicketBoard.run(workspace, false, board => board.recordCiRun(key, ci.run))
  return ci.run
}
const statePath = (uri: string) => join(state, uri.slice('state://'.length))
/** System comments written by the integration; derived events such as status and CI lines are not counted. */
const systemMessages = async (key: string) => (await thread(key)).filter(message => message.event?.kind === 'integration_failed' || message.event?.kind === 'merged')
const speech = async (key: string) => (await thread(key)).filter(message => message.authorKind !== 'system')

describe('Project automation CI', { timeout: 60_000 }, () => {
  it('validates each field and exposes an exact project registration', async () => {
    // The loader drops legacy timeout_ms so project.describe exposes only command and name.
    configure('gol', [{ command: 'pnpm test', name: 'Full test suite', timeout_ms: 3_600_000 }, { command: 'pnpm lint' }])
    expect(await call('project.describe', { project: 'gol' })).toEqual(expect.objectContaining({ automation: { ci: [
      { command: 'pnpm test', name: 'Full test suite' }, { command: 'pnpm lint' }] } }))
    const story = await call('ticket.create', { type: 'story', project: 'gol', title: 'Plan project checks' })
    const unassigned = await call('ticket.create', { title: 'Discuss project checks' })
    for (const { key } of [story, unassigned]) expect((await ticket(key)).ci).toEqual({ items: [], total: 0, passed: 0 })
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const [invalid, field] of [
        [null, 'automation.ci'], [{}, 'automation.ci'], [[null], 'automation.ci[0]'],
        [[{}], 'automation.ci[0].command'], [[{ command: ' ' }], 'automation.ci[0].command'],
        [[{ command: 'true', name: 42 }], 'automation.ci[0].name'],
      ] as const) {
        configure('gol', invalid)
        expect(discoverProjects(workspace).has('gol')).toBe(false)
        expect(report).toHaveBeenLastCalledWith(expect.stringContaining(`${field} must be`))
      }
    } finally { report.mockRestore() }
  })

  // The spec_tests parser and runner ignore legacy timeout_ms. Every command has a one-hour limit.
  it('ignores a legacy spec_tests timeout_ms and runs every spec test under the one-hour ceiling', async () => {
    expect(specInput({ ...spec('true'), id: 'ST-1', timeout_ms: 60_000 })).not.toHaveProperty('timeout_ms')
    const tests = [
      { ...spec('true'), id: 'ST-1', timeout_ms: 1, updated_at: '' },
      { ...spec('exit 3'), id: 'ST-2', updated_at: '' },
    ] as SpecTestItem[]
    const timeouts: number[] = []
    const results = await runSpecTests(root, tests, undefined, undefined, (command, timeout) => {
      timeouts.push(timeout)
      const passed = command === 'true'
      return Promise.resolve({ exit: passed ? '0' : '3', passed, output: '', outputLength: 0, matched: true })
    })
    expect(timeouts).toEqual([3_600_000, 3_600_000])
    expect(results.map(result => [result.id, result.status])).toEqual([['ST-1', 'passed'], ['ST-2', 'failed']])
  })

  // The wire accepts the retired field only on definitions, and still validates all other fields.
  it('ignores legacy timeouts on ticket.create and ticket.update spec definitions over IPC', async () => {
    await withIpc(async client => {
      const definition = { ...spec('true'), id: 'first' }
      const createParams = { title: 'Record compatibility checks', spec_tests: [{ ...definition, timeout_ms: 1 }] }
      const created = await client.request<MethodResult<'ticket.create'>>('ticket.create', createParams)
      expect(created.spec_tests).toEqual([{ ...definition, updated_at: expect.any(String) }])
      const added = { ...spec('false'), id: 'second' }
      const updateParams = { key: created.key, specs: { add: [{ ...added, timeout_ms: 'old value' }], changes: [{ id: 'first', status: 'passed' }] } }
      const updated = await client.request<MethodResult<'ticket.update'>>('ticket.update', updateParams)
      expect(updated.spec_tests).toEqual([
        { ...definition, status: 'passed', updated_at: expect.any(String) }, { ...added, updated_at: expect.any(String) },
      ])
      expect(readFileSync(ticketPath(created.key), 'utf8')).not.toContain('timeout_ms')

      for (const [method, params] of [
        ['ticket.create', { ...createParams, spec_tests: [{ ...definition, timeout_ms: 1, unknown: true }] }],
        ['ticket.create', { ...createParams, spec_tests: [null, { timeout_ms: 1 }] }],
        ['ticket.update', { ...updateParams, specs: { add: [{ ...added, timeout_ms: 1, unknown: true }] } }],
        ['ticket.update', { ...updateParams, specs: { add: { ...added, timeout_ms: 1 } } }],
        ['ticket.update', { ...updateParams, specs: { changes: [{ id: 'first', timeout_ms: 1 }] } }],
      ] as const) {
        await expect(client.request(method, params)).rejects.toMatchObject({ code: -32602 })
      }
    })
  })

  // ticket.get hides legacy fields without writing. Only the proposal based on a configured timeout becomes stale.
  it.each([null, 60_000])('reads a legacy ticket and resolves a proposal whose old timeout slot was %s', async timeout => {
    configure('gol', [])
    const { key } = await call('ticket.create', { type: 'story', project: 'gol', title: 'Plan project checks', spec_tests: [{ ...spec('true'), spec_path: 'checks.md' }] })
    const proposed = TicketBoard.run(workspace, false, board => board.createProposal(key,
      { spec_tests: [{ ...spec('false'), id: 'ST-1' }] }, { summary: '调整验证命令', impact: ['更新检查命令'], reason: '按新的验证流程执行。' },
      'bot:fixture', { ownerBotId: 'fixture', id: 'project-channel' }))
    const path = ticketPath(key)
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    stored.proposals[0].base_intent_hash = legacyIntentHash(proposed, timeout)
    // Simulate the persisted spec definition and both proposal snapshots from the old schema.
    if (timeout !== null) stored.spec_tests[0].timeout_ms = timeout
    stored.proposals[0].original.spec_tests[0].timeout_ms = timeout ?? 0
    stored.proposals[0].changes.spec_tests[0].timeout_ms = 1_800_000
    const before = JSON.stringify(stored)
    writeFileSync(path, before)
    const mtime = statSync(path).mtimeMs
    await withIpc(async client => {
      const result = await client.request<MethodResult<'ticket.get'>>('ticket.get', { key })
      expect(result.spec_tests[0]).toEqual(proposed.spec_tests[0])
      expect(result.proposals![0].original).toEqual(proposed.proposals![0].original)
      expect(result.proposals![0].changes).toEqual(proposed.proposals![0].changes)
    })
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(statSync(path).mtimeMs).toBe(mtime)
    const resolved = TicketBoard.run(workspace, false, board => board.resolveProposal(key, proposed.proposals![0].id, 'accept', 'local'))
    expect(resolved.proposals![0].status).toBe(timeout === null ? 'accepted' : 'stale')
    expect(resolved.spec_tests[0].command).toBe(timeout === null ? 'false' : 'true')
  })

  it.each(['gol', 'gol/project'])('fast-forwards an approved %s ticket after only its own ordered gates', async project => {
    const steps: string[] = []
    const step = (name: string) => command(`${name}-check`, () => { steps.push(name); return 0 })
    configure('gol', [{ command: step('parent'), name: 'Parent' }])
    configure('gol/project', [{ command: step('child'), name: 'Child' }])
    const { key } = await create(project, step('ticket'))
    expect((await ticket(key)).ci).toMatchObject({ passed: 0, total: 2, items: [{ source: 'ticket', state: 'not_run' },
      { source: 'project', state: 'not_run', name: project === 'gol' ? 'Parent' : 'Child' }] })
    const todo = await reviewed(key)
    expect(steps).toEqual([])
    expect((await ticket(key)).meta?.ci_runs).toBeUndefined()
    const before = await thread(key)
    const wakes = triggers(key)
    const turns = botTurns()
    const target = upstream('baseline.txt')
    expect((await tick()).delivered).toEqual([key])
    const done = await ticket(key)
    expect(head()).not.toBe(todo.candidate_commit)
    expect(git(checkout, 'rev-parse', 'HEAD^')).toBe(target)
    expect(steps).toEqual(['ticket', project === 'gol' ? 'parent' : 'child'])
    expect(done).toMatchObject({ status: 'done', meta: { worktree_id: null, ci_runs: [
      { phase: 'integration', commit: head(), target: `trunk@${target.slice(0, 7)}`, items: [{ source: 'ticket', status: 'passed' }, { source: 'project', status: 'passed' }] },
    ] }, ci: { passed: 2, total: 2 } })
    expect(existsSync(todo.worktree_path!)).toBe(false)
    expect(triggers(key)).toEqual(wakes)
    expect(botTurns()).toEqual(turns)
    expect(await systemMessages(key)).toEqual([expect.objectContaining({ authorKind: 'system', event: { kind: 'merged', target: `trunk@${head().slice(0, 7)}` } })])
    expect(await speech(key)).toEqual(before.filter(message => message.authorKind !== 'system'))
  })

  it('shows ticket and project commands in one live integration run without a rebase', async () => {
    const gate = heldCommand('project-gate')
    const specGate = heldCommand('ticket-check', ({ out, err }) => { out('stdout'); err('stderr') })
    configure('gol', [{ command: CANDIDATE_CHECK }, { command: gate.command, name: 'Project gate' }])
    const { key } = await create('gol', specGate.command)
    const todo = await reviewed(key)
    const delivery = tick()
    await specGate.started
    expect((await ticket(key)).ci).toMatchObject({ passed: 0, total: 3, items: [{ state: 'running', phase: 'integration' }, { state: 'not_run' }, { state: 'not_run' }] })
    specGate.release()
    await gate.started
    expect((await ticket(key)).ci).toMatchObject({ passed: 2, total: 3, items: [{ state: 'passed', phase: 'integration' },
      { state: 'passed', phase: 'integration' }, { state: 'running', phase: 'integration' }] })
    expect((await call('router.status', {})).resources.pools.bash.active).toBe(1)
    gate.release()
    await delivery
    const done = await ticket(key)
    expect(done.meta?.ci_runs).toMatchObject([{ phase: 'integration', commit: todo.candidate_commit, items: [
      { source: 'ticket', status: 'passed' }, { source: 'project', status: 'passed' }, { source: 'project', status: 'passed' },
    ] }])
    const { log_uri: uri } = done.meta!.ci_runs![0].items[0]
    expect(await call('ticket.ci.log', { key, uri })).toMatchObject({ expired: false, nextCursor: null, chunks: expect.arrayContaining([
      expect.objectContaining({ s: 'out', d: 'stdout' }), expect.objectContaining({ s: 'err', d: 'stderr' }),
    ]) })
    expect(done.spec_tests[0].evidence).toBe('exit 0')
  })

  // Approvals with an empty timeout slot keep their intent. A configured timeout forces a new gate run.
  it.each([null, 60_000])('checks an existing approval whose old timeout slot was %s', async timeout => {
    const project = command('project-check')
    const check = command('ticket-check')
    configure('gol', [{ command: project }])
    await stop()
    await start(true, { CI_DECISION: '1' })
    const { key } = await create('gol', check)
    await expect.poll(async () => {
      const current = await ticket(key)
      if (current.status !== 'in_review') await tick()
      return (await ticket(key)).status
    }, poll).toBe('in_review')
    await expect.poll(() => service.chat?.isActive(key), poll).toBe(false)
    const approved = TicketBoard.run(workspace, false, board => board.instruct(key, { kind: 'approve', text: '批准交付' }, 'local'))
    const instruction = approved.instruction!
    const oldIntent = legacyIntentHash(approved.ticket, timeout)
    const reviewHash = createHash('sha256').update(JSON.stringify([oldIntent, approved.ticket.project, approved.ticket.type, approved.ticket.labels])).digest('hex')
    const path = ticketPath(key)
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    if (timeout !== null) stored.spec_tests[0].timeout_ms = timeout
    stored.meta.review_summary.intent_hash = reviewHash
    stored.meta.pending_instruction.intent_hash = reviewHash
    stored.meta.human_approval.intent_hash = reviewHash
    writeFileSync(path, JSON.stringify(stored))
    const todo = service.engine.state.readTodo(stored.meta.todo_id)
    todo.verified_intent = reviewHash
    service.engine.state.writeTodo(todo)

    if (timeout === null) {
      expect(await service.engine.deliverInstruction(key, instruction.id)).toMatchObject({ status: 'done' })
      expect(ran(project)).toBe(1)
      return
    }
    const before = head()
    await expect(service.engine.deliverInstruction(key, instruction.id)).rejects.toMatchObject({ code: 'approval_stale' })
    await expect.poll(async () => {
      await tick()
      return (await ticket(key)).meta?.human_approval
    }, poll).toBeUndefined()
    expect(ran(check)).toBe(0)
    expect(head()).toBe(before)
    expect(ran(project)).toBe(0)
  })

  it.each(['integration_ci_failed', 'integration_conflict'])('retires the human approval on %s so the resumed Worker is reviewed again', async code => {
    const ciFails = code === 'integration_ci_failed'
    configure('gol', [{ command: ciFails ? rejectTarget('project-check') : CANDIDATE_CHECK }])
    await stop()
    await start(true, { CI_RESUME: 'bot', CI_DECISION: '1' })
    const { key } = await create()
    // The Bot hands the first candidate to the human for a decision.
    await expect.poll(async () => {
      const current = await ticket(key)
      if (current.status !== 'in_review') await tick()
      return (await ticket(key)).meta?.review_summary
    }, poll).toMatchObject({ decisionNeeded: true })
    await expect.poll(() => service.chat?.isActive(key), poll).toBe(false)
    const todo = await call('ticket.runtime.get', { id: (await ticket(key)).meta!.todo_id! })
    // Human approves the reviewed candidate.
    await call('ticket.instruct', { key, kind: 'approve', text: '批准交付' })
    expect(await ticket(key)).toMatchObject({ status: 'in_review', meta: { pending_instruction: { kind: 'approve' }, human_approval: { instruction_id: expect.any(String) } } })
    const approved = (await ticket(key)).meta!.human_approval!
    // The target advances before the approval is delivered, so integration fails after rebase.
    const target = upstream(ciFails ? 'reject-ci' : 'change.txt')
    await expect.poll(async () => {
      await tick()
      return (await ticket(key)).meta?.integration_failure?.code
    }, poll).toBe(code)
    const failed = await ticket(key)
    expect(failed).toMatchObject({ status: 'in_progress', meta: { integration_failure: { target: `trunk@${target.slice(0, 7)}` } } })
    // The stale approval is gone; a fresh review is required before the next approve.
    expect(failed.meta).not.toHaveProperty('human_approval')
    expect(failed.meta).not.toHaveProperty('pending_instruction')
    expect(failed.meta?.review_required).toBe(true)
    // The old approval must not deliver anything on its own.
    await expect(call('ticket.instruct', { key, kind: 'approve', text: '批准交付' })).rejects.toMatchObject({ data: { code: 'approval_unavailable' } })
    // gate.failed -> Bot messages the Worker -> Worker resumes and hands off a new candidate.
    await expect.poll(async () => (await ticket(key)).meta?.worker_request, poll).toMatchObject({ text: 'Continue after the integration failure.' })
    expect(failed.meta?.human_approval?.instruction_id).not.toBe(approved.instruction_id)
    // New handoff enters review again (review_required) and the Bot asks the human again.
    await expect.poll(async () => {
      const current = await ticket(key)
      if (current.status !== 'in_review') await tick()
      return (await ticket(key)).meta?.review_summary
    }, poll).toMatchObject({ decisionNeeded: true })
    await expect.poll(() => service.chat?.isActive(key), poll).toBe(false)
    const reviewedAgain = await ticket(key)
    expect(reviewedAgain.meta?.review_summary?.candidate_commit).not.toBe(todo.candidate_commit)
    expect(reviewedAgain.meta).not.toHaveProperty('human_approval')
    expect(reviewedAgain.meta).not.toHaveProperty('review_required')
    // Only a new human approval delivers the new candidate.
    await call('ticket.instruct', { key, kind: 'approve', text: '批准交付' })
    await expect.poll(async () => (await ticket(key)).status, poll).toBe('done')
    const done = await ticket(key)
    expect(done.status).toBe('done')
    expect(done.meta).not.toHaveProperty('integration_failure')
    expect(done.meta?.candidate_commit).toBe(reviewedAgain.meta?.candidate_commit)
    expect(head()).toBe(done.meta?.commit)
  })

  it('restores the original candidate and records one conflict receipt and one gate trigger', async () => {
    const project = command('project-check')
    configure('gol', [{ command: project }])
    const { key } = await create()
    const todo = await reviewed(key)
    const target = upstream('change.txt')
    await tick()
    expect(await ticket(key)).toMatchObject({ status: 'in_progress', meta: { integration_failure: {
      code: 'integration_conflict', target: `trunk@${target.slice(0, 7)}`, conflicts: ['change.txt'],
    } } })
    expect(head()).toBe(target)
    expect(head(todo.worktree_path!)).toBe(todo.candidate_commit)
    expect(git(todo.worktree_path!, 'branch', '--show-current')).toBe(todo.branch)
    expect(git(todo.worktree_path!, 'status', '--porcelain')).toBe('')
    expect(ran(project)).toBe(0)
    expect(await systemMessages(key)).toMatchObject([{ authorKind: 'system', event: { kind: 'integration_failed', code: 'integration_conflict' }, text: expect.stringContaining('change.txt') }])
    await tick()
    expect(triggers(key).filter(item => item.kind === 'gate.failed')).toMatchObject([{ integration_failure: { code: 'integration_conflict' } }])
    expect(await call('ticket.runtime.list', { status: 'awaiting_bot' })).toMatchObject([{ id: todo.id }])
  })

  it.each(['message', 'instruction'])('waits across a service restart and resumes the original Worker with a Bot %s', async resume => {
    const command = rejectTarget('project-check', Array.from({ length: 45 }, (_, index) => `${index + 1}\n`).join(''))
    configure('gol', [{ command }])
    const { key } = await create()
    const todo = await reviewed(key)
    const initialWorker = workerTurns()[0]
    const target = upstream('reject-ci')
    await tick()
    expect(await ticket(key)).toMatchObject({ status: 'in_progress', meta: { integration_failure: {
      code: 'integration_ci_failed', command, exit: 7, target: `trunk@${target.slice(0, 7)}`, log_uri: expect.stringMatching(/^state:\/\/evidence\//),
    } } })
    expect(head(todo.worktree_path!)).toBe(todo.candidate_commit)
    expect(head()).toBe(target)
    expect(await systemMessages(key)).toMatchObject([{ authorKind: 'system', event: { kind: 'integration_failed', code: 'integration_ci_failed', command }, text: expect.stringContaining('退出 7') }])
    await expect.poll(() => botTurns().flat().filter(trigger => trigger.kind === 'gate.failed'), poll).toMatchObject([
      { log_tail: Array.from({ length: 40 }, (_, index) => index + 6).join('\n') },
    ])
    await stop()
    await start()
    await tick()
    await tick()
    expect(await call('ticket.runtime.get', { id: todo.id })).toMatchObject({ status: 'awaiting_bot' })
    expect((await call('router.status', {})).slots).toEqual([])
    expect(workerTurns()).toEqual([initialWorker])
    expect(triggers(key).filter(trigger => trigger.kind === 'gate.failed')).toHaveLength(1)
    if (resume === 'message') service.chat!.receiveHumanMessage(key, 'resume-worker', 'Resume the worker.')
    else await call('ticket.instruct', { key, kind: 'rework', text: 'Resolve the integration check.' })
    await expect.poll(async () => (await ticket(key)).meta?.worker_request, poll).toMatchObject({ text: 'Resolve the integration check.', turnId: expect.any(String) })
    const { turnId } = (await ticket(key)).meta!.worker_request!
    await reviewed(key)
    expect(workerTurns()).toEqual([initialWorker, { ...initialWorker, resumed: true }])
    expect(await ticket(key)).toMatchObject({ meta: { worker_rounds: 1 } })
    // Source: thread activity and system timeline redesign spec, section 5.2. A human rework instruction goes through ticket_rework.
    const sessionId = `router-${todo.id}-${todo.attempt}`
    await expect.poll(async () => (await thread(key)).filter(message => message.sessions?.length), poll).toMatchObject([
      { id: `${turnId}-reply`, authorId: 'ticket-bot', text: resume === 'instruction' ? 'The original Worker will address the integration check.' : '',
        sessions: [{ sessionId, title: 'Worker 返工' }] },
    ])
    expect(await call('ticket.session.list', { key })).toMatchObject([{ sessionId, kind: 'router-worker', piSessionId: initialWorker.id }])
    expect((await tick()).delivered).toEqual([key])
    expect((await ticket(key)).meta).not.toHaveProperty('integration_failure')
  })

  it('blocks the waiting todo when the ticket Bot escalates to the project Owner', async () => {
    configure('gol', [{ command: command('project-approval', () => 1) }])
    const { key } = await create()
    const todo = await reviewed(key)
    await tick()
    await expect.poll(() => service.chat?.isActive(key), poll).toBe(false)
    await stop()
    await start(true)
    service.chat!.receiveHumanMessage(key, 'escalate-failure', 'Escalate the integration failure.')
    await expect.poll(() => ticket(key), poll).toMatchObject({ status: 'blocked', blocked_reason: 'The integration check requires a project decision.' })
    await tick()
    expect(await call('ticket.runtime.get', { id: todo.id })).toMatchObject({ status: 'blocked' })
    expect((await call('router.status', {})).slots).toEqual([])
    expect(workerTurns()).toHaveLength(1)
  })

  it('restores a CI-dirtied worktree each time the target advances and delivers on the new base without looping', async () => {
    // BDC_3a: a plain `clean -fd` skips nested repositories; a deferred delivery still requires a clean candidate.
    writeFileSync(join(checkout, '.gitignore'), 'node_modules/\n')
    writeFileSync(join(checkout, 'other.txt'), 'base\n')
    git(checkout, 'add', '.gitignore', 'other.txt')
    git(checkout, 'commit', '-qm', 'chore: ignore dependencies')
    const dirty = heldCommand('project-check', ({ cwd }) => {
      for (const tracked of ['change.txt', 'other.txt']) appendFileSync(join(cwd, tracked), 'ci-dirty\n')
      writeFileSync(join(cwd, 'generated.txt'), 'generated\n')
      git(cwd, 'init', '-q', 'nested-init')
      git(cwd, 'clone', '-q', checkout, 'nested-clone')
      mkdirSync(join(cwd, 'node_modules'))
      writeFileSync(join(cwd, 'node_modules', 'dep.txt'), 'ignored\n')
    })
    configure('gol', [{ command: CANDIDATE_CHECK }, { command: dirty.command }])
    const { key } = await create()
    const todo = await reviewed(key)
    const worktree = todo.worktree_path!
    const first = tick()
    await dirty.started
    expect(readFileSync(join(worktree, 'generated.txt'), 'utf8')).toBe('generated\n')
    for (const nested of ['nested-init', 'nested-clone']) expect(existsSync(join(worktree, nested, '.git'))).toBe(true)
    upstream('baseline.txt')
    dirty.release()
    expect((await first).delivered).toEqual([])
    // Deferred once, with the managed worktree back at the candidate and the intent cleared.
    const deferred = await ticket(key)
    expect(deferred.status).toBe('in_progress')
    expect(deferred.meta?.last_failure).toBeUndefined()
    expect(head(worktree)).toBe(todo.candidate_commit)
    expect(git(worktree, 'status', '--porcelain', '-uall')).toBe('')
    for (const path of ['generated.txt', 'nested-init', 'nested-clone']) expect(existsSync(join(worktree, path))).toBe(false)
    expect(readFileSync(join(worktree, 'node_modules', 'dep.txt'), 'utf8')).toBe('ignored\n')
    expect(service.engine.deliveryIntent(deferred)).toBeUndefined()

    // The target advances again during the next round, which is deferred the same way.
    const clean = heldCommand('project-check')
    const second = tick()
    await clean.started
    const advanced = upstream('second-baseline.txt')
    clean.release()
    expect((await second).delivered).toEqual([])
    expect(head(worktree)).toBe(todo.candidate_commit)
    expect(await systemMessages(key)).toEqual([])

    // The last round rebases onto the new base and delivers; the generated file never enters the commit.
    command('project-check')
    expect((await tick()).delivered).toEqual([key])
    const done = await ticket(key)
    expect(done).toMatchObject({ status: 'done', meta: { commit: head() } })
    expect(git(checkout, 'rev-parse', 'HEAD^')).toBe(advanced)
    expect(git(checkout, 'show', 'HEAD:change.txt')).toBe(`candidate ${key}`)
    expect(git(checkout, 'ls-tree', '--name-only', 'HEAD')).not.toContain('generated.txt')
    const runs = done.meta!.ci_runs!
    expect(runs.map(run => run.phase)).toEqual(['integration', 'integration', 'integration'])
    expect(runs.at(-1)).toMatchObject({ commit: head(), target: `trunk@${advanced.slice(0, 7)}` })
    expect(new Set(runs.map(run => run.commit)).size).toBe(3)
    expect(ran(CANDIDATE_CHECK)).toBe(3)
    for (const { commit, items: [spec, project] } of runs) {
      expect(project).toMatchObject({ source: 'project', status: 'passed', duration_ms: 0, exit: 0 })
      const log = await call('ticket.ci.log', { key, uri: project.log_uri })
      expect(log.chunks[0].d).toContain(`Reused passing spec test from this run on commit ${commit} (${spec.log_uri})`)
    }
    expect(triggers(key).filter(item => item.kind === 'gate.failed')).toHaveLength(0)
    expect(await systemMessages(key)).toEqual([expect.objectContaining({ authorKind: 'system', event: { kind: 'merged', target: `trunk@${head().slice(0, 7)}` } })])
  })

  it('retains only five runs and pages bounded logs', async () => {
    const { key } = await create()
    const item: CiItem = { source: 'project', command: command('long-check', ({ out, err }) => {
      out('retained-head\n')
      const block = '0123456789abcdef\n'.repeat(4_000)
      for (let written = 0; written < 2_400_000; written += block.length) out(block)
      err('\nretained-tail\n')
      return 0
    }) }
    for (let run = 1; run < 7; run++) await recordRun(key, { source: 'project', command: command('short-check') })
    await recordRun(key, item)
    const result = await ticket(key)
    expect(result.meta!.ci_runs!.map(run => run.seq)).toEqual([3, 4, 5, 6, 7])
    const { log_uri: uri } = result.meta!.ci_runs!.at(-1)!.items.at(-1)!
    const path = statePath(uri)
    expect(statSync(path).size).toBeLessThanOrEqual(2 * 1024 * 1024)
    expect(JSON.stringify(result.meta!.ci_runs)).not.toContain(root)
    expect(JSON.stringify(result.meta!.ci_runs)).not.toMatch(/0123456789abcdef0123456789abcdef|"d":/)
    let cursor: number | null = 0
    const pages: MethodResult<'ticket.ci.log'>[] = []
    do {
      const page: MethodResult<'ticket.ci.log'> = await call('ticket.ci.log', { key, uri, cursor })
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(256 * 1024)
      pages.push(page)
      cursor = page.nextCursor
    } while (cursor !== null)
    const chunks = pages.flatMap(page => page.chunks)
    expect(pages.length).toBeGreaterThan(1)
    expect(chunks[0]).toMatchObject({ s: 'out', d: expect.stringContaining('retained-head') })
    expect(chunks.filter(chunk => chunk.d === '[CI log truncated]')).toHaveLength(1)
    expect(chunks.slice(-5)).toContainEqual(expect.objectContaining({ s: 'err', d: expect.stringContaining('retained-tail') }))
    await expect(call('ticket.ci.log', { key, uri, cursor: 1 })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
    const other = await create()
    await expect(call('ticket.ci.log', { key: other.key, uri })).rejects.toMatchObject({ data: { code: 'invalid_ci_log' } })
    const former = uri.replace(/\/\d+-\d+\.jsonl$/, '/1-0.jsonl')
    expect(existsSync(statePath(former))).toBe(true)
    await expect(call('ticket.ci.log', { key, uri: former })).rejects.toMatchObject({ data: { code: 'invalid_ci_log' } })
    const old = new Date(Date.now() - 8 * 86_400_000)
    utimesSync(path, old, old)
    expect(await call('ticket.ci.log', { key, uri })).toEqual({ chunks: [], nextCursor: null, expired: true })
    rmSync(path)
    expect(await call('ticket.ci.log', { key, uri })).toEqual({ chunks: [], nextCursor: null, expired: true })
  })

  it('times out one project command, retries once after backoff and skips subsequent commands', async () => {
    // Each command has a one-hour limit. On timeout, the gate retries once after backoff before recording integration_ci_failed.
    const hang = command('hanging-check', () => 'timeout')
    const skipped = command('skipped-check')
    configure('gol', [{ command: hang }, { command: skipped }])
    const { key } = await create()
    const todo = await reviewed(key)
    await tick()
    expect((await ticket(key)).meta?.integration_failure).toBeUndefined()
    expect((await call('ticket.runtime.get', { id: todo.id })).transient_gate_retry).toMatchObject({
      gate_stage: 'integration_ci_failed', attempts: 1, pending: true, reason: 'timeout',
    })
    const future = Date.now() + DEFAULT_TRANSIENT_RETRY_BACKOFF_MS + 1
    const clock = vi.spyOn(Date, 'now').mockReturnValue(future)
    try {
      await tick()
    } finally {
      clock.mockRestore()
    }
    expect(await ticket(key)).toMatchObject({ status: 'in_progress', meta: { integration_failure: { code: 'integration_ci_failed', exit: 'timeout' } },
      ci: { passed: 1, total: 3, items: [{ state: 'passed' }, { state: 'timeout' }, { state: 'skipped' }] } })
    expect(head(todo.worktree_path!)).toBe(todo.candidate_commit)
    // Each attempt uses the same ceiling for both sources.
    expect(shell.calls).toEqual([
      { command: CANDIDATE_CHECK, timeout: CI_COMMAND_TIMEOUT_MS },
      { command: hang, timeout: CI_COMMAND_TIMEOUT_MS },
      { command: CANDIDATE_CHECK, timeout: CI_COMMAND_TIMEOUT_MS },
      { command: hang, timeout: CI_COMMAND_TIMEOUT_MS },
    ])
  })

  it('maps a corrupt CI log to invalid_ci_log and keeps the Bot failure tail safe', async () => {
    const { key } = await create()
    const { items: [{ log_uri: uri, status, exit }] } = await recordRun(key, { source: 'project', command: command('failing-check', ({ out }) => { out('line-a\n'); return 3 }) })
    expect({ status, exit }).toEqual({ status: 'failed', exit: 3 })
    const failed = await ticket(key)
    const path = statePath(uri)
    expect(await call('ticket.ci.log', { key, uri })).toMatchObject({ expired: false, nextCursor: null, chunks: [{ s: 'out', d: 'line-a\n' }] })
    // A complete line that is not valid JSON must surface as a typed error, never a raw SyntaxError.
    // (A trailing partial line without its newline is treated as a record still being written.)
    const [record] = readFileSync(path, 'utf8').split('\n')
    writeFileSync(path, `${record}\n{"t":1,"s":"out","d":\n`)
    await expect(call('ticket.ci.log', { key, uri })).rejects.toMatchObject({ data: { code: 'invalid_ci_log' } })
    expect(await ciFailureTail(failed, uri)).toBeUndefined()
    // A record that is valid JSON but not a chunk is refused the same way as an unparsable one.
    writeFileSync(path, `${record}\n{}\n`)
    await expect(call('ticket.ci.log', { key, uri })).rejects.toMatchObject({ data: { code: 'invalid_ci_log' } })
    expect(await ciFailureTail(failed, uri)).toBeUndefined()
    // Repairing the log restores both readers.
    writeFileSync(path, `${record}\n`)
    expect(await call('ticket.ci.log', { key, uri })).toMatchObject({ expired: false, nextCursor: null })
    expect(await ciFailureTail(failed, uri)).toBe('line-a')
  })

  it('pages CI logs at record boundaries with empty files, EOF cursors and multibyte output', async () => {
    // 4096-character records keep each JSONL line well-formed; the multibyte text spans several records and pages.
    const multibyte = '多字节'.repeat(60_000)
    const { key } = await create()
    const { items: [log, empty] } = await recordRun(key,
      { source: 'project', command: command('multibyte-check', ({ out }) => { out(multibyte); out('\n'); return 0 }) },
      { source: 'project', command: command('silent-check') })
    const path = statePath(log.log_uri)
    expect(existsSync(path)).toBe(true)
    const first = await call('ticket.ci.log', { key, uri: log.log_uri })
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(256 * 1024)
    const chunks: { d: string }[] = [...first.chunks]
    let cursor = first.nextCursor
    let pages = 1
    while (cursor !== null) {
      const page = await call('ticket.ci.log', { key, uri: log.log_uri, cursor })
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(256 * 1024)
      chunks.push(...page.chunks)
      cursor = page.nextCursor
      pages++
    }
    expect(pages).toBeGreaterThan(1)
    expect(chunks.map(chunk => chunk.d).join('')).toBe(multibyte + '\n')
    // The cursor at EOF is a valid, empty page; one byte past it is refused.
    const eof = readFileSync(path).length
    expect(await call('ticket.ci.log', { key, uri: log.log_uri, cursor: eof })).toEqual({ chunks: [], nextCursor: null, expired: false })
    await expect(call('ticket.ci.log', { key, uri: log.log_uri, cursor: eof + 1 })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
    // A cursor inside a record, not at a boundary, is refused.
    await expect(call('ticket.ci.log', { key, uri: log.log_uri, cursor: 5 })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
    // An empty log is a single non-expired empty page.
    expect(statSync(statePath(empty.log_uri)).size).toBe(0)
    expect(await call('ticket.ci.log', { key, uri: empty.log_uri })).toEqual({ chunks: [], nextCursor: null, expired: false })
    // Symlink and path-substitution attempts are refused.
    rmSync(path)
    writeFileSync(join(root, 'outside.jsonl'), '{}\n')
    symlinkSync(join(root, 'outside.jsonl'), path)
    await expect(call('ticket.ci.log', { key, uri: log.log_uri })).rejects.toMatchObject({ data: { code: 'invalid_ci_log' } })
    await expect(call('ticket.ci.log', { key, uri: log.log_uri.replace(/\d+-\d+\.jsonl$/, '../../' + log.log_uri.split('/').at(-1)) })).rejects.toMatchObject({ data: { code: 'invalid_ci_log' } })
    await expect(call('ticket.ci.log', { key, uri: log.log_uri.replace(/\d+-\d+\.jsonl$/, '9-9.jsonl') })).rejects.toMatchObject({ data: { code: 'invalid_ci_log' } })
  })

  it('matches repeated CI commands to their own occurrence in history and the running view', async () => {
    // The second of the two project occurrences waits, so that the running view can be read.
    let count = 0
    const running = signalled()
    const released = signalled()
    const duplicate = command('repeated-check', async ({ out }) => {
      out(`dup-${++count}\n`)
      if (count === 2) { running.resolve(); await released.promise }
      return 0
    })
    configure('gol', [{ command: duplicate }, { command: duplicate }])
    const { key } = await create()
    expect((await ticket(key)).ci).toMatchObject({ total: 3, items: [{ source: 'ticket', state: 'not_run' }, { source: 'project', state: 'not_run' }, { source: 'project', state: 'not_run' }] })
    const todo = await reviewed(key)
    expect(count).toBe(0)
    const delivery = tick()
    await running.promise
    const view = (await ticket(key)).ci
    expect(view.items.map(item => item.state)).toEqual(['passed', 'passed', 'running'])
    expect(view.items[0]).toMatchObject({ source: 'ticket', phase: 'integration', log_uri: expect.stringMatching(/\/1-0\.jsonl$/) })
    expect(view.items[1]).toMatchObject({ source: 'project', phase: 'integration', log_uri: expect.stringMatching(/\/1-1\.jsonl$/) })
    expect(view.items[2]).toMatchObject({ source: 'project', phase: 'integration', log_uri: expect.stringMatching(/\/1-2\.jsonl$/) })
    expect(view.last).toMatchObject({ phase: 'integration' })
    released.resolve()
    await delivery
    const done = await ticket(key)
    const items = done.ci.items
    expect(items.map(item => item.state)).toEqual(['passed', 'passed', 'passed'])
    // Each occurrence resolves to its own result with its own log, not the first match.
    expect(new Set(items.map(item => item.log_uri)).size).toBe(3)
    expect(items[0].log_uri).toBe(view.items[0].log_uri)
    expect(items[1].log_uri).toBe(view.items[1].log_uri)
    expect(items[2]).toMatchObject({ source: 'project', phase: 'integration', log_uri: expect.stringMatching(/\/1-2\.jsonl$/) })
    // The history keeps both occurrences in order.
    expect(done.meta!.ci_runs!.at(-1)!.items.map(item => item.log_uri)).toEqual(items.map(item => item.log_uri))
    expect(todo.worktree_path).toBeTruthy()
  })
})
