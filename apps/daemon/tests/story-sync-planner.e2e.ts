import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { expect, it, onTestFinished } from 'vitest'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { resourceFixtureEnv } from './resource-fixtures.ts'

// Durable Story sync. Only the external model process and host resource samples are scripted.
const pi = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
if (args[0] === '--list-models') process.exit(0)
const arg = name => args.includes(name) ? args[args.indexOf(name)+1] : undefined
const root = process.env.PLANNER_TEST
const id = arg('--session') || require('node:crypto').randomUUID()
const dir = arg('--session-dir')
fs.mkdirSync(dir, { recursive: true })
const file = path.join(dir, '2026-01-01T00-00-00-000Z_' + id + '.jsonl')
const header = { type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd: process.cwd() }
if (!arg('--session')) fs.writeFileSync(file, JSON.stringify(header) + '\n')
console.log(JSON.stringify(header))
const facts = JSON.parse(fs.readFileSync(args.find(item => item.startsWith('@')).slice(1)))
async function run() {
  const { default: register } = await import(require('node:url').pathToFileURL(args[args.lastIndexOf('--extension')+1]))
  const tools = new Map()
  register({ registerTool: tool => tools.set(tool.name,tool), on() {} })
  const call = async (name, input) => JSON.parse((await tools.get(name).execute(name, input)).content[0].text)
  const { key } = facts.target
  const assert = require('node:assert/strict')
  const declared = arg('--tools').split(',')
  assert.deepEqual(declared.filter(name => name.startsWith('workspace_doc_') || ['edit', 'write', 'bash'].includes(name)), [])
  for (const name of ['read', 'grep', 'find', 'ls']) assert.ok(declared.includes(name), 'missing ' + name)
  assert.deepEqual([...tools.keys()].filter(name => name.startsWith('workspace_doc_')), [])
  await assert.rejects(call('intent_sync_plan', { key, actor: 'local', summary: '确认' }), /Invalid planner arguments/)
  const specPath = 'docs/specs/2026-01-01/export.md'
  assert.equal(facts.specs[0].path, specPath)
  assert.ok(fs.readFileSync(specPath, 'utf8').includes('支持合计行和进度'))
  const plan = { key, summary: '补齐导出能力。', tasks: [
    { title: '展示导出进度', blocked_by: ['a'], spec_paths: [specPath] }, { title: '生成报表合计', ref: 'a', spec_paths: [specPath] }] }
  await assert.rejects(call('intent_sync_plan', { ...plan, tasks: [{ title: '非法路径', spec_paths: ['../other.md'] }] }), /Invalid Spec/)
  const first = await call('intent_sync_plan', plan)
  assert.deepEqual(await call('intent_sync_plan', { ...plan, tasks: [{ title: '重复提交' }] }), first)
  console.log(JSON.stringify({ type: 'agent_end', messages: [] }))
}
fs.appendFileSync(path.join(root, 'calls'), JSON.stringify({ id, file, resume: arg('--session'), entry: facts.request.entry, cwd: process.cwd() })+'\n')
if (process.env.PLANNER_HOLD === '1') setInterval(() => {}, 1000)
else run().catch(error => { fs.writeFileSync(path.join(root,'error'), String(error)); process.exitCode = 1 })
`

it.each([false, true])('CLI submits one dependent plan and Spec across a daemon crash (%s)', async crash => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'planner-')))
  const workspace = join(root, 'workspace'), state = join(root, '.wrenyard'), config = join(root, 'config.json')
  const socket = join(tmpdir(), `plan-${randomUUID().slice(0, 8)}.sock`)
  const project = join(workspace, 'projects', 'reports')
  await mkdir(project, { recursive: true })
  await writeFile(join(project, 'reports.wyproj'), JSON.stringify({ name: 'reports', description: 'Reports', hosts: { [hostname()]: root } }))
  const specPath = 'docs/specs/2026-01-01/export.md'
  await mkdir(join(workspace, 'docs', 'specs', '2026-01-01'), { recursive: true })
  await writeFile(join(workspace, specPath), '---\nprojects: [reports]\n---\n# 导出报表\n支持合计行和进度。\n')
  await writeFile(config, JSON.stringify({ workspace: { root: workspace }, service: { ipc: { path: socket } }, router: { intervalMs: 3600000 },
    models: { default: { model: 'fixture/default' }, planner: { model: 'fixture/planner' } } }))
  await writeFile(join(root, 'pi'), `#!${process.execPath}\n${pi}`, { mode: 0o700 })
  const env = { ...process.env, ...resourceFixtureEnv, HOME: root, USERPROFILE: root, WRENYARD_CONFIG_HOME: root, WRENYARD_CONFIG: config,
    WRENYARD_WEB_PORT: '0', WRENYARD_WORKSPACE: workspace, WRENYARD_IPC_PATH: socket, WRENYARD_MIN_FREE_DISK_BYTES: '0',
    WRENYARD_STATE_HOME: state, PI_CODING_AGENT_DIR: join(root, 'pi-agent'), WRENYARD_SCOPE: undefined, WRENYARD_AGENT_ACTOR: undefined,
    WRENYARD_PI_BIN: join(root, 'pi'), PLANNER_TEST: root }
  let child: ChildProcess, closed: Promise<unknown[]>, log = ''
  async function daemon(hold: boolean) {
    child = spawn(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'daemon-resource-fixture.mts'), '--config', config], {
      env: { ...env, PLANNER_HOLD: hold ? '1' : '0' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    child.stderr?.on('data', chunk => { log += chunk })
    closed = once(child, 'close')
    expect((await Promise.race([once(child, 'message'), closed]))[0], log).toBe('ready')
  }
  onTestFinished(async () => {
    if (child?.exitCode === null && !child.signalCode) child.kill('SIGTERM')
    await closed
    await new RunRegistry(env).sweep()
    await rm(socket, { force: true })
    await rm(root, { recursive: true, force: true })
  })
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    ['--import', 'tsx', join(import.meta.dirname, '../../cli/src/index.mts'), 'ticket', ...args, '--json'], { env })).stdout)
  await daemon(crash)
  const { key } = await cli('create', '--type', 'story', '--project', 'reports', '--title', '导出报表',
    '--spec', specPath,
    '--user-value', '用户可以导出报表', '--ac', '已有报表数据::用户点击导出::生成带合计行的报表')
  const started = await cli('transition', key, 'in_progress')
  const sessionId = started.sessions?.find((ref: { kind?: string }) => ref.kind === 'planner')?.sessionId
  expect(sessionId).toBeTruthy()
  const calls = async () => (await readFile(join(root, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  if (crash) {
    await expect.poll(calls).toHaveLength(1)
    const [original] = await calls()
    const runId = `ticket-${original.file.split('/').at(-3)}`
    await expect.poll(() => new RunRegistry(env).read(workspace, runId)).toMatchObject({ session: { id: original.id } })
    child!.kill('SIGKILL')
    await closed!
    await daemon(false)
  }
  const story = () => TicketBoard.readLatest(workspace, board => board.view(key))
  await expect.poll(async () => (await story()).comments.length, { timeout: 6000 }).toBe(1)
  const snapshot = await story()
  expect(snapshot.sessions, log + await readFile(join(root, 'error'), 'utf8').catch(() => '')).toMatchObject([{ sessionId, status: 'completed', model: 'pi:fixture/planner' }])
  const runs = await calls()
  expect(runs).toHaveLength(crash ? 2 : 1)
  expect(runs[0]).toMatchObject({ entry: 'ui', cwd: workspace })
  if (crash) expect(runs[1].resume).toBe(runs[0].id)
  const [first, second] = snapshot.children
  expect(snapshot.children).toHaveLength(2)
  expect(first).toMatchObject({ status: 'todo', blocks: [second.key] })
  expect(second).toMatchObject({ status: 'todo', blocked_by: [first.key] })
  expect(await readFile(join(workspace, first.spec_paths[0]), 'utf8')).toContain('支持合计行和进度')
  expect(snapshot.comments[0]).toMatchObject({ body: '拆单完成 · 新建 2 个任务',
    created_tasks: [first.key, second.key], covered_tasks: [] })
}, 30000)
