import { existsSync, readFileSync } from 'node:fs'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import type { TicketBoard } from '../lib/core/ticket/store.mts'
import { eventually, useDevice, type LaunchDaemon } from './durable-fixture.ts'

// Full durable execution spec, DUR_1a through DUR_1i. Only pi and resource samples are scripted.
const PI = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync, spawn } = require('node:child_process')
const argv = process.argv.slice(2)
if (argv[0] === '--list-models') process.exit(0)
const arg = name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined
const emit = record => console.log(JSON.stringify(record))
const root = process.env.TEST_ROOT
const mode = process.env.TEST_PI_MODE
const prompt = argv.at(-1)
const resume = arg('--session')
const time = '2026-11-01T00:00:00.000Z'
const dir = arg('--session-dir') || path.join(process.env.PI_CODING_AGENT_DIR, 'sessions', '--' + process.cwd().replace(/^[\/]+/, '').replace(/[\/]/g, '-') + '--')
fs.mkdirSync(dir, {recursive: true})
const selected = resume ? fs.readdirSync(dir).find(name => name.endsWith('_' + resume + '.jsonl'))
  : undefined
const id = selected ? selected.split('_').at(-1).slice(0, -6) : 'session-' + process.pid
const file = path.join(dir, selected || '2026-11-01T00-00-00-000Z_' + id + '.jsonl')
const log = data => fs.appendFileSync(path.join(root, 'invocations.jsonl'), JSON.stringify({ pid: process.pid, argv, id, file, ...data }) + '\n')
const text = (role, value) => ({ role, content: [{ type: 'text', text: value }], timestamp: Date.now() })
const entry = (id, parentId, message) => ({ type: 'message', id, parentId, timestamp: time, message })
const save = record => fs.appendFileSync(file, JSON.stringify(record) + '\n')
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
function wait() { setInterval(() => {}, 1000) }
async function review() {
  if (process.env.TEST_GATE === 'review') {
    fs.writeFileSync(path.join(root, 'gate-ready'), '')
    while (!fs.existsSync(path.join(root, 'gate-release'))) await new Promise(resolve => setTimeout(resolve, 20))
  }
  const batch = JSON.parse(prompt.split('\n')[1])
  if (mode === 'chat-window') {
    const human = batch.triggers.filter(trigger => trigger.kind === 'human.message')
    if (human.length) {
      fs.appendFileSync(path.join(root, 'human-batches.jsonl'), JSON.stringify({ triggers: human, workerRounds: batch.workerRounds }) + '\n')
      if (!human.some(trigger => trigger.message.text === 'Retry after exhausting the budget.')) {
        emit({ type: 'message_end', message: text('assistant', 'Human instruction received') })
        return
      }
    } else if (batch.workerRounds.used === batch.workerRounds.limit && batch.triggers.some(trigger => trigger.kind === 'gate.failed')) {
      emit({ type: 'message_end', message: text('assistant', 'Worker budget exhausted') })
      return
    }
  }
  const failed = batch.triggers.some(trigger => trigger.kind === 'gate.failed' ||
    mode === 'chat-window' && trigger.kind === 'human.message')
  if (failed && process.env.TEST_GATE_FAILURE_REPORT) {
    emit({ type: 'message_end', message: text('assistant', 'Gate failure received') })
    return
  }
  if (!failed && (process.env.TEST_GATE_FAILURE_CRASH || process.env.TEST_GATE === 'integration')) {
    fs.writeFileSync(path.join(root, 'review-ready'), '')
    return
  }
  const name = failed ? 'agent_session' : 'ticket_deliver'
  const parameters = failed ? { op: 'resume', prompt: 'Continue on the existing session.' }
    : { whatChanged: 'Recorded work', whatVerified: 'Passed gates', reason: 'Verified candidate' }
  await post({ id: name, name, arguments: JSON.stringify(parameters) })
  emit({ type: 'message_end', message: text('assistant', 'Accepted') })
}
if (process.env.WRENYARD_TICKET_BOT_CONTEXT) { void review(); return }
// A channel Owner wake can run during reply replay. It has no Worker checkout.
if (mode === 'chat-window' && process.env.WRENYARD_BOT_TOOL_URL) return
const history = selected ? fs.readFileSync(file, 'utf8') : ''
if (resume && !selected) { log({}); emit({ type: 'error', message: 'Missing session' }); process.exitCode = 1; return }
if (resume && (mode === 'reject-both' || (mode === 'reject-append' && history.includes('"role":"toolResult"')))) {
  log({ rejected: true })
  emit({ type: 'error', message: 'Cannot append to repaired session' })
  process.exitCode = 1
  return
}
if (!selected) {
  save({ type: 'session', version: 3, id, timestamp: time, cwd: process.cwd() })
  save(entry('00000001', null, text('user', 'Please implement the change')))
}
emit({ type:'session', id, timestamp: time })
emit({ type:'turn_start', timestamp: Date.now() })
if (!selected && mode === 'tool') {
  save(entry('00000002', '00000001', { ...text('assistant', 'Checking state'), stopReason: 'toolUse', content: [
    { type: 'toolCall', id: 'logged', name: 'ticket_inspect', arguments: {} },
    { type: 'toolCall', id: 'pending', name: 'ticket_create', arguments: {} },
    { type: 'toolCall', id: 'builtin', name: 'edit', arguments: {} },
    { type: 'toolCall', id: 'missing', name: 'spec_read', arguments: {} },
  ] }))
  fs.appendFileSync(file, '{"type":"message","id":"broken')
  emit({ type: 'tool_execution_start', toolCallId: 'pending', toolName: 'ticket_create', timestamp: Date.now() })
}
if (mode === 'stream') emit({ type: 'message_update', message: text('assistant', 'Incomplete streamed fragment') })
const descendant = mode === 'stream' ? spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid : undefined
log({ descendant, selected })
if (selected && prompt.startsWith('[worker-round ')) save(entry('round-' + process.pid, '00000001', text('user', prompt)))
if (mode === 'chat-window' || (mode === 'follow-up' && !selected)) {
  fs.writeFileSync('work.txt', 'wrong output\n')
  execFileSync('git', ['add', 'work.txt'])
  execFileSync('git', ['commit', '--allow-empty', '-qm', 'feat: record initial output'])
  emit({ type: 'message_end', message: text('assistant', 'Implemented') })
} else if (mode === 'finish') {
  fs.writeFileSync('work.txt', 'implemented\n')
  execFileSync('git', ['add', 'work.txt'])
  execFileSync('git', ['commit', '-qm', 'feat: record implementation'])
  emit({ type: 'message_end', message: text('assistant', 'Implemented') })
} else if (mode === 'reject-both' || mode === 'reject-append' || mode === 'inspect') {
  emit({ type: 'message_end', message: text('assistant', 'Continuation accepted') })
  wait()
} else wait()
`

export interface Invocation { argv: string[]; pid: number; descendant?: number; id: string; file: string; selected?: string; rejected?: boolean }

/** Drivers of the coding Worker scenarios on a device per test. */
export function useWorkers(launch: LaunchDaemon) {
  const device = useDevice(launch, PI, ['gate-release'])
  const board = <T,>(action: (store: TicketBoard) => T, readOnly = true) => device().board(action, readOnly)
  const view = (key: string) => device().view(key)
  const create = (title = 'Durable work', options: Partial<Parameters<TicketBoard['create']>[0]> = {}) =>
    board(store => store.create({ title, project: 'app', type: 'task', status: 'todo', ...options }), false)
  const current = (key: string): Promise<RuntimeTodoRecord> => device().todo(key)
  const run = (todo: RuntimeTodoRecord) => device().registry().read(device().workspace, todo.worker.run_id!)
  const counters = async (key: string) => [(await current(key)).attempt, (await view(key)).meta?.attempts, (await view(key)).meta?.worker_rounds ?? 0]
  const rpc = <T = unknown>(method: string, params: object = {}) => device().rpc<T>(method, params)

  function calls(): Invocation[] {
    const path = device().path('invocations.jsonl')
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  }

  async function daemon(mode: string, extra: Record<string, string> = {}) {
    const started = await device().start({ ...extra, TEST_PI_MODE: mode })
    await device().routerIdle()
    return started
  }

  async function startWorker(mode: string) {
    const child = await daemon(mode)
    const ticket = create()
    await rpc('router.tick')
    await eventually(() => calls().length).toBe(1)
    await eventually(async () => (await run((await current(ticket.key))))?.session.id).toBe(calls()[0].id)
    return { child, ticket, todo: (await current(ticket.key)), launch: calls()[0] }
  }

  return { device, board, view, create, current, run, counters, rpc, calls, daemon, startWorker }
}
