// Source: Unified Bot, Worker, Messaging and Review Architecture §3 (Wave 2, external Pi sessions).
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { DEFAULT_PI_SESSION_TIMEOUT_MS, type WrenyardServiceConfig } from '../lib/config/types.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { parseReviewerReport, readReviewerOutcome, type ReviewFocus } from '../lib/daemon/execution/ticket-reviewer.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { TicketSessionEventOptions } from '../lib/protocol/methods/ticket-session.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { externalSessions } from './external-session-fixture.ts'
import { fixedBudget } from './resource-fixtures.ts'
import { workspaceHash } from '@wrenyard/paths'

// The model adapter is the only nondeterministic boundary. The script records every launch and
// selects a scenario from the model name while the production runtime, extensions and files stay real.
//   ok/*         a session record, streamed assistant text, exit 0
//   report/*     a fenced JSON reviewer report, exit 0
//   hold/*       a partial answer, then a wait for the fixture's `release` file, then exit 0
//   fail-early/* an error record without any assistant output, exit 1
//   fail-late/*  assistant text first, then an error, exit 1
//   hang/*       a grandchild in the same process group, never exits
const SCRIPT = String.raw`
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')
const { setTimeout: delay } = require('node:timers/promises')
const { join } = require('node:path')
const argv = process.argv.slice(2)
const env = process.env
const root = env.SESSION_FIXTURE
const arg = name => argv[argv.indexOf(name) + 1]
const model = arg('--model')
const scenario = model.split('/')[0]
const prompt = argv.at(-1)
const resume = argv.includes('--session') ? arg('--session') : undefined
const sessionId = resume || 'pi-session-' + scenario + '-' + process.pid
const emit = record => console.log(JSON.stringify(record))
const log = (file, record) => fs.appendFileSync(join(root, file), JSON.stringify(record) + '\n')
const message = (content, stopReason) => ({ role: 'assistant', content, stopReason })
const text = value => ({ type: 'text', text: value })
// Like pi, keep the session where it is told to, and store the header and each message as it completes.
const sessionDir = argv.includes('--session-dir') ? arg('--session-dir') : env.PI_CODING_AGENT_SESSION_DIR
const stored = resume && sessionDir && fs.existsSync(sessionDir) ? fs.readdirSync(sessionDir).find(name => name.endsWith('_' + resume + '.jsonl')) : undefined
const sessionFile = sessionDir && join(sessionDir, stored || new Date().toISOString().replace(/[:.]/g, '-') + '_' + sessionId + '.jsonl')
let serial = 0
const store = entry => fs.appendFileSync(sessionFile, JSON.stringify({ type: 'message', id: 'e' + ++serial, parentId: null, timestamp: new Date().toISOString(), message: { timestamp: Date.now(), ...entry } }) + '\n')
const say = entry => { emit({ type: 'message_end', message: entry }); if (sessionFile) store(entry) }
const hooks = new Map()
async function run() {
  log('argv.jsonl', { argv, cwd: process.cwd(), keys: Object.keys(env) })
  const extension = argv.find(arg => arg.endsWith('.budget.mjs'))
  if (extension) {
    const { default: register } = await import(pathToFileURL(extension).href)
    register({ on: (name, handler) => hooks.set(name, handler), sendUserMessage: (value, options) => log('steer.jsonl', { value, options }) })
  }
  const instructions = argv.find(arg => arg.endsWith('.instructions.mjs'))
  if (instructions) {
    const { default: register } = await import(pathToFileURL(instructions).href)
    const tools = {}
    register({ registerTool: tool => { tools[tool.name] = tool } })
    const call = (id, name) => tools.instruction.execute(id, { name }).then(r => r.content[0].text, e => 'error: ' + e.message)
    log('instruction.jsonl', { release: await call('1', 'release'), other: await call('2', 'other-project') })
  }
  emit({ type: 'session', id: sessionId, version: 3, cwd: process.cwd(), scope: env.WRENYARD_SCOPE })
  if (sessionFile && !stored) {
    fs.mkdirSync(sessionDir, { recursive: true })
    fs.appendFileSync(sessionFile, JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() }) + '\n')
  }
  if (sessionFile) store({ role: 'user', content: [text(prompt)] })
  emit({ type: 'agent_start' })
  if (scenario === 'hang') { spawnGrandchild(); return setInterval(() => {}, 1000) }
  if (scenario === 'hold') { emit({ type: 'message_update', message: message([text('working')], 'stop') }); while (!fs.existsSync(join(root, 'release'))) await delay(20) }
  const calls = Array.from({ length: fs.existsSync(join(root, 'calls')) ? Number(fs.readFileSync(join(root, 'calls'), 'utf8')) : 0 }, (_, i) => ({ type: 'toolCall', name: 'read', id: String(i + 1) }))
  if (calls.length) {
    const request = message([text('Partial findings.'), ...calls], 'toolUse')
    say(request)
    hooks.get('message_end')({ message: request })
    for (const { id } of calls) {
      const decision = hooks.get('tool_call')({ toolCallId: id })
      if (!decision?.block) log('reads.jsonl', { read: Number(id) })
      emit({ type: 'tool_execution_start', toolCallId: id })
      if (decision?.terminate) return setInterval(() => {}, 1000)
    }
  }
  if (scenario === 'fail-early') {
    say({ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'upstream 503 for ' + model })
    emit({ type: 'agent_end', messages: [] })
    process.exitCode = 1
    return
  }
  if (scenario === 'fail-late') {
    emit({ type: 'message_update', message: message([text('partial answer')], 'stop') })
    emit({ type: 'error', message: 'stream interrupted' })
    process.exitCode = 1
    return
  }
  const focus = (/^Review focus: (\w+)/m.exec(prompt) || [])[1] || 'code'
  const report = { focus, verdict: 'pass', findings: [], summary: focus + ' verified the candidate' }
  const answer = scenario === 'report' ? '\x60\x60\x60json\n' + JSON.stringify(report) + '\n\x60\x60\x60' : 'hello from ' + model
  say(message([text(answer)], 'stop'))
  emit({ type: 'agent_end', messages: [] })
}
function spawnGrandchild() {
  const { spawn } = require('node:child_process')
  spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
}
run().catch(error => { console.error(error); process.exitCode = 1 })
`

type Launch = { argv: string[]; cwd: string; keys: string[] }
const poll = { timeout: 10_000, interval: 25 }
let root: string, workspace: string, checkout: string, budget: Awaited<ReturnType<typeof fixedBudget>>, runtime: PiRuntimeService
let tickets: TicketRouterService, rpc: RpcRouter, sessions: ReturnType<typeof externalSessions>, config: WrenyardServiceConfig
let release: boolean

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'external-pi-session-')))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  release = false
  mkdirSync(workspace)
  const project = join(workspace, 'projects', 'sample')
  mkdirSync(project, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main', checkout])
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'init'], { cwd: checkout })
  writeFileSync(join(project, 'sample.fmproj'), JSON.stringify({ name: 'sample', description: 'Sample', hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  writeFileSync(join(root, 'pi'), `#!${process.execPath}\n${SCRIPT}\n`, { mode: 0o700 })
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  config = normalizeWrenyardServiceConfig({ models: {
    default: { model: 'ok/default', reasoningEffort: 'medium' },
    worker: { model: 'ok/worker', reasoningEffort: 'high', vision: true },
    reviewer: { model: 'report/reviewer', reasoningEffort: 'low' },
  } }, { configDir: root })
  budget = await fixedBudget(2)
  runtime = new PiRuntimeService({ readConfig: () => config, budget, resolveExecutable: async () => join(root, 'pi'),
    env: { PATH: process.env.PATH, SESSION_FIXTURE: root, WRENYARD_STATE_HOME: join(root, 'state') } })
  tickets = new TicketRouterService(workspace, () => config, budget, runtime)
  sessions = externalSessions(workspace, runtime, () => config)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, tickets, runtime, () => config, undefined, sessions)
  await runtime.recoverOrphans()
})

afterEach(async () => {
  release = true
  await tickets?.stop()
  await runtime?.shutdown()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(root, { recursive: true, force: true })
})

const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const list = (key: string) => call('ticket.session.list', { key })
const start = (key: string, message: string, role: 'worker' | 'reviewer' = 'worker', focus?: ReviewFocus) =>
  call('ticket.session.start', { key, message, role, ...(focus && { focus }) })
const page = (key: string, sessionId: string, options: TicketSessionEventOptions = {}) => call('ticket.session.events', { key, sessionId, ...options })
const argv = (): Launch[] => existsSync(join(root, 'argv.jsonl')) ? readFileSync(join(root, 'argv.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
const lines = (file: string) => existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1]

async function ticket() {
  const { key } = await call('ticket.create', { title: 'Export the caption', description: 'Export the preview caption.', project: 'sample',
    spec_tests: [{ feature: 'Export', rule: 'caption', example: 'The caption is exported', kind: 'example', status: 'pending', command: 'true' }] })
  const tree = await tickets.engine.projects.createWorktree('sample')
  await call('ticket.update', { key, worktree_id: tree.worktree_id })
  await call('ticket.transition', { key, to: 'in_progress' })
  return { key, tree }
}
const refOf = async (key: string, sessionId: string) => (await list(key)).find(ref => ref.sessionId === sessionId)!
const settled = async (key: string, sessionId: string, status = 'completed') => {
  await expect.poll(async () => (await refOf(key, sessionId)).status, poll).toBe(status)
  return refOf(key, sessionId)
}
interface ReportedReview { id: string; kind: 'reviewer.reported'; report: { focus?: string; summary: string } }

/** Every `reviewer.reported` trigger the ticket Bot received so far, in the order its turns read them. */
const reported = () => argv()
  .filter(launch => flag(launch.argv, '--model') === 'ok/default' && launch.argv.at(-1)?.startsWith('[ticket-trigger-batch '))
  .flatMap(launch => (JSON.parse(launch.argv.at(-1)!.split('\n')[1]) as { triggers: { id: string; kind: string; report?: { focus?: string; summary?: string } }[] }).triggers)
  .filter((trigger): trigger is ReportedReview => trigger.kind === 'reviewer.reported' && !!trigger.report?.summary)

/** Waits until the session's Pi run has written its first record, so its launch arguments and lease are observable. */
const running = async (key: string, sessionId: string) => {
  await expect.poll(async () => (await page(key, sessionId)).events.length, poll).toBeGreaterThan(0)
}

describe('External Pi sessions', () => {
  it('runs a coding Worker and a read-only reviewer through one interface, each on its own role model and in its own lease pool', async () => {
    config = normalizeWrenyardServiceConfig({ models: {
      default: { model: 'ok/default' }, worker: { model: 'hold/worker', reasoningEffort: 'high', vision: true }, reviewer: { model: 'hold/reviewer', reasoningEffort: 'low' },
    } }, { configDir: root })
    const { key, tree } = await ticket()
    // Instructions of this project and of another one: only the former reaches the coding Worker and the reviewer.
    mkdirSync(join(workspace, 'instructions'))
    writeFileSync(join(workspace, 'instructions', 'release' + '.md'), '---\ndescription: How to release\n---\n# Release\nCopy release.txt to published.txt.\n')
    writeFileSync(join(workspace, 'instructions', 'foreign' + '.md'), '---\nprojects: [other]\n---\n# Foreign\nNever shown.\n')
    const worker = await start(key, 'Implement the caption export', 'worker')
    const reviewer = await start(key, 'Verify the caption export against the acceptance criteria.', 'reviewer', 'code')
    await running(key, worker.sessionId)
    await running(key, reviewer.sessionId)
    expect(budget.snapshot().pools).toMatchObject({ 'pi-worker': { active: 1 }, reviewer: { active: 1 } })

    const workerLaunch = argv().find(launch => flag(launch.argv, '--model') === 'hold/worker')!
    const reviewerLaunch = argv().find(launch => flag(launch.argv, '--model') === 'hold/reviewer')!
    expect(argv()).toHaveLength(2)
    expect(workerLaunch.cwd).toBe(tree.path)
    expect(flag(workerLaunch.argv, '--model')).toBe('hold/worker')
    expect(flag(workerLaunch.argv, '--thinking')).toBe('high')
    expect(workerLaunch.argv.some(arg => arg.endsWith('.vision.mjs'))).toBe(true)
    // A coding session runs its shell through the managed bash gateway, with the same tool set as the Router's Worker.
    expect(flag(workerLaunch.argv, '--tools')).toBe('read,bash,edit,write,grep,find,ls,instruction')
    expect(workerLaunch.argv.some(arg => arg.endsWith('managed-bash.mjs'))).toBe(true)
    const index = '## Instructions\nCall the `instruction` tool with the instruction name only when its description matches the current task.\n(none)'
    expect(flag(workerLaunch.argv, '--append-system-prompt')).toContain(index)
    expect(workerLaunch.argv.at(-1)).not.toContain('## Instructions')
    expect(workerLaunch.argv.join('\n')).not.toContain('Never shown.')
    expect(workerLaunch.argv.join('\n')).not.toContain(join(workspace, 'instructions'))
    expect(workerLaunch.argv).toContain('--no-skills')
    expect(workerLaunch.argv.some(arg => arg.endsWith('.instructions.mjs'))).toBe(true)
    expect(workerLaunch.keys).not.toContain('WRENYARD_SKILL_FILES')
    expect(workerLaunch.keys).toEqual(expect.arrayContaining(['WRENYARD_BASH_URL', 'WRENYARD_BASH_TOKEN', 'WRENYARD_EVIDENCE_DIR']))
    // A new coding session is told the worktree state first; its instruction follows.
    expect(workerLaunch.argv.at(-1)).toMatch(/^## Workspace & Worktree Live State\n[\s\S]*\nImplement the caption export$/)
    expect(reviewerLaunch.cwd).toBe(tree.path)
    expect(flag(reviewerLaunch.argv, '--model')).toBe('hold/reviewer')
    expect(flag(reviewerLaunch.argv, '--thinking')).toBe('low')
    expect(flag(reviewerLaunch.argv, '--tools')).toBe('read,grep,find,ls,instruction')
    expect(reviewerLaunch.argv.some(arg => arg.endsWith('.instructions.mjs'))).toBe(true)
    expect(flag(reviewerLaunch.argv, '--append-system-prompt')).toContain('about 40 tool calls')
    expect(flag(reviewerLaunch.argv, '--append-system-prompt')).toContain('hard limit for this review is 200 tool calls')
    expect(reviewerLaunch.argv).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp', '--no-skills', '--no-context-files']))
    expect(reviewerLaunch.argv.some(arg => arg.endsWith('.budget.mjs'))).toBe(true)
    expect(reviewerLaunch.argv.some(arg => arg.endsWith('managed-bash.mjs'))).toBe(false)
    expect(reviewerLaunch.keys).not.toContain('WRENYARD_BASH_URL')
    expect(reviewerLaunch.argv).not.toContain('--no-session')
    expect(reviewerLaunch.argv).toContain('--session-dir')
    expect(reviewerLaunch.argv.at(-1)).toContain('Verify the caption export against the acceptance criteria.')
    expect(reviewerLaunch.keys).not.toContain('WRENYARD_EVIDENCE_DIR')
    expect(await list(key)).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: worker.sessionId, kind: 'worker', status: 'running', model: 'hold/worker' }),
      expect.objectContaining({ sessionId: reviewer.sessionId, kind: 'reviewer', focus: 'code', status: 'running', model: 'hold/reviewer' }),
    ]))
    // The board stores only the original session fields.
    expect((await call('ticket.get', { key })).sessions).toEqual((await list(key)).map(({ round, toolCalls, elapsedMs, ...ref }) => ref))
    expect(lines('instruction.jsonl')).toEqual(expect.arrayContaining([
      { release: 'error: Unknown or unapproved instruction. Use a name from the instruction index.', other: 'error: Unknown or unapproved instruction. Use a name from the instruction index.' },
      { release: 'error: Unknown or unapproved instruction. Use a name from the instruction index.', other: 'error: Unknown or unapproved instruction. Use a name from the instruction index.' },
    ]))

    release = true
    writeFileSync(join(root, 'release'), '')
    await settled(key, worker.sessionId)
    await settled(key, reviewer.sessionId)
    await expect.poll(() => budget.snapshot().pools, poll).toMatchObject({ 'pi-worker': { active: 0 }, reviewer: { active: 0 } })
  })

  it('reports a pre-output failure on the role model even with legacy settings', async () => {
    config = normalizeWrenyardServiceConfig({ models: { default: { model: 'ok/default' },
      worker: { model: 'fail-early/worker', reasoningEffort: 'high', fallback: { model: 'ok/fallback', reasoningEffort: 'low' } },
      reviewer: { model: 'report/reviewer' } } }, { configDir: root })
    const { key } = await ticket()
    const ref = await settled(key, (await start(key, 'Implement the caption export', 'worker')).sessionId, 'failed')
    expect(ref).toMatchObject({ model: 'fail-early/worker', status: 'failed' })
    expect(argv().map(launch => [flag(launch.argv, '--model'), flag(launch.argv, '--thinking')])).toEqual([['fail-early/worker', 'high']])
  })

  it('resumes a coding Worker and a read-only reviewer on their Pi session IDs through the same send call', async () => {
    const { key } = await ticket()
    const worker = await start(key, 'Implement the caption export', 'worker')
    const reviewer = await start(key, 'Verify the caption export.', 'reviewer', 'code')
    const [workerDone, reviewerDone] = await Promise.all([settled(key, worker.sessionId), settled(key, reviewer.sessionId)])
    expect(workerDone.piSessionId).toBeTruthy()
    expect(reviewerDone.piSessionId).toBeTruthy()
    const firstRound = await sessions.reviewReport(key, reviewer.sessionId)
    expect(firstRound).toMatchObject({ report: { focus: 'code', verdict: 'pass', findings: [], summary: 'code verified the candidate' } })
    writeFileSync(join(root, 'release'), '')
    release = true

    expect(await call('ticket.session.send', { key, sessionId: worker.sessionId, message: 'Continue' })).toMatchObject({ sessionId: worker.sessionId, status: 'running' })
    await settled(key, worker.sessionId)
    const resumedWorker = argv().find(launch => launch.argv.at(-1) === 'Continue')!.argv
    expect(resumedWorker.slice(-4)).toEqual(['--session', workerDone.piSessionId, '-p', 'Continue'])
    expect(flag(resumedWorker, '--tools')).toBe('read,bash,edit,write,grep,find,ls,instruction')
    expect(await call('ticket.session.send', { key, sessionId: reviewer.sessionId, message: 'Check the caption again.' })).toMatchObject({ sessionId: reviewer.sessionId, status: 'running' })
    await settled(key, reviewer.sessionId)
    const resumedReviewer = argv().find(launch => launch.argv.at(-1)?.endsWith('Check the caption again.'))!.argv
    expect(resumedReviewer).toContain('--session')
    expect(flag(resumedReviewer, '--session')).toBe(reviewerDone.piSessionId)
    expect(flag(resumedReviewer, '--tools')).toBe('read,grep,find,ls,instruction')
    expect(resumedReviewer).not.toContain('--no-session')
    // Both runs of the reviewer session continue the one session pi stored for it, behind one header: the prompt and the reply of each round.
    const events = (await page(key, reviewer.sessionId)).events
    expect(events.map(event => event.type)).toEqual(['session', 'message', 'message', 'message', 'message'])
    expect(events.slice(1).map(event => (event.message as { role: string }).role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(await list(key)).toHaveLength(2)
    expect(await refOf(key, reviewer.sessionId)).toMatchObject({ kind: 'reviewer', focus: 'code', status: 'completed' })
  })

  it('reads the event stream of either role and interrupts a running session', async () => {
    config = normalizeWrenyardServiceConfig({ models: { default: { model: 'ok/default' }, worker: { model: 'hold/worker' }, reviewer: { model: 'hold/reviewer' } } }, { configDir: root })
    const { key } = await ticket()
    const other = await call('ticket.create', { title: 'Unrelated' })
    await call('ticket.transition', { key: other.key, to: 'in_progress' })
    const worker = await start(key, 'Keep working', 'worker')
    const reviewer = await start(key, 'Keep reviewing.', 'reviewer', 'alignment')
    // Source: pi native session transcript spec, section 6.3. A running session shows the turn in progress behind what Pi has stored.
    const workerEvents = async () => (await page(key, worker.sessionId)).events
    await expect.poll(async () => (await workerEvents()).at(-1), poll).toMatchObject({ type: 'message_update', provisional: true,
      message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } })
    expect((await workerEvents())[1]).toMatchObject({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: expect.stringContaining('Keep working') }] } })
    expect(argv().find(launch => flag(launch.argv, '--model') === 'hold/worker')!.keys).toContain('WRENYARD_SCOPE')
    await expect.poll(async () => (await page(key, reviewer.sessionId, { direction: 'backward', view: 'transcript' })).events.some(event => event.type === 'message_update'), poll).toBe(true)
    for (const method of ['events', 'interrupt', 'send'] as const) {
      const params = { key: other.key, sessionId: worker.sessionId, ...(method === 'send' ? { message: 'Wrong ticket' } : {}) }
      await expect(call(`ticket.session.${method}`, params)).rejects.toMatchObject({ data: { code: 'session_not_found' } })
    }
    await expect(call('ticket.session.send', { key, sessionId: worker.sessionId, message: 'Overlap' })).rejects.toMatchObject({ data: { code: 'session_running' } })
    expect(await call('ticket.session.interrupt', { key, sessionId: worker.sessionId })).toMatchObject({ status: 'interrupted', piSessionId: expect.any(String) })
    expect(await refOf(key, reviewer.sessionId)).toMatchObject({ status: 'running' })
    await expect(call('ticket.session.interrupt', { key, sessionId: worker.sessionId })).rejects.toMatchObject({ data: { code: 'session_not_running' } })
    expect(await call('ticket.session.interrupt', { key, sessionId: reviewer.sessionId })).toMatchObject({ status: 'interrupted' })
    // An interrupted session resumes on the same Pi session ID.
    writeFileSync(join(root, 'release'), '')
    release = true
    await call('ticket.session.send', { key, sessionId: worker.sessionId, message: 'Continue' })
    await settled(key, worker.sessionId)
    expect(argv().find(launch => launch.argv.at(-1) === 'Continue')!.argv).toContain('--session')
  })

  it('applies the two-hour default work timeout to every external Pi session and follows the configured limit or its alias', async () => {
    expect(DEFAULT_PI_SESSION_TIMEOUT_MS).toBe(7_200_000)
    expect(tickets.piSessionTimeoutMs).toBe(DEFAULT_PI_SESSION_TIMEOUT_MS)
    const launched = vi.spyOn(runtime, 'launch')
    const { key } = await ticket()
    await start(key, 'Implement the caption export', 'worker')
    await start(key, 'Verify the caption export.', 'reviewer', 'code')
    const sessionsLaunched = () => launched.mock.calls.filter(([spec]) => spec.owner?.kind !== 'ticket-bot')
    await expect.poll(() => sessionsLaunched().length, poll).toBe(2)
    expect(sessionsLaunched().map(([spec]) => [spec.role, spec.timeoutMs])).toEqual([['worker', 7_200_000], ['reviewer', 7_200_000]])
    await Promise.all((await list(key)).map(ref => settled(key, ref.sessionId)))

    const normalize = (router: unknown) => normalizeWrenyardServiceConfig({ router }, { configDir: root }).router
    expect(normalize({})).toBeUndefined()
    expect(normalize({ workerTimeoutMs: 5_400_000 })).toEqual({ workerTimeoutMs: 5_400_000 })
    expect(normalize({ sessionTimeoutMs: 6_000_000 })).toEqual({ workerTimeoutMs: 6_000_000 })
    expect(normalize({ workerTimeoutMs: 1, sessionTimeoutMs: 6_000_000 })).toEqual({ workerTimeoutMs: 1 })

    // The limit ends a reviewer that exceeds it; no shorter reviewer-specific limit remains.
    config = normalizeWrenyardServiceConfig({ router: { workerTimeoutMs: 400 }, models: { default: { model: 'ok/default' }, reviewer: { model: 'hang/reviewer' } } }, { configDir: root })
    const slow = await start(key, 'Review forever.', 'reviewer', 'code')
    await settled(key, slow.sessionId, 'failed')
    expect(await sessions.reviewReport(key, slow.sessionId)).toMatchObject({ error: expect.stringContaining('只读核查超过') })
  })

  // Owner Bot ruling of 2026-12-06, spec §3.3: only external Pi sessions get the two-hour budget.
  it('keeps the ticket channel Bot turn at thirty minutes while coding Workers and reviewers run for two hours', async () => {
    config = normalizeWrenyardServiceConfig({ router: { workerTimeoutMs: 7_200_000 }, models: {
      default: { model: 'ok/default' }, worker: { model: 'ok/worker' }, reviewer: { model: 'report/reviewer' } } }, { configDir: root })
    const launched = vi.spyOn(runtime, 'launch')
    const { key } = await ticket()
    await start(key, 'Implement the caption export', 'worker')
    await start(key, 'Verify the caption export.', 'reviewer', 'code')
    const sessionsLaunched = () => launched.mock.calls.filter(([spec]) => spec.owner?.kind !== 'ticket-bot')
    await expect.poll(() => sessionsLaunched().length, poll).toBe(2)
    expect(sessionsLaunched().map(([spec]) => [spec.role, spec.timeoutMs])).toEqual([['worker', 7_200_000], ['reviewer', 7_200_000]])
    await Promise.all((await list(key)).map(ref => settled(key, ref.sessionId)))

    // The ticket channel Bot that assesses these sessions launches with its own, unchanged turn limit.
    expect(tickets.piSessionTimeoutMs).toBe(7_200_000)
    expect(tickets.botTimeoutMs).toBe(1_800_000)
    const reply = await call('ticket.chat.send', { key, message: 'Summarize the sessions.' })
    expect(reply.authorKind).toBe('bot')
    const bot = launched.mock.calls.map(([spec]) => spec).find(spec => spec.owner?.kind === 'ticket-bot')
    expect(bot?.timeoutMs).toBe(1_800_000)
  })

  it('reads the ticket channel Bot turn limit from router.botTimeoutMs and falls back to thirty minutes for an invalid value', () => {
    config = normalizeWrenyardServiceConfig({ router: { botTimeoutMs: 2_400_000 } }, { configDir: root })
    expect(config.router).toEqual({ botTimeoutMs: 2_400_000 })
    expect(tickets.botTimeoutMs).toBe(2_400_000)

    const warn = vi.fn()
    for (const botTimeoutMs of [0, -1, 1.5, '600000', null]) {
      config = normalizeWrenyardServiceConfig({ router: { botTimeoutMs } }, { configDir: root, warn })
      expect(config.router, String(botTimeoutMs)).toBeUndefined()
      expect(tickets.botTimeoutMs, String(botTimeoutMs)).toBe(1_800_000)
    }
    expect(warn).toHaveBeenCalledTimes(5)
    expect(warn).toHaveBeenLastCalledWith('router.botTimeoutMs is invalid; the default ticket Bot turn timeout applies')

    // Neither limit leaks into the other: the sessions follow workerTimeoutMs, the Bot turn follows botTimeoutMs.
    config = normalizeWrenyardServiceConfig({ router: { workerTimeoutMs: 7_200_000, botTimeoutMs: 900_000 } }, { configDir: root })
    expect(config.router).toEqual({ workerTimeoutMs: 7_200_000, botTimeoutMs: 900_000 })
    expect([tickets.piSessionTimeoutMs, tickets.botTimeoutMs]).toEqual([7_200_000, 900_000])
    config = normalizeWrenyardServiceConfig({ router: { botTimeoutMs: 900_000 } }, { configDir: root })
    expect([tickets.piSessionTimeoutMs, tickets.botTimeoutMs]).toEqual([7_200_000, 900_000])
  })

  it('files a structured report on success and a concerns report naming the failure otherwise', async () => {
    const { key } = await ticket()
    const passed = await start(key, 'Verify the caption export.', 'reviewer', 'code')
    await settled(key, passed.sessionId)
    expect(await sessions.reviewReport(key, passed.sessionId)).toMatchObject({ report: { focus: 'code', verdict: 'pass', findings: [], summary: 'code verified the candidate' } })

    config = normalizeWrenyardServiceConfig({ models: { default: { model: 'ok/default' }, reviewer: { model: 'fail-late/reviewer' } } }, { configDir: root })
    const failed = await start(key, 'Verify the caption export.', 'reviewer', 'evidence')
    await settled(key, failed.sessionId, 'failed')
    expect(await sessions.reviewReport(key, failed.sessionId)).toMatchObject({
      report: { focus: 'evidence', verdict: 'concerns', findings: [] }, error: expect.stringContaining('stream interrupted') })
  })

  it('stops a reviewer on an aborted signal without filing a report, so a later round resumes it', async () => {
    config = normalizeWrenyardServiceConfig({ models: { default: { model: 'ok/default' }, reviewer: { model: 'hold/reviewer' } } }, { configDir: root })
    const { key } = await ticket()
    const controller = new AbortController()
    const ref = await sessions.start(key, { message: 'Verify the caption export.', role: 'reviewer', focus: 'code', signal: controller.signal })
    await running(key, ref.sessionId)
    const pending = sessions.reviewReport(key, ref.sessionId)!
    controller.abort()
    expect(await pending).toMatchObject({ error: expect.any(String) })
    await settled(key, ref.sessionId, 'interrupted')
    // No report reached the disk: the next dispatch re-runs the review instead of reporting a failure.
    expect(await sessions.reviewReport(key, ref.sessionId)).toBeUndefined()
  })

  it('gracefully wraps up a reviewer when a parallel batch exceeds its tool-call budget', async () => {
    config = normalizeWrenyardServiceConfig({ router: { reviewerMaxToolCalls: 2 }, models: { default: { model: 'ok/default' }, reviewer: { model: 'hold/reviewer' } } }, { configDir: root })
    writeFileSync(join(root, 'calls'), '12')
    const { key } = await ticket()
    const slot = budget.tryAcquire('pi-worker', { class: 'worker' })!
    try {
      const ref = await start(key, 'Verify the caption export.', 'reviewer', 'code')
      await running(key, ref.sessionId)
      expect(budget.snapshot().pools).toMatchObject({ 'pi-worker': { active: 1 }, reviewer: { active: 1 } })
      const reviewerLaunch = argv().find(launch => flag(launch.argv, '--model') === 'hold/reviewer')!
      expect(flag(reviewerLaunch.argv, '--append-system-prompt')).toContain('about 40 tool calls')
      expect(flag(reviewerLaunch.argv, '--append-system-prompt')).toContain('hard limit for this review is 2 tool calls')
      release = true
      writeFileSync(join(root, 'release'), '')
      // The extension blocks the excess calls and steers the reviewer to its final report. Pi stays alive
      // so the reviewer can finish the report after the parallel batch has been rejected.
      await expect.poll(async () => (await refOf(key, ref.sessionId)).status, poll).toBe('completed')
      expect(lines('reads.jsonl').map(row => row.read)).toEqual([1, 2])
      expect(lines('steer.jsonl')).toEqual([{ value: expect.stringContaining('final report immediately'), options: { deliverAs: 'steer' } }])
      expect(await sessions.reviewReport(key, ref.sessionId)).toMatchObject({
        report: { focus: 'code', verdict: 'concerns', findings: [], summary: 'hello from hold/reviewer' },
      })
      await expect.poll(() => reported().length, poll).toBe(1)
      expect(reported()[0].report).toMatchObject({ focus: 'code', verdict: 'concerns', summary: 'hello from hold/reviewer' })
      await expect.poll(() => budget.snapshot().pools.reviewer.active, poll).toBe(0)
    } finally { slot.release() }
  })

  it('returns every round of a reviewer session to the ticket channel, also for a round started through ticket.session.send', async () => {
    const { key } = await ticket()
    const ref = await start(key, 'Verify the caption export.', 'reviewer', 'code')
    await settled(key, ref.sessionId)
    await expect.poll(() => reported().length, poll).toBe(1)
    const [first] = reported()
    expect(first.id).toBe(`${ref.sessionId}@${(await sessions.reviewReport(key, ref.sessionId))!.run}`)
    expect(first.report).toMatchObject({ focus: 'code', verdict: 'pass', summary: 'code verified the candidate' })

    // The next round answers with another model, so its report differs from the first one and reaches the channel as its own trigger.
    config = normalizeWrenyardServiceConfig({ models: { default: { model: 'ok/default' }, reviewer: { model: 'ok/reviewer-again' } } }, { configDir: root })
    await call('ticket.session.send', { key, sessionId: ref.sessionId, message: 'Verify the caption export once more.' })
    await settled(key, ref.sessionId)
    await expect.poll(() => reported().length, poll).toBe(2)
    const second = reported()[1]
    expect(second.id).not.toBe(first.id)
    expect(second.id).toBe(`${ref.sessionId}@${(await sessions.reviewReport(key, ref.sessionId))!.run}`)
    expect(second.report).toMatchObject({ focus: 'code', verdict: 'concerns', summary: 'hello from ok/reviewer-again' })
    expect(await list(key)).toHaveLength(1)
    expect(await sessions.undeliveredReviews(key)).toEqual([])
  })

  const reviewerCwds = () => argv().filter(launch => flag(launch.argv, '--model') === 'report/reviewer').map(launch => launch.cwd)
  const filedReports = (key: string) => {
    const dir = join(root, 'state', 'ticket-sessions', workspaceHash(workspace), key)
    return existsSync(dir) ? readdirSync(dir, { recursive: true }).filter(name => name === 'report.json') : []
  }

  // Source: reported regression of 2026-12-07, Unified Bot, Worker, Messaging and Review Architecture §3.2 (Owner Bot ruling):
  // a reviewer session sets no ticket status precondition. The in_progress guard of working sessions refused it on a
  // backlog Story, and the refusal reached the channel as an empty concerns report.
  it('runs a read-only reviewer on a backlog Story in the project checkout and returns its report to the ticket channel', async () => {
    const { key } = await call('ticket.create', { title: 'Align the caption export', type: 'story', project: 'sample' })
    expect(await call('ticket.get', { key })).toMatchObject({ type: 'story', status: 'backlog', meta: null })
    const ref = await start(key, 'Check the caption plan against the project.', 'reviewer', 'alignment')
    await running(key, ref.sessionId)
    expect(reviewerCwds()).toEqual([checkout])
    expect(await settled(key, ref.sessionId)).toMatchObject({ kind: 'reviewer', focus: 'alignment', status: 'completed' })
    expect(await sessions.reviewReport(key, ref.sessionId)).toMatchObject({ report: { focus: 'alignment', verdict: 'pass', findings: [], summary: 'alignment verified the candidate' } })
    await expect.poll(() => reported().length, poll).toBe(1)
    expect(reported()[0]).toMatchObject({ id: `${ref.sessionId}@${(await sessions.reviewReport(key, ref.sessionId))!.run}`,
      report: { focus: 'alignment', verdict: 'pass', findings: [], summary: 'alignment verified the candidate' } })
    // The review left the Story in planning.
    expect(await call('ticket.get', { key })).toMatchObject({ status: 'backlog', meta: null })
  })

  it('runs a read-only reviewer on a ticket in review or delivered in its held worktree, and in the project checkout once the worktree is released', async () => {
    const { key } = await call('ticket.create', { title: 'Export the caption', project: 'sample' })
    const tree = await tickets.engine.projects.createWorktree('sample')
    await call('ticket.update', { key, worktree_id: tree.worktree_id })
    await call('ticket.transition', { key, to: 'in_progress' })
    await call('ticket.transition', { key, to: 'in_review' })
    const inReview = await start(key, 'Verify the caption export.', 'reviewer', 'code')
    await settled(key, inReview.sessionId)
    // A delivered ticket that keeps its worktree is reviewed there.
    // The settled review already queued the Bot's next round in this process; its admission holds the board for a moment.
    await TicketBoard.mutateAsync(workspace, board => board.move(key, 'done', 'local'), undefined, undefined, undefined, true)
    const delivered = await start(key, 'Verify the delivered caption export.', 'reviewer', 'code')
    await settled(key, delivered.sessionId)
    expect(reviewerCwds()).toEqual([tree.path, tree.path])
    // Once the worktree is released the reviewer reads the project checkout, where the delivered code lives.
    await call('ticket.update', { key, worktree_id: null })
    const released = await start(key, 'Verify the merged caption export.', 'reviewer', 'evidence')
    await settled(key, released.sessionId)
    expect(reviewerCwds()).toEqual([tree.path, tree.path, checkout])
    expect((await list(key)).map(ref => [ref.kind, ref.focus, ref.status])).toEqual([['reviewer', 'code', 'completed'], ['reviewer', 'code', 'completed'], ['reviewer', 'evidence', 'completed']])
    await expect.poll(() => reported().length, poll).toBe(3)
    expect(reported().map(report => [report.id.split('@')[0], report.report.focus])).toEqual([[inReview.sessionId, 'code'], [delivered.sessionId, 'code'], [released.sessionId, 'evidence']])
  })

  // Source: Unified Bot, Worker, Messaging and Review Architecture §3.2: a start refused for a reason of argument or state
  // returns to the caller as an error. Nothing is recorded for it and no report stands in for it in the channel.
  it('returns a refused start to the caller and leaves no session record and no report behind', async () => {
    config = normalizeWrenyardServiceConfig({ models: { default: { model: 'ok/default' }, worker: { model: 'hold/worker' }, reviewer: { model: 'report/reviewer' } } }, { configDir: root })
    const { key } = await ticket()
    // A reviewer without a focus is refused before anything is recorded.
    await expect(start(key, 'Verify the caption export.', 'reviewer')).rejects.toMatchObject({ data: { code: 'invalid_argument' }, message: expect.stringContaining('review focus') })
    expect(await list(key)).toEqual([])
    expect(filedReports(key)).toEqual([])
    // A coding Worker behind the Router’s main Worker is refused the same way.
    const dispatched = await call('ticket.create', { title: 'Export the caption', project: 'sample',
      spec_tests: [{ feature: 'Export', rule: 'caption', example: 'The caption is exported', kind: 'example', status: 'pending', command: 'true' }] })
    expect(await call('router.tick', {})).toMatchObject({ picked_up: [dispatched.key] })
    const main = (await list(dispatched.key)).find(ref => ref.kind === 'router-worker')!
    await running(dispatched.key, main.sessionId)
    await expect(start(dispatched.key, 'A second writer', 'worker')).rejects.toMatchObject({ data: { code: 'session_running' }, message: expect.stringContaining('main Worker is running') })
    expect((await list(dispatched.key)).map(ref => ref.sessionId)).toEqual([main.sessionId])
    // Neither refusal filed a report or reached a ticket channel.
    expect(filedReports(dispatched.key)).toEqual([])
    expect(reported()).toEqual([])
    writeFileSync(join(root, 'release'), '')
    release = true
    await expect.poll(() => runtime.has(main.sessionId), poll).toBe(false)
    await call('router.tick', {})
  })

  it('admits one writer per worktree: the Router’s main Worker blocks Worker sessions while reviewers keep running', async () => {
    config = normalizeWrenyardServiceConfig({ models: { default: { model: 'ok/default' }, worker: { model: 'hold/worker' }, reviewer: { model: 'hold/reviewer' } } }, { configDir: root })
    const rejection = (promise: Promise<unknown>) => promise.then(() => 'started', (error: { data?: { code?: string } }) => error.data?.code)
    // A task the Router dispatches runs its main Worker in the managed worktree.
    const dispatched = await call('ticket.create', { title: 'Export the caption', project: 'sample',
      spec_tests: [{ feature: 'Export', rule: 'caption', example: 'The caption is exported', kind: 'example', status: 'pending', command: 'true' }] })
    const routerKey = dispatched.key
    expect(await call('router.tick', {})).toMatchObject({ picked_up: [routerKey] })
    const main = (await list(routerKey)).find(ref => ref.kind === 'router-worker')!
    await running(routerKey, main.sessionId)
    // While the Router's main Worker holds the worktree, a second writer is refused and told the way back to the Router.
    await expect(start(routerKey, 'A second writer', 'worker')).rejects.toMatchObject({ data: { code: 'session_running' }, message: expect.stringContaining('pi_session op "resume"') })
    await expect(call('ticket.session.send', { key: routerKey, sessionId: main.sessionId, message: 'Continue' })).rejects.toMatchObject({ data: { code: 'session_running' } })
    // A read-only reviewer leases its own pool and shares the worktree without taking the writer's place.
    const reviewer = await start(routerKey, 'Verify the caption export.', 'reviewer', 'code')
    await running(routerKey, reviewer.sessionId)
    expect((await refOf(routerKey, main.sessionId)).status).toBe('running')
    expect((await refOf(routerKey, reviewer.sessionId)).status).toBe('running')
    writeFileSync(join(root, 'release'), '')
    // The Router's Worker exits; the next tick reaps it and records the failed handoff (the fixture commits nothing).
    await expect.poll(() => runtime.has(main.sessionId), poll).toBe(false)
    await call('router.tick', {})
    // Once the Router reaped its Worker the worktree lock is released; the Router still owns the ticket's failed handoff.
    await expect.poll(async () => (await refOf(routerKey, main.sessionId)).status, poll).not.toBe('running')
    expect(await rejection(start(routerKey, 'Write without the Router', 'worker'))).toBe('router_managed')
    await settled(routerKey, reviewer.sessionId)

    // A Worker session started through pi_session holds the worktree alone until it ends; a second writer is refused meanwhile.
    rmSync(join(root, 'release'))
    const { key } = await ticket()
    const writer = await start(key, 'Implement the caption export', 'worker')
    await running(key, writer.sessionId)
    await expect(start(key, 'Another writer', 'worker')).rejects.toMatchObject({ data: { code: 'session_running' }, message: expect.stringContaining('already working in this worktree') })
    await expect(call('ticket.session.send', { key, sessionId: writer.sessionId, message: 'Overlap' })).rejects.toMatchObject({ data: { code: 'session_running' } })
    const beside = await start(key, 'Verify the caption export meanwhile.', 'reviewer', 'code')
    await running(key, beside.sessionId)
    writeFileSync(join(root, 'release'), '')
    await settled(key, writer.sessionId)
    await call('ticket.session.send', { key, sessionId: writer.sessionId, message: 'Continue' })
    await settled(key, writer.sessionId)
    await settled(key, beside.sessionId)
    expect(await rejection(start(key, 'Write after the first session ended', 'worker'))).toBe('started')
    expect((await list(key)).map(ref => [ref.kind, ref.status])).toEqual(expect.arrayContaining([['worker', 'completed'], ['reviewer', 'completed'], ['worker', 'running']]))
  })

  it('preserves the reviewer answer as a concerns summary when the report does not parse', () => {
    const structured = (focus: ReviewFocus) => ({ focus, verdict: 'fail' as const, summary: 'Totals are missing.',
      findings: [{ severity: 'major' as const, file: 'report.ts', line: 18, summary: 'The CSV omits totals.' }],
      criteria: [{ criterion: 'Export totals', status: 'unmet' as const, evidence: 'The serializer emits data rows only.' }] })
    const fence = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```'
    for (const text of ['Plain text with preserved whitespace.\n', '```json\n{unfinished\n```',
      fence({ ...structured('code'), focus: 'evidence' }), fence({ ...structured('code'), verdict: 'unknown' }),
      fence({ ...structured('code'), findings: [{ severity: 'info', summary: 'Detail.' }] }),
      fence({ ...structured('code'), criteria: [{ criterion: 'Example', status: 'unverified' }] })]) {
      expect(parseReviewerReport('code', text)).toEqual({ focus: 'code', verdict: 'concerns', findings: [], summary: text })
    }
    expect(readReviewerOutcome({ ...structured('code'), error: 'stream interrupted', run: 'run-1' })).toEqual({ report: structured('code'), error: 'stream interrupted', run: 'run-1' })
    expect(readReviewerOutcome({ ...structured('code'), focus: 'unknown', run: 'run-1' })).toBeUndefined()
    expect(readReviewerOutcome({ ...structured('code') })).toBeUndefined()
    expect(readReviewerOutcome('not a report')).toBeUndefined()
  })

  // Source: reported regression where a passing reviewer report was filed as concerns without findings because a finding
  // cited a line range, an optional field was null, or the reviewer explained around the fenced block (Review Architecture §3.1).
  it('keeps the verdict and findings of a report whose findings cite line ranges, leave optional fields empty or sit in explained text', () => {
    const ranged = { severity: 'minor', file: 'engine.mts', line: '266-274, 366-383', summary: 'The two loops could share a helper.' }
    const numbered = { severity: 'minor', file: 'store.mts', line: 914, summary: 'A line number stays a number.' }
    const report = { focus: 'code', verdict: 'pass', summary: 'No material defect.', criteria: null,
      findings: [ranged, { severity: 'minor', file: null, line: null, summary: 'The helper name could be shorter.' },
        { severity: 'minor', file: 'store.mts', line: '  ', summary: 'An unspecified line is left out.' },
        { severity: 'minor', file: 'board.mts', line: '1422-1429 (throw 1428)', summary: 'The comment could name the invariant.' }, numbered] }
    const filed = { focus: 'code', verdict: 'pass', summary: 'No material defect.',
      findings: [ranged, { severity: 'minor', summary: 'The helper name could be shorter.' }, { severity: 'minor', file: 'store.mts', summary: 'An unspecified line is left out.' },
        { severity: 'minor', file: 'board.mts', line: '1422-1429 (throw 1428)', summary: 'The comment could name the invariant.' }, numbered] }
    const fence = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```'
    for (const text of [fence(report), 'Evidence is complete. Filing the report.\n\n' + fence(report), fence(report) + '\n\nThat is the final report.',
      fence({ ...report, verdict: 'fail', summary: 'Draft.', findings: [{ severity: 'minor', summary: 'Draft finding.' }] }) + '\n\nFinal answer:\n\n' + fence(report)]) {
      expect(parseReviewerReport('code', text)).toEqual(filed)
    }
    // The filed report reads back with its line references; an answer whose only block is no report keeps its whole text.
    expect(readReviewerOutcome({ ...filed, run: 'run-1' })).toEqual({ report: filed, run: 'run-1' })
    const draft = 'Draft first.\n' + fence({ ...report, verdict: 'unknown' })
    expect(parseReviewerReport('code', draft)).toEqual({ focus: 'code', verdict: 'concerns', findings: [], summary: draft })
  })
})
