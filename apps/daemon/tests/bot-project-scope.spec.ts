import { toolRequest } from './bot-tool-transport.ts'
import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { hostname, tmpdir } from 'node:os'
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TicketView } from '@wrenyard/protocol/workspace'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { createBotDirectory, resolveBotProjectScope, validateConfig } from '../lib/daemon/services/bot-agents/config.mts'
import { ticketKeyRedactor } from '../lib/daemon/services/bot-agents/tools.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { ticketCard } from '../lib/core/ticket/channel-events.mts'
import { escalationEvent } from '../lib/core/ticket/event-bus.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerWorkspaceDocHandlers } from '../lib/server/handlers/workspace-doc.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

// Bot project scope spec, sections 5.2 and 5.3. Only the Pi launch boundary is replaced.
let root: string, rpc: RpcRouter, runtime: AgentExecutor, service: TicketRouterService
let channels: ChannelStore, kernel: BotAgentKernel, channelId: string
let createKernel: () => BotAgentKernel
let parent: TicketView, story: TicketView, sibling: TicketView, other: TicketView, unbound: TicketView
let launches: AgentRunSpec[], releases: (() => void)[]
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
  runtime = new AgentExecutor({ readConfig })
  launches = []
  releases = []
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    const done = { status: 'completed' as const, finalText: '', exitCode: 0, model: 'fixture/bot', reasoningEffort: 'default' as const, outputStarted: false, timedOut: false, cancelled: false }
    // A background task reports its conclusion at once, so its result wake is the only follow-up turn.
    if (spec.meta.owner?.kind === 'bot-task') {
      options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: 'Checked.' })
      return { runId: spec.meta.runId, pid: 0, model: 'fixture/bot', subscribe: () => () => {}, cancel: async () => {}, result: Promise.resolve({ ...done, finalText: 'Checked.', outputStarted: true }) }
    }
    launches.push(spec)
    let release!: () => void
    const completion = new Promise<void>(resolve => { release = resolve })
    releases.push(release)
    return { runId: spec.meta.runId, pid: 0, model: 'fixture/bot', subscribe: () => () => {}, cancel: async () => release(), result: (async () => { await completion; return done })() }
  })
  channels = new ChannelStore({ workspaceRoot: root, stateRoot })
  const bridge = new ChannelTicketBridge(root, channels, error => { throw error })
  service = new TicketRouterService(root, readConfig, await fixedBudget(), runtime, bridge, undefined, id => kernel.hasBot(id))
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, readConfig)
  await service.ticketSessions!.planners.pause()
  registerChannelHandlers(rpc, channels, bridge)
  registerProjectHandlers(rpc, { workspaceRoot: root })
  const persistence = createJsonlPersistence({ workspaceRoot: root, stateRoot })
  registerWorkspaceDocHandlers(rpc, new WorkspaceDocService(root, createDocumentAuthority({ workspaceRoot: root, stateRoot, persistence })))
  createKernel = () => createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir: bots, deviceBotsDir: join(root, 'device'),
    stateDir: join(stateRoot, 'bots'), piRuntime: runtime, readConfig, rpc, channels, log: () => {} })
  kernel = createKernel()
  await channels.reconcileProjectChannels(['app', 'other'])
  await kernel.ensureProjectBot('app')
  await kernel.start()
  bridge.botRunnable = kernel.runnable
  bridge.wakeEnrichment = kernel.wakeEnrichment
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
  while (kernel.busy || kernel.list().some(bot => bot.queued)) {
    for (const release of releases.splice(0)) release()
    await setImmediate()
  }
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
  while (!launches[index]) await setImmediate()
  return toolsFor(launches[index])
}

async function toolsFor(spec: AgentRunSpec) {
  const { env, systemPrompt, tools } = spec
  const toolNames = [...(tools?.builtinTools ?? []), ...(tools?.customTools?.map(t => t.name) ?? [])]
  async function request(name: string, args: object = {}) {
    const response = await toolRequest(env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST', headers: { authorization: env!.WRENYARD_BOT_TOOL_TOKEN! },
      body: JSON.stringify({ id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }) })
    return { status: response.status, text: await response.text() }
  }
  async function call(name: string, args: object = {}) {
    const result = await request(name, args)
    if (result.status !== 200) throw new Error(result.text)
    return name === 'instruction' ? result.text : JSON.parse(result.text)
  }
  async function guard(tool: 'read' | 'edit' | 'write', input: Record<string, unknown>) {
    const response = await toolRequest(env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST', headers: { authorization: env!.WRENYARD_BOT_TOOL_TOKEN! },
      body: JSON.stringify({ guard: tool, input }) })
    return await response.json() as { allowed: boolean; path?: string; reason?: string }
  }
  const groups = ['ticket_read', 'ticket_write', 'docs_read', 'docs_write']
  if (toolNames.includes('agent')) groups.push('agent')
  await call('load_tools', { groups })
  return { call, request, guard, system: systemPrompt! }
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
  expect((await call('ticket_list')).rows.map((ticket: TicketView) => ticket.key).sort()).toEqual([parent.key, story.key, sibling.key].sort())
  expect((await call('project_list')).rows).toHaveLength(3)
  await expect(call('ticket_create', { title: 'Missing project' })).rejects.toThrow('project is required')
  expect(await readFile(path, 'utf8')).toBe(before)
  expect(JSON.parse(before)).not.toHaveProperty('projects')
})

it('preloads only read access to workspace files during a project enrichment wake', async () => {
  const ticket = await rpc.invoke('ticket.create', { type: 'story', project, human_input: 'Document the export workflow' }) as TicketView
  expect(ticket.meta?.enrichment?.status).toBe('pending')
  while (!launches[0]) await setImmediate()
  const { tools, prompt } = launches[0]
  const toolNames = [...(tools?.builtinTools ?? []), ...(tools?.customTools?.map(t => t.name) ?? [])]
  expect(prompt).toContain('[ticket.enrichment]')
  expect(toolNames).toEqual(expect.arrayContaining(['workspace_files_list', 'read', 'ticket_attachments_list', 'ticket_attachments_view']))
  expect(toolNames).not.toContain('evidence_view')
  expect(toolNames.filter(name => name.startsWith('workspace_doc_') || ['edit', 'write'].includes(name))).toEqual([])
})

it('lists only files under the current project grants throughout a project turn', async () => {
  const { call, request } = await wake('app-bot')
  expect(await call('workspace_files_list', { kind: 'instructions' })).toEqual({ files: ['instructions/private.md'] })
  expect((await request('workspace_doc_read')).status).toBe(400)
  expect((await request('workspace_files_list', { kind: 'bots' })).status).toBe(400)
  const config = join(root, 'bots', 'app-bot', 'bot.json')
  await writeFile(config, JSON.stringify({ projects: [project] }))
  expect(await call('workspace_files_list')).toEqual({ files: [
    'projects/app/sync/instructions/sync.md', 'projects/app/sync/notes.md', 'projects/app/sync/sync.wyproj',
  ] })
  await writeFile(config, JSON.stringify({ projects: [] }))
  expect(await call('workspace_files_list')).toEqual({ files: [] })
})

it('rechecks live owner grants before delivering a queued sibling project escalation', async () => {
  const channel = await channels.getChannel(channelId)
  const ticket = TicketBoard.run(root, false, board => {
    const { key } = board.create({ project: 'app/ci', title: 'Private CI incident' })
    board.move(key, 'in_progress', 'local')
    board.comment(key, 'Restricted build logs', 'local')
    return board.environmentBlocked(key, 'Private CI failure')
  })
  await wake('app-bot') // Keep the owner busy until its grant changes.
  expect(await kernel.wakeEscalation(channel, escalationEvent(ticket))).toBe(true)
  await writeFile(join(root, 'bots', 'app-bot', 'bot.json'), JSON.stringify({ projects: [project] }))
  await settle()
  expect(launches).toHaveLength(1)
  expect(await kernel.wakeEscalation(channel, escalationEvent(ticket))).toBe(false)
})

it.each(['prompt', 'tool result'])('starts a fresh escalation session after revoking access to a project in the previous %s', async source => {
  const ticket = TicketBoard.run(root, false, board => {
    const { key } = board.create({ project, title: 'Inspect sync' })
    board.move(key, 'in_progress', 'local')
    return board.environmentBlocked(key, source === 'prompt' ? `Wait for ${sibling.key}` : 'Wait for sync')
  })
  const channel = await channels.getChannel(channelId)
  expect(await kernel.wakeEscalation(channel, escalationEvent(ticket))).toBe(true)
  while (!launches[0]) await setImmediate()
  const first = launches[0]
  if (source === 'prompt') expect(first.prompt).toContain(sibling.key)
  else {
    expect(first.prompt).not.toContain(sibling.key)
    const { call } = await toolsFor(first)
    expect(await call('ticket_show', { key: sibling.key })).toMatchObject({ title: sibling.title, project: 'app/ci' })
  }
  const statePath = join(root, 'state', 'bots', 'kernel.json')
  const checkpoint = await readFile(statePath)
  await settle()
  await kernel.stop()
  await writeFile(statePath, checkpoint)
  await writeFile(join(root, 'bots', 'app-bot', 'bot.json'), JSON.stringify({ projects: [project] }))
  const started_at = new Date().toISOString()
  vi.spyOn(runtime, 'runRecord').mockResolvedValue({ run_id: first.meta.runId, owner: first.meta.owner as never, cwd: root, state: 'interrupted',
    session: { id: 'old', dir: first.session!.storageDir! }, started_at, daemon: { pid: 1, started_at }, pgid: null, result_file: first.meta.resultFilePath! })
  const repair = vi.spyOn(runtime, 'prepareResume').mockResolvedValue({ sessionHandle: 'old', canTruncate: true, notes: [] })
  kernel = createKernel()
  await kernel.ensureProjectBot('app')
  await kernel.start()
  await settle()
  if (source === 'prompt') expect(launches[1].prompt).toContain('Wait for [hidden]')
  else expect(launches[1].prompt).toContain(first.prompt)
  expect(launches[1].prompt).not.toContain(sibling.key)
  expect(repair).not.toHaveBeenCalled()
  expect(launches[1].sessionHandle).toBeUndefined()
  expect(launches[1].session?.fresh).toBe(true)
})

it('reuses only existing discussions for private ticket questions and starts a decision when none exists', async () => {
  const source = await channels.postMessage({ channelId, authorKind: 'bot', authorId: 'app-bot', text: 'Deployment plan' })
  const ticket = TicketBoard.run(root, false, board => {
    const created = board.create({ project, title: 'Deploy', sourceChannelId: channelId, sourceThreadId: 'missing' })
    board.move(created.key, 'in_progress', 'local')
    return board.environmentBlocked(created.key, 'Checkout busy')
  })
  const legacy = await channels.postCard({ channelId, authorKind: 'system', authorId: 'system', card: ticketCard(ticket) },
    undefined, `ticket-message:${ticket.key}`)
  const channel = await channels.getChannel(channelId)
  expect(await kernel.wakeEscalation(channel, escalationEvent(ticket))).toBe(true)
  while (!launches[0]) await setImmediate()
  const { call } = await toolsFor(launches[0])
  const ask = () => call('message', {
    text: '请确认是否立即发布。',
    cards: [{ kind: 'decision', ticketKey: ticket.key, prompt: 'Deploy now?', options: [{ id: 'yes', label: 'Deploy' }, { id: 'no', label: 'Wait' }] }],
  })
  const first = await ask()
  expect(first.threadRootId).toBe(first.messageId)
  expect((await channels.listMessages({ channelId })).messages).toMatchObject([
    source, legacy, { id: first.messageId, authorId: 'app-bot', cards: [{ kind: 'decision', ticketKey: ticket.key }] },
  ])
  TicketBoard.run(root, false, board => board.bindSyncThread([ticket.key], channelId, source.id))
  expect((await ask()).threadRootId).toBe(first.messageId)
  expect((await channels.listThread({ channelId, threadRootId: first.messageId })).replies).toMatchObject([
    { authorId: 'app-bot', cards: [{ kind: 'decision', ticketKey: ticket.key }] },
  ])
})

it('omits private tasks from escalation prompts and checks live project access on each agent list', async () => {
  const channel = await channels.getChannel(channelId)
  const block = (project: string) => TicketBoard.run(root, false, board => {
    const { key } = board.create({ project, title: 'Check deployment' })
    board.move(key, 'in_progress', 'local')
    return board.environmentBlocked(key, 'Checkout busy')
  })
  await kernel.updatePermission({ id: channel.ownerBotId, permission: 'agent', enabled: true })
  await kernel.backgroundTasks.drain() // Keep the task queued while the next escalation runs.
  const ci = block('app/ci')
  expect(await kernel.wakeEscalation(channel, escalationEvent(ci))).toBe(true)
  while (!launches[0]) await setImmediate()
  const { call } = await toolsFor(launches[0])
  const task = `Inspect private build logs for ${ci.key}`
  await call('agent', { op: 'start', project: 'app/ci', task })
  await settle()
  expect(kernel.ticketActivity(ci.key).active).toBe(true)
  const setOwnerProjects = (projects: string[]) => writeFile(join(root, 'bots', 'app-bot', 'bot.json'),
    JSON.stringify({ projects, tools: { agent: true } }))
  await setOwnerProjects([project])
  const sync = block(project)
  expect(await kernel.wakeEscalation(channel, escalationEvent(sync))).toBe(true)
  while (!launches[1]) await setImmediate()
  const { prompt } = launches[1]
  expect(prompt).toContain(sync.key)
  expect(prompt).not.toContain(task)
  expect(prompt).not.toContain('app/ci')
  expect(prompt).not.toContain(ci.key)
  const { call: syncCall } = await toolsFor(launches[1])
  const list = () => syncCall('agent', { op: 'list' })
  expect(await list()).toEqual([])
  await setOwnerProjects(['app'])
  expect(await list()).toMatchObject([{ project: 'app/ci', task }])
  await syncCall('agent', { op: 'start', project, task: `Compare ${sync.key} with ${ci.key}` })
  await setOwnerProjects([project])
  expect(await list()).toMatchObject([{ project, task: `Compare ${sync.key} with [hidden]` }])
})

it('filters links and free text throughout a visible private escalation and preserves review evidence', async () => {
  const channel = await channels.getChannel(channelId)
  await writeFile(join(root, 'bots', 'app-bot', 'bot.json'), JSON.stringify({ projects: [project] }))
  const [blocked, review] = TicketBoard.run(root, false, board => {
    const { key } = board.create({ project, title: `Check against ${sibling.key}`, blocks: [sibling.key] })
    board.move(key, 'in_progress', 'local')
    board.comment(key, `Compare ${story.key} with ${other.key}.`, 'local')
    const blocked = board.escalate(key, { reason: 'format', summary: `Check ${sibling.key}`, suggestedOptions: ['CSV', `Follow ${other.key}`] })
    const candidate = board.create({ project, title: 'Verify the preview' })
    board.claim(candidate.key, { todo_id: '12345678', worktree_id: '12345678', branch: 'preview' })
    const handoff = board.handoff(candidate.key, 'abcd1234')
    const review = board.recordReview(candidate.key, 'abcd1234', reviewIntentHash(handoff), {
      whatChanged: 'Updated preview', whatVerified: `Checked against ${other.key}`, decisionNeeded: true, reason: 'Confirm layout',
    }, [{ kind: 'screenshot', uri: `state://evidence/${candidate.key}/preview.png`, sha256: 'a'.repeat(64), bytes: 100 }])
    return [blocked, review]
  })
  for (const ticket of [blocked, review]) expect(await kernel.wakeEscalation(channel, escalationEvent(ticket))).toBe(true)
  await settle()
  expect(launches).toHaveLength(2)
  for (const { prompt } of launches) {
    expect(prompt).not.toContain(sibling.key)
    expect(prompt).not.toContain(other.key)
  }
  const [blocker, verdict] = launches.map(spec => spec.prompt)
  expect(blocker).toContain('"blocks":[]')
  expect(blocker).toContain(`Compare ${story.key} with [hidden].`)
  expect(blocker).toContain('"status":"blocked"')
  expect(blocker).toContain('"reason":"format"')
  expect(blocker).toContain('"suggestedOptions":["CSV","Follow [hidden]"]')
  expect(verdict).not.toMatch(/candidate_commit|abcd1234/)
  const { call } = await wake('app-bot')
  const detail = await call('ticket_show', { key: review.key, include: ['meta', 'history'] })
  expect(JSON.stringify(detail)).not.toMatch(/candidate_commit|abcd1234/)
  expect(verdict).toContain('Checked against [hidden]')
  expect(verdict).toContain(`state://evidence/${review.key}/preview.png`)
})

it('filters lists, nested links, history and the intent tree on every call in the same turn', async () => {
  const { call } = await wake()
  const list = await call('ticket_list', { scope: 'workspace' })
  expect(list).toMatchObject({ total: 1, rows: [{ key: story.key, parent: null, open_descendant_count: 0 }] })
  const tree = await call('ticket_tree', { status: ['backlog'], rootProject: 'app' })
  expect(tree).toMatchObject({ roots: [{ key: story.key, children: [] }] })
  const shown = await call('ticket_show', { key: story.key })
  expect(shown).toMatchObject({ parent: null, blocks: [], blocked_by: [], children: [], open_descendant_count: 0 })
  for (const hidden of [parent, other, sibling, unbound]) expect(JSON.stringify([list, tree, shown])).not.toContain(hidden.key)
  expect(await call('project_list')).toMatchObject({ total: 1, rows: [{ name: project }] })
  await setScope(['app'])
  expect((await call('ticket_list')).rows).toHaveLength(3)
  expect((await call('project_list')).rows).toHaveLength(3)
  await setScope(['not-registered'])
  expect(await call('ticket_list')).toMatchObject({ rows: [], total: 0 })
  expect(await call('project_list')).toMatchObject({ rows: [], total: 0 })
  await setScope([])
  expect(await call('ticket_tree')).toMatchObject({ roots: [], bugs: [], total: 0 })
  await setScope('*')
  expect((await call('ticket_list')).rows).toHaveLength(5)
})

it('checks the source project before listing or opening evidence collected by a visible Story', async () => {
  const png = await readFile(new URL('../../../docs/images/agents.png', import.meta.url))
  const { key, source, uri } = TicketBoard.run(root, false, board => {
    const { key } = board.create({ type: 'story', project, parent: story.key, title: 'Review export', story_fields: {
      user_value: 'Preview the report', acceptance_criteria: [{ given: 'A report', when: 'Exported', then: 'Show preview' }],
    } })
    board.move(key, 'in_progress', 'local')
    const { key: source } = board.create({ parent: key, project: 'app/ci', title: 'Render export', story_ac_ids: ['ac1'] })
    const uri = `state://evidence/${source}/1234abcd/private.png`
    const commit = 'a'.repeat(40)
    board.claim(source, { todo_id: '1234abcd', worktree_id: '1234abcd', branch: 'main' })
    board.handoff(source, commit)
    board.completeDelivery(source, { actor: 'router' }, { candidate: commit, commit, released: false,
      evidence: [{ kind: 'screenshot', uri, sha256: createHash('sha256').update(png).digest('hex'), bytes: png.length }] })
    return { key, source, uri }
  })
  const dir = join(root, 'state', 'evidence', source, '1234abcd')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'private.png'), png)
  await writeFile(join(dir, 'private.md'), 'Confidential caption')
  const { call, request } = await wake()
  await setScope(['app'])
  const { attachments: [file] } = await call('ticket_attachments_list', { key })
  expect(file).toMatchObject({ uri, description: 'Confidential caption' })
  expect((await request('ticket_attachments_view', { key, id: file.id })).text).toContain('Confidential caption')
  const wide = { allowedProjects: (id: string) => id.startsWith('app/') }
  const narrow = { allowedProjects: (id: string) => id === project }
  const read = { key, id: file.id }
  const visible = { files: [file], story_fields: { acceptance_criteria: [{ evidence: [{ uri }] }] } }
  expect(await rpc.invoke('ticket.get', { key })).toMatchObject(visible)
  expect(await rpc.invoke('ticket.get', { key }, wide)).toMatchObject(visible)
  expect(await rpc.invoke('ticket.file.read', read, wide)).toMatchObject({ url: `/api/evidence/${source}/${file.sha256}` })
  await setScope([project])
  const hidden = { files: [], story_fields: { acceptance_criteria: [{ evidence: [] }] } }
  const detail = await rpc.invoke('ticket.get', { key }, narrow)
  expect(detail).toMatchObject(hidden)
  const spec = await rpc.invoke('ticket.spec', { key }, narrow)
  expect(spec).toMatchObject(hidden)
  const parentView = await rpc.invoke('ticket.get', { key: story.key, scope: 'workspace' }, narrow)
  const rows = await rpc.invoke('ticket.list', { scope: 'workspace' }, narrow)
  const comment = await rpc.invoke('ticket.comment', { key, body: 'Review pending' }, { ...narrow, actor: 'bot:helper' })
  const json = JSON.stringify([detail, spec, parentView, rows, comment])
  for (const value of [uri, file.id, file.sha256, 'Confidential caption', 'private.png']) expect(json).not.toContain(value)
  await expect(rpc.invoke('ticket.file.read', read, narrow)).rejects.toMatchObject({ data: { code: 'file_not_found' } })
  const missing = { data: { code: 'ticket_not_found' } }
  await expect(rpc.invoke('ticket.get', { key: source }, narrow)).rejects.toMatchObject(missing)
  await expect(rpc.invoke('ticket.file.read', { key: source, id: file.id }, narrow)).rejects.toMatchObject(missing)
  expect(await rpc.invoke('ticket.get', { key }, wide)).toMatchObject(visible)
  await expect(call('ticket_attachments_list', { key: source })).rejects.toThrow('does not exist')
  expect(await call('ticket_attachments_list', { key, scope: 'workspace' })).toMatchObject({ key, attachments: [] })
  for (const id of [file.id, uri]) {
    const denied = await request('ticket_attachments_view', { key, id })
    expect(denied.status).toBe(400)
    expect(denied.text).not.toContain(file.id)
    expect(denied.text).not.toContain(uri)
    expect(denied.text).not.toContain('Confidential caption')
  }
  const shown = await call('ticket_show', { key, include: ['files'] })
  expect(shown).toMatchObject({ key, ...hidden })
})

it('checks the owning ticket before exposing verified evidence in runtime records', async () => {
  const id = '1234abcd', started_at = new Date().toISOString()
  const { key } = TicketBoard.run(root, false, board => board.create({ project: 'app/ci', title: 'Export' }))
  const uri = `state://evidence/${key}/${id}/private.png`
  service.engine.state.writeTodo({ id, ticket_key: key, project: 'app/ci', status: 'verifying', attempt: 1, worktree_id: id, worktree_path: root,
    branch: 'main', base_sha: 'a'.repeat(40), candidate_commit: null, verified_commit: null, merged_commit: null, error: null, blocked_reason: null,
    verified_evidence: [{ kind: 'screenshot', uri, sha256: 'b'.repeat(64), bytes: 100 }], created_at: started_at, updated_at: started_at,
    worker: { client: 'pi', model: 'test/model', reasoning_effort: 'low', pid: null, started_at, finished_at: started_at, exit_code: 0, result_file: join(root, 'result.json') } })
  const wide = { allowedProjects: (id: string) => id.startsWith('app/') }
  const narrow = { allowedProjects: (id: string) => id === project }
  expect(await rpc.invoke('ticket.runtime.get', { id }, wide)).toMatchObject({ verified_evidence: [{ uri }] })
  expect(await rpc.invoke('ticket.runtime.list', {}, narrow)).toEqual([])
  await expect(rpc.invoke('ticket.runtime.get', { id }, narrow)).rejects.toMatchObject({ data: { code: 'ticket_not_found' } })
})

it('rejects hidden targets and references as missing without writing to them', async () => {
  const { call, request, guard } = await wake()
  const path = join(root, 'tickets', `${other.key}.json`), before = await readFile(path, 'utf8')
  // A hidden ticket and a missing ticket under a board prefix produce the same failure, whichever ticket tool is used.
  const missing = other.key.replace(/\d+$/, '999')
  for (const name of ['ticket_show', 'ticket_update', 'ticket_comment', 'ticket_start', 'ticket_attachments_list', 'ticket_attachments_view']) {
    const args = name === 'ticket_update' ? { title: 'Changed' } : name === 'ticket_comment' ? { body: 'Changed' } : {}
    for (const key of [other.key, missing]) await expect(call(name, { ...args, key })).rejects.toThrow('Ticket [hidden] does not exist.')
  }
  for (const retiredDoc of ['workspace_doc_list', 'workspace_doc_read', 'workspace_doc_create', 'workspace_doc_update']) {
    expect((await request(retiredDoc, { project })).status).toBe(400)
  }
  for (const id of ['other', 'missing', 'app', 'app/ci', 'app/sync/missing', 'app/sync/../ci']) {
    for (const name of ['project_describe', 'project_worktree_list']) await expect(call(name, { project: id })).rejects.toThrow(`Project '${id}' is not registered`)
    expect(await guard('read', { path: `projects/${id}/AGENTS.md` })).toMatchObject({ allowed: false })
    const refused = await request('ticket_create', { title: 'Outside', project: id })
    expect(refused).toEqual({ status: 400, text: `Project '${id}' is not registered` })
  }
  // A document may not gain an owner outside the scope, whether `projects` is a scalar or a sequence, on write or edit.
  const specPath = 'docs/specs/2026-01-01/owned.md'
  const ownedContent = '---\nprojects: [app/sync]\n---\n# Owned\n'
  await mkdir(join(root, 'docs/specs/2026-01-01'), { recursive: true })
  await writeFile(join(root, specPath), ownedContent)
  expect(await guard('read', { path: specPath })).toEqual({ allowed: true, path: specPath })
  for (const content of ['---\nprojects: app/ci\n---\n# Shared', '---\nprojects: [app/sync, app/ci]\n---\n# Shared']) {
    expect(await guard('write', { path: 'docs/specs/2026-01-01/shared.md', content })).toMatchObject({ allowed: false })
    expect(await guard('write', { path: specPath, content })).toMatchObject({ allowed: false })
    expect(await guard('edit', { path: specPath, oldText: '[app/sync]', newText: '[app/sync, app/ci]' })).toMatchObject({ allowed: false })
  }
  for (const links of [{ parent: other.key }, { blocks: [other.key] }, { blocked_by: [other.key] }]) {
    await expect(call('ticket_create', { title: 'Outside link', project, ...links })).rejects.toThrow('Ticket [hidden] does not exist.')
    await expect(call('ticket_link', { key: story.key, ...links })).rejects.toThrow('Ticket [hidden] does not exist.')
  }
  const card = { kind: 'diff', ticketKey: story.key, commitCount: 0, summary: 'Review' }
  await expect(call('message', { to: '#app', text: 'Review', cards: [card] })).rejects.toThrow('Unknown project channel')
  await setScope(['app'])
  await expect(call('message', { to: '#app', text: 'Review', cards: [{ ...card, ticketKey: other.key }] })).rejects.toThrow(`Ticket ${other.key} does not exist.`)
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

it('allows scoped writes and starts planning only for authorized Stories', async () => {
  const { call, guard } = await wake()
  const { key } = await call('ticket_create', { title: 'Scoped Task', type: 'task', project, parent: story.key })
  expect(await call('ticket_update', { key, title: 'Updated Task' })).toMatchObject({ title: 'Updated Task', parent: story.key })
  expect(await call('ticket_comment', { key, body: 'Reviewed' })).toMatchObject({ comments: [{ body: 'Reviewed' }] })
  expect(await call('ticket_rework', { key, text: 'Change the scope' })).toMatchObject({ status: 'todo' })
  const specPath = 'docs/specs/2026-01-01/scoped-write.md'
  const specContent = `---\nprojects: [${project}]\n---\n# Scoped write\n`
  expect(await guard('write', { path: specPath, content: specContent })).toEqual({ allowed: true, path: specPath })
  await mkdir(join(root, 'docs/specs/2026-01-01'), { recursive: true })
  await writeFile(join(root, specPath), specContent)
  expect(await call('workspace_files_list', { kind: 'docs' })).toEqual({ files: [specPath] })
  expect(await guard('read', { path: specPath })).toEqual({ allowed: true, path: specPath })
  expect(await guard('edit', { path: specPath, oldText: 'Scoped write', newText: 'Updated' })).toEqual({ allowed: true, path: specPath })
  await call('ticket_update', { key: story.key, title: 'Plan the sync' })
  await call('ticket_start', { key: story.key })
  expect(await rpc.invoke('ticket.get', { key: story.key })).toMatchObject({ status: 'in_progress', title: 'Plan the sync',
    sessions: [{ origin: { by: 'bot', id: 'helper' }, planner: { stories: [story.key] } }] })
  expect(await rpc.invoke('ticket.get', { key: sibling.key })).toMatchObject({ status: 'backlog' })
})

it('allows chief to close and deliver across projects with its own identity', async () => {
  await kernel.updatePermission({ id: 'chief', projects: '*' })
  const { call } = await wake('chief')
  const closed = TicketBoard.run(root, false, board => {
    const { key } = board.create({ project, title: 'Superseded sync' })
    board.move(key, 'in_progress', 'local')
    return board.escalate(key, { reason: 'scope', summary: 'Reconsider scope' })
  })
  expect(await call('ticket_close', { key: closed.key })).toMatchObject({ status: 'cancelled' })
  expect((await TicketBoard.readLatest(root, b => b.view(closed.key))).history.at(-1)).toMatchObject({ actor: 'bot:chief' })
  expect(await call('ticket_reopen', { key: closed.key })).toMatchObject({ status: 'todo' })

  const { key } = TicketBoard.run(root, false, board => {
    const task = board.create({ project: 'other', title: 'Export report', ac: [{ title: 'Preview' }] })
    board.update(task.key, { worktree_id: 'export' }, 'local')
    return board.move(task.key, 'in_progress', 'local')
  })
  // Exercise the board gates and the saved receipt without running Git.
  vi.spyOn(service.engine.delivery, 'deliver').mockImplementation(async (id, input) => {
    expect(input.ignore_checks).toBe(true)
    await TicketBoard.mutateAsync(root, board => {
      board.prepareDelivery(id, 'abcd1234', input)
      board.stageDeliveryCleanup(id, { branch: 'export', completion: input,
        result: { candidate: 'abcd1234', commit: 'abcd1234', mergedBranch: 'main', released: false, evidence: [] } })
    })
    return TicketBoard.mutateAsync(root, board => {
      const { completion, result } = board.view(id).meta!.pending_cleanup!
      return board.completeDelivery(id, completion, { ...result, released: true })
    })
  })
  expect(await call('ticket_deliver', { key, ignore_checks: true })).toMatchObject({ status: 'done',
    ac: [{ status: 'skipped', checked_by: 'bot:chief' }] })
})

it('honors root grants and revocation within a turn and rejects untrusted identities', async () => {
  const { key } = await service.operations['ticket.create']({ title: 'Check build', project: 'app/ci', ac: [{ title: 'Preview' }] })
  const { call } = await wake()
  await expect(call('ticket_close', { key })).rejects.toThrow('does not exist')
  await setScope(['app'])
  expect(await call('ticket_ac_mark', { key, id: 'ac1', status: 'skipped', note: 'Approved' })).toMatchObject({
    ac: [{ status: 'skipped', checked_by: 'bot:helper' }],
  })
  await setScope([])
  await expect(call('ticket_deliver', { key, ignore_checks: true })).rejects.toThrow('does not exist')
  const denied = { data: { code: 'forbidden_actor' } }
  for (const caller of [{ actor: 'bot:helper', allowedProjects: () => false }, { actor: 'bot:app-bot', allowedProjects: () => false },
    { actor: 'bot:unknown', allProjects: true }, { actor: 'ticket-bot', allProjects: true }, { actor: `ticket-bot:${unbound.key}`, allProjects: true }]) {
    await expect(rpc.invoke('ticket.close', { key }, caller)).rejects.toMatchObject(denied)
    await expect(rpc.invoke('ticket.deliver', { key, ignore_checks: true }, caller)).rejects.toMatchObject(denied)
  }
  await expect(rpc.invoke('ticket.close', { key, actor: 'bot:chief' })).rejects.toMatchObject(denied)
  expect(await rpc.invoke('ticket.get', { key })).toMatchObject({ status: 'todo' })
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
  const { tools, session, meta: { resultFilePath, runId } } = launches[0]
  const dir = join(root, 'state', 'bots', 'runs', segment)
  expect(runId).toBe(wakeId)
  expect(tools!.customTools!.length).toBeGreaterThan(0)
  expect(tools!.customTools![0]).not.toHaveProperty('extensionPath')
  expect(resultFilePath).toBe(join(dir, 'result.json'))
  expect(basename(session!.storageDir!)).toBe(segment)
  const output = join(dir, 'reply.txt')
  await writeFile(output, 'Reply')
  expect((await request('message', { text: 'Reply file', attachments: [output] })).status).toBe(200)
})

// Regression: ticket thread IDs contain a colon that Windows rejects in directory names.
it('escapes the ticket thread in the Windows session path without changing the conversation ID', async () => {
  const threadRootId = 'ticket-message:APP-156'
  await channels.postMessage({ channelId, authorKind: 'bot', authorId: 'app-bot', text: 'Ticket discussion' }, undefined, threadRootId)
  await channels.replyInThread({ channelId, threadRootId, authorKind: 'user', authorId: 'user', text: 'Review this ticket' })
  while (!launches[0]) await setImmediate()
  const { session, prompt, meta: { runId } } = launches[0]
  expect(prompt).toContain('ticket-message:APP-156')
  expect(session!.storageDir).toBe(join(root, 'state', 'bots', 'pi', 'app-bot', channelId, 'ticket-message%3AAPP-156', runId))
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
    expect((await request('message', { text: 'Private file', attachments: [path] })).status).toBe(400)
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
    expect(await request('message', { text: 'Outside file', attachments: [path] })).toEqual({ status: 400, text: `Attachment file not found: ${name}` })
  }
  expect(await request('message', { text: 'Missing file', attachments: ['missing.txt'] })).toEqual({ status: 400, text: 'Attachment file not found: missing.txt' })
  const allowed = await request('message', { text: 'Allowed file', attachments: ['projects/app/sync/notes.md'] })
  expect(allowed.status).toBe(200)
  expect(JSON.parse(allowed.text)).toMatchObject({ attachments: [{ name: 'notes.md', bytes: Buffer.byteLength('In-scope project notes\n') }] })
})
