// Story change proposals and managed CLI calls over IPC.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WRENYARD_PROTOCOL_VERSION } from '@wrenyard/control/transport'
import type { ChannelRecord } from '@wrenyard/protocol/channel'
import { handleTicket } from '../../cli/src/commands/ticket.mts'
import { createWorkspaceBridge, type WorkspaceResult } from '../../web/src/workspace-bridge.ts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { createIpcServer, type IpcServer } from '../lib/control/ipc-server.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createAgentToolRunner, type AgentToolContext } from '../lib/daemon/services/bot-agents/tools.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { readProcessIdentity } from '../lib/server/handlers/core.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let root: string, rpc: RpcRouter, ipc: IpcServer | undefined, channels: ChannelStore, channel: ChannelRecord
let bridge: ChannelTicketBridge, tickets: TicketRouterService, runtime: PiRuntimeService, key: string
const role = { model: 'example/worker', reasoningEffort: 'low' }
const config = () => normalizeWrenyardServiceConfig({ workspace: { root }, models: { default: role, worker: role, bots: role } }, { configDir: root })
const spec = { id: 'CSV', feature: 'Export', rule: 'Format', example: 'Comma separated', kind: 'example' as const, status: 'pending' as const }
const call = <M extends WrenyardMethod,>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const get = () => call('ticket.get', { key })
const copy = { summary: '只导出用户选中的列', impact: ['保留当前选择的列', '让报告更容易核对'], reason: '保留用户选择的列。' }
const propose = (title = '导出选中的列') => call('ticket.proposal.create', { key, changes: { title }, actor: 'bot:reports-bot', ...copy })
const errorCode = (code: string) => ({ data: { code } })
const tool = (name: string, args: object, wakeSource?: AgentToolContext['wakeSource'], botId = 'reports-bot') =>
  createAgentToolRunner({ rpc })({ name, arguments: JSON.stringify(args) },
    { botId, wakeSource, workspaceRoot: root, currentProjectScope: async (): ReturnType<AgentToolContext['currentProjectScope']> => new Set(['reports']),
      currentPermissions: async (): ReturnType<AgentToolContext['currentPermissions']> => [], channel: { channelId: channel.id } } as AgentToolContext)
const click = (messageId: string, optionId: string) => call('channel.card.action', { channelId: channel.id, messageId, action: 'resolve_decision', optionId })
const thread = (threadRootId: string) => call('channel.thread.list', { channelId: channel.id, threadRootId })

function bind() {
  channels = new ChannelStore({ workspaceRoot: root, stateRoot: join(root, 'state') })
  bridge = new ChannelTicketBridge(root, channels, () => {})
  tickets = new TicketRouterService(root, config, budget, runtime, bridge, undefined, id => ['reports-bot', 'peer'].includes(id))
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, tickets, runtime, config)
  registerChannelHandlers(rpc, channels, bridge)
}
let budget: Awaited<ReturnType<typeof fixedBudget>>

beforeEach(async () => {
  budget = await fixedBudget(1)
  root = realpathSync(mkdtempSync(join(tmpdir(), 'intent-')))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  vi.stubEnv('WRENYARD_IPC_PATH', join(root, 'ipc'))
  vi.stubEnv('WRENYARD_SCOPE', undefined)
  vi.stubEnv('WRENYARD_AGENT_ACTOR', undefined)
  const project = join(root, 'projects', 'reports')
  mkdirSync(project, { recursive: true })
  const checkout = join(root, 'checkout')
  writeFileSync(join(project, 'reports.fmproj'), JSON.stringify({ name: 'reports', description: 'Reports', hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  runtime = new PiRuntimeService({ readConfig: config, resolveExecutable: async () => join(root, 'model.mjs') })
  bind()
  await channels.reconcileProjectChannels(['reports'])
  channel = (await channels.getChannelByRootProject('reports'))!
  const story = await call('ticket.create', { title: '导出报告', type: 'story', project: 'reports', spec_tests: [spec], labels: ['export'] })
  key = story.key
})
afterEach(async () => {
  await runtime.shutdown()
  await tickets.stop()
  await ipc?.dispose()
  ipc = undefined
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

it('ILP_1h allows human edits and lets the Bot update Epic execution fields', async () => {
  const { key } = await call('ticket.create', { type: 'epic', title: '报告计划', project: 'reports', spec_tests: [spec] })
  // Epics and Stories have no todo state (Story four-state lifecycle spec): the Bot starts the Epic instead.
  expect(await tool('ticket_transition', { key, to: 'in_progress' }, 'routine')).toMatchObject({ status: 'done' })
  expect(await tool('ticket_comment', { key, body: '已核对报告范围' }, 'routine')).toMatchObject({ status: 'done' })
  expect(await tool('ticket_update', { key, addLabels: ['report'] }, 'routine')).toMatchObject({ status: 'done' })
  expect(await tool('ticket_spec', { key, specs: { changes: [{ id: spec.id, status: 'passed' }] } }, 'routine')).toMatchObject({ status: 'done' })
  expect(await call('ticket.get', { key })).toMatchObject({ status: 'in_progress', labels: ['report'],
    comments: [{ body: '已核对报告范围', author: 'bot:reports-bot' }], spec_tests: [{ id: spec.id, status: 'passed' }] })

  const ui = createWorkspaceBridge((method, params) => rpc.invoke(method, params) as Promise<WorkspaceResult<typeof method>>)
  expect(await ui.ticket.update({ key, title: '人工调整报告计划', description: '更新报告范围' }))
    .toMatchObject({ title: '人工调整报告计划', description: '更新报告范围' })
  await connectCli()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  expect(await handleTicket(['update', key, '--title', '人工修订报告计划', '--add-spec-test', 'Report::Export::CSV'])).toBe(0)
  const updated = await call('ticket.get', { key })
  expect(updated.title).toBe('人工修订报告计划')
  expect(updated.spec_tests).toHaveLength(2)
  expect(updated.history.filter(entry => entry.field === 'title').map(entry => entry.actor)).toEqual(['local', 'local'])
})

it.each(['description', 'parent', 'type', 'acceptance', 'spec_paths'] as const)('ILP_1e commits expiration after a human changes %s', async field => {
  const epic = await call('ticket.create', { title: '报告', type: 'epic' })
  const p = (await propose()).proposals![0]
  const patches = { description: { description: '## 验收标准\n保留列顺序' }, parent: { parent: epic.key }, type: { type: 'task' as const },
    acceptance: { acceptance: { command: 'check-export' } }, spec_paths: { addPaths: ['report.md'] } }
  await call('ticket.update', { key, ...patches[field] })
  await expect(click(p.decision_id, 'accept')).rejects.toMatchObject(errorCode('proposal_stale'))
  bind()
  expect(await get()).toMatchObject({ title: '导出报告', proposals: [{ status: 'stale' }] })
  expect((await thread(p.decision_id)).root.cards![0]).toMatchObject({ resolvedOptionId: 'stale' })
  expect((await get()).needsHumanDecision).toBeFalsy()
})

async function connectCli() {
  rpc.register('health.ping', () => ({ ok: true as const, uptimeMs: 0, protocolVersion: WRENYARD_PROTOCOL_VERSION, identity: readProcessIdentity() }))
  ipc = await createIpcServer({ path: process.env.WRENYARD_IPC_PATH!, onMessage: request => rpc.handleMessage(request) })
}

it('lists and resolves proposals through the local CLI', async () => {
  await connectCli()
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const first = (await propose()).proposals![0]
  expect(await handleTicket(['proposal', 'list', '--project', 'reports', '--status', 'pending', '--json'])).toBe(0)
  expect(JSON.parse(output.mock.lastCall![0])).toMatchObject([{ key, id: first.id }])
  expect(await handleTicket(['proposal', 'reject', key, first.id])).toBe(0)
  const next = (await propose()).proposals!.at(-1)!
  expect(await handleTicket(['proposal', 'accept', key, next.id])).toBe(0)
  expect((await thread(next.decision_id)).root.cards![0]).toMatchObject({ resolvedOptionId: 'accept' })
})

it('ILP_1b and ILP_1h enforce worker identity in CLI calls and deny the Bot shell', async () => {
  await connectCli()
  const checkout = join(root, 'checkout')
  execFileSync('git', ['init', '-qb', 'main', checkout])
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=dev@example.org', 'commit', '--allow-empty', '-qm', 'init'], { cwd: checkout })
  const p = (await propose()).proposals![0]
  const epic = await call('ticket.create', { type: 'epic', project: 'reports', title: '报告计划' })
  const commands = [['update', key, '--title', '修改报告', '--actor', 'human'], ['update', epic.key, '--title', '修改报告计划', '--actor=local'],
    ['sync', key], ['proposal', 'accept', key, p.id], ['proposal', 'reject', key, p.id],
    ['update', key, '--title', '修改报告'], ['update', epic.key, '--title', '修改报告计划']]
  const executable = join(root, 'model.mjs')
  // The scripted model invokes the source CLI with the exact child environment.
  const cli = new URL('../../cli/src/index.mts', import.meta.url).href
  writeFileSync(executable, [ `#!${process.execPath}`, `import { tsImport } from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api')).href)}`,
    "import { appendFileSync } from 'node:fs'", `const { runWrenyardCli } = await tsImport(${JSON.stringify(cli)}, import.meta.url)`,
    'const errors = [], exits = []', 'console.error = (...args) => errors.push(args.join(" "))',
    `for (const args of ${JSON.stringify(commands)}) exits.push(await runWrenyardCli(['ticket', ...args]))`,
    `appendFileSync(${JSON.stringify(join(root, 'observed'))}, JSON.stringify({ actor: process.env.WRENYARD_AGENT_ACTOR, exits, errors }) + '\\n')`,
    "console.log(JSON.stringify({ type: 'session', id: 'sample-session' }))", "console.log(JSON.stringify({ type: 'agent_end', messages: [] }))",
  ].join('\n'), { mode: 0o755 })
  expect(await tool('bash', { command: `"${executable}"` }, 'user')).toEqual({ status: 'failed', result: 'unknown tool: bash' })
  const task = await call('ticket.create', { project: 'reports', type: 'task', status: 'todo', title: '生成报告' })
  const tick = await call('router.tick', {})
  expect(tick.picked_up, (await call('ticket.get', { key: task.key })).meta?.last_failure?.detail).toEqual([task.key])
  const [todo] = tickets.engine.state.listTodos()
  await runtime.get(todo.worker.run_id!)?.wait()
  const tree = await tickets.engine.projects.createWorktree('reports')
  const followUp = await call('ticket.create', { project: 'reports', title: '检查报告' })
  await call('ticket.update', { key: followUp.key, worktree_id: tree.worktree_id })
  await call('ticket.transition', { key: followUp.key, to: 'in_progress' })
  const sessions = new TicketSessionService(root, tickets.engine.projects, runtime, config)
  await expect(sessions.start(key, { message: '检查权限', role: 'worker' })).rejects.toMatchObject({ code: 'delivery_gate_unmet' })
  const ref = await sessions.start(followUp.key, { message: '检查权限', role: 'worker' })
  await expect.poll(async () => (await sessions.list(followUp.key)).find(session => session.sessionId === ref.sessionId)?.status).toBe('completed')
  const observed = readFileSync(join(root, 'observed'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(observed.map(result => result.actor)).toEqual([`worker:${todo.id}`, `worker:${followUp.key}`])
  for (const { exits, errors } of observed) {
    expect(exits).toEqual(commands.map(() => 1))
    expect(errors).toHaveLength(commands.length)
    expect(errors.slice(0, -2).every((error: string) => error.startsWith('forbidden_actor:'))).toBe(true)
    expect(errors.slice(-2)).toEqual(Array(2).fill('Ticket-scoped agents may inspect work and report through their ticket conversation.'))
  }
  expect((await call('ticket.get', { key: epic.key })).title).toBe(epic.title)
  expect((await get()).proposals![0].status).toBe('pending')
}, 30000)

it('ILP_1e preserves later results for unchanged tests and snapshots original definitions', async () => {
  await call('ticket.spec', { key, specs: { add: [{ ...spec, id: 'TSV', example: 'Tab separated' }] } })
  const changes = { spec_tests: [spec, { ...spec, id: 'TSV', example: 'Quoted tabs' }] }
  const p = (await call('ticket.proposal.create', { key, changes, ...copy, reason: '保留分隔符。', actor: 'bot:reports-bot' })).proposals![0]
  expect(p.original.spec_tests?.map(s => s.example)).toEqual(['Comma separated', 'Tab separated'])
  await call('ticket.spec', { key, actor: 'worker:run', specs: { changes: ['CSV', 'TSV'].map(id => ({ id, status: 'passed', evidence: '旧版通过' })) } })
  const ticket = await call('ticket.proposal.resolve', { key, proposalId: p.id, decision: 'accept' })
  expect(ticket.spec_tests).toMatchObject([{ id: 'CSV', status: 'passed', evidence: '旧版通过' }, { id: 'TSV', status: 'pending', example: 'Quoted tabs' }])
  expect(ticket.spec_tests[1].evidence).toBeUndefined()
})
