// L3 half of story-orchestration.spec.ts: these tests start real child processes (git, sh, ps). The in-process cases stay in
// story-orchestration.spec.ts. docs/development.md describes the test tiers.
// Story orchestration: only execution tickets run workers.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { startWorker } from '../lib/core/router/worker-runner.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { installFakePi } from './fake-pi.ts'

let root: string, rpc: RpcRouter, runtime: AgentExecutor, service: TicketRouterService, channels: ChannelStore, bridge: ChannelTicketBridge, sessions: TicketSessionService
let owner: BotAgentKernel | undefined
const board = <T,>(fn: (b: TicketBoard) => T) => TicketBoard.run(root, false, fn)
const make = (type: TicketView['type'], parent?: string, project = 'reports') => board(b => b.create({ title: `Export ${type}`, project, type, parent, status: 'todo', labels: ['export'] }))
const tick = (options = {}) => service.operations['router.tick'](options)
async function callTool(spec: AgentRunSpec, name: string, args: object, id = name) {
  const response = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL, { method: 'POST',
    headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN }, body: JSON.stringify({ id, name, arguments: JSON.stringify(args) }) })
  if (!response.ok) throw new Error(await response.text())
  return response.json()
}

const denied = { data: { code: 'forbidden_actor' } }
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'story-orchestration-')))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  const role = { model: 'ok/reports', reasoningEffort: 'low' }
  const readConfig = () => normalizeWrenyardServiceConfig({ models: { reviewer: role, bots: role, default: role, worker: role } }, { configDir: root })
  const executable = installFakePi(root)
  const budget = await fixedBudget(4)
  runtime = new AgentExecutor({ readConfig, budget, resolveExecutable: async () => executable })
  channels = new ChannelStore({ workspaceRoot: root, stateRoot: join(root, 'state') })
  bridge = new ChannelTicketBridge(root, channels, error => { throw error })
  service = new TicketRouterService(root, readConfig, budget, runtime, bridge)
  sessions = new TicketSessionService(root, service.engine.projects, runtime, readConfig)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, readConfig, (sender, trigger) => {
    if (!owner) throw new Error('The bot message service is unavailable.')
    return owner.deliverMessage(sender, trigger)
  }, sessions)
  registerChannelHandlers(rpc, channels, bridge)
  registerProjectHandlers(rpc, { workspaceRoot: root }, service.engine.projects)
})
afterEach(async () => {
  vi.useRealTimers()
  await owner?.stop()
  owner = undefined
  await service.stop()
  await runtime.shutdown()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function startProjectOwner(project: string) {
  const stateRoot = join(root, 'state')
  const kernel = createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir: join(root, 'bots'), deviceBotsDir: join(root, 'device'),
    stateDir: join(stateRoot, 'bots'), channels, rpc, piRuntime: runtime, log: () => {} })
  owner = kernel
  await channels.reconcileProjectChannels([project])
  await kernel.ensureProjectBot(project)
  await kernel.start()
  bridge.botRunnable = kernel.runnable
  bridge.wakeOwner = kernel.wakeOwner
  return kernel
}

function registerReportsCheckout() {
  const dir = join(root, 'projects', 'reports'), checkout = join(root, 'checkout')
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-qb', 'main', checkout])
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'init'], { cwd: checkout })
  writeFileSync(join(dir, 'reports.fmproj'), JSON.stringify({ name: 'reports', description: 'Reports', hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  invalidateProjectCache()
  return checkout
}

it('SOB_1b dispatches tasks, subtasks and bugs only, and refuses a worker on a Story or Epic', async () => {
  registerReportsCheckout()
  const epic = make('epic'), story = make('story', epic.key), child = make('task', story.key), leaf = make('subtask', child.key), lone = make('task'), bug = make('bug', story.key)
  expect((await tick({ dryRun: true })).picked_up).toEqual([child.key, lone.key, bug.key])
  expect(leaf.status).toBe('todo')
  for (const ticket of [epic, story]) {
    const full = board(b => b.view(ticket.key))
    await expect(startWorker(root, full, {} as never)).rejects.toMatchObject({ code: 'invalid_execution_target' })
  }
})

it('SOB_1d only sends an escalation to the owner of the root project', async () => {
  const story = make('story'), actor = `story-bot:${story.key}`

  for (const method of ['channel.message.post', 'channel.thread.reply', 'channel.card.post', 'channel.card.action', 'notification.send', 'inbox.write', 'ticket.close']) {
    await expect(rpc.invoke(method, { actor })).rejects.toMatchObject(denied)
  }
  await expect(rpc.invoke('ticket.update', { key: story.key, actor, needsHumanDecision: true })).rejects.toMatchObject(denied)
  const kernel = await startProjectOwner('reports')
  const channel = (await channels.getChannelByRootProject('reports'))!
  const task = make('task', story.key)
  board(b => b.move(task.key, 'in_progress', 'router'))
  const reports: string[] = []
  const run = runtime.run.bind(runtime)
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    if (spec.meta.owner?.kind === 'ticket-bot') {
      expect(spec.tools?.customTools?.map(t => t.name)).not.toContain('session')
      await expect(callTool(spec, 'channel_post_card', {})).rejects.toThrow('Invalid bot tool call')
      await expect(callTool(spec, 'message', { to: '#other', text: 'Confirm the export format' })).rejects.toThrow('not allowed')
      await expect(callTool(spec, 'message', { to: '#reports', text: 'Confirm the export format' }, 'own-channel')).rejects.toThrow('not allowed')
      await callTool(spec, 'message', { to: '@reports-bot', text: 'Confirm the export format' }, 'valid-message')
    } else reports.push(spec.prompt)
    return run(spec, options)
  })
  await rpc.invoke('ticket.chat.send', { key: task.key, message: 'Report the scope question' })
  await expect.poll(() => kernel.busy).toBe(false)
  const { messages } = await channels.listMessages({ channelId: channel.id })
  expect(reports).toEqual([expect.stringContaining(`[message from ticket-bot:${task.key}] Confirm the export format`)])
  expect(messages).toEqual([])
  expect((await service.operations['ticket.get']({ key: task.key })).needsHumanDecision).toBeFalsy()
})
