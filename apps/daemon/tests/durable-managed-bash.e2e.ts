import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WrenyardIpcClient } from '@wrenyard/control'
import { RouterStateStore } from '../lib/core/router/state-store.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { ToolEffects } from '../lib/daemon/execution/tool-effects.mts'
import type { RouterStatus } from '../lib/protocol/methods/ticket.mts'
import { processAlive } from './fake-pi.ts'
import { resourceFixtureEnv, seedAdmissionLimit } from './resource-fixtures.ts'

// Full durable execution spec, DUR_4a–DUR_4c. Pi scripts the tool call and reads the resumed JSONL.
const PI = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
if (args[0] === '--list-models') process.exit(0)
const resume = args.includes('--session') ? args[args.indexOf('--session') + 1] : undefined
const cwd = process.cwd()
const root = process.env.TEST_ROOT
const dir = path.join(process.env.PI_CODING_AGENT_DIR, 'sessions', '--' + cwd.replace(/^\/+/, '').replaceAll('/', '-') + '--')
const id = resume || 'session-' + process.pid
const file = path.join(dir, '2026-11-01T00-00-00-000Z_' + id + '.jsonl')
const timestamp = new Date().toISOString()
const emit = record => console.log(JSON.stringify(record))
const save = record => fs.appendFileSync(file, JSON.stringify(record) + '\n')
if (resume) {
  const entries = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
  const continued = path.join(root, 'continued-' + id)
  fs.writeFileSync(continued + '.tmp', JSON.stringify(entries.filter(entry => entry.message?.role === 'toolResult')))
  fs.renameSync(continued + '.tmp', continued)
} else {
  fs.mkdirSync(dir, { recursive: true })
  const command = args.at(-1).includes('Bash lease holder') ? 'touch holding; exec sleep 60' : process.env.TEST_BASH_COMMAND
  const params = { callId: 'bash-call', command, cwd }
  save({ type: 'session', version: 3, id, timestamp, cwd })
  save({ type: 'message', id: '00000001', parentId: null, timestamp,
    message: { role: 'user', content: [{ type: 'text', text: 'Run a bash command' }], timestamp: Date.now() } })
  save({ type: 'message', id: '00000002', parentId: '00000001', timestamp,
    message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: params.callId, name: 'bash', arguments: { command } }], timestamp: Date.now() } })
  const url = process.env.WRENYARD_BASH_URL
  const authorization = 'Bearer ' + process.env.WRENYARD_BASH_TOKEN
  fs.writeFileSync(path.join(root, 'request-' + id), JSON.stringify({ url, authorization, params }))
  emit({ type: 'tool_execution_start', toolCallId: params.callId, toolName: 'bash', timestamp: Date.now() })
  fetch(url, { method: 'POST', headers: { authorization }, body: JSON.stringify(params) }).then(async res => {
    fs.writeFileSync(path.join(root, 'received-' + id), await res.text())
  }).catch(() => {})
}
emit({ type: 'session', id, timestamp })
emit({ type: 'turn_start', timestamp: Date.now() })
setInterval(() => {}, 1000)
`

const poll = { timeout: 8_000, interval: 25 }
let root: string
let workspace: string
let config: string
let socket: string
let piHome: string
const children = new Map<ChildProcess, Promise<unknown[]>>()

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
}

async function rpc<T>(method: string, params: object = {}): Promise<T> {
  const client = new WrenyardIpcClient({ path: socket })
  try { return await client.request<T>(method, params) } finally { client.close() }
}

async function daemon(command: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./daemon-resource-fixture.mts', import.meta.url)), '--config', config], {
    env: { ...process.env, ...resourceFixtureEnv, HOME: root, USERPROFILE: root, WRENYARD_CONFIG_HOME: root, WRENYARD_CONFIG: config,
      WRENYARD_WEB_PORT: '0', WRENYARD_WORKSPACE: workspace, WRENYARD_IPC_PATH: socket, WRENYARD_MIN_FREE_DISK_BYTES: '0',
      WRENYARD_PI_BIN: join(root, 'pi'), TEST_ROOT: root, TEST_BASH_COMMAND: command },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let stderr = ''
  child.stderr!.on('data', chunk => { stderr = (stderr + chunk).slice(-5000) })
  const closed = once(child, 'close')
  children.set(child, closed)
  expect((await Promise.race([once(child, 'message'), closed]))[0], stderr).toBe('ready')
  await expect.poll(async () => (await rpc<{ skipped?: string }>('router.tick', { dryRun: true })).skipped, poll).toBeUndefined()
  return child
}

function registry() { return new RunRegistry() }
async function launch(title = 'Run managed bash') {
  const ticket = TicketBoard.run(workspace, false, board => board.create({ title, project: 'app', type: 'task', status: 'todo' }))
  await rpc('router.tick')
  const todo = () => new RouterStateStore(workspace).listTodos().find(entry => entry.ticket_key === ticket.key)!
  const worker = todo()
  const runId = worker.worker.run_id!
  const record = () => registry().read(workspace, runId)
  await expect.poll(async () => (await record())?.session.id, poll).toBeTruthy()
  const { pgid, session } = (await record())!
  return { runId, pgid: pgid!, id: session.id!, cwd: worker.worktree_path!, record, todo,
    effect: async () => (await new ToolEffects(workspace, runId).read()).get(`${runId}:bash-call`) }
}

type Worker = Awaited<ReturnType<typeof launch>>
const pool = async () => (await rpc<RouterStatus>('router.status')).resources.pools.bash
const received = (worker: Worker) => existsSync(join(root, `received-${worker.id}`))

async function repeat(worker: Worker) {
  const { url, authorization, params } = JSON.parse(readFileSync(join(root, `request-${worker.id}`), 'utf8'))
  return fetch(url, { method: 'POST', headers: { authorization }, body: JSON.stringify(params) })
}

async function crash(child: ChildProcess) {
  child.kill('SIGKILL')
  expect(await children.get(child)).toEqual([null, 'SIGKILL'])
}

async function resumed(worker: Worker) {
  const path = join(root, `continued-${worker.id}`)
  await expect.poll(() => existsSync(path), poll).toBe(true)
  const entries = JSON.parse(readFileSync(path, 'utf8'))
  expect(entries).toEqual([expect.objectContaining({ parentId: '00000002', message: expect.objectContaining({ toolCallId: 'bash-call', toolName: 'bash' }) })])
  expect(worker.todo()).toMatchObject({ attempt: 1, worker: { run_id: `${worker.runId}-r1`, resume_mode: 'session' } })
  expect(await pool()).toMatchObject({ active: 0, queued: 0, reserved: { memMB: 0, cores: 0 } })
  return entries[0].message
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'durable-managed-bash-'))
  const state = join(root, 'state')
  workspace = join(root, 'workspace')
  const checkout = join(root, 'checkout')
  config = join(root, 'config.json')
  piHome = join(root, 'pi-agent')
  socket = join(tmpdir().startsWith('/var') ? '/tmp' : tmpdir(), `durable-bash-${randomUUID().slice(0, 8)}.sock`)
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.stubEnv('PI_CODING_AGENT_DIR', piHome)
  vi.stubEnv('WRENYARD_SCOPE', undefined)
  vi.stubEnv('WRENYARD_AGENT_ACTOR', undefined)
  const project = join(workspace, 'projects', 'app')
  mkdirSync(project, { recursive: true })
  git(root, 'init', '-q', '-b', 'main', checkout)
  git(checkout, 'config', 'user.name', 'Fixture')
  git(checkout, 'config', 'user.email', 'noreply@example.org')
  git(checkout, 'commit', '-q', '--allow-empty', '-m', 'chore: initialize repository')
  writeFileSync(join(project, 'app.fmproj'), JSON.stringify({ name: 'app', description: 'Test project',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  seedAdmissionLimit(workspace, state, 2)
  writeFileSync(config, JSON.stringify({ workspace: { root: workspace }, service: { ipc: { path: socket } },
    router: { intervalMs: 3600000 }, models: { default: { model: 'fixture/model', reasoningEffort: 'low' } } }))
  writeFileSync(join(root, 'pi'), `#!${process.execPath}\n${PI}`, { mode: 0o700 })
})

afterEach(async () => {
  try {
    for (const [child, closed] of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    }
    await registry().sweep()
  } finally {
    children.clear()
    vi.unstubAllEnvs()
    rmSync(socket, { force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

describe.skipIf(process.platform === 'win32')('Durable managed bash', () => {
  it('DUR_4a reports an unexecuted queued call after a hard stop', async () => {
    const command = 'touch must-not-run'
    const child = await daemon(command)
    const holder = await launch('Bash lease holder')
    await expect.poll(() => existsSync(join(holder.cwd, 'holding')), poll).toBe(true)
    const worker = await launch()
    await expect.poll(pool, poll).toMatchObject({ active: 1, queued: 1 })
    expect(await worker.effect()).toBeUndefined()
    expect(received(worker)).toBe(false)
    await crash(child)
    await daemon(command)
    expect(await resumed(worker)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('did not execute') }] })
    expect(existsSync(join(worker.cwd, 'must-not-run'))).toBe(false)
  }, 30_000)

  it('DUR_4b kills the command group and reports possible partial effects without leaving a lease', async () => {
    const command = 'echo started >> runs; sleep 60 & echo $! > child.pid; wait'
    const child = await daemon(command)
    const worker = await launch()
    const childFile = join(worker.cwd, 'child.pid')
    await expect.poll(() => existsSync(childFile) && Number(readFileSync(childFile, 'utf8')), poll).toBeGreaterThan(1)
    const pgid = (await worker.record())!.bash_groups![0].pgid!
    const descendant = Number(readFileSync(childFile, 'utf8'))
    expect(await worker.effect()).toMatchObject({ state: 'started' })
    await registry().sweep()
    expect([processAlive(pgid), processAlive(descendant)]).toEqual([true, true])
    const duplicate = await repeat(worker)
    expect(duplicate.status).toBe(409)
    expect(await duplicate.text()).toContain('partial effects')
    await crash(child)
    expect([processAlive(pgid), processAlive(descendant)]).toEqual([true, true])
    await daemon(command)
    expect(await resumed(worker)).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/interrupted.*partial effects/) }] })
    await expect.poll(() => [processAlive(pgid), processAlive(descendant)], poll).toEqual([false, false])
    expect(readFileSync(join(worker.cwd, 'runs'), 'utf8')).toBe('started\n')
  }, 30_000)

  it.each([
    { name: 'stdout and stderr', print: 'printf "stdout\\n"; sleep 0.05; printf "stderr" >&2', output: 'stdout\nstderr', truncated: false },
    { name: 'a long UTF-8 line', print: `awk 'BEGIN { for (i=0; i<20000; i++) printf "界"; printf "done" }'`,
      output: '界'.repeat(17_065) + 'done', truncated: true },
  ])('DUR_4c replays $name with the actual exit code when pi could not receive the result', async ({ print, output, truncated }) => {
    const command = `echo started >> runs; while [ ! -e finish ]; do sleep 0.05; done; ${print}; exit 7`
    const child = await daemon(command)
    const worker = await launch()
    await expect.poll(() => existsSync(join(worker.cwd, 'runs')), poll).toBe(true)
    process.kill(worker.pgid, 'SIGSTOP')
    writeFileSync(join(worker.cwd, 'finish'), '')
    const note = truncated ? '\n\n[Output truncated to the last 2,000 lines or 50 KB.]' : ''
    const expected = { isError: true, details: { exitCode: 7 }, content: [{ type: 'text', text: `${output}${note}\n\nCommand exited with code 7` }] }
    const stored = { ...expected, structuredContent: { output, truncated, exit_code: 7 } }
    await expect.poll(worker.effect, poll).toMatchObject({ state: 'finished', result: stored })
    expect(received(worker)).toBe(false)
    const duplicate = await repeat(worker)
    expect(duplicate.status).toBe(200)
    expect(JSON.parse(await duplicate.text())).toMatchObject({ t: 'r', result: stored })
    await crash(child)
    await daemon(command)
    expect(await resumed(worker)).toMatchObject(expected)
    expect(readFileSync(join(worker.cwd, 'runs'), 'utf8')).toBe('started\n')
  }, 30_000)
})
