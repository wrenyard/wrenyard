// Source: multi-device environment management spec, D1.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { TicketView } from '@wrenyard/protocol/workspace'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import type { TickResult } from '../lib/core/router/types.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { openPlannerTools } from '../lib/daemon/services/planner-tools.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

async function setup(cleanup: (fn: () => Promise<void>) => void, hosts = ['Atlas', 'Boreal'], local = 'Atlas') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ticket-env-routing-')))
  const workspace = join(root, 'workspace')
  const stateRoot = join(root, 'state')
  const services: TicketRouterService[] = []
  const runtimes: PiRuntimeService[] = []
  cleanup(async () => {
    await Promise.all(services.map(service => service.stop()))
    await Promise.all(runtimes.map(runtime => runtime.shutdown()))
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  const projectDir = join(workspace, 'projects', 'sample')
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'sample.wyproj'), JSON.stringify({ name: 'sample', description: 'Routing fixture',
    hosts: Object.fromEntries(hosts.map(host => [host, workspace])) }))
  const channels = new ChannelStore({ workspaceRoot: workspace, stateRoot })
  await channels.reconcileProjectChannels(['sample'])
  const bridge = new ChannelTicketBridge(workspace, channels, error => { throw error })
  async function node(envName: string, withChannel = false) {
    const readConfig = () => normalizeWrenyardServiceConfig({ envName, workspace: { root: workspace },
      models: { default: { model: 'fixture/model' } } }, { configDir: root })
    const budget = await fixedBudget(6)
    const runtime = new PiRuntimeService({ readConfig, budget })
    runtimes.push(runtime)
    const service = new TicketRouterService(workspace, readConfig, budget, runtime, withChannel ? bridge : undefined)
    services.push(service)
    const rpc = new RpcRouter()
    registerTicketHandlers(rpc, service, runtime, readConfig)
    await service.ticketSessions!.planners.pause()
    return rpc
  }
  const rpc = await node(local, true)
  const ticket = (method: 'ticket.create' | 'ticket.update' | 'ticket.get', params: object) => rpc.invoke(method, params) as Promise<TicketView>
  const create = (params: object) => ticket('ticket.create', { project: 'sample', ...params })
  const stored = (key: string) => JSON.parse(readFileSync(join(workspace, 'tickets', `${key}.json`), 'utf8'))
  return { workspace, node, rpc, create, ticket, stored, bridge }
}

it('falls back to the configured device without hosts and leaves planning tickets unassigned', async ({ onTestFinished }) => {
  const { create, stored, ticket } = await setup(onTestFinished, [])
  const custom = await create({ title: 'Custom task', env: 'Mobile.local' })
  expect(stored(custom.key).env).toBe('Mobile')
  await expect(create({ title: 'Missing device', env: '.local' })).rejects.toMatchObject({ data: { code: 'invalid_env' } })
  await ticket('ticket.update', { key: custom.key, env: 'Other' })
  expect(stored(custom.key).env).toBe('Other')
  const task = await create({ title: 'Default task' })
  const bug = await create({ title: 'Default bug', type: 'bug' })
  const subtask = await create({ title: 'Default subtask', type: 'subtask', parent: task.key })
  for (const item of [task, bug, subtask]) expect(stored(item.key)).toHaveProperty('env', 'Atlas')
  for (const type of ['story', 'epic']) {
    const item = await create({ title: 'Planning ticket', type })
    const explicit = await create({ title: 'Planning with device', type, env: 'Boreal' })
    await ticket('ticket.update', { key: item.key, env: 'Boreal' })
    expect(stored(item.key)).not.toHaveProperty('env')
    expect(stored(explicit.key)).not.toHaveProperty('env')
  }
})

it('only admits work for this device or unassigned work and routes subtasks with their parents', async ({ onTestFinished }) => {
  const { node, rpc, create, ticket, workspace, stored } = await setup(onTestFinished, ['ATLAS.local', 'Boreal'])
  const local = await create({ title: 'Local task' })
  const mixedCase = await create({ title: 'Local bug', type: 'bug', env: 'aTLaS' })
  const other = await create({ title: 'Other device', env: 'Boreal' })
  const legacy = await create({ title: 'Legacy task' })
  const { env: _env, ...legacyRecord } = stored(legacy.key)
  writeFileSync(join(workspace, 'tickets', `${legacy.key}.json`), JSON.stringify(legacyRecord))
  const children = await Promise.all([
    create({ title: 'Child of local task', type: 'subtask', parent: local.key, env: 'Boreal' }),
    create({ title: 'Child of remote task', type: 'subtask', parent: other.key, env: 'Atlas' }),
    create({ title: 'Child of legacy task', type: 'subtask', parent: legacy.key, env: 'Boreal' }),
  ])
  expect(stored(mixedCase.key).env).toBe('Atlas')
  expect(stored(local.key).env).toBe('Atlas')
  for (const child of children) expect(await ticket('ticket.get', { key: child.key })).toHaveProperty('story_key', child.parent)
  const tick = async (router: RpcRouter) => (await router.invoke('router.tick', { dryRun: true }) as TickResult).picked_up
  expect(await tick(rpc)).toEqual([local.key, mixedCase.key, legacy.key])
  expect(await tick(await node('Boreal.local'))).toEqual([other.key, legacy.key])
})

it('leaves another device’s active execution and review state untouched during a Router tick', async ({ onTestFinished }) => {
  const { rpc, create, workspace, stored } = await setup(onTestFinished)
  const active = await create({ title: 'Remote execution', env: 'Boreal' })
  const reviewing = await create({ title: 'Remote review', env: 'Boreal' })
  TicketBoard.run(workspace, false, board => {
    board.claim(active.key, { todo_id: '1234abcd', worktree_id: '1234abcd', branch: 'fixture/active' })
    board.claim(reviewing.key, { todo_id: '1234abce', worktree_id: '1234abce', branch: 'fixture/reviewing' })
    board.handOffFailure(reviewing.key, 'The candidate needs a decision.')
  })
  const before = [stored(active.key), stored(reviewing.key)]
  await expect(rpc.invoke('router.tick', {})).resolves.toMatchObject({ picked_up: [] })
  expect([stored(active.key), stored(reviewing.key)]).toEqual(before)
})

// Source: multi-device environment management spec, F3.
it('persists a reassignment and never clears the execution ticket device', async ({ onTestFinished }) => {
  const { create, stored, ticket, rpc } = await setup(onTestFinished)
  const { key } = await create({ title: 'Reassignable task', env: 'Atlas' })
  await expect(ticket('ticket.update', { key, env: 'boreal.local' })).resolves.toHaveProperty('env', 'Boreal')
  for (const env of ['none', null, '', 'Unregistered']) {
    await expect(create({ title: 'Unassigned bug', type: 'bug', env })).rejects.toMatchObject({ data: { code: 'invalid_env' } })
    await expect(ticket('ticket.update', { key, env })).rejects.toMatchObject({ data: { code: 'invalid_env' } })
  }
  expect(stored(key)).toHaveProperty('env', 'Boreal')
  expect((await rpc.invoke('router.tick', { dryRun: true }) as TickResult).picked_up).not.toContain(key)
})

// A planner can run on a node without a checkout for the target Story.
it.for([
  { local: 'Atlas', hosts: ['Boreal'], expected: 'Boreal' },
  { local: 'Boreal', hosts: ['Atlas'], expected: 'Atlas' },
  { local: 'Boreal', hosts: ['Atlas', 'Boreal'], expected: 'Boreal' },
  { local: 'Mobile', hosts: ['Atlas', 'Boreal'], expected: 'Atlas' },
])('routes creation, conversion and Story sync from $local to $expected', async ({ local, hosts, expected }, { onTestFinished }) => {
  const { create, stored, ticket, rpc, workspace, node } = await setup(onTestFinished, hosts, local)
  const task = await create({ title: 'Prepare reports' })
  const draft = await create({ title: 'Correct report totals', type: 'story' })
  await ticket('ticket.update', { key: draft.key, type: 'bug' })
  const { key } = await create({ title: 'Export reports', type: 'story' })
  const started = await rpc.invoke('ticket.transition', { key, to: 'in_progress' }) as TicketView
  const sessionId = started.sessions?.find(session => session.kind === 'planner')?.sessionId
  if (!sessionId) throw new Error(`No planner session for ${key}`)
  TicketBoard.run(workspace, false, board => board.updateSession(key, { sessionId, status: 'running' }, 'session'))
  expect(stored(key)).toMatchObject({ sync_round: { env: local }, sessions: [{ planner: { env: local } }] })
  const caller = { actor: `planner:${key}`, plannerSessionId: sessionId }
  const plan = { key, summary: 'Plan report export.', tasks: [{ title: 'Implement report export' }] }
  if (expected !== local) {
    const executor = await node(expected)
    await expect(executor.invoke('ticket.syncPlanned', plan, caller)).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
  }
  const result = await rpc.invoke('ticket.syncPlanned', plan, caller) as TicketView
  expect(result.children).toHaveLength(1)
  for (const item of [task, draft, result.children[0]]) expect(stored(item.key)).toHaveProperty('env', expected)
  expect(stored(key)).not.toHaveProperty('env')
})

// Project host routing: one CLI planner owns the round, each repository owns its work.
it('accepts only registered projects under the Story root in intent_sync_plan', async ({ onTestFinished }) => {
  const { workspace, rpc, create, stored, ticket } = await setup(onTestFinished)
  for (const [project, host, branch] of [['sample/app', 'Atlas', 'trunk'], ['sample/ci', 'Boreal', 'release'], ['sample-other', 'Atlas', 'main']]) {
    const dir = join(workspace, 'projects', project)
    const name = project.split('/').at(-1)!
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${name}.wyproj`), JSON.stringify({ name, description: project, hosts: { [host]: dir }, git: { default_branch: branch } }))
  }
  const { key, project } = await create({ type: 'story', project: 'sample/app', title: 'Export reports' })
  const started = await rpc.invoke('ticket.transition', { key, to: 'in_progress' }) as TicketView
  const sessionId = started.sessions?.find(session => session.kind === 'planner')?.sessionId
  if (!sessionId) throw new Error(`No planner session for ${key}`)
  TicketBoard.run(workspace, false, board => board.updateSession(key, { sessionId, status: 'running' }, 'session'))
  const tools = await openPlannerTools(rpc, join(workspace, 'tools'), workspace, project!, key, sessionId)
  onTestFinished(tools.close)
  const plan = (target: string, env = 'boreal.local') => fetch(tools.env.WRENYARD_BOT_TOOL_URL, { method: 'POST', headers: { authorization: tools.env.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ name: 'intent_sync_plan', arguments: JSON.stringify({ key, summary: 'Implement exports.', tasks: [
      { title: 'Export totals', ref: 'app' }, { title: 'Check exported totals', project: target, env, blocked_by: ['app'] },
    ] }) }) })
  for (const invalid of ['sample/missing', 'sample-other']) {
    const response = await plan(invalid)
    expect(response.status).toBe(400)
    expect(await response.text()).toContain(invalid)
    expect((await ticket('ticket.get', { key })).children).toEqual([])
  }
  const wrongHost = await plan('sample/ci', 'Atlas')
  expect(wrongHost.status).toBe(400)
  expect(await wrongHost.text()).toMatch(/Atlas.*sample\/ci.*Boreal/)
  expect((await ticket('ticket.get', { key })).children).toEqual([])
  const response = await plan('sample/ci')
  expect(response.status).toBe(200)
  const { children } = await response.json() as TicketView
  expect(children).toHaveLength(2)
  const [app, ci] = children.sort((a, b) => a.project!.localeCompare(b.project!))
  expect(await ticket('ticket.get', { key: app.key })).toMatchObject({ parent: key, project, env: 'Atlas', delivery_target: { branch: 'trunk', isDefault: true } })
  expect(await ticket('ticket.get', { key: ci.key })).toMatchObject({ parent: key, project: 'sample/ci', env: 'Boreal', blocked_by: [app.key],
    delivery_target: { branch: 'release', isDefault: true } })
  expect(stored(key)).not.toHaveProperty('sync_round')
  expect(stored(key)).not.toHaveProperty('sync_snapshot')
  expect(stored(key)).toMatchObject({ sessions: [{ planner: {
    env: 'Atlas', request: { entry: 'ui' }, plans: { [key]: { questions: [] } },
  } }] })
})

it('inherits the execution parent on creation and conversion unless explicitly assigned', async ({ onTestFinished }) => {
  const { create, stored, ticket } = await setup(onTestFinished)
  const parent = await create({ title: 'Remote task', env: 'Boreal' })
  const child = { type: 'subtask', parent: parent.key.toLowerCase() }
  const inherited = await create({ ...child, title: 'Inherited device' })
  const explicit = await create({ ...child, title: 'Explicit device', env: 'Atlas' })
  const draft = await create({ title: 'Convert to subtask', type: 'story' })
  await ticket('ticket.update', { key: draft.key, ...child })
  await ticket('ticket.update', { key: parent.key, title: 'Renamed task' })
  for (const item of [parent, inherited, draft]) expect(stored(item.key).env).toBe('Boreal')
  expect(stored(explicit.key).env).toBe('Atlas')
})
