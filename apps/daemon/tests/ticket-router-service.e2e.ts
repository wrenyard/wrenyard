import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { WrenyardIpcClient } from '@wrenyard/control'
import type { TicketActivityResult } from '@wrenyard/protocol/daemon'
import type { ChannelCreateResult, ChannelMessageListResult } from '@wrenyard/protocol/channel'
import type { TicketView } from '../lib/core/ticket/types.mts'
import type { RouterStatus } from '../lib/protocol/methods/ticket.mts'
import { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import { SystemResourceSampler } from '../lib/core/resources/sampler.mts'
import { fixedMachine, resourceFixtureEnv, seedAdmissionLimit } from './resource-fixtures.ts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'

it('serves the active workspace, advances eligible tickets automatically and delivers tickets via CLI and IPC', async ({ onTestFinished }) => {
  vi.stubEnv('WRENYARD_SCOPE', undefined)
  vi.stubEnv('WRENYARD_AGENT_ACTOR', undefined)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const root = mkdtempSync(join(tmpdir(), 'ticket-service-'))
  const workspace = join(root, 'workspace')
  const checkout = join(root, 'checkout')
  const remote = join(root, 'origin.git')
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\wy-${randomUUID()}` : join('/tmp', `wy-${randomUUID()}.sock`)
  const config = join(root, 'config.json')
  const env = { ...process.env, HOME: root, USERPROFILE: root, WRENYARD_STATE_HOME: join(root, 'state'), WRENYARD_CONFIG_HOME: root,
    ...resourceFixtureEnv, WRENYARD_WEB_PORT: '0', WRENYARD_WORKSPACE: workspace, WRENYARD_CONFIG: config, WRENYARD_IPC_PATH: socket, WRENYARD_MIN_FREE_DISK_BYTES: '0' }
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const command = ['--import', 'tsx', fileURLToPath(new URL('../../cli/src/index.mts', import.meta.url))]
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [...command, ...args, '--config', config, '--json'], {
    env: { ...env, WRENYARD_STATE_HOME: join(root, 'cli-state') }, encoding: 'utf8', timeout: 20000,
  }))
  const projectDir = join(workspace, 'projects', 'app')
  mkdirSync(projectDir, { recursive: true })
  git(root, 'init', '--bare', '-b', 'main', remote)
  git(root, 'init', '-b', 'main', checkout)
  git(checkout, 'config', 'user.name', 'Test')
  git(checkout, 'config', 'user.email', 'noreply@example.org')
  git(checkout, 'commit', '--allow-empty', '-m', 'chore: initialize repository')
  git(checkout, 'remote', 'add', 'origin', remote)
  writeFileSync(join(projectDir, 'app.fmproj'), JSON.stringify({ name: 'app', description: 'Test project', hosts: { [hostname()]: checkout }, git: { remote, default_branch: 'main' } }))
  const missingDir = join(workspace, 'projects', 'missing')
  mkdirSync(missingDir)
  writeFileSync(join(missingDir, 'missing.fmproj'), JSON.stringify({ name: 'missing', description: 'Missing checkout', hosts: { [hostname()]: join(root, 'absent') }, git: { remote } }))
  seedAdmissionLimit(workspace, env.WRENYARD_STATE_HOME, 2)
  const configText = JSON.stringify({ workspace: { root: workspace }, router: { concurrency: 8, intervalMs: 100 },
    service: { ipc: { path: socket } }, models: { default: { model: 'fixture/model' } } })
  writeFileSync(config, configText)
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./daemon-resource-fixture.mts', import.meta.url)), '--config', config], { env, stdio: ['ignore', 'ignore', 'pipe'] })
  let log = ''
  child.stderr.on('data', chunk => { log = (log + chunk).slice(-4000) })
  const closed = once(child, 'close')
  const rpc = async <T,>(method: string, params: object = {}) => {
    const client = new WrenyardIpcClient({ path: socket })
    try { return await client.request<T>(method, params) } finally { client.close() }
  }
  try {
    await expect.poll(async () => {
      if (child.exitCode !== null) throw new Error(log)
      try { return (await rpc<RouterStatus>('router.status')).heartbeat } catch { return null }
    }, { timeout: 20000 }).toBeTruthy()
    const initialStatus = cli('router', 'status')
    expect(initialStatus).not.toHaveProperty('concurrency')
    expect(initialStatus).toMatchObject({ active: 0, limit: 2, max: 8, controller: { open: true, zone: 'green' }, slots: [], resources: {
      machine: { diskFreeGB: expect.any(Number) }, ledger: { daemon: { memMB: expect.any(Number) }, bot: { memMB: expect.any(Number) } },
      pools: { 'pi-worker': { active: 0 }, bash: { active: 0 } },
    } })
    const statusText = execFileSync(process.execPath, [...command, 'router', 'status', '--config', config], {
      env: { ...env, WRENYARD_STATE_HOME: join(root, 'cli-state') }, encoding: 'utf8', timeout: 20000,
    })
    expect(statusText).toContain('0/2 active (dynamic, green)')
    expect(statusText).toContain('mem 30% | cpu 10% | swap +0MB/min | disk 40.0GB | bash 0 running 0 queued')
    expect(statusText).toContain('Wrenyard: daemon')
    expect(statusText).toContain('Leases: pi-worker 0 active, 0 queued')
    await expect(rpc('router.tick', { concurrency: 8 })).rejects.toMatchObject({ code: -32602 })
    expect(readFileSync(config, 'utf8')).toBe(configText)
    const daemonLog = readFileSync(join(env.WRENYARD_STATE_HOME, 'logs', 'daemon.log'), 'utf8')
    expect(daemonLog.match(/router\.concurrency is ignored; admission is dynamic/g)).toHaveLength(1)
    const { channel } = await rpc<ChannelCreateResult>('channel.create', { name: 'planning', ownerBotId: 'owner' })
    vi.stubEnv('WRENYARD_SCOPE', 'ticket')
    try {
      for (const method of ['channel.message.post', 'channel.thread.reply', 'channel.card.post']) {
        await expect(rpc(method, { channelId: channel.id })).rejects.toThrow('Ticket-scoped agents cannot post')
      }
      for (const method of ['ticket.transition', 'ticket.close', 'ticket.create', 'agent.wake', 'channel.card.action']) {
        await expect(rpc(method, {})).rejects.toThrow('report through their ticket conversation')
      }
    } finally { vi.stubEnv('WRENYARD_SCOPE', undefined) }
    const { key } = cli('ticket', 'create', '--title', 'Integrate local change', '--project', 'app', '--type', 'epic', '--description', 'Integrate local change', '--source-channel', channel.id)
    expect(await rpc<TicketView>('ticket.get', { key })).toMatchObject({ project: 'app', status: 'backlog' })
    await expect(rpc('ticket.create', { title: 'Wrong root', workspace: checkout })).rejects.toThrow()
    await expect(rpc('ticket.update', { key, priority: 'unknown' })).rejects.toThrow()
    expect(await rpc('ticket.list')).toHaveLength(1)

    // A project-less todo stays eligible for discussion only. A registered project
    // with no checkout fails dispatch and releases its slot on the automatic tick.
    const discussion = await rpc<TicketView>('ticket.create', { title: 'Discuss', status: 'todo' })
    const failed = await rpc<TicketView>('ticket.create', { title: 'Missing checkout', project: 'missing', status: 'todo' })
    await expect.poll(() => rpc<TicketView>('ticket.get', { key: failed.key }), { timeout: 5000 }).toMatchObject({ status: 'in_progress', meta: { last_failure: expect.objectContaining({ detail: expect.any(String) }) } })
    expect(await rpc('ticket.get', { key: discussion.key })).toMatchObject({ status: 'todo', meta: null })
    expect(await rpc('ticket.runtime.list', { status: 'awaiting_bot' })).toMatchObject([{ ticket_key: failed.key }])

    // Planning tickets never get a worker or a delivery target, including while they are in progress.
    const { messages } = await rpc<ChannelMessageListResult>('channel.message.list', { channelId: channel.id })
    expect(messages).toMatchObject([{ cards: [{ kind: 'ticket', ticketKey: key, status: 'backlog' }] }])
    await rpc('channel.card.action', { channelId: channel.id, messageId: messages[0].id, action: 'approve_todo' })
    expect(cli('ticket', 'show', key).status).toBe('in_progress')
    const story = await rpc<TicketView>('ticket.create', { type: 'story', project: 'app', title: 'Plan delivery', status: 'todo' })
    for (const planningKey of [key, story.key]) {
      await expect(rpc('ticket.update', { key: planningKey, deliver_to: 'main' })).rejects.toMatchObject({ data: { code: 'invalid_delivery_target' } })
      expect(await rpc('ticket.get', { key: planningKey })).toMatchObject({ delivery_target: null })
      expect(JSON.parse(readFileSync(join(workspace, 'tickets', `${planningKey}.json`), 'utf8'))).not.toHaveProperty('deliver_to')
    }
    expect((await rpc<RouterStatus>('router.status')).slots).toEqual([])
    await expect(rpc('ticket.transition', { key, to: 'in_review' })).rejects.toMatchObject({ data: { code: 'invalid_transition' } })
    await expect(rpc('ticket.deliver', { key })).rejects.toThrow('requires a Task, Bug or Subtask')
    await rpc('ticket.transition', { key, to: 'done' })

    await rpc('router.drain')
    const worktree = await rpc<{ path: string; worktree_id: string }>('project.worktree.create', { project: 'app' })
    const test = { feature: 'Delivery', rule: 'reads candidate and base', example: 'Verified commits', kind: 'example',
      status: 'passed', command: `find "${join(env.WRENYARD_STATE_HOME, 'router')}" -name merge-app.lock | grep -q . && test -s change.txt && git rev-parse HEAD` }
    const task = await rpc<TicketView>('ticket.create', { title: 'Integrate local change', project: 'app', spec_tests: [test] })
    await expect(rpc('ticket.update', { key: task.key, deliver_to: 'invalid' })).rejects.toMatchObject({ data: { code: 'unsupported_delivery_target' } })
    writeFileSync(join(worktree.path, 'change.txt'), 'delivered\n')
    git(worktree.path, 'add', 'change.txt')
    git(worktree.path, 'commit', '-m', 'feat: record change')
    const candidate = git(worktree.path, 'rev-parse', 'HEAD')
    git(checkout, 'commit', '--allow-empty', '-m', 'chore: advance main')
    const base = git(checkout, 'rev-parse', 'HEAD')
    await rpc('ticket.update', { key: task.key, worktree_id: worktree.worktree_id })
    const taskActivity = async () => (await rpc<TicketActivityResult>('ticket.activity')).items.filter(item => item.ticketKey === task.key)
    await rpc('ticket.transition', { key: task.key, to: 'in_progress' })
    // December 4 notification decision: a start contributes no activity, but completed delivery does.
    expect(await taskActivity()).toEqual([])
    await rpc('ticket.transition', { key: task.key, to: 'in_review' })
    await expect(rpc('ticket.deliver', { key: task.key, commit: 'abcdef0' })).rejects.toThrow('does not match')
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(base)
    await rpc('ticket.update', { key: task.key, specs: { replace: true, add: [{ ...test, command: `test "$(git rev-parse HEAD)" = '${candidate}'` }] } })
    await expect(rpc('ticket.deliver', { key: task.key })).rejects.toMatchObject({ data: { code: 'integration_ci_failed' } })
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(base)
    expect(git(worktree.path, 'rev-parse', 'HEAD')).toBe(candidate)
    expect(await rpc('ticket.get', { key: task.key })).toMatchObject({ status: 'in_progress', ci: { items: [{ state: 'failed', phase: 'integration' }] } })
    const ready = join(root, 'acceptance-ready')
    const proceed = join(root, 'acceptance-proceed')
    await rpc('ticket.update', { key: task.key, specs: { replace: true, add: [{ ...test,
      command: `touch "${ready}"; while [ ! -e "${proceed}" ]; do sleep 0.1; done; ${test.command}`,
    }] } })
    await rpc('ticket.transition', { key: task.key, to: 'in_review' })
    git(checkout, 'worktree', 'lock', worktree.path)
    const delivery = expect(rpc('ticket.deliver', { key: task.key })).rejects.toMatchObject({ data: { code: 'cleanup_failed' } })
    try {
      await expect.poll(() => existsSync(ready)).toBe(true)
      const status = await rpc<RouterStatus>('router.status')
      expect(status.resources?.pools.bash).toMatchObject({ active: 1, queued: 0 })
    } finally { writeFileSync(proceed, '') }
    await delivery
    expect((await rpc<RouterStatus>('router.status')).resources?.pools.bash.active).toBe(0)
    const integrated = git(checkout, 'rev-parse', 'HEAD')
    expect(integrated).not.toBe(base)
    expect(await rpc('ticket.get', { key: task.key })).toMatchObject({ status: 'in_review', meta: { pending_cleanup: { result: { commit: integrated } } } })
    git(checkout, 'worktree', 'unlock', worktree.path)
    const delivered = cli('ticket', 'deliver', task.key)
    expect(delivered).toMatchObject({ status: 'done', delivery_target: { branch: 'main', push: false, isDefault: true }, meta: { candidate_commit: candidate,
      merged_branch: 'main', worktree_id: null, pushed: false }, spec_tests: [{ status: 'passed' }] })
    expect(delivered.meta.ci_runs.at(-1)).toMatchObject({ commit: integrated, phase: 'integration', items: [{ source: 'ticket', status: 'passed' }] })
    expect(delivered.meta).not.toHaveProperty('pending_cleanup')
    expect(delivered.meta.commit).toBe(integrated)
    expect(await taskActivity()).toEqual([expect.objectContaining({ kind: 'done', detail: '已完成', title: task.title })])
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(integrated)
    expect(git(checkout, 'rev-parse', 'HEAD^')).toBe(base)
    expect(existsSync(worktree.path)).toBe(false)
    expect(git(remote, 'for-each-ref', 'refs/heads')).toBe('')
    for (const method of ['router.merge', 'router.push', 'router.cleanupWorktree']) {
      await expect(rpc(method, { key: task.key })).rejects.toMatchObject({ code: -32601 })
    }
  } finally {
    child.kill('SIGTERM')
    await Promise.race([closed, delay(5000, undefined, { ref: false })])
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
    rmSync(root, { recursive: true, force: true })
  }
}, 60000)

// Dynamic compute resource control spec, DRC_1f.
it.skipIf(process.platform === 'win32')('DRC_1f admits through the Router budget and reconstructs the live worker lease from its stored slot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'router-budget-'))
  const state = join(root, 'state')
  const workspace = join(root, 'workspace')
  const checkout = join(root, 'checkout')
  const project = join(workspace, 'projects', 'app')
  const remote = join(root, 'origin.git')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  const executable = join(root, 'pi')
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'fixture/model' } } }, { configDir: root })
  const sampler = new SystemResourceSampler(state)
  let memory = 90
  const sensors = { sample: async () => ({ ...await sampler.sample(), machine: fixedMachine({ memUsedPct: memory, rawMemUsedPct: memory }) }) }
  const firstBudget = new ResourceBudgetManager(sensors, undefined, { initialLimit: 1 })
  const restartedBudget = new ResourceBudgetManager(sensors)
  let sequence = 0
  let monotonic = 0
  const delay = (p99Ms: number) => {
    monotonic += 5_000
    firstBudget.observeEventLoop({ sequence: ++sequence, sampledAt: monotonic, count: 10, p99Ms,
      maxMs: p99Ms, elapsedMs: 5_000, lagMs: 0 })
  }
  const resolveExecutable = async () => {
    if (!sequence) {
      // Pressure can change while the runtime prepares a claimed Worker's first process.
      delay(210)
      delay(210)
    }
    return executable
  }
  const pi = new PiRuntimeService({ readConfig, resolveExecutable, budget: firstBudget })
  const restartedPi = new PiRuntimeService({ readConfig, budget: restartedBudget })
  let first: TicketRouterService | undefined
  let restarted: TicketRouterService | undefined
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => monotonic)
  try {
    vi.stubEnv('WRENYARD_STATE_HOME', state)
    mkdirSync(project, { recursive: true })
    mkdirSync(state)
    git(root, 'init', '--bare', '-b', 'main', remote)
    git(root, 'init', '-b', 'main', checkout)
    git(checkout, '-c', 'user.name=Test', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-m', 'chore: initialize repository')
    writeFileSync(join(project, 'app.fmproj'), JSON.stringify({ name: 'app', description: 'Test project', hosts: { [hostname()]: checkout }, git: { remote, default_branch: 'main' } }))
    // Substitute only the external model executable. The worker is a real detached process.
    writeFileSync(executable, '#!/bin/sh\nexec sleep 60\n', { mode: 0o700 })
    first = new TicketRouterService(workspace, readConfig, firstBudget, pi)
    await first.engine.restoreResources()
    await firstBudget.sample()
    const ticket = await first.operations['ticket.create']({ type: 'task', status: 'todo', project: 'app', title: 'Check worker accounting' })
    expect((await first.operations['router.tick']({})).picked_up).toEqual([])
    expect(await first.operations['ticket.get']({ key: ticket.key })).toMatchObject({ status: 'todo' })
    memory = 30
    await firstBudget.sample()
    const starts = vi.fn()
    pi.subscribe(event => { if (event.type === 'attempt.started') starts() })
    expect((await first.operations['router.tick']({})).picked_up).toEqual([])
    expect(first.engine.state.listTodos()).toMatchObject([{ status: 'queued', attempt: 1, worker: { pid: null } }])
    expect(starts).not.toHaveBeenCalled()
    delay(99)
    delay(99)
    expect((await first.operations['router.tick']({})).picked_up).toEqual([])
    expect(starts).not.toHaveBeenCalled()
    delay(99)
    expect((await first.operations['router.tick']({})).picked_up).toEqual([ticket.key])
    expect(starts).toHaveBeenCalledTimes(1)
    const [slot] = first.engine.state.listSlots()
    const pid = first.engine.state.readTodo(slot.todo_id).worker.pid!
    expect((await first.operations['router.status']({})).resources?.pools['pi-worker'].active).toBe(1)
    const next = await first.operations['ticket.create']({ status: 'todo', project: 'app', title: 'Wait for admission' })
    expect((await first.operations['router.tick']({})).picked_up).toEqual([])
    await first.stop()
    await firstBudget.close()

    memory = 90
    restarted = new TicketRouterService(workspace, readConfig, restartedBudget, restartedPi)
    await restarted.engine.restoreResources()
    await restartedBudget.sample()
    const status = await restarted.operations['router.status']({})
    expect(status).toMatchObject({ active: 1, limit: 1, controller: { open: false, reason: 'memory' }, slots: [slot], resources: { pools: { 'pi-worker': { active: 1 } } } })
    expect(status.resources?.ledger.piWorker.memMB).toBeGreaterThan(0)
    expect(() => process.kill(-pid, 0)).not.toThrow()
    await restarted.operations['ticket.transition']({ key: ticket.key, to: 'blocked', reason: 'Stop the worker' })
    await restarted.operations['router.tick']({})
    expect(await restarted.operations['ticket.get']({ key: next.key })).toMatchObject({ status: 'todo' })
    expect(await restarted.operations['router.status']({})).toMatchObject({ slots: [], resources: { pools: { 'pi-worker': { active: 0 } } } })
  } finally {
    await Promise.all([first?.stop(), restarted?.stop(), pi.shutdown(), restartedPi.shutdown()])
    await Promise.all([firstBudget.close(), restartedBudget.close()])
    clock.mockRestore()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
}, 15_000)

// Dynamic compute resource control spec, DRC_3e. Only the model and sensors are scripted.
it.skipIf(process.platform === 'win32')('DRC_3e retains live workers under pressure and resumes queued CI and follow-ups after recovery', async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'router-brake-'))
  const workspace = join(root, 'workspace')
  const checkout = join(root, 'checkout')
  const project = join(workspace, 'projects', 'app')
  const executable = join(root, 'model.mjs')
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  vi.stubEnv('ROUTER_TEST_ROOT', root)
  mkdirSync(project, { recursive: true })
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git(root, 'init', '-q', '-b', 'main', checkout)
  git(checkout, 'config', 'user.name', 'Fixture')
  git(checkout, 'config', 'user.email', 'noreply@example.org')
  git(checkout, 'commit', '--allow-empty', '-qm', 'chore: initialize fixture')
  writeFileSync(join(project, 'app.fmproj'), JSON.stringify({ name: 'app', description: 'Test project',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  writeFileSync(executable, `#!${process.execPath}\n` + String.raw`
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
const root = process.env.ROUTER_TEST_ROOT
const prompt = process.argv.at(-1)
async function wait(marker) { while (!existsSync(join(root, marker))) await delay(25) }
async function tool(name, args) {
  const res = await fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST',
    headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN }, body: JSON.stringify({ id: name, name, arguments: JSON.stringify(args) }) })
  if (!res.ok) throw new Error(await res.text())
}
if (prompt.startsWith('[ticket-trigger-batch ')) {
  const { triggers } = JSON.parse(prompt.split('\n')[1])
  if (triggers.some(trigger => trigger.kind === 'gate.failed')) {
    await wait('start-follow-up')
    await tool('pi_session', { op: 'resume', prompt: 'Repair the verification file.' })
  } else await tool('ticket_approve_done', { whatChanged: 'Recorded output', whatVerified: 'Checked output', reason: 'The gates passed' })
} else {
  let text = 'ready'
  if (prompt.includes('Repair the verification file.')) {
    writeFileSync(join(root, 'repair-started'), '')
    await wait('finish-repair')
  } else if (prompt.includes('Keep a worker running')) {
    await wait('finish-worker')
  } else {
    await wait('fail-check')
    text = 'broken'
  }
  const file = prompt.includes('Keep a worker running') ? 'other.txt' : 'work.txt'
  writeFileSync(file, text + '\n')
  execFileSync('git', ['add', file])
  execFileSync('git', ['commit', '-qm', 'fix: record checked output'])
}
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Finished' }], stopReason: 'stop' } }))
console.log(JSON.stringify({ type: 'agent_end', messages: [] }))
`, { mode: 0o700 })

  let memory = 30
  const budget = new ResourceBudgetManager({ sample: async () => ({ machine: fixedMachine({ memUsedPct: memory, rawMemUsedPct: memory }),
    processes: [], stateDiskMB: 0 }) }, undefined, { parallelism: 4 })
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'fixture/model', reasoningEffort: 'low' } } }, { configDir: root })
  const runtime = new PiRuntimeService({ readConfig, resolveExecutable: async () => executable })
  const service = new TicketRouterService(workspace, readConfig, budget, runtime)
  const rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, readConfig)
  onTestFinished(async () => {
    await service.stop()
    await runtime.shutdown()
    await budget.close()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
  await service.engine.restoreResources()
  await budget.sample()
  const tick = (dryRun = false) => rpc.invoke('router.tick', { dryRun })
  const status = () => rpc.invoke('router.status', {}) as Promise<RouterStatus>
  const get = (key: string) => rpc.invoke('ticket.get', { key }) as Promise<TicketView>
  const checked = join(root, 'checked')
  const create = (title: string) => rpc.invoke('ticket.create', { title, project: 'app',
    spec_tests: [{ feature: 'Verification', rule: 'Check output', example: 'Read the committed file', kind: 'example', status: 'pending',
      command: title === 'Keep a worker running' ? 'grep -qx ready other.txt' : `grep -qx ready work.txt && touch '${checked}'` }] }) as Promise<TicketView>
  const poll = { timeout: 8_000, interval: 30 }
  const worker = await create('Keep a worker running')
  const repair = await create('Repair a failed check')
  expect(await tick()).toMatchObject({ picked_up: [worker.key, repair.key] })
  const workerTodo = service.engine.state.listTodos().find(todo => todo.ticket_key === worker.key)!
  const pid = workerTodo.worker.pid!
  const queued = await create('Wait for pressure to clear')
  memory = 80
  await budget.sample()
  expect(await status()).toMatchObject({ active: 2, limit: 2, controller: { limit: 1, open: false, zone: 'brake', reason: 'memory' } })
  expect(await tick(true)).toMatchObject({ picked_up: [] })
  expect(await tick()).toMatchObject({ picked_up: [] })
  expect(() => process.kill(-pid, 0)).not.toThrow()
  expect(await get(queued.key)).toMatchObject({ status: 'todo', meta: null })

  writeFileSync(join(root, 'fail-check'), '')
  const initialRepair = service.engine.state.listTodos().find(todo => todo.ticket_key === repair.key)!
  await expect.poll(() => existsSync(initialRepair.worker.result_file), poll).toBe(true)
  await tick()
  expect((await get(repair.key)).meta?.last_failure).toBeUndefined()
  expect((await get(repair.key)).spec_summary.passed).toBe(0)
  memory = 65
  await budget.sample()
  await expect.poll(async () => { await tick(); return get(repair.key) }, poll).toMatchObject({ status: 'in_progress', meta: { last_failure: { code: 'failed_spec_tests' } } })
  writeFileSync(join(root, 'start-follow-up'), '')
  await expect.poll(async () => { await tick(); return (await get(repair.key)).meta?.worker_request }, poll).toBeTruthy()
  await tick()
  expect(existsSync(join(root, 'repair-started'))).toBe(false)
  expect(await get(queued.key)).toMatchObject({ status: 'todo', meta: null })
  expect(() => process.kill(-pid, 0)).not.toThrow()
  writeFileSync(join(root, 'finish-worker'), '')
  await expect.poll(async () => {
    await tick()
    return existsSync(join(root, 'repair-started'))
  }, poll).toBe(true)
  const repairTodo = service.engine.state.listTodos().find(todo => todo.ticket_key === repair.key)!
  expect(await get(repair.key)).toMatchObject({ status: 'in_progress', meta: { worker_rounds: 1 } })
  // Restore the follow-up slot as after an interruption between saving the board and slot.
  await service.engine.state.removeSlot(repairTodo.id)
  await tick()
  expect(await status()).toMatchObject({ active: 1, limit: 1, resources: { pools: { 'pi-worker': { active: 1 } } },
    slots: expect.arrayContaining([expect.objectContaining({ todo_id: repairTodo.id, continuation: true })]) })
  writeFileSync(join(root, 'finish-repair'), '')
  await expect.poll(async () => { await tick(); return get(repair.key) }, poll).toMatchObject({ status: 'in_progress', spec_summary: { pending: 1 }, meta: { candidate_commit: expect.any(String) } })
  expect(existsSync(checked)).toBe(false)

  // Rebuilding a lost review receipt must still leave the checks for delivery.
  await service.engine.state.removeSlot(repairTodo.id)
  const reviewTodo = service.engine.state.readTodo(repairTodo.id)
  service.engine.state.writeTodo({ ...reviewTodo, verified_commit: null })
  await tick()
  expect(existsSync(checked)).toBe(false)
  await expect.poll(async () => { await tick(); return get(repair.key) }, poll).toMatchObject({ status: 'done', spec_summary: { passed: 1 } })
  expect(existsSync(checked)).toBe(true)
  await expect.poll(async () => { await tick(); return get(worker.key) }, poll).toMatchObject({ status: 'done', spec_summary: { passed: 1 } })
  expect(await get(queued.key)).not.toMatchObject({ status: 'todo' })
}, 30_000)
