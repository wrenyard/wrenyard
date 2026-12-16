import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from 'vitest'
import type { TicketBoard } from '../lib/core/ticket/store.mts'
import { git, poll, useDevice, type LaunchDaemon, type TestDaemon } from './durable-fixture.ts'

// Full durable execution spec, DUR_2a–DUR_2f. Only pi and resource samples are scripted.
const PI = String.raw`
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const argv = process.argv.slice(2)
const prompt = argv.at(-1)
const root = process.env.TEST_ROOT
const emit = entry => console.log(JSON.stringify(entry))
const ticketBot = Boolean(process.env.WRENYARD_TICKET_BOT_CONTEXT)
const dir = ticketBot && argv[argv.indexOf('--session-dir') + 1]
// The last complete entry of a session file; Pi may have stopped inside the last line.
const leafOf = file => {
  for (const line of fs.readFileSync(file, 'utf8').trimEnd().split('\n').reverse()) {
    try { return JSON.parse(line).id } catch { /* a partial last line */ }
  }
  return null
}
const existing = dir && fs.readdirSync(dir).find(name => name.endsWith('.jsonl'))
const sessionData = existing ? fs.readFileSync(join(dir, existing), 'utf8') : ''
const entries = sessionData.split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
const batchText = prompt.startsWith('[ticket-trigger-batch ') ? prompt : entries.findLast(entry => entry.message?.role === 'user' && entry.message.content.startsWith('[ticket-trigger-batch '))?.message.content
const triggers = batchText ? JSON.parse(batchText.split('\n')[1]).triggers : []
const instruction = triggers.find(trigger => trigger.instruction)?.instruction
const role = ticketBot ? (instruction ? 'instruction' : triggers.some(trigger => trigger.kind === 'worker.finished') ? 'review' : 'ticket')
  : process.env.WRENYARD_BOT_TOOL_URL ? 'channel' : 'worker'
let session
// Loading fetch costs more than everything else this script does.
const post = body => new Promise((resolve, reject) => {
  require('node:http').request(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST', agent: false,
    headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN } }, async response => {
    let text = ''
    for await (const chunk of response.setEncoding('utf8')) text += chunk
    if (response.statusCode < 300) resolve(text)
    else reject(new Error(text))
  }).on('error', reject).end(JSON.stringify(body))
})
const tool = (id, name, args) => post({ id, name, arguments: JSON.stringify(args) })
async function run() {
  if (role === 'worker') {
    fs.writeFileSync('work.txt', 'implemented\n')
    execFileSync('git', ['add', 'work.txt'])
    execFileSync('git', ['commit', '-qm', 'feat: record implementation'])
  } else if (ticketBot) {
    const at = new Date().toISOString()
    const id = existing ? entries[0].id : 'fixture-' + process.pid
    session = join(dir, existing || 'fixture_' + id + '.jsonl')
    const runId = require('node:path').basename(require('node:path').dirname(argv[argv.indexOf('--extension') + 1]))
    if (!existing) fs.writeFileSync(session, JSON.stringify({ type: 'session', version: 3, id, cwd: process.cwd(), timestamp: at }) + '\n')
    emit({ type: 'session', id, timestamp: at })
    fs.appendFileSync(join(root, role + '-calls'), JSON.stringify({ pid: process.pid, id, session, runId, prompt, continued: !!existing,
      system: argv[argv.indexOf('--system-prompt') + 1] }) + '\n')
    const rejection = process.env.TEST_REJECT_RESUME
    if (existing && (rejection === 'both' || (rejection === 'append' && sessionData.includes('"role":"toolResult"')))) {
      emit({ type: 'error', message: 'Cannot open resumed session' })
      process.exitCode = 1
      return
    }
    if (prompt.startsWith('[ticket-trigger-batch ')) {
      const userId = 'user-' + process.pid
      fs.appendFileSync(session, JSON.stringify({ type: 'message', id: userId, parentId: entries.at(-1)?.id ?? null, timestamp: at,
        message: { role: 'user', content: prompt, timestamp: Date.now() } }) + '\n')
      if (process.env.TEST_HOLD === role && !fs.existsSync(join(root, role + '-release'))) {
        fs.appendFileSync(session, JSON.stringify({ type: 'message', id: 'tool-' + process.pid, parentId: userId, timestamp: at,
          message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'unfinished', name: 'ticket_inspect', arguments: {} }] } }) + '\n{"type":"partial')
      }
    }
    if (process.env.TEST_HOLD === role) {
      while (!fs.existsSync(join(root, role + '-release'))) await delay(20)
    }
    if (role === 'review') {
      const review = { whatChanged: 'Recorded work', whatVerified: 'Passed gates', reason: 'Fixture verdict' }
      if (process.env.TEST_REVIEW_APPROVAL) await tool('handoff', 'message', { to: '#app', text: review.reason, review })
      else await tool('approve', 'ticket_approve_done', review)
    } else if (instruction?.kind === 'approve' && !prompt.includes('recovered the approved delivery with status done')) {
      const ticket = JSON.parse(await tool('inspect-' + process.pid, 'ticket_inspect', {}))
      if (ticket.status !== 'done') {
        fs.appendFileSync(session, JSON.stringify({ type: 'message', id: 'delivery-' + process.pid, parentId: 'user-' + process.pid,
          timestamp: at, message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'deliver', name: 'ticket_deliver', arguments: {} }] } }) + '\n')
        fs.appendFileSync(join(root, 'delivery-calls'), 'deliver\n')
        await tool('deliver', 'ticket_deliver', {})
      }
    }
  }
  const answer = { role: 'assistant', content: [{ type: 'text', text: process.env.TEST_ANSWER || 'Stage completed' }], stopReason: 'stop' }
  if (ticketBot) {
    // Pi saves a completed assistant message to its session before it reports the message.
    fs.appendFileSync(session, JSON.stringify({ type: 'message', id: 'answer-' + process.pid, parentId: leafOf(session), timestamp: new Date().toISOString(),
      message: { ...answer, timestamp: Date.now() } }) + '\n')
    // Wrenyard can stop after Pi saved its answer and before Pi reported it.
    if (process.env.TEST_SAVED_ANSWER === role) return delay(3_600_000)
  }
  emit({ type: 'message_end', message: answer })
}
void run()
`

/** Drivers of the review, instruction, acceptance and integration scenarios on a device per test. */
export function useStages(launch: LaunchDaemon) {
  const device = useDevice(launch, PI, ['git-release', 'manual-ci-release'])
  const head = (cwd = device().checkout) => git(cwd, 'rev-parse', 'HEAD')
  const fixture = (file: string) => device().path(file)
  const lines = (file: string) => device().lines(file)
  const launches = (role: string) => lines(`${role}-calls`).map(line => JSON.parse(line) as {
    pid: number; id: string; session: string; runId: string; prompt: string; continued: boolean; system: string
  })
  const board = <T,>(action: (store: TicketBoard) => T, readOnly = true) => device().board(action, readOnly)
  const view = (key: string) => device().view(key)
  const store = () => device().store()
  const todo = (key: string) => device().todo(key)
  const rpc = <T = unknown>(method: string, params: object = {}) => device().rpc<T>(method, params)
  const tick = () => rpc('router.tick')
  const start = (env: Record<string, string> = {}) => device().start(env)

  async function kill(daemon: TestDaemon) {
    daemon.kill('SIGKILL')
    expect(await daemon.closed).toEqual([null, 'SIGKILL'])
  }

  function create(commands: string[] = [], deliver_to?: string) {
    return board(store => store.create({ title: 'Deliver a durable candidate', project: 'app', deliver_to, status: 'todo',
      spec_tests: commands.map((command, i) => ({ feature: 'Delivery', rule: 'Run checks', example: `Check ${i + 1}`, kind: 'example', status: 'pending', command })),
    }), false)
  }

  /** A ticket no Router tick dispatches, so only its ticket Bot turns run. */
  async function working(title: string) {
    const { key } = create()
    await rpc('ticket.transition', { key, to: 'in_progress' })
    return key
  }

  async function candidate(commands: string[] = [], deliverTo?: string) {
    const { key } = create(commands, deliverTo)
    await tick()
    await expect.poll(() => device().workerSettled(key), poll).toBe(true)
    return key
  }

  async function preparedDelivery(command = `git rev-parse HEAD >> '${fixture('spec-runs')}'`, deliverTo?: string) {
    const key = await candidate([command], deliverTo)
    await expect.poll(async () => {
      if ((await todo(key)).status !== 'ready') await tick()
      return (await todo(key)).status
    }, poll).toBe('ready')
    expect((await view(key)).status).toBe('in_progress')
    await device().waitForReviewCompletion(key)
    writeFileSync(join(device().checkout, 'upstream.txt'), 'target advanced\n')
    git(device().checkout, 'add', 'upstream.txt')
    git(device().checkout, 'commit', '-qm', 'chore: advance target')
    return { key, before: head(), original: (await todo(key)).candidate_commit!, worktree: (await todo(key)).worktree_path! }
  }

  async function assertDelivered(key: string, before: string, worktree: string) {
    expect((await view(key))).toMatchObject({ status: 'done', meta: { commit: head(), merged_branch: 'main', attempts: 1 } })
    expect((await view(key)).meta?.worker_rounds ?? 0).toBe(0)
    expect((await view(key)).history.filter(entry => entry.to_status === 'done')).toHaveLength(1)
    // Gates, the ticket Bot review and delivery run under in_progress; only a human decision parks the ticket in in_review.
    const statuses = (await view(key)).history.flatMap(entry => entry.to_status ? [entry.to_status] : [])
    expect(statuses).toEqual((await view(key)).history.some(entry => entry.instruction?.kind === 'approve') ? ['in_progress', 'in_review', 'in_progress', 'done'] : ['in_progress', 'done'])
    expect(git(device().checkout, 'rev-list', '--count', `${before}..HEAD`)).toBe('1')
    expect(existsSync(worktree)).toBe(false)
    // The ticket reaches done before the delivery intent is cleared and the Router releases its slot.
    await expect.poll(async () => (await todo(key)).delivery_intent, poll).toBeUndefined()
    await expect.poll(() => store().listSlots(), poll).toHaveLength(0)
  }

  return { device, head, fixture, lines, launches, board, view, store, todo, rpc, tick, start, kill,
    create, working, candidate, preparedDelivery, assertDelivered }
}
