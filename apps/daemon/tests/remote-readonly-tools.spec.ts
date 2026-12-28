import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { INVALID_PARAMS, ProtocolError } from '@wrenyard/protocol/common'
import type { MeshHubReply, MeshHubRequest } from '@wrenyard/mesh'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { registerDaemonMeshCalls } from '../lib/daemon/daemon.mts'
import type { BotProjects } from '../lib/daemon/services/bot-agents/config.mts'
import { createAgentToolRunner, type AgentToolContext } from '../lib/daemon/services/bot-agents/tools.mts'
import { MESH_CALL_VERSION, MESH_CALL_VERSION_HEADER, MeshCalls } from '../lib/mesh/call.mts'
import { MeshDirectory } from '../lib/mesh/directory.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const project = 'reports'
const env = 'studio'
const localId = randomUUID(), remoteId = randomUUID()
const overview = { name: project, path: 'checkout', worktree_count: 0 }
const statuses = [overview, { ...overview, name: 'private' }]

// Only the network hop is replaced. Both MeshCalls instances use the signed wire protocol.
function fixture(access: BotProjects = new Set([project])) {
  const root = mkdtempSync(join(tmpdir(), 'readonly-tools-'))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  for (const name of [project, 'private']) {
    const dir = join(root, 'projects', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${name}.wyproj`), JSON.stringify({ name, description: name, hosts: { [env]: root } }))
  }
  const self = { version: '2.0.0', envName: 'desk', lanUrls: [] }
  const directory = new MeshDirectory({ path: join(root, 'directory.json'), nodeId: localId, self })
  const peer = { ...self, nodeId: remoteId, envName: env, revision: 1, ageMs: 0 }
  directory.merge([peer])
  const common = { key: randomBytes(32), version: self.version, log: vi.fn(), noncePath: join(root, 'nonces.sqlite') }
  const receiver = new MeshCalls({ ...common, nodeId: remoteId, send: async () => { throw new Error('Unexpected relay') } })
  const rpc = new RpcRouter()
  const remoteInvoke = vi.spyOn(rpc, 'invoke')
  const remoteTasks = vi.fn(() => { throw new Error('Unexpected agent task') })
  registerDaemonMeshCalls(receiver, rpc, remoteTasks)
  const send = vi.fn(async (target: string, request: MeshHubRequest): Promise<MeshHubReply> => {
    expect(target).toBe(remoteId)
    const { status, body } = await receiver.receive(request.headers, request.body)
    return { status, body: Buffer.from(body), headers: [[MESH_CALL_VERSION_HEADER, MESH_CALL_VERSION]] }
  })
  const calls = new MeshCalls({ ...common, nodeId: localId, send })
  const invoke = vi.fn()
  const startTask = vi.fn<AgentToolContext['startTask']>()
  const context: AgentToolContext = {
    workspaceRoot: root, directory: root, routinesDir: root, botId: 'helper', currentProjectScope: async () => access,
    currentPermissions: async () => [], startTask, listTasks: vi.fn(), cancelTask: vi.fn(),
    messageScope: vi.fn(), message: vi.fn(), refreshIdentity: vi.fn(),
  }
  const runner = createAgentToolRunner({ mesh: { directory, calls }, rpc: { invoke } })
  const run = (name: string, args: object, acceptsImages = false) => runner({ name, arguments: JSON.stringify(args), acceptsImages }, context)
  async function read(name: string, args: object) {
    const { status, result } = await run(name, args)
    expect(status, String(result)).toBe('done')
    return JSON.parse(String(result))
  }
  onTestFinished(async () => {
    await Promise.all([calls.close(), receiver.close(), directory.close()])
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
    expect(startTask).not.toHaveBeenCalled()
    expect(remoteTasks).not.toHaveBeenCalled()
  })
  return { calls, send, directory, peer, rpc, remoteInvoke, invoke, context, run, read, root }
}

it('routes all five reads by authorized ticket owner and preserves pages, redaction and image blocks', async () => {
  const { root, invoke, rpc, remoteInvoke, read, run } = fixture()
  const [key, hidden] = TicketBoard.run(root, false, board => [project, 'private'].map(name => board.create({ title: name, project: name }).key))
  invoke.mockResolvedValue({ key, env, project })
  const files = ['one', 'two'].map(path => ({ path, status: 'modified' as const }))
  rpc.register('ticket.changes', () => ({ source: 'worktree', files, commits: [], fingerprint: 'snapshot', totals: { files: 2, additions: 1, deletions: 0 } }))
  rpc.register('ticket.diff', () => ({ files: [{ ...files[0], patch: '+line' }], fingerprint: 'snapshot', omittedFiles: 0 }))
  const message = { id: 'first', authorKind: 'user' as const, authorId: 'user', text: `See ${hidden}`, createdAt: new Date().toISOString() }
  rpc.register('ticket.chat.list', () => ({ messages: [message], activeRuns: [], totalCount: 2, hasMore: true }))
  const attachment = { kind: 'upload' as const, id: 'photo', name: 'photo.png', uri: 'ticket://photo', mime: 'image/png', added_by: 'user', added_at: message.createdAt }
  rpc.register('ticket.attachments.list', () => ({ key, type: 'task', attachments: [attachment] }))
  const image = { status: 'done' as const, result: [{ type: 'image' as const, data: 'AQID', mimeType: 'image/png' }] }
  rpc.register('ticket.attachments.view', () => image)

  expect(await read('ticket_changes', { key, limit: 1 })).toMatchObject({ files: [files[0]], nextOffset: 1 })
  expect(await read('ticket_diff', { key, paths: ['one'] })).toMatchObject({ files: [{ patch: '+line' }] })
  expect(await read('ticket_chat_read', { key })).toMatchObject({ messages: [{ text: 'See [hidden]' }], before: 'first' })
  expect(await read('ticket_attachments_list', { key })).toEqual({ key, type: 'task', attachments: [attachment] })
  expect(await run('ticket_attachments_view', { key, id: 'photo' }, true)).toEqual(image)
  expect(invoke.mock.calls.map(([method, params]) => [method, params])).toEqual(Array(5).fill(['ticket.get', { key, scope: 'workspace' }]))
  expect(remoteInvoke.mock.calls).toEqual([
    ['ticket.changes', { key }, undefined], ['ticket.diff', { key, paths: ['one'] }, undefined],
    ['ticket.chat.list', { key, limit: 10 }, undefined], ['ticket.attachments.list', { key, scope: 'workspace' }, undefined],
    ['ticket.attachments.view', { key, id: 'photo' }, { acceptsImages: true }],
  ])
})

it('rejects hidden tickets, inaccessible Story evidence and unregistered or unauthorized projects before sending', async () => {
  const { run, send, invoke } = fixture()
  const key = 'EX-1'
  invoke.mockResolvedValueOnce({ key, env, project: 'private' }).mockResolvedValueOnce({ key, env, project, type: 'story', files: [] })
  expect(await run('ticket_diff', { key })).toMatchObject({ status: 'failed', result: expect.stringContaining('does not exist') })
  expect(await run('ticket_attachments_view', { key, id: 'private' })).toMatchObject({ status: 'failed' })
  for (const tool of ['project_status', 'project_diff', 'project_worktree_list']) {
    for (const name of ['private', 'reports/missing']) {
      expect(await run(tool, { project: name, env })).toEqual({ status: 'failed', result: `Project '${name}' is not registered` })
    }
    if (tool !== 'project_status') expect(await run(tool, { env })).toMatchObject({ status: 'failed' })
  }
  expect(send).not.toHaveBeenCalled()
})

it('resolves project reads by nodeId or device name, strips env and filters both local and remote status lists', async () => {
  const { read, rpc, invoke, remoteInvoke, send } = fixture()
  rpc.register('project.status', ({ project }) => project ? { name: project, path: 'checkout', worktrees: [] } : statuses)
  rpc.register('project.diff', ({ project }) => ({ project, diff: '+remote' }))
  rpc.register('project.worktree.list', () => [])
  invoke.mockResolvedValue(statuses)
  for (const args of [{}, { env: 'desk' }, { env: localId }]) expect(await read('project_status', args)).toEqual([overview])
  expect(invoke).toHaveBeenLastCalledWith('project.status', {}, expect.anything())
  expect(send).not.toHaveBeenCalled()
  expect(await read('project_status', { env })).toEqual([overview])
  expect(await read('project_status', { env: 'STUDIO', project })).toMatchObject({ name: project, worktrees: [] })
  expect(await read('project_diff', { env: remoteId, project, staged: true })).toEqual({ project, diff: '+remote' })
  expect(await read('project_worktree_list', { env: 'studio.local', project })).toEqual([])
  expect(remoteInvoke.mock.calls.map(([, params]) => params)).toEqual([{}, { project }, { project, staged: true }, { project }])
})

it('keeps local ticket reads local and reports unavailable, ambiguous, offline and outdated devices without fallback', async () => {
  const { context, run, read, invoke, send, directory, peer } = fixture('*')
  const key = 'EX-1'
  invoke.mockResolvedValueOnce({ key, project, env: 'DESK.local' }).mockResolvedValueOnce({ files: [], commits: [] })
  expect(await read('ticket_changes', { key })).toMatchObject({ files: [] })
  const unpaired = createAgentToolRunner({ rpc: { invoke }, readConfig: () => ({ envName: 'desk' }) })
  expect(await unpaired({ name: 'project_status', arguments: JSON.stringify({ env }) }, context)).toMatchObject({ status: 'failed', result: expect.stringContaining('mesh_unavailable') })
  expect(await run('project_status', { env: 'missing' })).toMatchObject({ status: 'failed', result: expect.stringContaining('node_not_found') })
  expect(await run('project_diff', { env, project: 'missing' })).toMatchObject({ status: 'failed', result: expect.stringContaining('not registered') })
  invoke.mockResolvedValueOnce({ key, project, env: 'desk-2' })
  expect(await run('ticket_changes', { key })).toMatchObject({ status: 'failed', result: expect.stringContaining('node_not_found') })
  directory.merge([{ ...peer, nodeId: randomUUID() }])
  expect(await run('project_status', { env })).toMatchObject({ status: 'failed', result: expect.stringContaining('node_ambiguous') })
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce({ error: 'node_offline' }).mockResolvedValueOnce({ error: 'node_offline' })
    .mockResolvedValueOnce({ status: 404, headers: [], body: Buffer.alloc(0) })
  invoke.mockResolvedValueOnce({ key, project, env: remoteId })
  expect(await run('ticket_diff', { key })).toMatchObject({ status: 'failed', result: expect.stringContaining('node_offline') })
  expect(await run('project_status', { env: remoteId })).toMatchObject({ status: 'failed', result: expect.stringContaining('node_offline') })
  expect(await run('project_status', { env: remoteId })).toMatchObject({ status: 'failed', result: expect.stringContaining('version_too_old') })
  expect(send).toHaveBeenCalledTimes(3)
})

it('wires exactly eight read-only capabilities and distinguishes RPC refusals from missing mesh methods', async () => {
  const { calls, rpc, run, remoteInvoke } = fixture()
  const expected = ['ticket.changes', 'ticket.diff', 'ticket.attachments.list', 'ticket.attachments.view', 'ticket.chat.list',
    'project.status', 'project.diff', 'project.worktree.list'].map(method => `readonly.${method}`)
  expect(await calls.call(remoteId, 'capabilities')).toMatchObject({ ok: true, result: { methods: [
    'capabilities', 'agent.task.start', 'agent.task.status', 'agent.task.cancel', ...expected,
  ].sort() } })
  for (const method of ['readonly.project.commit', 'readonly.ticket.update', 'readonly.shell', 'readonly.ticket.get']) {
    expect(await calls.call(remoteId, method)).toMatchObject({ ok: false, error: 'method_not_found' })
  }
  expect(remoteInvoke).not.toHaveBeenCalled()
  const message = 'No checkout for this project on the target device.'
  rpc.register('project.diff', () => { throw new ProtocolError({ ...INVALID_PARAMS, message }) })
  expect(await calls.call(remoteId, 'readonly.project.diff', { project })).toEqual({ ok: true, result: { ok: false, message } })
  expect(await run('project_diff', { project, env })).toEqual({ status: 'failed', result: message })
})
