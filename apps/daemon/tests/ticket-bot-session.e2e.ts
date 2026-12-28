// Unified Bot and Worker messaging spec, UBW_6a. The pi fixture scripts the model boundary.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { workspaceHash } from '@wrenyard/paths'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'


import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

const pi = String.raw`
const { randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const argv = process.argv.slice(2)
const root = process.env.TICKET_BOT_FIXTURE
const prompt = argv.at(-1)
const emit = record => console.log(JSON.stringify(record))
const idArg = name => argv[argv.indexOf(name) + 1]
async function tool(id, name, args = {}) {
  const response = await fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST',
    headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id, name, arguments: JSON.stringify(args) }) })
  return { status: response.status, text: await response.text() }
}
async function run() {
  if (argv.includes('--tools') && idArg('--tools').startsWith('read,grep,find,ls') && !process.env.WRENYARD_TICKET_BOT_CONTEXT) {
    const focus = /^Review focus: (\w+)/m.exec(prompt)[1]
    const path = /^Fact pack: (.+)$/m.exec(prompt)[1]
    const sections = JSON.parse(fs.readFileSync(path, 'utf8')).sections
    // A review of a verified candidate reads its diff in the fact pack; a review of a ticket that never ran has no diff.
    if (prompt.includes('Verify the preview.') && !sections.diff.content.text.includes('preview.txt')) throw new Error('Missing verified diff')
    const resume = argv.includes('--session') ? idArg('--session') : undefined
    const id = resume || 'pi-review-' + focus
    fs.appendFileSync(join(root, 'reviewers'), JSON.stringify({ focus, tools: idArg('--tools'), cwd: process.cwd(), resume }) + '\n')
    // A real Pi session file: the first round stops on an unanswered read, which a resume repairs before it continues.
    const sessionDir = idArg('--session-dir')
    fs.mkdirSync(sessionDir, { recursive: true })
    if (!resume) fs.writeFileSync(join(sessionDir, '2026-01-01T00-00-00_' + id + '.jsonl'), [
      JSON.stringify({ type: 'session', version: 3, id, cwd: process.cwd() }),
      JSON.stringify({ type: 'message', id: 'question', parentId: null, message: { role: 'user', content: 'Verify the preview.' } }),
      JSON.stringify({ type: 'message', id: 'reading', parentId: 'question', message: { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'text', text: 'Reading the preview.' }, { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'preview.txt' } }] } }),
    ].join('\n') + '\n')
    emit({ type: 'session', id, version: 3, cwd: process.cwd() })
    // The first round of each reviewer waits for the fixture; a resumed round answers at once and says so.
    if (!resume) while (!fs.existsSync(join(root, 'release-reviewers'))) await delay(25)
    const again = prompt.includes('again')
    const report = { focus, verdict: 'pass', findings: [], summary: focus + (again ? ' verified the preview again' : ' verified the preview') }
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '\x60\x60\x60json\n' + JSON.stringify(report) + '\n\x60\x60\x60' }] } })
    return
  }
  if (!process.env.WRENYARD_TICKET_BOT_CONTEXT) {
    // A held Worker stands for a Router round that is still running.
    while (fs.existsSync(join(root, 'hold-worker')) && !fs.existsSync(join(root, 'release-worker'))) await delay(25)
    fs.writeFileSync('preview.txt', 'visible caption\n')
    execFileSync('git', ['add', 'preview.txt'])
    execFileSync('git', ['commit', '-qm', 'feat: add a preview caption'])
    return
  }
  const directory = idArg('--session-dir')
  fs.mkdirSync(directory, { recursive: true })
  const existing = fs.readdirSync(directory).find(name => name.endsWith('.jsonl'))
  const id = existing ? JSON.parse(fs.readFileSync(join(directory, existing), 'utf8').split('\n')[0]).id : randomUUID()
  if (argv.includes('--session') && idArg('--session') !== id) throw new Error('Invalid pi session id')
  const file = join(directory, existing || 'pi_' + id + '.jsonl')
  const session = { type: 'session', id, cwd: process.cwd(), version: 3, timestamp: new Date().toISOString() }
  if (!existing) fs.writeFileSync(file, JSON.stringify(session) + '\n')
  emit(session)
  const rows = () => fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
  let parentId = rows().at(-1).type === 'session' ? null : rows().at(-1).id
  function message(body) {
    const entry = { type: 'message', id: randomUUID(), parentId, message: body }
    parentId = entry.id
    fs.appendFileSync(file, JSON.stringify(entry) + '\n')
  }
  const batch = prompt.startsWith('[ticket-trigger-batch ') ? JSON.parse(prompt.split('\n')[1]) : undefined
  const previous = rows().findLast(row => row.message?.role === 'user' && row.message.content.startsWith('[ticket-trigger-batch '))
  const triggers = batch?.triggers ?? (previous && JSON.parse(previous.message.content.split('\n')[1]).triggers) ?? []
  message({ role: 'user', content: prompt })
  fs.appendFileSync(join(root, 'turns'), JSON.stringify({ id, directory, batch, prompt, model: idArg('--model'), tools: idArg('--tools') }) + '\n')
  if (batch && prompt.includes('Force fallback') && idArg('--model') === 'fixture/primary') {
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'fixture provider unavailable', content: [] } })
    process.exitCode = 1
    return
  }
  if (triggers.some(trigger => trigger.kind === 'worker.finished') && JSON.stringify(batch?.factPack).includes('preview reviewers')) {
    const calls = await Promise.all(['code', 'alignment'].map(focus => tool(focus, 'agent_session', { op: 'start', role: 'reviewer', focus, prompt: 'Verify the preview.' })))
    const third = await tool('third', 'agent_session', { op: 'start', role: 'reviewer', focus: 'code', prompt: 'Verify twice.' })
    const listed = await tool('list', 'agent_session', { op: 'list' })
    fs.writeFileSync(join(root, 'listed-sessions'), listed.text)
    const forbidden = await tool('shell', 'bash', { command: 'true' })
    fs.writeFileSync(join(root, 'launch-results'), JSON.stringify({ calls, third, forbidden }))
  }
  const reviews = triggers.filter(trigger => trigger.kind === 'reviewer.reported')
  const said = triggers.map(trigger => trigger.message?.text).filter(Boolean).join(' ')
  const code = reviews.find(trigger => trigger.report.focus === 'code' && trigger.report.summary === 'code verified the preview')
  // A channel collecting reports only (the fixture's reports-only flag) never asks for another round.
  if (code && !fs.existsSync(join(root, 'reports-only')) && !fs.existsSync(join(root, 'resume-requested'))) {
    // The code reviewer's first report is in: ask the same session for another round.
    const result = await tool('resume', 'agent_session', { op: 'resume', sessionId: code.id, prompt: 'Verify the preview again.' })
    fs.writeFileSync(join(root, 'resume-requested'), JSON.stringify(result))
  }
  if (said.includes('Review before start')) {
    const result = await tool('early', 'agent_session', { op: 'start', role: 'reviewer', focus: 'code', prompt: 'Verify before the ticket starts.' })
    fs.writeFileSync(join(root, 'early-review'), JSON.stringify(result))
  }
  if (said.includes('Refuse the review')) {
    const result = await tool('unfocused', 'agent_session', { op: 'start', role: 'reviewer', prompt: 'Verify without a focus.' })
    fs.writeFileSync(join(root, 'unfocused-review'), JSON.stringify(result))
  }
  if (said.includes('Start a worker session')) {
    const result = await tool('worker', 'agent_session', { op: 'start', role: 'worker', prompt: 'Add the caption.' })
    fs.appendFileSync(join(root, 'worker-sessions'), JSON.stringify(result) + '\n')
  }
  const text = triggers.map(trigger => trigger.message?.text).filter(Boolean).join(' ')
  if (text.includes('Deliver fixture')) {
    const result = await tool('deliver', 'ticket_deliver', { whatChanged: 'Added the caption.', whatVerified: 'Checked the preview.', reason: 'Meets the requirement.' })
    if (result.status !== 200) throw new Error(result.text)
  }
  if (text.includes('Grow context')) fs.writeFileSync(process.env.WRENYARD_TICKET_BOT_CONTEXT, JSON.stringify({ tokens: 7100, contextWindow: 10000, percent: 71 }))
  if (text.includes('Hold this turn') && batch) {
    message({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'inspect', name: 'ticket_inspect', arguments: {} }] })
    await tool('inspect', 'ticket_inspect')
    fs.writeFileSync(join(root, 'held'), id)
    while (!fs.existsSync(join(root, 'release-turn'))) await delay(25)
  }
  const answer = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Processed the ticket triggers.' }] }
  message(answer)
  emit({ type: 'message_end', message: answer })
}
run().catch(error => { console.error(error); process.exitCode = 1 })
`

let root: string, workspace: string, state: string, checkout: string, runtime: AgentExecutor, tickets: TicketRouterService, rpc: RpcRouter
/** Router settings a test changes between Bot turns; the services read the config live. */
let settings: { router?: { maxWorkerRounds?: number } }
const poll = { timeout: 20_000, interval: 100 }
function read<T>(file: string): T { return JSON.parse(readFileSync(file, 'utf8')) }
function lines(file: string) { return existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [] }
const turns = () => lines(join(root, 'turns'))
const channel = (key: string) => join(state, 'ticket-chats', workspaceHash(workspace), key)
const binding = (key: string) => read<{ generation: number; sessionDir: string; piSessionId: string; seededFactPack: number; turn?: { id: string } }>(join(channel(key), 'bot.json'))
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const chat = (key: string, message: string) => call('ticket.chat.send', { key, message })
const idle = (key: string) => expect.poll(() => binding(key).turn, poll).toBeUndefined()

async function start() {
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, ...settings, models: {
    default: { model: 'fixture/primary' }, bots: { model: 'fixture/primary', fallback: { model: 'fixture/fallback' } },
  } }, { configDir: workspace })
  const budget = await fixedBudget()
  runtime = new AgentExecutor({ readConfig: config, budget, resolveExecutable: async () => join(root, 'pi'),
    env: { ...process.env, TICKET_BOT_FIXTURE: root } })
  tickets = new TicketRouterService(workspace, config, budget, runtime)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, tickets, runtime, config)
  await runtime.recoverOrphans()
  await tickets.chat!.reconcile()
}

beforeEach(async () => {
  settings = {}
  root = mkdtempSync(join(tmpdir(), 'ticket-bot-session-'))
  state = join(root, 'state')
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  const project = join(workspace, 'projects', 'sample')
  mkdirSync(project, { recursive: true })
  git(root, 'init', '-q', '-b', 'main', checkout)
  git(checkout, 'config', 'user.name', 'Fixture')
  git(checkout, 'config', 'user.email', 'noreply@example.org')
  git(checkout, 'commit', '-q', '--allow-empty', '-m', 'chore: initialize repository')
  writeFileSync(join(project, 'sample.fmproj'), JSON.stringify({ name: 'sample', description: 'Test project',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  writeFileSync(join(root, 'pi'), `#!${process.execPath}\n${pi}`, { mode: 0o700 })
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi-agent'))
  await start()
})

afterEach(async () => {
  await tickets?.stop()
  await runtime?.shutdown()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it('uses the same pi session for chat, addressed messages and updates, with hash-based deltas', async () => {
  const { key } = await call('ticket.create', { title: 'Track the preview', description: 'Initial requirements' })
  expect(existsSync(channel(key))).toBe(false)
  await chat(key, 'Begin the review discussion')
  await idle(key)
  const first = binding(key)
  expect(first).toMatchObject({ generation: 0, sessionDir: 'pi', seededFactPack: 1 })
  expect(Object.keys(turns()[0].batch.factPack.sections)).toEqual(['ticket', 'thread', 'parent', 'children', 'specs', 'commits', 'diff', 'gates', 'worker', 'evidence', 'files', 'ac'])
  expect(turns()[0].batch.factPack.unchanged).toEqual([])
  await call('ticket.chat.send', { key, message: 'Explain the preview revision' })
  await expect.poll(() => turns().length, poll).toBe(2)
  await idle(key)
  const addressed = { id: 'msg-fixture', address: { kind: 'ticket' as const, key }, text: 'Please confirm the caption' }
  const current = await call('ticket.get', { key })
  tickets.chat!.receiveMessage(current, addressed, '#sample')
  tickets.chat!.receiveMessage(current, addressed, '#sample')
  await expect.poll(() => turns().length, poll).toBe(3)
  await idle(key)
  await call('ticket.update', { key, description: 'Revised requirements' })
  await expect.poll(() => turns().length, poll).toBe(4)
  await idle(key)
  expect(turns().map(row => row.id)).toEqual(Array(4).fill(first.piSessionId))
  expect(turns()[1].batch.factPack.sections).toEqual({})
  expect(turns()[2].batch.triggers).toMatchObject([{ kind: 'ticket.message', message: { author: '#sample', text: addressed.text } }])
  expect(turns()[3].batch.triggers).toMatchObject([{ kind: 'ticket.updated', changes: { description: 'Revised requirements' } }])
  expect(Object.keys(turns()[3].batch.factPack.sections)).toEqual(['ticket'])
  expect(turns()[3].batch.factPack.unchanged).toHaveLength(11)
  expect(readdirSync(join(channel(key), 'pi')).filter(name => name.endsWith('.jsonl'))).toHaveLength(1)
})

it('keeps the original session across an interrupted turn and a provider failure without reinjecting its facts', async () => {
  const { key } = await call('ticket.create', { title: 'Resume the reviewer' })
  const held = chat(key, 'Hold this turn').catch(error => error)
  await expect.poll(() => existsSync(join(root, 'held')), poll).toBe(true)
  const id = readFileSync(join(root, 'held'), 'utf8')
  const runId = binding(key).turn!.id
  const record = await runtime.runRecord(workspace, runId)
  expect(record).toMatchObject({ owner: { kind: 'ticket-bot', ref: key }, session: { id } })
  const queued = chat(key, 'Queued while busy').catch(error => error)
  await expect.poll(async () => (await call('ticket.chat.list', { key })).messages.some(message => message.text === 'Queued while busy'), poll).toBe(true)
  await tickets.stop()
  await runtime.shutdown()
  await Promise.all([held, queued])
  await start()
  await expect.poll(() => turns().length, poll).toBe(3)
  await idle(key)
  expect(turns()[1]).toMatchObject({ id, prompt: expect.stringContaining('Continue the interrupted ticket turn') })
  expect(turns()[1].batch).toBeUndefined()
  expect(turns()[2].batch.triggers).toMatchObject([{ message: { text: 'Queued while busy' } }])
  const transcript = join(channel(key), 'pi', `pi_${id}.jsonl`)
  expect(readFileSync(transcript, 'utf8')).toContain('"toolCallId":"inspect"')
  expect(await runtime.runRecord(workspace, runId)).toBeUndefined()
  // A provider failure is returned to the caller. The ticket turn is not replayed on a second model.
  await expect(chat(key, 'Force fallback')).rejects.toThrow('fixture provider unavailable')
  await idle(key)
  expect(turns()).toHaveLength(4)
  expect(turns().at(-1)).toMatchObject({ id, model: 'fixture/primary' })
  expect(binding(key).generation).toBe(0)
})

// Source: Independent Bot Harness spec, section 9 (2026-12-11): every turn of the ticket Bot
// exposes typing only while it runs, never internal phases or tools, and clears when the turn ends.
it('reports the ticket Bot as typing while a turn runs, without the tool it used, and clears it when the turn ends', async () => {
  const { key } = await call('ticket.create', { title: 'Watch the reviewer' })
  expect(await call('ticket.chat.list', { key })).toMatchObject({ activeRuns: [] })
  const held = chat(key, 'Hold this turn').catch(error => error)
  // Held right after its ticket_inspect call: the Bot stays typing and the tool name stays inside the daemon.
  await expect.poll(() => existsSync(join(root, 'held')), poll).toBe(true)
  const working = await call('ticket.chat.list', { key })
  expect(working.activeRuns).toEqual([expect.objectContaining({ botId: 'ticket-bot', status: 'typing' })])
  expect(JSON.stringify(working)).not.toContain('ticket_inspect')
  writeFileSync(join(root, 'release-turn'), '')
  await held
  await idle(key)
  expect((await call('ticket.chat.list', { key })).activeRuns).toEqual([])
})

it('starts fresh after reopening and rotates when context exceeds seventy percent or cannot be repaired', async () => {
  const { key } = await call('ticket.create', { title: 'Keep the preview in scope', project: 'sample' })
  await expect.poll(async () => { await call('router.tick', {}); return (await call('ticket.get', { key })).meta?.candidate_commit }, poll).toBeTruthy()
  expect((await call('ticket.get', { key })).status).toBe('in_progress')
  await idle(key)
  const original = binding(key)
  const reply = await chat(key, 'Deliver fixture')
  expect(reply.text).toContain('Checked the preview.')
  expect((await call('ticket.get', { key })).status).toBe('done')
  await expect.poll(() => existsSync(channel(key)), poll).toBe(false)
  const turnsBeforeReopen = turns().length
  await call('ticket.reopen', { key, to: 'todo', reason: 'Check the caption again.' })
  await expect.poll(() => turns().length, poll).toBe(turnsBeforeReopen + 1)
  await idle(key)
  const first = binding(key)
  expect(first.piSessionId).not.toBe(original.piSessionId)
  expect(turns().at(-1)).toMatchObject({ id: first.piSessionId, batch: { triggers: [{ kind: 'ticket.reopened' }] } })
  const dir = join(channel(key), 'pi')
  writeFileSync(join(dir, 'context.json'), JSON.stringify({ percent: 70 }))
  await chat(key, 'Grow context')
  await idle(key)
  expect(binding(key)).toMatchObject({ generation: 0, piSessionId: first.piSessionId })
  await chat(key, 'Continue with the complete context')
  await idle(key)
  const second = binding(key)
  expect(second).toMatchObject({ generation: 1, sessionDir: 'pi-g1' })
  expect(second.piSessionId).not.toBe(first.piSessionId)
  expect(Object.keys(turns().at(-1).batch.factPack.sections)).toHaveLength(12)
  expect(turns().at(-1).batch.previousDecisions).toEqual([expect.stringContaining('Added the caption.')])
  writeFileSync(join(channel(key), second.sessionDir, `pi_${second.piSessionId}.jsonl`), '{bad header}\n{"bad":"entry"}\n')
  await chat(key, 'Recover the current state')
  await idle(key)
  expect(binding(key)).toMatchObject({ generation: 2, sessionDir: 'pi-g2' })
  expect(Object.keys(turns().at(-1).batch.factPack.sections)).toHaveLength(12)
  expect(turns().at(-1).batch.previousDecisions).toEqual([expect.stringContaining('Added the caption.')])
})

it('launches two read-only reviewers in parallel and brings both reports back to the original session', async () => {
  const { key } = await call('ticket.create', { title: 'Verify preview reviewers', project: 'sample' })
  await expect.poll(async () => {
    if (!turns().length) await call('router.tick', { project: 'sample' })
    return lines(join(root, 'reviewers')).length
  }, poll).toBe(2)
  await idle(key)
  const first = binding(key)
  const firstTurn = turns()[0]
  expect(firstTurn.batch.triggers).toMatchObject([{ kind: 'worker.finished' }])
  expect(firstTurn.tools.split(',').sort()).toEqual(['agent_session', 'instruction', 'message', 'spec_read', 'ticket_ac_mark', 'ticket_attachments_list', 'ticket_attachments_view', 'ticket_deliver', 'ticket_inspect', 'ticket_rework'])
  expect(read(join(root, 'launch-results'))).toMatchObject({ calls: [{ status: 200 }, { status: 200 }], third: { status: 400 }, forbidden: { status: 400 } })
  // Both reviewers are visible immediately, including while their launch records are being committed.
  const listed = JSON.parse(readFileSync(join(root, 'listed-sessions'), 'utf8'))
  expect(listed).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'reviewer', focus: 'code' }), expect.objectContaining({ role: 'reviewer', focus: 'alignment' }),
    expect.objectContaining({ role: 'worker', status: 'completed' }),
  ]))
  expect(listed).toHaveLength(3)
  await expect.poll(() => call('ticket.session.list', { key }), poll).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'reviewer', focus: 'code', status: 'running' }),
    expect.objectContaining({ kind: 'reviewer', focus: 'alignment', status: 'running' }),
  ]))
  expect(lines(join(root, 'reviewers')).slice(0, 2)).toEqual(expect.arrayContaining(['code', 'alignment'].map(focus => expect.objectContaining({ focus, tools: 'read,grep,find,ls,instruction' }))))
  expect(lines(join(root, 'reviewers')).slice(0, 2).map(row => row.resume)).toEqual([undefined, undefined])
  writeFileSync(join(root, 'release-reviewers'), '')
  await expect.poll(() => turns().flatMap(row => row.batch?.triggers ?? []).filter(trigger => trigger.kind === 'reviewer.reported').length, poll).toBeGreaterThanOrEqual(2)
  await idle(key)
  expect(turns().every(row => row.id === first.piSessionId)).toBe(true)
  const reports = () => turns().flatMap(row => row.batch?.triggers ?? []).filter(trigger => trigger.kind === 'reviewer.reported')
  expect(reports()).toEqual(expect.arrayContaining(
    ['code', 'alignment'].map(focus => expect.objectContaining({ report: expect.objectContaining({ verdict: 'pass', focus }) }))))

  // A resumed reviewer is a round of the same session: it continues the Pi session read-only and its new report returns once.
  const [codeReport] = reports().filter(trigger => trigger.report.focus === 'code')
  expect(read(join(root, 'resume-requested'))).toMatchObject({ status: 200, text: expect.stringContaining(`"sessionId":"${codeReport.id}"`) })
  await expect.poll(() => reports().filter(trigger => trigger.report.summary === 'code verified the preview again').length, poll).toBe(1)
  await idle(key)
  const again = reports().find(trigger => trigger.report.summary === 'code verified the preview again')
  expect(again.id).not.toBe(codeReport.id)
  expect(reports()).toHaveLength(3)
  expect(turns().every(row => row.id === first.piSessionId)).toBe(true)
  expect(lines(join(root, 'reviewers')).filter(row => row.resume)).toEqual([expect.objectContaining({ focus: 'code', tools: 'read,grep,find,ls,instruction' })])
  expect(await call('ticket.session.list', { key })).toEqual(expect.arrayContaining([
    expect.objectContaining({ sessionId: codeReport.id, kind: 'reviewer', focus: 'code', status: 'completed', piSessionId: 'pi-review-code' }),
  ]))
  expect((await call('ticket.session.list', { key })).filter(ref => ref.kind === 'reviewer')).toHaveLength(2)
  // Both rounds continued the same underlying session handle in canonical events.jsonl.
  const stored = (await call('ticket.session.events', { key, sessionId: codeReport.id })).events
  expect(new Set(stored.filter(event => event.type === 'run.ended').map(event => event.sessionHandle))).toEqual(new Set(['pi-review-code']))
  // Source: thread activity and system timeline redesign spec, section 5.2.
  const { messages } = await call('ticket.chat.list', { key })
  expect(messages.filter(message => message.sessions?.some(card => card.sessionId === codeReport.id))).toMatchObject([
    { authorId: 'ticket-bot', text: 'Processed the ticket triggers.', sessions: expect.arrayContaining([expect.objectContaining({ sessionId: codeReport.id, title: '代码评审', status: 'completed', model: 'pi:fixture/primary', elapsedMs: expect.any(Number) })]) },
    { authorId: 'ticket-bot', text: 'Processed the ticket triggers.', sessions: [{ sessionId: codeReport.id, title: '代码评审', status: 'completed' }] },
  ])
})

// Source: Unified Bot, Worker, Messaging and Review Architecture §3.2 (Owner Bot ruling of 2026-12-07): a reviewer session
// sets no ticket status precondition. Before, the in_progress guard of working sessions refused it on a ticket outside
// in_progress, and the refusal reached this channel as an empty concerns report.
it('starts a reviewer on a todo ticket in the project checkout and brings its report back once', async () => {
  writeFileSync(join(root, 'reports-only'), '')
  writeFileSync(join(root, 'release-reviewers'), '')
  const { key } = await call('ticket.create', { title: 'Review before start', project: 'sample' })
  await chat(key, 'Review before start')
  const reports = () => turns().flatMap(row => row.batch?.triggers ?? []).filter((trigger: { kind: string }) => trigger.kind === 'reviewer.reported')
  await expect.poll(() => reports().length, poll).toBe(1)
  await idle(key)
  expect(read(join(root, 'early-review'))).toMatchObject({ status: 200,
    text: expect.stringMatching(/^\{"sessionId":"reviewer-[0-9a-f]{32}","role":"reviewer","status":"queued"\}$/) })
  const [report] = reports()
  expect(report).toMatchObject({ id: expect.stringMatching(/^reviewer-[0-9a-f]{32}$/), report: { focus: 'code', verdict: 'pass', findings: [], summary: 'code verified the preview' } })
  // The ticket has no worktree: the reviewer reads the project checkout, read-only.
  expect(lines(join(root, 'reviewers'))).toEqual([expect.objectContaining({ focus: 'code', tools: 'read,grep,find,ls,instruction', cwd: realpathSync(checkout) })])
  expect(await call('ticket.session.list', { key })).toEqual([expect.objectContaining({ sessionId: report.id, kind: 'reviewer', focus: 'code', status: 'completed' })])
  // The review neither moved the ticket nor opened a working session in it, and a later reconcile reports nothing more.
  expect(await call('ticket.get', { key })).toMatchObject({ status: 'todo', meta: null })
  await tickets.chat!.reconcile()
  await idle(key)
  expect(reports()).toHaveLength(1)
})

it('starts a reviewer on a ticket in review inside its held worktree', async () => {
  writeFileSync(join(root, 'reports-only'), '')
  writeFileSync(join(root, 'release-reviewers'), '')
  const tree = await tickets.engine.projects.createWorktree('sample')
  const { key } = await call('ticket.create', { title: 'Review before start', project: 'sample' })
  await call('ticket.update', { key, worktree_id: tree.worktree_id })
  await call('ticket.transition', { key, to: 'in_progress' })
  await chat(key, 'Review before start')
  const reports = () => turns().flatMap(row => row.batch?.triggers ?? []).filter((trigger: { kind: string }) => trigger.kind === 'reviewer.reported')
  await expect.poll(() => reports().length, poll).toBe(1)
  await idle(key)
  expect(lines(join(root, 'reviewers'))).toEqual([expect.objectContaining({ focus: 'code', tools: 'read,grep,find,ls,instruction', cwd: realpathSync(tree.path) })])
  expect(reports()[0].report).toMatchObject({ focus: 'code', verdict: 'pass', summary: 'code verified the preview' })
  expect((await call('ticket.get', { key })).status).toBe('in_progress')
})

// Source: Unified Bot, Worker, Messaging and Review Architecture §3.2: a start refused for a reason of argument or state
// returns to the caller as an error. It is never recorded as a session, and never reported as a review with concerns.
it('returns a refused review to the Bot as a tool error, with no session record and no concerns report', async () => {
  const { key } = await call('ticket.create', { title: 'Refuse the review' })
  await chat(key, 'Refuse the review')
  await idle(key)
  expect(read(join(root, 'unfocused-review'))).toMatchObject({ status: 400, text: expect.stringContaining('Supply a review focus: code, alignment, evidence, security or privacy.') })
  expect(await call('ticket.session.list', { key })).toEqual([])
  const reviews = join(channel(key), 'reviews')
  expect(existsSync(reviews) ? readdirSync(reviews) : []).toEqual([])
  // A later reconcile finds nothing queued: no report ever reaches the channel.
  await tickets.chat!.reconcile()
  await idle(key)
  expect(turns().flatMap(row => row.batch?.triggers ?? []).filter((trigger: { kind: string }) => trigger.kind === 'reviewer.reported')).toEqual([])
})

// A Router-managed ticket changes its code only through the main Worker, whether that Worker still runs or has handed off its
// candidate: a session outside the Router would move the worktree past the recorded candidate.
it('refuses a Worker session the Bot starts behind the Router’s main Worker, without recording a session', async () => {
  writeFileSync(join(root, 'hold-worker'), '')
  const { key } = await call('ticket.create', { title: 'Start a worker session behind the Router', project: 'sample' })
  const mainRunning = async () => {
    await call('router.tick', {})
    return (await call('ticket.session.list', { key })).some(ref => ref.kind === 'router-worker' && ref.status === 'running')
  }
  await expect.poll(mainRunning, poll).toBe(true)
  // A human message wakes the Bot while the main Worker still holds the worktree.
  await chat(key, 'Start a worker session')
  await idle(key)
  const refused = { status: 400, text: expect.stringContaining('agent_session op "resume" without a sessionId') }
  expect(lines(join(root, 'worker-sessions'))).toEqual([refused])
  expect((await call('ticket.session.list', { key })).map(ref => [ref.kind, ref.status])).toEqual([['router-worker', 'running']])
  expect((await call('ticket.get', { key })).meta?.worker_rounds).toBeUndefined()
  writeFileSync(join(root, 'release-worker'), '')
  await expect.poll(async () => { await call('router.tick', {}); return (await call('ticket.get', { key })).meta?.candidate_commit }, poll).toBeTruthy()
  await idle(key)
  const candidate = (await call('ticket.get', { key })).meta?.candidate_commit
  await chat(key, 'Start a worker session')
  await idle(key)
  expect(lines(join(root, 'worker-sessions'))).toEqual([refused, refused])
  expect((await call('ticket.session.list', { key })).map(ref => ref.kind)).toEqual(['router-worker'])
  expect((await call('ticket.get', { key })).meta?.candidate_commit).toBe(candidate)
})

// Full durable execution spec §1 and Unified Bot, Worker, Messaging and Review Architecture §3.1: a drain stops the
// read-only reviewers mid-run like a daemon stop does. The reconcile of the next daemon, or of the same daemon on
// router.resume, resumes each one, and only real reports return.
it.each(['a daemon restart', 'router.resume'])('resumes the reviewers a drain interrupted, through %s, and brings only their final reports back', async recovery => {
  writeFileSync(join(root, 'reports-only'), '')
  const { key } = await call('ticket.create', { title: 'Verify preview reviewers after a restart', project: 'sample' })
  await expect.poll(async () => {
    if (!turns().length) await call('router.tick', { project: 'sample' })
    return lines(join(root, 'reviewers')).length
  }, poll).toBe(2)
  await idle(key)
  const reviews = join(channel(key), 'reviews')
  const jobs = () => readdirSync(reviews).filter(name => /^reviewer-[0-9a-f]{32}\.json$/.test(name))
  const delivered = () => readdirSync(reviews).filter(name => name.endsWith('.reported.json'))
  const reports = () => turns().flatMap(row => row.batch?.triggers ?? []).filter((trigger: { kind: string }) => trigger.kind === 'reviewer.reported')
  expect(jobs()).toHaveLength(2)
  // The drain stops both reviewers mid-run. Nothing reaches the channel: no verdict, no closed round, no new Bot turn.
  expect(await call('router.drain', {})).toMatchObject({ draining: true })
  await expect.poll(async () => (await call('ticket.session.list', { key })).filter(ref => ref.kind === 'reviewer').map(ref => ref.status).sort(), poll)
    .toEqual(['interrupted', 'interrupted'])
  expect(turns()).toHaveLength(1)
  expect(readFileSync(join(channel(key), 'triggers.jsonl'), 'utf8')).not.toContain('reviewer.reported')
  expect(delivered()).toEqual([])
  // The reconcile resumes each due round on its own Pi session, read-only, and its report returns once.
  if (recovery === 'a daemon restart') {
    await tickets.stop()
    await runtime.shutdown()
    await start()
  } else expect(await call('router.resume', {})).toMatchObject({ draining: false })
  await expect.poll(() => reports().length, poll).toBe(2)
  await idle(key)
  expect(lines(join(root, 'reviewers')).slice(2)).toEqual(expect.arrayContaining(['code', 'alignment'].map(focus =>
    expect.objectContaining({ focus, resume: `pi-review-${focus}`, tools: 'read,grep,find,ls,instruction' }))))
  // The stop left the code reviewer's session on an unanswered read: the resume answered it with the interrupted-tool result first.
  const sessionFiles = readdirSync(join(state, 'ticket-sessions', workspaceHash(workspace), key), { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('_pi-review-code.jsonl'))
  expect(sessionFiles).toHaveLength(1)
  const entries = readFileSync(join(state, 'ticket-sessions', workspaceHash(workspace), key, sessionFiles[0]), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(entries.at(-1).message).toMatchObject({ role: 'toolResult', toolCallId: 'read-1', toolName: 'read', isError: true,
    content: [{ type: 'text', text: expect.stringContaining('Wrenyard stopped during this tool') }] })
  expect(reports().map(trigger => [trigger.report.focus, trigger.report.verdict, trigger.report.summary]).sort()).toEqual([
    ['alignment', 'pass', 'alignment verified the preview'], ['code', 'pass', 'code verified the preview'],
  ])
  const reviewers = (await call('ticket.session.list', { key })).filter(ref => ref.kind === 'reviewer')
  expect(reviewers).toHaveLength(2)
  expect(reviewers).toEqual(expect.arrayContaining(['code', 'alignment'].map(focus =>
    expect.objectContaining({ focus, status: 'completed', piSessionId: `pi-review-${focus}` }))))
  expect(delivered()).toHaveLength(2)
  expect(jobs()).toHaveLength(2)
  // A later reconcile finds every round closed: nothing is resumed or reported a second time.
  const settledTurns = turns().length
  await tickets.chat!.reconcile()
  await idle(key)
  expect(turns()).toHaveLength(settledTurns)
  expect(reports()).toHaveLength(2)
})

it('charges a Worker session the Bot starts to the ticket’s Worker round budget', async () => {
  const tree = await tickets.engine.projects.createWorktree('sample')
  const { key } = await call('ticket.create', { title: 'Start a worker session', project: 'sample' })
  await call('ticket.update', { key, worktree_id: tree.worktree_id })
  await call('ticket.transition', { key, to: 'in_progress' })
  const results = () => lines(join(root, 'worker-sessions'))
  // The first Worker session the Bot starts runs like any coding session and costs one round.
  await chat(key, 'Start a worker session')
  await idle(key)
  expect(results()).toHaveLength(1)
  expect(results()[0]).toMatchObject({ status: 200, text: expect.stringContaining('"role":"worker"') })
  await expect.poll(async () => (await call('ticket.session.list', { key })).find(ref => ref.kind === 'worker')?.status, poll).toBe('completed')
  expect(await call('ticket.get', { key })).toMatchObject({ meta: { worker_rounds: 1 } })
  // The same budget bounds Bot-started sessions as Router rounds: an exhausted budget refuses the start before it launches.
  // A human message renews the budget, so the second request arrives as a channel message from the project Bot instead.
  settings = { router: { maxWorkerRounds: 1 } }
  const current = await call('ticket.get', { key })
  const turnsBefore = turns().length
  tickets.chat!.receiveMessage(current, { id: 'msg-fixture-budget', address: { kind: 'ticket', key }, text: 'Start a worker session' }, '#sample')
  await expect.poll(() => turns().length, poll).toBeGreaterThan(turnsBefore)
  await idle(key)
  expect(results()).toHaveLength(2)
  expect(results()[1]).toMatchObject({ status: 400, text: expect.stringContaining('Worker round budget exhausted (1)') })
  expect(await call('ticket.get', { key })).toMatchObject({ meta: { worker_rounds: 1 } })
  const workers = (await call('ticket.session.list', { key })).filter(ref => ref.kind === 'worker')
  expect(workers).toHaveLength(1)
})
