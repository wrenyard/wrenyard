import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import { workspaceHash } from '@wrenyard/paths'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import { inspectHandoff } from '../lib/core/project/worktree-driver.mts'
import { processAlive } from './fake-pi.ts'
import { fixedBudget } from './resource-fixtures.ts'
import { commit, git, initRepo, registerProject } from './worktree-git-fixture.ts'

let root: string, checkout: string, workspace: string
let service: TicketRouterService, runtime: AgentExecutor, rpc: RpcRouter
const owner = 'bot:sample-bot'
const invoke = (method: string, params: object, actor = owner) => rpc.invoke(method, params, { actor }) as Promise<TicketView>
const spec = (command: string) => ({ feature: 'Export', rule: 'Save output', example: 'Report', kind: 'example', command, status: 'pending' })

beforeEach(async ({ onTestFinished }) => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'direct-delivery-')))
  checkout = initRepo(root, 'checkout')
  workspace = join(root, 'workspace')
  registerProject(workspace, 'sample', checkout, { delivery: { checks: [{ command: 'node -e "process.exit(17)"' }] } })
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  const executable = join(root, 'worker.mjs')
  writeFileSync(executable, `#!${process.execPath}\nsetInterval(() => {}, 1000)\n`, { mode: 0o700 })
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { default: { model: 'fixture/model' } } }, { configDir: workspace })
  const budget = await fixedBudget()
  runtime = new AgentExecutor({ readConfig: config, budget, resolveExecutable: async () => executable })
  service = new TicketRouterService(workspace, config, budget, runtime, undefined, undefined, id => id === 'sample-bot')
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, config)
  onTestFinished(async () => {
    await service.stop()
    await runtime.shutdown()
    await budget.close()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
})

async function bind(params: object) {
  const { key } = await invoke('ticket.create', { title: 'Export report', project: 'sample', ...params })
  const tree = await service.engine.projects.createWorktree('sample')
  await invoke('ticket.update', { key, worktree_id: tree.worktree_id })
  await invoke('ticket.transition', { key, to: 'in_progress' }, 'local')
  return { key, path: tree.path }
}

it('delivers all worktree commits, rejects empty and dirty trees and skips unmet ACs only on successful integration', async () => {
  const { key, path } = await bind({ ac: [{ title: 'Preview' }, { title: 'Download' }], spec_tests: [spec('node -e "process.exit(12)"')] })
  const launch = vi.spyOn(runtime, 'run')
  await invoke('ticket.ac.mark', { key, id: 'ac2', status: 'failed', note: 'Missing file' })
  const deliver = (ignore_checks = false, actor = owner) => invoke('ticket.deliver', { key, ignore_checks }, actor)
  await expect(deliver(true, 'ticket-bot')).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
  await expect(deliver(false, 'ticket-bot')).rejects.toMatchObject({ data: { code: 'delivery_gate_unmet' } })
  await expect(deliver(true)).rejects.toMatchObject({ data: { code: 'no_commits' }, message: expect.stringMatching(/ticket_rework.*ticket_close/) })
  writeFileSync(join(path, 'first'), 'one')
  await expect(deliver(true)).rejects.toMatchObject({ data: { code: 'dirty_worktree' }, message: expect.stringMatching(/ticket_rework.*ticket_close/) })
  commit(path, 'feat: add preview', 'first')
  writeFileSync(join(path, 'second'), 'two')
  commit(path, 'feat: export report', 'second')
  writeFileSync(join(checkout, 'upstream'), 'new base')
  const base = commit(checkout, 'fix: update base', 'upstream')
  await expect(deliver()).rejects.toMatchObject({ data: { code: 'integration_ci_failed' } })
  expect((await invoke('ticket.get', { key })).ac?.map(item => item.status)).toEqual(['pending', 'failed'])
  await service.chat!.reconcile()
  expect(service.chat!.isActive(key)).toBe(false)
  const result = await deliver(true)
  expect(result.status).toBe('done')
  expect(result.ac?.map(item => [item.status, item.checked_by])).toEqual([['skipped', owner], ['skipped', owner]])
  expect(result.history.filter(entry => entry.field === 'ac' && entry.summary.includes('skipped'))).toHaveLength(2)
  expect(git(checkout, 'rev-parse', 'HEAD^^')).toBe(base)
  expect(git(checkout, 'show', 'HEAD:first')).toBe('one')
  expect(git(checkout, 'show', 'HEAD:second')).toBe('two')
  expect(launch).not.toHaveBeenCalled()
})

it('retries a failed project gate on the latest HEAD and runs all checks without a ticket Bot', async () => {
  registerProject(workspace, 'sample', checkout, { delivery: { checks: [{ command: 'node -e "require(\'fs\').accessSync(\'ready\')"' }] } })
  const { key, path } = await bind({ spec_tests: [spec('node --version')] })
  const launch = vi.spyOn(runtime, 'run')
  writeFileSync(join(path, 'report'), 'export')
  commit(path, 'feat: add export', 'report')
  await expect(invoke('ticket.deliver', { key }, 'ticket-bot')).rejects.toMatchObject({ data: { code: 'integration_ci_failed' } })
  writeFileSync(join(path, 'ready'), 'ok')
  const head = commit(path, 'fix: prepare export', 'ready')
  const delivered = await invoke('ticket.deliver', { key })
  expect(delivered).toMatchObject({ status: 'done', meta: { commit: head, worktree_id: null }, spec_summary: { passed: 1 } })
  expect(delivered.meta?.ci_runs?.at(-1)?.items.map(item => item.status)).toEqual(['passed', 'passed'])
  expect(git(checkout, 'rev-parse', 'HEAD')).toBe(head)
  expect(launch).not.toHaveBeenCalled()
})

it('enforces actor, type and state boundaries and ignores legacy messages on disk', async () => {
  const create = (type: string) => invoke('ticket.create', { title: `Export ${type}`, project: 'sample', type }, 'local')
  const { key } = await create('bug')
  const story = await create('story')
  const epic = await create('epic')
  const invalid = { data: { code: 'invalid_transition' } }
  const forbidden = { data: { code: 'forbidden_actor' } }
  for (const method of ['ticket.start', 'ticket.close', 'ticket.reopen']) {
    await expect(invoke(method, { key }, 'ticket-bot')).rejects.toMatchObject(forbidden)
  }
  for (const method of ['ticket.instruct', 'ticket.retryDelivery']) {
    await expect(invoke(method, { key })).rejects.toMatchObject({ code: -32601 })
  }
  for (const planning of [story, epic]) {
    await expect(invoke('ticket.deliver', { key: planning.key })).rejects.toMatchObject(invalid)
    await expect(invoke('ticket.rework', { key: planning.key, text: 'Fix export' })).rejects.toMatchObject(invalid)
  }
  await expect(invoke('ticket.start', { key })).rejects.toMatchObject(invalid)
  await expect(invoke('ticket.start', { key: epic.key })).rejects.toMatchObject(invalid)
  await expect(invoke('ticket.reopen', { key })).rejects.toMatchObject(invalid)
  await invoke('ticket.transition', { key, to: 'blocked', reason: 'Waiting' }, 'local')
  expect((await invoke('ticket.start', { key })).status).toBe('in_progress')
  const file = join(workspace, 'tickets', `${key}.json`)
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  stored.meta = { ...stored.meta, worker_rounds: 9, pending_instruction: { kind: 'approve' }, human_approval: {}, last_failure: { code: 'failed_spec_tests', detail: 'Retry' } }
  writeFileSync(file, JSON.stringify(stored))
  const queued = await invoke('ticket.rework', { key, text: 'Include the header' }, 'ticket-bot')
  expect(queued.status).toBe('todo')
  for (const field of ['worker_rounds', 'last_failure', 'pending_instruction', 'human_approval']) expect(queued.meta).not.toHaveProperty(field)
  await expect(invoke('ticket.close', { key, resolution: 'done' })).rejects.toMatchObject(invalid)
  expect(await invoke('ticket.close', { key, resolution: 'duplicate' })).toMatchObject({ status: 'cancelled', resolution: 'duplicate' })
  await expect(invoke('ticket.rework', { key, text: 'Fix' })).rejects.toMatchObject(invalid)
  expect((await invoke('ticket.reopen', { key })).status).toBe('todo')
  expect((await invoke('ticket.start', { key: story.key })).status).toBe('in_progress')
  expect((await invoke('ticket.close', { key: story.key })).status).toBe('done')
  await expect(invoke('ticket.reopen', { key: story.key })).rejects.toMatchObject(invalid)
  await expect(invoke('ticket.close', { key: epic.key })).rejects.toMatchObject(forbidden)
  await invoke('ticket.close', { key: epic.key, status: 'cancelled', reason: 'Out of scope' }, 'local')
  expect((await invoke('ticket.reopen', { key: epic.key })).status).toBe('in_progress')
})

it('rejects the same private patch at handoff and on direct delivery retries even with checks disabled', async () => {
  const { key, path } = await bind({})
  const base = git(checkout, 'rev-parse', 'HEAD')
  const privateSource = posix.join('/home', 'example', 'private', 'report.txt')
  writeFileSync(join(path, 'report'), `source: ${privateSource}`)
  commit(path, 'feat: export report', 'report')
  writeFileSync(join(path, 'report'), 'source: report.txt')
  const head = commit(path, 'fix: use relative path', 'report')
  const code = 'private_path_leak'
  expect(await inspectHandoff(path, base, 'main', { prefixes: [] })).toMatchObject({ ok: false, code })
  for (const ignore_checks of [false, true]) {
    await expect(invoke('ticket.deliver', { key, ignore_checks })).rejects.toMatchObject({ data: { code } })
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(base)
    expect(git(path, 'rev-parse', 'HEAD')).toBe(head)
  }
})

it('blocks delivery while a standalone Worker runs and stops it before closing without a Router todo', async () => {
  const { key, path } = await bind({})
  const base = git(checkout, 'rev-parse', 'HEAD')
  writeFileSync(join(path, 'report'), 'export')
  commit(path, 'feat: export report', 'report')
  let run = ''
  runtime.subscribe(event => {
    if (event.type === 'run.started' && event.owner?.kind === 'session' && event.owner.ref === key) run = event.runId
  })
  await rpc.invoke('ticket.session.start', { key, role: 'worker', message: 'Check the export' })
  const pid = runtime.get(run)!.pid!
  const current = await invoke('ticket.get', { key })
  expect(current.meta?.todo_id).toBeNull()
  expect(service.engine.budget.activePi).toBe(1)
  const channel = join(root, 'state', 'ticket-chats', workspaceHash(workspace), key)
  await service.chat!.receiveHumanMessage(key, 'note', 'Check the export')
  await expect.poll(() => service.chat!.isActive(key)).toBe(true)
  expect(existsSync(channel)).toBe(true)
  await expect(invoke('ticket.deliver', { key, ignore_checks: true })).rejects.toMatchObject({ data: { code: 'session_running' } })
  expect(git(checkout, 'rev-parse', 'HEAD')).toBe(base)
  expect(processAlive(pid)).toBe(true)
  expect(existsSync(path)).toBe(true)
  await expect(invoke('ticket.close', { key, status: 'done' })).rejects.toMatchObject({ data: { code: 'invalid_transition' } })
  const closed = await invoke('ticket.close', { key })
  expect(closed).toMatchObject({ status: 'cancelled', resolution: 'wontfix', meta: { worktree_id: null } })
  expect(closed.history.some(entry => entry.summary.includes('直接 close'))).toBe(true)
  expect(closed.sessions).toContainEqual(expect.objectContaining({ kind: 'worker', status: 'interrupted' }))
  expect(closed.meta?.close_cleanup_requested).toBeUndefined()
  expect(processAlive(pid)).toBe(false)
  expect(runtime.has(run)).toBe(false)
  expect(service.chat!.isActive(key)).toBe(false)
  expect(existsSync(channel)).toBe(false)
  expect(existsSync(path)).toBe(false)
  expect(service.engine.budget.activePi).toBe(0)
  expect(await service.engine.state.listSlotsAsync()).toHaveLength(0)
})

async function startReviewer(key: string) {
  let run = ''
  runtime.subscribe(event => {
    if (event.type === 'run.started' && event.owner?.kind === 'reviewer' && event.owner.ref === key) run = event.runId
  })
  const review = await rpc.invoke('ticket.session.start', { key, role: 'reviewer', focus: 'code', message: 'Review the export' })
  expect(review).toMatchObject({ kind: 'reviewer', status: 'running' })
  const pid = runtime.get(run)!.pid!
  expect(processAlive(pid)).toBe(true)
  expect(service.engine.budget.snapshot().pools.reviewer.active).toBe(1)
  return { run, pid, cwd: (await runtime.runRecord(workspace, run))?.cwd }
}

it('rejects delivery with or without a checks override while an independent reviewer is running', async () => {
  const { key, path } = await bind({})
  const base = git(checkout, 'rev-parse', 'HEAD')
  writeFileSync(join(path, 'report'), 'export')
  const head = commit(path, 'feat: export report', 'report')
  const { pid, cwd } = await startReviewer(key)
  expect(cwd).toBe(path)
  for (const ignore_checks of [false, true]) {
    await expect(invoke('ticket.deliver', { key, ignore_checks })).rejects.toMatchObject({ data: { code: 'session_running' } })
    expect(processAlive(pid)).toBe(true)
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(base)
    expect(git(path, 'rev-parse', 'HEAD')).toBe(head)
  }
})

it.each([true, false])('stops an independent reviewer and releases its slot before close returns (bound worktree: %s)', async bound => {
  const { key, path } = bound ? await bind({}) : {
    key: (await invoke('ticket.create', { project: 'sample', title: 'Review export requirements' })).key, path: undefined,
  }
  const { pid, run, cwd } = await startReviewer(key)
  expect(cwd).toBe(path ?? checkout)
  const closed = await invoke('ticket.close', { key })
  expect(closed).toMatchObject({ status: 'cancelled', resolution: 'wontfix' })
  if (bound) expect(closed.meta?.worktree_id).toBeNull()
  expect(closed.history.some(entry => entry.summary.includes('直接 close'))).toBe(true)
  expect(closed.meta?.close_cleanup_requested).toBeUndefined()
  expect(closed.sessions).toContainEqual(expect.objectContaining({ kind: 'reviewer', status: 'interrupted' }))
  expect(processAlive(pid)).toBe(false)
  expect(runtime.has(run)).toBe(false)
  if (path) expect(existsSync(path)).toBe(false)
  expect(service.engine.budget.activePi).toBe(0)
  expect(await service.engine.state.listSlotsAsync()).toHaveLength(0)
})

it('cancels a standalone Worker waiting for a runtime slot before close releases its worktree', async () => {
  const { key, path } = await bind({})
  const budget = service.engine.budget
  const leases = [budget.tryAcquire('pi-worker', { class: 'worker' })!, budget.tryAcquire('pi-worker', { class: 'worker' })!]
  try {
    const start = rpc.invoke('ticket.session.start', { key, role: 'worker', message: 'Check the export' })
    await expect.poll(() => budget.snapshot().pools['pi-worker'].queued).toBe(1)
    const cancelled = await invoke('ticket.close', { key })
    expect(cancelled.sessions).toContainEqual(expect.objectContaining({ kind: 'worker', status: 'interrupted' }))
    expect(existsSync(path)).toBe(false)
    expect(budget.snapshot().pools['pi-worker'].queued).toBe(0)
    await start
  } finally {
    for (const lease of leases) lease.release()
  }
  expect(runtime.activeCount).toBe(0)
})

it('stops the active worker and ticket Bot and releases the worktree and slot before close returns', async () => {
  const { key } = await invoke('ticket.create', { title: 'Running export', project: 'sample' })
  await rpc.invoke('router.tick', {})
  const [todo] = service.engine.state.listTodos()
  const run = todo.worker.run_id!
  const channel = join(root, 'state', 'ticket-chats', workspaceHash(workspace), key)
  await service.chat!.receiveHumanMessage(key, 'note', 'Check the export')
  await expect.poll(() => service.chat!.isActive(key)).toBe(true)
  expect(runtime.has(run)).toBe(true)
  expect(existsSync(channel)).toBe(true)
  expect(existsSync(todo.worktree_path!)).toBe(true)
  expect(await service.engine.state.readSlot(todo.id)).toBeTruthy()
  writeFileSync(join(todo.worktree_path!, 'report'), 'export')
  commit(todo.worktree_path!, 'feat: export report', 'report')
  await expect(invoke('ticket.deliver', { key, ignore_checks: true })).rejects.toMatchObject({ data: { code: 'session_running' } })
  expect(runtime.has(run)).toBe(true)
  expect(existsSync(todo.worktree_path!)).toBe(true)
  await expect(invoke('ticket.close', { key, status: 'done' })).rejects.toMatchObject({ data: { code: 'invalid_transition' } })
  const closed = await invoke('ticket.close', { key })
  expect(closed).toMatchObject({ status: 'cancelled', resolution: 'wontfix', meta: { worktree_id: null } })
  expect(closed.history.some(entry => entry.summary.includes('直接 close'))).toBe(true)
  expect(closed.meta?.close_cleanup_requested).toBeUndefined()
  expect(runtime.has(run)).toBe(false)
  expect(service.chat!.isActive(key)).toBe(false)
  expect(existsSync(channel)).toBe(false)
  expect(existsSync(todo.worktree_path!)).toBe(false)
  expect(service.engine.budget.activePi).toBe(0)
  expect(await service.engine.state.readSlot(todo.id)).toBeFalsy()
  expect(service.engine.state.readTodo(todo.id).worktree_path).toBeNull()
})
