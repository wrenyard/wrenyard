// Source: Multi-device environment management spec, F1–F4.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { hasInboxDecision, needsReview } from '@wrenyard/protocol/channel'
import { expect, it, onTestFinished, vi } from 'vitest'
import { resolveEnvName } from '../lib/config/env-name.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { resolveHostVisibleProjects } from '../lib/core/project/visibility.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { openPlanner } from './planner-fixture.ts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

async function fixture() {
  const workspace = mkdtempSync(join(tmpdir(), 'host-project-visibility-'))
  const stateRoot = join(workspace, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  onTestFinished(() => {
    vi.unstubAllEnvs()
    invalidateProjectCache()
    rmSync(workspace, { recursive: true, force: true })
  })
  let envName = 'Atlas'
  const readConfig = () => normalizeWrenyardServiceConfig({ envName, workspace: { root: workspace } }, { configDir: workspace })
  const channels = new ChannelStore({ workspaceRoot: workspace, stateRoot, envName: () => resolveEnvName(readConfig()) })
  const bridge = new ChannelTicketBridge(workspace, channels, error => { throw error })
  const budget = await fixedBudget()
  const runtime = new PiRuntimeService({ readConfig, budget })
  const service = new TicketRouterService(workspace, readConfig, budget, runtime, bridge)
  onTestFinished(async () => { await service.stop(); await runtime.shutdown() })
  const rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot: workspace })
  registerTicketHandlers(rpc, service, runtime, readConfig)
  registerChannelHandlers(rpc, channels, bridge)
  const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
  function define(id: string, ...hosts: string[]) {
    const name = id.split('/').at(-1)
    const file = join(workspace, 'projects', id, `${name}.wyproj`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ name, description: 'Project fixture', hosts: Object.fromEntries(hosts.map(host => [host, workspace])) }))
    invalidateProjectCache()
  }
  const ticketFile = (key: string) => join(workspace, 'tickets', `${key}.json`)
  function legacyTicket(key: string) {
    const { env: _env, ...ticket } = JSON.parse(readFileSync(ticketFile(key), 'utf8'))
    writeFileSync(ticketFile(key), JSON.stringify(ticket))
  }
  return { workspace, channels, bridge, rpc, define, call, ticketFile, legacyTicket, readConfig, setEnv: (name: string) => { envName = name } }
}

it('shows local projects and their ancestors across views and keeps exact ticket lookup available', async () => {
  const { workspace, channels, bridge, define, call, ticketFile } = await fixture()
  await channels.reconcileProjectChannels(['alpha', 'beta'])
  const alpha = (await channels.getChannelByRootProject('alpha'))!
  const beta = (await channels.getChannelByRootProject('beta'))!
  const { channel: general } = await call('channel.create', { name: 'general', ownerBotId: 'helper' })
  await channels.postMessage({ channelId: beta.id, authorKind: 'bot', authorId: beta.ownerBotId, text: 'Remote update' })
  await channels.postMessage({ channelId: general.id, authorKind: 'bot', authorId: general.ownerBotId, text: 'General update' })
  define('alpha')
  define('alpha/group')
  define('alpha/group/sub', hostname().toUpperCase(), 'Atlas')
  define('alpha/hidden')
  define('alpha/hidden/sub', 'remote-device.invalid')
  define('beta', 'remote-device.invalid')
  const expected = ['alpha', 'alpha/group', 'alpha/group/sub']
  expect([...resolveHostVisibleProjects(workspace)!].sort()).toEqual(expected)
  expect((await call('project.catalog', {})).map(project => project.name).sort()).toEqual(expected)
  const epic = await call('ticket.create', { title: 'Local epic', type: 'epic', project: 'alpha' })
  const child = await call('ticket.create', { title: 'Local task', project: 'alpha/group/sub', parent: epic.key, sourceChannelId: alpha.id })
  const hidden = await call('ticket.create', { title: 'Hidden sibling', project: 'alpha/hidden/sub', sourceChannelId: alpha.id })
  const remote = await call('ticket.create', { title: 'Remote bug', type: 'bug', project: 'beta', parent: epic.key })
  const generalTicket = await call('ticket.create', { title: 'General story', type: 'story' })
  // Progress uses the same project visibility as the tree, before archive filtering.
  const completed = await call('ticket.create', { title: 'Completed local story', type: 'story', project: 'alpha', parent: epic.key })
  await call('ticket.transition', { key: completed.key, to: 'done' })
  const remoteStory = await call('ticket.create', { title: 'Remote story', type: 'story', project: 'beta', parent: epic.key })
  const before = readFileSync(ticketFile(hidden.key))
  await bridge.reconcileReviews()
  expect((await call('ticket.list', {})).map(ticket => ticket.key).sort()).toEqual([epic.key, child.key, generalTicket.key, completed.key].sort())
  expect(await call('ticket.list', { project: 'alpha/hidden/sub' })).toEqual([])
  expect(await call('ticket.tree', { project: 'beta' })).toEqual({ roots: [], bugs: [] })
  const tree = await call('ticket.tree', {})
  expect(tree.bugs).toEqual([])
  expect(tree.roots).toHaveLength(2)
  const progress = { completed: 0, total: 1 }
  expect(tree.roots).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: epic.key, progress, children: [expect.objectContaining({ key: child.key })] }),
    expect.objectContaining({ key: generalTicket.key }),
  ]))
  expect(await call('ticket.get', { key: epic.key })).toMatchObject({ progress })
  expect((await call('ticket.tree', { project: 'alpha', includeArchived: true })).roots)
    .toMatchObject([{ key: epic.key, progress, children: [{ key: completed.key, status: 'done' }] }])
  for (const ticket of [remote, remoteStory]) {
    expect(await call('ticket.get', { key: ticket.key.toLowerCase() })).toMatchObject({ key: ticket.key })
  }
  expect(readFileSync(ticketFile(hidden.key))).toEqual(before)
  expect((await channels.listMessages({ channelId: alpha.id })).messages.flatMap(message => message.cards?.map(card => card.ticketKey) ?? [])).toEqual([child.key])
  const inbox = await call('channel.list', { includeDecisions: true })
  expect(inbox.channels.map(channel => channel.id).sort()).toEqual([alpha.id, general.id].sort())
  expect(inbox.unreadChannelIds?.sort()).toEqual([alpha.id, general.id].sort())
  define('beta', hostname())
  expect((await call('channel.list', {})).unreadChannelIds).toContain(beta.id)
  expect((await channels.listMessages({ channelId: beta.id })).messages).toMatchObject([{ text: 'Remote update' }])
})

it('filters same-project approvals and unread notices using the current ticket device', async () => {
  const { workspace, channels, bridge, define, call, setEnv, legacyTicket } = await fixture()
  define('alpha', hostname(), 'Atlas', 'Boreal')
  await channels.reconcileProjectChannels(['alpha'])
  const { id: channelId, ownerBotId } = (await channels.getChannelByRootProject('alpha'))!
  const local = await call('ticket.create', { title: 'Local task', project: 'alpha', env: 'aTlAs' })
  const remote = await call('ticket.create', { title: 'Remote bug', type: 'bug', project: 'alpha', env: 'Boreal' })
  const subtask = await call('ticket.create', { title: 'Remote subtask', type: 'subtask', parent: local.key, project: 'alpha', env: 'Boreal' })
  const legacy = await call('ticket.create', { title: 'Legacy task', project: 'alpha' })
  legacyTicket(legacy.key)
  // A persisted review can qualify for the inbox directly, even without a decision card.
  TicketBoard.run(workspace, false, board => {
    const commit = 'a'.repeat(40)
    board.claim(remote.key, { todo_id: 'abcdef12', worktree_id: 'abcdef12', branch: 'fixture/review' })
    board.handoff(remote.key, commit)
    board.recordReview(remote.key, commit, reviewIntentHash(board.view(remote.key)), {
      whatChanged: 'Fixed the report', whatVerified: 'Report spec', decisionNeeded: true, reason: 'Review the report',
    }, [])
  })
  await bridge.flush()
  await bridge.reconcileReviews()
  expect((await channels.listMessages({ channelId })).messages).toEqual([])
  const postDecision = (key: string) => call('channel.card.post', { channelId, authorKind: 'bot', authorId: ownerBotId,
    card: { kind: 'decision', decisionId: key, ticketKey: key, prompt: 'Approve the change?', options: [{ id: 'yes', label: 'Yes' }] } })
  await postDecision(remote.key)
  await postDecision(subtask.key)
  expect((await call('channel.list', { includeDecisions: true })).unreadChannelIds).toEqual([])
  await postDecision(legacy.key)
  await postDecision(local.key)
  await postDecision(remote.key)
  expect((await call('channel.list', { includeDecisions: true })).unreadChannelIds).toEqual([channelId])
  const approvalKeys = async () => (await call('ticket.list', {})).filter(ticket => needsReview(ticket) || hasInboxDecision(ticket)).map(ticket => ticket.key)
  expect(await approvalKeys()).toEqual([local.key, legacy.key])
  expect((await call('ticket.list', {})).map(ticket => ticket.key)).toContain(remote.key)
  expect((await call('ticket.activity', {})).items.map(item => item.ticketKey).sort()).toEqual([local.key, legacy.key].sort())
  setEnv('boreal')
  expect(await approvalKeys()).toEqual([remote.key, subtask.key, legacy.key])
  setEnv('Atlas')
  await call('channel.read.mark', { channelId })
  await postDecision(local.key)
  await call('ticket.update', { key: local.key, env: 'Boreal' })
  expect((await call('channel.list', {})).unreadChannelIds).toEqual([])
})

it('filters inbox decisions that identify a ticket only through its discussion thread', async () => {
  const { channels, define, call, setEnv, legacyTicket } = await fixture()
  define('alpha', hostname(), 'Atlas', 'Boreal')
  await channels.reconcileProjectChannels(['alpha'])
  const { id: channelId, ownerBotId } = (await channels.getChannelByRootProject('alpha'))!
  const { key } = await call('ticket.create', { title: 'Review the export plan', project: 'alpha', sourceChannelId: channelId })
  const { messages: [root] } = await call('channel.message.list', { channelId })
  expect(root.cards).toMatchObject([{ kind: 'ticket', ticketKey: key }])
  await call('ticket.update', { key, env: 'Boreal' })
  const postDecision = (decisionId: string, threadRootId?: string) => call('channel.card.post', {
    channelId, threadRootId, authorKind: 'bot', authorId: ownerBotId,
    card: { kind: 'decision', decisionId, prompt: 'Approve the plan?', options: [{ id: 'yes', label: 'Yes' }] },
  })
  const { message: threaded } = await postDecision('threaded', root.id)
  const decisionIds = async () => (await call('channel.list', { includeDecisions: true })).decisions?.map(decision => decision.messageId)
  expect(await decisionIds()).toEqual([])
  expect((await call('channel.list', {})).unreadChannelIds).toEqual([])
  const { message: standalone } = await postDecision('standalone')
  expect(await decisionIds()).toEqual([standalone.id])
  setEnv('boreal')
  expect(await decisionIds()).toEqual([threaded.id, standalone.id])
  setEnv('Atlas')
  legacyTicket(key)
  expect(await decisionIds()).toEqual([threaded.id, standalone.id])
})

it('defaults execution ownership, rejects explicit clearing, and assigns a legacy ticket on update', async () => {
  const { call, legacyTicket, channels, rpc, workspace, readConfig } = await fixture()
  const task = await call('ticket.create', { title: 'Build export', type: 'task' })
  for (const { type, parent } of [{ type: 'task' }, { type: 'bug' }, { type: 'subtask', parent: task.key }] as const) {
    const created = await call('ticket.create', { title: 'Execution fixture', type, parent })
    expect(created.env).toBe('Atlas')
    for (const env of [null, '', '  ', ' NoNe ']) {
      await expect(call('ticket.create', { title: 'Invalid device', type, parent, env })).rejects.toMatchObject({ data: { code: 'invalid_env' } })
      await expect(call('ticket.update', { key: created.key, env })).rejects.toMatchObject({ data: { code: 'invalid_env' } })
    }
    expect(await call('ticket.get', { key: created.key })).toHaveProperty('env', 'Atlas')
  }
  legacyTicket(task.key)
  expect(await call('ticket.get', { key: task.key })).not.toHaveProperty('env')
  expect(await call('ticket.update', { key: task.key, title: 'Update export' })).toHaveProperty('env', 'Atlas')
  expect(await call('ticket.update', { key: task.key, env: 'Boreal' })).toHaveProperty('env', 'Boreal')
  await channels.reconcileProjectChannels(['alpha'])
  const story = await call('ticket.create', { title: 'Plan export', type: 'story', project: 'alpha', env: 'Boreal' })
  expect(story).not.toHaveProperty('env')
  expect(await call('ticket.update', { key: story.key, env: 'Boreal' })).not.toHaveProperty('env')
  expect(await call('ticket.update', { key: task.key, type: 'epic' })).not.toHaveProperty('env')
  const caller = TicketBoard.run(workspace, false, board => openPlanner(board, story.key), undefined, undefined, readConfig())
  const synced = await rpc.invoke('ticket.syncPlanned', { key: story.key, summary: 'Plan the export.', tasks: [{ title: 'Implement export' }] }, caller)
  expect(synced).toMatchObject({ children: [{ env: 'Atlas' }] })
})

it('uses unfiltered project views when the workspace has no project definitions', async () => {
  const { workspace, channels, call } = await fixture()
  expect(resolveHostVisibleProjects(workspace)).toBeNull()
  await channels.reconcileProjectChannels(['alpha', 'beta'])
  await channels.reconcileProjectChannels(null)
  const project = await call('ticket.create', { title: 'Unregistered backlog', project: 'alpha', type: 'story' })
  const general = await call('ticket.create', { title: 'General backlog', type: 'story' })
  expect(await call('project.catalog', {})).toEqual([])
  expect((await call('channel.list', {})).channels.map(channel => channel.name).sort()).toEqual(['alpha', 'beta'])
  expect((await call('ticket.list', {})).map(ticket => ticket.key).sort()).toEqual([general.key, project.key].sort())
  expect((await call('ticket.tree', {})).roots.map(ticket => ticket.key).sort()).toEqual([general.key, project.key].sort())
})
