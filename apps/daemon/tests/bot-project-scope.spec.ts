import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { hostname, tmpdir } from 'node:os'
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TicketView } from '@wrenyard/protocol/workspace'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService, type PiLaunchSpec } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { createBotDirectory, resolveBotProjectScope, validateConfig } from '../lib/daemon/services/bot-agents/config.mts'
import { ticketKeyRedactor } from '../lib/daemon/services/bot-agents/tools.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerWorkspaceDocHandlers } from '../lib/server/handlers/workspace-doc.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

// Bot project scope spec, sections 5.2 and 5.3. Only the Pi launch boundary is replaced.
let root: string, rpc: RpcRouter, runtime: PiRuntimeService, service: TicketRouterService
let channels: ChannelStore, kernel: BotAgentKernel, channelId: string
let parent: TicketView, story: TicketView, sibling: TicketView, other: TicketView, unbound: TicketView
let launches: PiLaunchSpec[], releases: (() => void)[]
const ids = ['app', 'app/ci', 'app/sync', 'other']
const project = 'app/sync'

async function setScope(projects: '*' | string[]) {
  await writeFile(join(root, 'bots', 'helper', 'bot.json'), JSON.stringify({ tools: { agent: true, docs: true }, projects }))
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bot-project-scope-'))
  const stateRoot = join(root, 'state'), bots = join(root, 'bots')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  for (const id of ids) {
    const directory = join(root, 'projects', id), name = id.split('/').at(-1)!
    await mkdir(join(directory, 'instructions'), { recursive: true })
    await writeFile(join(directory, `${name}.wyproj`), JSON.stringify({ name, description: id, hosts: { [hostname()]: root } }))
    await writeFile(join(directory, 'instructions', `${name}.md`), `# Guide for ${id}\n`)
  }
  await mkdir(join(root, 'instructions'))
  await writeFile(join(root, 'instructions', 'private.md'), '---\nprojects: [app/ci]\n---\n# Private guide\n')
  await writeFile(join(root, 'projects', 'other', 'notes.md'), 'Other project notes\n')
  await writeFile(join(root, 'projects', project, 'notes.md'), 'In-scope project notes\n')
  await mkdir(bots)
  for (const id of ['helper', 'chief']) await createBotDirectory(join(bots, id), { name: id, body: '' }, false, { agent: true })
  await setScope([project])
  const readConfig = () => normalizeWrenyardServiceConfig({ models: { default: { model: 'fixture/bot' } } }, { configDir: root })
  runtime = new PiRuntimeService({ readConfig })
  launches = []
  releases = []
  vi.spyOn(runtime, 'launch').mockImplementation(async (spec, options) => {
    const done = { exitCode: 0, model: 'fixture/bot', reasoningEffort: 'default' as const, outputStarted: false, timedOut: false, cancelled: false }
    // A background task reports its conclusion at once, so its result wake is the only follow-up turn.
    if (spec.owner?.kind === 'bot-task') {
      options?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0, record: { type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Checked.' }], stopReason: 'stop' } } })
      return { runId: spec.runId, pid: 0, model: 'fixture/bot', subscribe: () => () => {}, kill: async () => {}, wait: async () => ({ ...done, outputStarted: true }) }
    }
    launches.push(spec)
    let release!: () => void
    const completion = new Promise<void>(resolve => { release = resolve })
    releases.push(release)
    return { runId: spec.runId, pid: 0, model: 'fixture/bot', subscribe: () => () => {}, kill: async () => release(), wait: async () => { await completion; return done } }
  })
  channels = new ChannelStore({ workspaceRoot: root, stateRoot })
  const bridge = new ChannelTicketBridge(root, channels, error => { throw error })
  service = new TicketRouterService(root, readConfig, await fixedBudget(), runtime, bridge)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, readConfig)
  await service.ticketSessions!.planners.pause()
  registerChannelHandlers(rpc, channels, bridge)
  registerProjectHandlers(rpc, { workspaceRoot: root })
  const persistence = createJsonlPersistence({ workspaceRoot: root, stateRoot })
  registerWorkspaceDocHandlers(rpc, new WorkspaceDocService(root, createDocumentAuthority({ workspaceRoot: root, stateRoot, persistence })))
  kernel = createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir: bots, deviceBotsDir: join(root, 'device'),
    stateDir: join(stateRoot, 'bots'), piRuntime: runtime, readConfig, rpc, channels, log: () => {} })
  await channels.reconcileProjectChannels(['app', 'other'])
  await kernel.ensureProjectBot('app')
  await kernel.start()
  bridge.botRunnable = kernel.runnable
  channelId = (await channels.getChannelByRootProject('app'))!.id
  const create = (title: string, args: object) => rpc.invoke('ticket.create', { title, ...args }) as Promise<TicketView>
  parent = await create('Root Story', { project: 'app', type: 'story' })
  other = await create('Other Story', { project: 'other', type: 'story' })
  story = await create('Sync Story', { project, type: 'story', parent: parent.key, blocked_by: [other.key] })
  sibling = await create('CI Story', { project: 'app/ci', type: 'story', parent: story.key, blocked_by: [story.key] })
  unbound = await create('Unbound Task', {})
})

/** Ends every scripted model turn and waits until no Bot wake is running or queued. */
async function settle() {
  await expect.poll(async () => {
    for (const release of releases.splice(0)) release()
    return !kernel.busy && !kernel.list().some(bot => bot.queued)
  }, { timeout: 5000 }).toBe(true)
}

afterEach(async () => {
  await settle()
  await kernel.stop()
  await service.stop()
  await runtime.shutdown()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function wake(id = 'helper', wakeId?: string) {
  await settle()
  const index = launches.length
  if (wakeId) {
    const channel = await channels.ensureExternalChannel({ connectorId: 'mock', platform: 'mock', chatType: 'dm', chatId: 'alice', botId: id, name: 'Alice' })
    await channels.postExternalMessage({ channelId: channel.id, authorId: 'alice', authorKind: 'user', text: 'Inspect projects' }, `incoming-${index}`)
    await kernel.wakeExternal({ wakeId, botId: id, channelId: channel.id, messageId: `incoming-${index}`, text: 'Inspect projects',
      external: { connectorId: 'mock', platform: 'mock', chatType: 'dm', chatId: 'alice', senderDisplayName: 'Alice', incomingMessageId: `incoming-${index}` } })
  } else if (id === 'app-bot') await channels.postMessage({ channelId, authorKind: 'user', authorId: 'user', text: 'Inspect projects' })
  else kernel.wake(id, 'Inspect projects')
  await expect.poll(() => launches[index]).toBeDefined()
  const { bot, env } = launches[index]
  async function request(name: string, args: object = {}) {
    const response = await fetch(env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST', headers: { authorization: env!.WRENYARD_BOT_TOOL_TOKEN! },
      body: JSON.stringify({ id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }) })
    return { status: response.status, text: await response.text() }
  }
  async function call(name: string, args: object = {}) {
    const result = await request(name, args)
    if (result.status !== 200) throw new Error(result.text)
    return name === 'instruction' ? result.text : JSON.parse(result.text)
  }
  const groups = ['ticket_read', 'ticket_write', 'docs_read', 'docs_write', 'card']
  if (bot!.tools.includes('agent')) groups.push('agent')
  await call('load_tools', { groups })
  return { call, request, system: bot!.system }
}

it('validates project IDs and resolves missing scopes at runtime without changing bot.json', async () => {
  for (const projects of ['*', [], ['app'], [project, 'other']]) expect(validateConfig(JSON.stringify({ projects })).projects).toEqual(projects)
  for (const projects of [null, true, 1, {}, 'app', ['app', 1], [''], ['*'], ['../other'], ['app/']]) {
    expect(() => validateConfig(JSON.stringify({ projects }))).toThrow('projects must be')
  }
  const config = validateConfig('{}')
  expect(resolveBotProjectScope(config)).toBe('*')
  expect(resolveBotProjectScope(config, 'app')).toEqual(['app'])
  const path = join(root, 'bots', 'app-bot', 'bot.json')
  const before = await readFile(path, 'utf8')
  const { call } = await wake('app-bot')
  expect((await call('ticket_list')).map((ticket: TicketView) => ticket.key).sort()).toEqual([parent.key, story.key, sibling.key].sort())
  expect(await call('project_list')).toHaveLength(3)
  await expect(call('ticket_create', { title: 'Missing project' })).rejects.toThrow('project is required')
  expect(await readFile(path, 'utf8')).toBe(before)
  expect(JSON.parse(before)).not.toHaveProperty('projects')
})

it('filters lists, nested links, history and the intent tree on every call in the same turn', async () => {
  const { call } = await wake()
  const list = await call('ticket_list', { scope: 'workspace' })
  expect(list).toMatchObject([{ key: story.key, parent: null, blocks: [], blocked_by: [] }])
  const tree = await call('ticket_tree')
  expect(tree).toMatchObject({ roots: [{ key: story.key, children: [] }] })
  const shown = await call('ticket_show', { key: story.key })
  expect(shown).toMatchObject({ parent: null, blocks: [], blocked_by: [], children: [] })
  for (const hidden of [parent, other, sibling, unbound]) expect(JSON.stringify([list, tree, shown])).not.toContain(hidden.key)
  expect(await call('project_list')).toMatchObject([{ name: project }])
  await setScope(['app'])
  expect(await call('ticket_list')).toHaveLength(3)
  expect(await call('project_list')).toHaveLength(3)
  await setScope(['not-registered'])
  expect(await call('ticket_list')).toEqual([])
  expect(await call('project_list')).toEqual([])
  await setScope([])
  expect(await call('ticket_tree')).toEqual({ roots: [], bugs: [] })
  await setScope('*')
  expect(await call('ticket_list')).toHaveLength(5)
})

it('rejects hidden targets and references as missing without writing to them', async () => {
  const { call, request } = await wake()
  const path = join(root, 'tickets', `${other.key}.json`), before = await readFile(path, 'utf8')
  // A hidden ticket and a missing ticket under a board prefix produce the same failure, whichever ticket tool is used.
  const missing = other.key.replace(/\d+$/, '999')
  for (const name of ['ticket_show', 'ticket_update', 'ticket_comment', 'ticket_transition', 'evidence_inspect']) {
    const args = name === 'ticket_update' ? { title: 'Changed' } : name === 'ticket_comment' ? { body: 'Changed' } : name === 'ticket_transition' ? { to: 'in_progress' } : {}
    for (const key of [other.key, missing]) await expect(call(name, { ...args, key })).rejects.toThrow('Ticket [hidden] does not exist.')
  }
  for (const id of ['other', 'missing', 'app', 'app/ci', 'app/sync/missing', 'app/sync/../ci']) {
    for (const name of ['project_describe', 'project_worktree_list']) await expect(call(name, { project: id })).rejects.toThrow(`Project '${id}' is not registered`)
    await expect(call('workspace_doc_read', { project: id, id: 'AGENTS.md' })).rejects.toThrow(`Project is not registered: ${id}`)
    await expect(call('workspace_doc_list', { project: id })).rejects.toThrow(`Project is not registered: ${id}`)
    const refused = await request('ticket_create', { title: 'Outside', project: id })
    expect(refused).toEqual({ status: 400, text: `Project '${id}' is not registered` })
  }
  // A document may not gain an owner outside the scope, whether `projects` is a scalar or a sequence, on create or update.
  const { name } = await call('workspace_doc_create', { project, kind: 'spec', name: 'owned', content: '# Owned' })
  const doc = { project, kind: 'spec', name }
  const read = await call('workspace_doc_read', doc)
  for (const content of ['---\nprojects: app/ci\n---\n# Shared', '---\nprojects: [app/sync, app/ci]\n---\n# Shared']) {
    await expect(call('workspace_doc_create', { project, kind: 'spec', name: 'shared', content })).rejects.toThrow('Project is not registered: app/ci')
    await expect(call('workspace_doc_update', { ...doc, base_version: read.version, content })).rejects.toThrow('Project is not registered: app/ci')
  }
  for (const links of [{ parent: other.key }, { blocks: [other.key] }, { blocked_by: [other.key] }]) {
    await expect(call('ticket_create', { title: 'Outside link', project, ...links })).rejects.toThrow('Ticket [hidden] does not exist.')
    await expect(call('ticket_link', { key: story.key, ...links })).rejects.toThrow('Ticket [hidden] does not exist.')
  }
  const card = { kind: 'diff-tbd', ticketKey: story.key, commitCount: 0, summary: 'Review' }
  await expect(call('channel_post_card', { channelId, card })).rejects.toThrow('No channel')
  await setScope(['app'])
  await expect(call('channel_post_card', { channelId, card: { ...card, ticketKey: other.key } })).rejects.toThrow(`Ticket ${other.key} does not exist.`)
  expect(await readFile(path, 'utf8')).toBe(before)
  expect(await rpc.invoke('ticket.list', {})).toHaveLength(5)
})

it('hides only whole keys under prefixes on the board, so a sync thread UUID passes unchanged', () => {
  // Regression (spec 5.3): a key-shaped pattern once matched the digit groups of a thread root UUID and broke the thread lookup.
  const threadRootId = 'b6cf62a0-e3f1-4753-9e8f-0123456789ab'
  const redact = ticketKeyRedactor(['OTHER', 'APPSYNC'], key => key === 'APPSYNC-1')
  expect(redact(`{"threadRootId":"${threadRootId}"}`)).toBe(`{"threadRootId":"${threadRootId}"}`)
  expect(redact('Compare OTHER-1 with OTHER-999 in /tickets/OTHER-1.json')).toBe('Compare [hidden] with [hidden] in /tickets/[hidden].json')
  expect(redact('APPSYNC-1 stays; NOPE-999 and sha256-123456 are not tickets')).toBe('APPSYNC-1 stays; NOPE-999 and sha256-123456 are not tickets')
  expect(ticketKeyRedactor([], () => false)('OTHER-1 and -1')).toBe('OTHER-1 and -1')
})

it('hides other tickets alike in results and in failure messages, whether or not they exist', async () => {
  const missing = other.key.replace(/\d+$/, '999')
  TicketBoard.run(root, false, board => {
    board.comment(story.key, `Compare ${other.key} with ${missing}.`, 'local')
    board.update(other.key, { worktree_id: 'shared-wt' }, 'local')
  })
  const { call, request } = await wake()
  const shown = await call('ticket_show', { key: story.key })
  expect(shown.comments.at(-1).body).toBe('Compare [hidden] with [hidden].')
  expect(JSON.stringify(shown)).not.toContain(other.key)
  // The board names the ticket holding the worktree; the scoped Bot's failure names none.
  const claimed = await request('ticket_update', { key: story.key, worktree_id: 'shared-wt' })
  expect(claimed).toEqual({ status: 400, text: 'Worktree shared-wt is already claimed by [hidden]. A worktree belongs to at most one ticket.' })
  expect((await rpc.invoke('ticket.get', { key: story.key }) as TicketView).meta?.worktree_id).toBeUndefined()
})

it('supports ticket and document writes and starts scoped Story sync in the root channel from a DM', async () => {
  const { call } = await wake()
  const { key } = await call('ticket_create', { title: 'Scoped Task', type: 'task', project, parent: story.key })
  expect(await call('ticket_update', { key, title: 'Updated Task' })).toMatchObject({ title: 'Updated Task', parent: story.key })
  expect(await call('ticket_comment', { key, body: 'Reviewed' })).toMatchObject({ comments: [{ body: 'Reviewed' }] })
  expect(await call('ticket_transition', { key, to: 'blocked', reason: 'Waiting' })).toMatchObject({ status: 'blocked' })
  const { name } = await call('workspace_doc_create', { project, kind: 'spec', name: 'scoped-write', content: '# Scoped write' })
  const doc = { project, kind: 'spec', name }
  expect(await call('workspace_doc_list', { project })).toMatchObject({ documents: [doc] })
  const read = await call('workspace_doc_read', doc)
  await call('workspace_doc_update', { ...doc, base_version: read.version, content: read.content.replace('Scoped write', 'Updated') })
  expect((await call('workspace_doc_read', doc)).content).toContain('# Updated')
  const started = await call('ticket_transition', { key: story.key, to: 'in_progress' })
  expect(started).toMatchObject({ status: 'in_progress', sync_thread: { channel_id: channelId, thread_root_id: expect.any(String) } })
  expect((await channels.listThread({ channelId, threadRootId: started.sync_thread.thread_root_id })).root.channelId).toBe(channelId)
  expect(await rpc.invoke('ticket.get', { key: sibling.key })).toMatchObject({ status: 'backlog' })
})

it('scopes instructions, workspace version control and background task starts, preserving chief defaults', async () => {
  // A child project does not inherit its parent's instructions, and the instruction tool re-checks the live scope.
  const scoped = await wake()
  expect(scoped.system).toContain('- sync (Guide for app/sync)')
  for (const hidden of ['(Guide for app)', 'Guide for app/ci', 'Guide for other', 'Private guide']) expect(scoped.system).not.toContain(hidden)
  expect(await scoped.call('instruction', { name: 'sync' })).toContain('Guide for app/sync')
  for (const name of ['app', 'ci', 'private', 'other']) await expect(scoped.call('instruction', { name })).rejects.toThrow('Unknown or unapproved instruction')
  for (const op of ['status', 'diff', 'commit', 'pull', 'push']) await expect(scoped.call(`workspace_vcs_${op}`)).rejects.toThrow('requires access to all projects')
  const start = { op: 'start', task: 'Inspect' }
  await expect(scoped.call('agent', start)).rejects.toThrow('project is required')
  await expect(scoped.call('agent', { ...start, project: 'other' })).rejects.toThrow('not registered')
  await expect(scoped.call('agent', { ...start, project: 'app/sync/missing' })).rejects.toThrow("Project 'app/sync/missing' is not registered")
  // A root grant covers its own instructions, every descendant's, and instructions declared for any of them.
  await setScope(['app'])
  const rootScoped = await wake()
  for (const row of ['(Guide for app)', '(Guide for app/ci)', '(Guide for app/sync)', 'Private guide']) expect(rootScoped.system).toContain(row)
  for (const hidden of ['Guide for other']) expect(rootScoped.system).not.toContain(hidden)
  for (const name of ['app', 'ci', 'sync', 'private']) expect((await rootScoped.request('instruction', { name })).status).toBe(200)
  await expect(rootScoped.call('instruction', { name: 'other' })).rejects.toThrow('Unknown or unapproved instruction')
  await setScope([])
  await expect(rootScoped.call('instruction', { name: 'sync' })).rejects.toThrow('Unknown or unapproved instruction')
  const chief = await wake('chief')
  for (const id of ids) expect(chief.system).toContain(`- ${id}:`)
  for (const row of ['(Guide for app)', '(Guide for app/ci)', '(Guide for app/sync)', 'Private guide', 'Guide for other']) expect(chief.system).toContain(row)
  expect(await chief.call('ticket_show', { key: unbound.key })).toMatchObject({ project: null })
  expect(await chief.call('agent', start)).toMatchObject({ taskId: expect.stringMatching(/^task-/) })
})

// Regression: a connector wake's colon prevented Windows from creating the tool directory.
it.each([
  ['ext-wake:0123456789abcdef01234567', 'ext-wake%3A0123456789abcdef01234567'],
  ['ext-wake:a<>"/\\|?*.', 'ext-wake%3Aa%3C%3E%22%2F%5C%7C%3F%2A%2E'],
])('uses one Windows-safe directory for the tools, result and reply files of %s', async (wakeId, segment) => {
  const { request } = await wake('helper', wakeId)
  const { bot, resultFilePath, runId } = launches[0]
  const dir = join(root, 'state', 'bots', 'runs', segment)
  expect(runId).toBe(wakeId)
  expect(bot!.extension).toBe(join(dir, 'tools.mjs'))
  expect(resultFilePath).toBe(join(dir, 'result.json'))
  expect(basename(bot!.sessionDir)).toBe(segment)
  const output = join(dir, 'reply.txt')
  await writeFile(output, 'Reply')
  expect((await request('reply_files', { paths: [output] })).status).toBe(200)
})

// Regression: ticket thread IDs contain a colon that Windows rejects in directory names.
it('escapes the ticket thread in the Windows session path without changing the conversation ID', async () => {
  const threadRootId = await channels.ticketMessageThread(channelId, { ...parent, key: 'APP-156' })
  await channels.replyInThread({ channelId, threadRootId, authorKind: 'user', authorId: 'user', text: 'Review this ticket' })
  await expect.poll(() => launches[0]).toBeDefined()
  const { bot, prompt, runId } = launches[0]
  expect(prompt).toContain('ticket-message:APP-156')
  expect(bot!.sessionDir).toBe(join(root, 'state', 'bots', 'pi', 'app-bot', channelId, 'ticket-message%3AAPP-156', runId))
})

// Bot isolation applies even with all projects granted and when another Bot uses the same names.
it('keeps private memory, identity and device routines local to the calling Bot', async () => {
  const helper = join(root, 'bots', 'helper')
  const chief = join(root, 'bots', 'chief')
  const device = join(root, 'device', 'helper', 'routines')
  const note = { name: 'format', description: 'Export format', type: 'project', content: 'Use CSV.' }
  await mkdir(join(root, 'memories'))
  await writeFile(join(root, 'MEMORY.md'), 'workspace index')
  await writeFile(join(root, 'memories', 'format.md'), 'workspace note')
  await writeFile(join(chief, 'MEMORY.md'), 'chief index')
  await writeFile(join(chief, 'memory', 'format.md'), 'chief note')
  const chiefIdentity = await readFile(join(chief, 'IDENTITY.md'), 'utf8')
  const { call, request, system } = await wake('helper', 'private-tools')
  expect(system).not.toContain('workspace index')
  expect(system).not.toContain('chief index')
  await call('load_tools', { groups: ['memory', 'routine'] })
  expect(await call('memory', { op: 'list' })).toEqual([])
  expect((await request('memory', { op: 'read', name: note.name })).status).toBe(400)
  await call('memory', { op: 'save', ...note })
  await call('memory', { op: 'update', ...note, previous: note.content, content: 'Use JSON.' })
  expect((await call('memory', { op: 'read', name: note.name })).text).toContain('Use JSON.')
  expect(await readFile(join(helper, 'MEMORY.md'), 'utf8')).toContain('memory/format.md')
  await call('memory', { op: 'identity', name: 'Assistant' })
  expect(await readFile(join(helper, 'IDENTITY.md'), 'utf8')).toContain('Assistant')
  const create = { op: 'create', text: 'Check export', intervalMinutes: 30 }
  const { id } = await call('routine', create)
  const foreign = join(root, 'device', 'chief', 'routines')
  await mkdir(foreign, { recursive: true })
  const original = await readFile(join(device, `${id}.md`), 'utf8')
  await writeFile(join(foreign, `${id}.md`), original)
  await call('routine', { op: 'update', id, text: 'Check import' })
  expect(await call('routine', { op: 'list' })).toMatchObject([{ id, prompt: 'Check import' }])
  for (const op of ['read', 'save', 'update', 'remove']) {
    expect((await request('memory', { op, ...note, name: '../../chief/memory/format', previous: 'chief note' })).status).toBe(400)
  }
  for (const op of ['update', 'remove']) {
    expect((await request('routine', { op, id: `../../chief/routines/${id}` })).status).toBe(400)
  }
  expect((await request('routine', { ...create, id: '../bad' })).status).toBe(400)
  expect((await request('routine', { ...create, name: '../bad' })).status).toBe(400)
  expect((await request('memory', { op: 'identity', name: '../chief' })).status).toBe(400)
  await call('memory', { op: 'remove', name: note.name, previous: 'Use JSON.' })
  await call('routine', { op: 'remove', id })
  expect(await readdir(join(helper, 'memory'))).toEqual([])
  expect(await readdir(device)).toEqual([])
  await setScope('*')
  for (const path of ['MEMORY.md', 'memories/format.md', 'bots/chief/MEMORY.md']) {
    expect((await request('reply_files', { paths: [path] })).status).toBe(400)
  }
  expect(await readFile(join(root, 'MEMORY.md'), 'utf8')).toBe('workspace index')
  expect(await readFile(join(root, 'memories', 'format.md'), 'utf8')).toBe('workspace note')
  expect(await readFile(join(chief, 'MEMORY.md'), 'utf8')).toBe('chief index')
  expect(await readFile(join(chief, 'memory', 'format.md'), 'utf8')).toBe('chief note')
  expect(await readFile(join(chief, 'IDENTITY.md'), 'utf8')).toBe(chiefIdentity)
  expect(await readFile(join(foreign, `${id}.md`), 'utf8')).toBe(original)
})

it('refuses linked memory and routine paths even when replaced during a running turn', async () => {
  const helper = join(root, 'bots', 'helper')
  const chief = join(root, 'bots', 'chief')
  const device = join(root, 'device', 'helper')
  const foreign = join(root, 'device', 'chief', 'routines')
  await mkdir(foreign, { recursive: true })
  await writeFile(join(foreign, '1234abcd.md'), '---\nintervalMinutes: 10\n---\nPrivate routine')
  await writeFile(join(root, 'MEMORY.md'), 'workspace index')
  await link(join(root, 'MEMORY.md'), join(helper, 'MEMORY.md'))
  const { system, request, call } = await wake()
  expect(system).not.toContain('workspace index')
  await call('load_tools', { groups: ['memory', 'routine'] })
  const create = { op: 'create', text: 'Check export', intervalMinutes: 30 }
  await mkdir(device)
  await symlink(foreign, join(device, 'routines'), 'dir')
  expect((await request('routine', create)).status).toBe(400)
  await rename(device, `${device}-old`)
  await symlink(join(root, 'device', 'chief'), device, 'dir')
  expect((await request('routine', { op: 'list' })).status).toBe(400)
  expect((await request('routine', { op: 'remove', id: '1234abcd' })).status).toBe(400)
  expect(await readdir(foreign)).toEqual(['1234abcd.md'])
  await link(join(root, 'MEMORY.md'), join(helper, 'memory', 'shared.md'))
  expect((await request('memory', { op: 'read', name: 'shared' })).status).toBe(400)
  await rename(join(helper, 'memory'), join(helper, 'original'))
  await symlink(join(chief, 'memory'), join(helper, 'memory'), 'dir')
  expect((await request('memory', { op: 'list' })).status).toBe(400)
  await rename(helper, `${helper}-old`)
  await symlink(chief, helper, 'dir')
  expect((await request('memory', { op: 'identity', name: 'Changed' })).status).toBe(400)
  expect((await request('memory', { op: 'save', name: 'note', description: 'Note', type: 'user', content: 'Changed' })).status).toBe(400)
  expect(await readdir(join(chief, 'memory'))).toEqual([])
  expect(await readFile(join(chief, 'IDENTITY.md'), 'utf8')).not.toContain('Changed')
})

it('reports files outside the project scope as missing when a scoped external Bot replies with them', async () => {
  const { request } = await wake('helper', 'external-0')
  for (const path of [`tickets/${other.key}.json`, 'projects/other/notes.md']) {
    const name = path.split('/').at(-1)!
    expect(await request('reply_files', { paths: [path] })).toEqual({ status: 400, text: `Attachment file not found: ${name}` })
  }
  expect(await request('reply_files', { paths: ['missing.txt'] })).toEqual({ status: 400, text: 'Attachment file not found: missing.txt' })
  const allowed = await request('reply_files', { paths: ['projects/app/sync/notes.md'] })
  expect(allowed.status).toBe(200)
  expect(JSON.parse(allowed.text)).toMatchObject({ attachments: [{ name: 'notes.md', bytes: Buffer.byteLength('In-scope project notes\n') }] })
})
