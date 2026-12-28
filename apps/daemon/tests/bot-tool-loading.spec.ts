import { toolRequest } from './bot-tool-transport.ts'
import { setImmediate } from 'node:timers/promises'
import { BOT_PERMISSIONS, type BotPermission } from '@wrenyard/protocol/agent'
import type { ToolSpec } from '@wrenyard/ai/transport'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { buildPiArgs } from '../lib/daemon/execution/drivers/pi/pi-args.mts'
import { renderPiToolsExtension } from '../lib/daemon/execution/drivers/pi/tool-extensions.mts'
import * as botConfig from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { openPlannerTools } from '../lib/daemon/services/planner-tools.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { createToolLoading, type BotToolGroup } from '../lib/daemon/services/bot-agents/tool-loading.mts'
import { agentToolSpecs } from '../lib/daemon/services/bot-agents/tools.mts'
import { enrichmentTools } from '../lib/daemon/services/bot-agents/ticket-enrichment.mts'
import { fixedBudget } from './resource-fixtures.ts'

const core = ['message', 'load_tools', 'instruction']
const model = 'fixture/bot'

async function fixture(onTestFinished: (fn: () => Promise<void>) => void, grants: readonly BotPermission[]) {
  const root = await mkdtemp(join(tmpdir(), 'bot-tool-loading-'))
  const stateRoot = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  const bots = join(root, 'bots'), directory = join(bots, 'helper')
  await mkdir(bots)
  await botConfig.createBotDirectory(directory, { name: 'Helper', body: 'Help with reports.' })
  await writeFile(join(directory, 'bot.json'), JSON.stringify({ tools: Object.fromEntries(BOT_PERMISSIONS.map(key => [key, grants.includes(key)])) }))
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir: root })
  const runtime = new AgentExecutor({ readConfig })
  const calls: { spec: AgentRunSpec; finish: () => void }[] = []
  vi.spyOn(runtime, 'run').mockImplementation(async spec => {
    let finish!: () => void
    const completion = new Promise<void>(resolve => { finish = resolve })
    calls.push({ spec, finish })
    return { runId: spec.meta.runId, pid: 0, model, subscribe: () => () => {}, cancel: async () => { finish() }, result: (async () => {
      await completion
      return { status: 'completed' as const, finalText: '', exitCode: 0, model, reasoningEffort: 'default', outputStarted: false, timedOut: false, cancelled: false }
    })() }
  })
  const rpc = new RpcRouter(), channels = new ChannelStore({ workspaceRoot: root, stateRoot })
  const tickets = new TicketRouterService(root, readConfig, await fixedBudget(), runtime)
  const kernel = createBotAgentKernel({ workspaceRoot: root, stateDir: join(stateRoot, 'bots'), workspaceBotsDir: bots,
    deviceBotsDir: join(root, 'device'), piRuntime: runtime, rpc, channels, log: () => {} })
  onTestFinished(async () => {
    for (const { finish } of calls) finish()
    await kernel.stop()
    await tickets.stop()
    await rm(root, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })
  registerChannelHandlers(rpc, channels)
  registerProjectHandlers(rpc, { workspaceRoot: root })
  registerTicketHandlers(rpc, tickets, runtime, readConfig)
  await kernel.start()
  const { id: channelId } = await channels.createChannel({ name: 'Planning', ownerBotId: 'helper' })
  const turn = async (wake: () => Promise<unknown>) => {
    const next = calls.length
    await wake()
    while (!calls[next]) await setImmediate()
    const { spec, finish } = calls[next]
    return { ...(await openExtension(spec)), spec, finish: async () => {
      finish()
      while (kernel.busy) await setImmediate()
    } }
  }
  return {
    rpc, kernel, channels, turn, root,
    start: (text: string, target = channelId) => turn(() => channels.postMessage({ channelId: target, text, authorKind: 'user', authorId: 'user' })),
  }
}

// Run the generated extension against the same hard allowlist and startup hook Pi uses.
async function openExtension(spec: AgentRunSpec) {
  const argv = buildPiArgs({ spec, candidate: { model, reasoningEffort: 'default' }, prompt: spec.prompt, systemPrompt: spec.systemPrompt, sessionDir: spec.session?.storageDir })
  const allowed = argv[argv.indexOf('--tools') + 1].split(',')
  type RegisteredTool = ToolSpec & { execute: (id: string, args: object) => Promise<{ content: { text: string }[] }> }
  const registered = new Map<string, RegisteredTool>()
  const native = ['read', 'edit', 'write']
  type Guard = (event: { toolName: string; input: object }) => Promise<{ block: boolean; reason: string } | undefined>
  type ReadResult = (event: { toolName: string; input: object; content: { type: string; text: string }[] }) => { content: { text: string }[] } | undefined
  let readResult: ReadResult | undefined
  let guard: Guard | undefined
  let active = allowed
  let start: (() => void) | undefined
  const tempDir = await mkdtemp(join(tmpdir(), 'bot-tool-loading-ext-'))
  const extensionPath = join(tempDir, 'tools.mjs')
  await writeFile(extensionPath, renderPiToolsExtension({
    customTools: spec.tools?.customTools ?? [],
    initialActiveTools: spec.tools?.initialActiveTools,
    dynamicToolLoader: spec.tools?.dynamicToolLoader,
    nativeFileGuard: spec.tools?.nativeFileGuard,
    contextUsageFile: spec.tools?.contextUsageFile,
  }), { mode: 0o600 })
  const { default: register } = await import(/* @vite-ignore */ pathToFileURL(extensionPath).href)
  await rm(tempDir, { recursive: true, force: true })
  register({
    registerTool: (tool: RegisteredTool) => registered.set(tool.name, tool),
    on(event: string, handler: Guard | ReadResult | (() => void)) {
      if (event === 'tool_result') readResult = handler as ReadResult
      if (event === 'session_start') start = handler as () => void
      if (event === 'tool_call') guard = handler as Guard
    },
    setActiveTools: (names: string[]) => { active = names.filter(name => allowed.includes(name) && (registered.has(name) || native.includes(name))) },
    getActiveTools: () => active,
  })
  expect([...registered.keys()]).toEqual(allowed.filter(name => !native.includes(name)))
  start?.()
  for (const [key, value] of Object.entries(spec.env ?? {})) vi.stubEnv(key, value)
  return {
    allowed, guard, readResult, active: () => active,
    specs: () => active.flatMap(name => registered.has(name) ? [registered.get(name)!] : []),
    request: (name: string, args: object) => toolRequest(spec.env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST',
      headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
      body: JSON.stringify({ id: randomUUID(), name, arguments: JSON.stringify(args) }) }),
    async call(name: string, args: object) {
      if (!active.includes(name)) throw new Error(`Tool not available: ${name}`)
      const result = await registered.get(name)!.execute(randomUUID(), args)
      return JSON.parse(result.content[0].text)
    },
  }
}

it('starts a fully granted Bot with only the core definitions and resets the loadout for the next wake', async ({ onTestFinished }) => {
  const { rpc, start } = await fixture(onTestFinished, BOT_PERMISSIONS)
  const first = await start('Hello')
  expect(first.specs().map(tool => tool.name)).toEqual(core)
  expect(JSON.stringify(first.specs()).length).toBeLessThanOrEqual(4_500)
  expect(first.spec.systemPrompt!.match(/^- (\w+): /gm)).toEqual(expect.arrayContaining([
    '- ticket_read: ', '- ticket_write: ', '- docs_read: ', '- docs_write: ',
    '- agent: ', '- memory: ', '- routine: ', '- history: ',
  ]))
  expect(first.spec.systemPrompt!).not.toContain('- card:')
  expect(first.allowed).toEqual(expect.arrayContaining(['ticket_create', 'workspace_files_list', 'read', 'edit', 'write']))
  expect(first.guard).toBeDefined()
  expect(first.allowed.filter(name => /^(workspace_doc_|bash$|ls$|find$|grep$)/.test(name))).toEqual([])
  const input = { title: 'Export a summary' }
  const refused = await first.request('ticket_create', input)
  expect(refused.status).toBe(400)
  expect(await refused.text()).toContain('Tool is inactive')
  expect(await rpc.invoke('ticket.list', {})).toEqual([])

  const args = { groups: ['ticket_read', 'ticket_write', 'ticket_write'] }
  const loaded = await first.call('load_tools', args)
  expect(loaded.tools).toEqual(expect.arrayContaining(['ticket_list', 'ticket_create']))
  expect(first.specs().map(tool => tool.name)).toEqual([...core, ...loaded.tools])
  const ticket = await first.call('ticket_create', input)
  expect(await first.call('ticket_show', { key: ticket.key })).toMatchObject(input)
  expect(await first.call('load_tools', args)).toEqual(loaded)
  expect(first.specs().map(tool => tool.name)).toEqual([...core, ...loaded.tools])
  await first.finish()

  const second = await start('Hello again')
  expect(second.spec.session?.storageDir).not.toBe(first.spec.session?.storageDir)
  expect(second.specs().map(tool => tool.name)).toEqual(core)
  expect((await second.request('ticket_show', { key: ticket.key })).status).toBe(400)
  await second.finish()
})

it('directs deterministic checks to cross-device read tools and reserves remote agents for exploration', async ({ onTestFinished }) => {
  const { start } = await fixture(onTestFinished, ['agent'])
  const turn = await start('Check a remote repository')
  const system = turn.spec.systemPrompt!
  expect(system).toMatch(/deterministic checks across devices.*read-only tools directly first/)
  expect(system).toMatch(/Use agent only for multi-step code exploration.*complex diagnosis.*node.*remote read-only task/)
  await turn.call('load_tools', { groups: ['ticket_read', 'docs_read', 'agent'] })
  const tools = new Map(turn.specs().map(tool => [tool.name, tool]))
  for (const description of [tools.get('agent')?.description, system.split('\n').find(line => line.startsWith('- agent:'))]) {
    expect(description).toMatch(/direct cross-device read-only tools.*only for multi-step code exploration.*complex diagnosis/)
  }
  for (const name of ['project_status', 'project_diff', 'project_worktree_list']) {
    expect(system).toContain(name)
    const tool = tools.get(name)!
    expect(tool.description).toContain('env')
    expect(tool.parameters).toMatchObject({ properties: { env: { type: 'string' } }, required: name === 'project_status' ? [] : ['project'] })
  }
  for (const name of ['ticket_changes', 'ticket_diff', 'ticket_attachments_list', 'ticket_attachments_view', 'ticket_chat_read']) {
    expect(system).toContain(name)
    expect(tools.get(name)?.description).toContain('Automatically routes to the device that owns the ticket')
  }
  await turn.finish()
})

it('continues oversized instruction text through the Bot bridge without changing the source', async ({ onTestFinished }) => {
  const { root, start } = await fixture(onTestFinished, [])
  const body = 'Follow the report workflow.\n'.repeat(800).trim()
  await mkdir(join(root, 'instructions'))
  await writeFile(join(root, 'instructions', 'reports.md'), body)
  const turn = await start('Read the instructions')
  const first = await turn.call('instruction', { name: 'reports' })
  expect(first).toMatchObject({ truncated: true, nextCursor: expect.any(Number) })
  const next = await turn.call('instruction', { name: 'reports', resultCursor: first.nextCursor })
  expect(next.truncated).toBe(false)
  expect(first.chunk + next.chunk).toBe(body)
  await turn.finish()
})

it('omits ungranted groups from the directory and rejects a mixed request without activating any group', async ({ onTestFinished }) => {
  const { start } = await fixture(onTestFinished, [])
  const turn = await start('Open the reports')
  expect(turn.spec.systemPrompt!).not.toContain('- agent:')
  expect(turn.allowed).not.toContain('agent')
  expect(turn.allowed).not.toContain('message')
  expect(turn.allowed).toEqual(expect.arrayContaining(['ticket_create', 'workspace_files_list', 'read', 'edit', 'write', 'routine']))
  expect(turn.allowed.filter(name => name.startsWith('workspace_doc_'))).toEqual([])
  for (const retired of ['ask_question', 'channel_post_card', 'reply_tickets', 'reply_files']) {
    expect(turn.allowed).not.toContain(retired)
  }
  await expect(turn.call('load_tools', { groups: ['ticket_read', 'agent'] })).rejects.toThrow(
    'Choose one or more available tool groups: ticket_read, ticket_write, docs_read, docs_write, memory, routine, history',
  )
  await expect(turn.call('load_tools', { groups: ['unknown'] })).rejects.toThrow(/available tool groups/)
  expect(turn.specs().map(tool => tool.name)).toEqual(['load_tools', 'instruction'])
  expect((await turn.request('ticket_create', { title: 'Unapproved report' })).status).toBe(400)
  expect(await turn.call('load_tools', { groups: ['ticket_read', 'docs_read'] })).toMatchObject({ tools: expect.arrayContaining(['ticket_list', 'workspace_files_list', 'read']) })
  expect(await turn.call('ticket_list', {})).toMatchObject({ rows: [], total: 0, hasMore: false })
  await turn.finish()
})

// Source: Unified rich message layer spec, ST-1.
it('ST-1 统一 message 工具面并退役零散发卡与提问工具，决策卡只属于项目频道 Bot', async ({ onTestFinished }) => {
  const { kernel, channels, turn, start, rpc, root } = await fixture(onTestFinished, BOT_PERMISSIONS)
  await channels.reconcileProjectChannels(['reports'])
  await kernel.ensureProjectBot('reports')
  const channel = (await channels.getChannelByRootProject('reports'))!
  const options = [{ id: 'csv', label: 'CSV' }, { id: 'json', label: 'JSON' }]
  const retiredTools = ['ask_question', 'channel_post_card', 'reply_tickets', 'reply_files']

  const owner = await start('Which format?', channel.id)
  expect(owner.specs().map(tool => tool.name)).toEqual(core)
  for (const retired of retiredTools) {
    expect(owner.allowed).not.toContain(retired)
    expect(owner.spec.systemPrompt!).not.toContain(retired)
    expect((await owner.request(retired, {})).status).toBe(400)
  }
  expect(owner.spec.systemPrompt!).not.toContain('- card:')
  await expect(owner.call('load_tools', { groups: ['card'] })).rejects.toThrow(/available tool groups/)
  expect(owner.allowed).toContain('notify_user')

  const messageSchema = JSON.stringify(owner.specs().find(tool => tool.name === 'message'))
  expect(messageSchema).toContain('"decision"')
  expect(messageSchema).toContain('"diff"')
  expect(messageSchema).not.toContain('"live-run"')
  expect(messageSchema).not.toContain('"diff-tbd"')

  // Empty text orphan card and manual live-run card are rejected server-side.
  expect((await owner.request('message', { text: '   ', cards: [{ kind: 'decision', prompt: 'Which format?', options }] })).status).toBe(400)
  const liveRunRefused = await owner.request('message', {
    text: 'Running now',
    cards: [{ kind: 'live-run', runId: 'r1', actor: 'worker', model: 'm', status: 'running', summary: 'Working' }],
  })
  expect(liveRunRefused.status).toBe(400)
  expect(await liveRunRefused.text()).toContain('live-run')

  // Project owner sends text + decision card in one message with omitted `to` (defaults to current thread).
  const asked = await owner.call('message', {
    text: '请确认导出格式。',
    cards: [{ kind: 'decision', prompt: 'Which format?', options }],
  })
  expect(await channels.getMessage(channel.id, asked.messageId)).toMatchObject({
    text: '请确认导出格式。',
    threadRootId: asked.threadRootId,
    cards: [{ kind: 'decision', prompt: 'Which format?', options }],
  })
  await owner.finish()

  const routine = (botId: string) => turn(() => kernel.wakeRoutine({ id: '01234567', botId, prompt: 'Check the queue', intervalMinutes: 60,
    state: 'active', createdAt: new Date().toISOString(), runCount: 0 }))
  for (const wake of [() => routine(channel.ownerBotId), () => routine('helper'), () => start('Hello')]) {
    const other = await wake()
    for (const retired of retiredTools) {
      expect(other.allowed).not.toContain(retired)
      expect((await other.request(retired, {})).status).toBe(400)
    }
    const decisionRefused = await other.request('message', {
      to: '#reports',
      text: 'Please choose',
      cards: [{ kind: 'decision', prompt: 'Which format?', options }],
    })
    expect(decisionRefused.status).toBe(400)
    await other.finish()
  }

  const { key } = await rpc.invoke('ticket.create', { title: 'Export reports', project: 'reports' }) as { key: string }
  const ticketBot = await turn(async () => { void rpc.invoke('ticket.chat.send', { key, message: 'Check this ticket' }).catch(() => {}) })
  expect(ticketBot.spec.meta.owner?.kind).toBe('ticket-bot')
  for (const retired of retiredTools) expect(ticketBot.allowed).not.toContain(retired)
  await ticketBot.finish()
  const planner = await openPlannerTools(rpc, root, 'reports', key, 'planner-session')
  onTestFinished(() => planner.close())
  for (const retired of retiredTools) expect(planner.tools).not.toContain(retired)
  expect(planner.tools).toEqual(['ticket_list', 'ticket_show', 'ticket_tree', 'project_describe', 'intent_sync_plan'])
  expect(planner.tools.filter(name => name.startsWith('workspace_doc_') || ['read', 'edit', 'write', 'workspace_files_list'].includes(name))).toEqual([])
  for (const retiredDoc of ['workspace_doc_list', 'workspace_doc_read', 'workspace_doc_create', 'workspace_doc_update']) {
    const res = await toolRequest(planner.env.WRENYARD_BOT_TOOL_URL, {
      method: 'POST', headers: { authorization: planner.env.WRENYARD_BOT_TOOL_TOKEN },
      body: JSON.stringify({ id: randomUUID(), name: retiredDoc, arguments: '{}' }),
    })
    expect(res.status).toBe(400)
  }
})

it('guards project file calls before activation, on each live grant change and after disconnect', async ({ onTestFinished }) => {
  const { kernel, channels, start, root } = await fixture(onTestFinished, [])
  await channels.reconcileProjectChannels(['reports'])
  await kernel.ensureProjectBot('reports')
  const channel = (await channels.getChannelByRootProject('reports'))!
  const path = 'projects/reports/AGENTS.md'
  await mkdir(join(root, 'projects/reports'), { recursive: true })
  await writeFile(join(root, path), 'Original')
  const turn = await start('Review files', channel.id)
  expect(turn.allowed).toEqual(expect.arrayContaining(['workspace_files_list', 'read', 'edit', 'write', 'ticket_attachments_list', 'ticket_attachments_view', 'evidence_view']))
  expect(turn.allowed.filter(name => /^(workspace_doc_|workspace_vcs_|bash$|ls$|find$|grep$)/.test(name))).toEqual([])
  expect(turn.spec.systemPrompt!).toContain('workspace_files_list')
  expect(turn.spec.systemPrompt!).toContain('projects: [<project-id>]')
  expect(turn.spec.systemPrompt!).not.toContain('workspace_doc_')
  const guard = (toolName: string, input: object = { path }) => turn.guard!({ toolName, input })
  const denied = { block: true, reason: expect.any(String) }
  expect(await guard('ticket_show')).toBeUndefined()
  expect(await guard('read')).toEqual(denied)
  expect(await turn.call('load_tools', { groups: ['docs_read'] })).toEqual({ tools: [
    'project_list', 'project_describe', 'project_status', 'project_diff', 'project_worktree_list', 'workspace_files_list', 'read',
  ] })
  expect(turn.active()).toContain('read')
  const input = { path: path.replaceAll('/', '\\') }
  expect(await guard('read', input)).toBeUndefined()
  expect(input.path).toBe(path)
  const content = [{ type: 'text', text: 'Report row\n'.repeat(3000) }]
  const preview = turn.readResult!({ toolName: 'read', input: { path, offset: 3 }, content })!.content[0].text
  expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(14 * 1024)
  expect(preview).toContain(`[truncated] Continue with offset=${preview.split('\n').length + 2}.`)
  expect(await guard('write')).toEqual(denied)
  expect(await turn.call('load_tools', { groups: ['docs_write'] })).toEqual({ tools: ['edit', 'write'] })
  expect(turn.active()).toEqual(expect.arrayContaining(['read', 'edit', 'write']))
  for (const name of ['edit', 'write']) expect(await guard(name)).toBeUndefined()
  expect(await guard('read', { path: 'projects/other/AGENTS.md' })).toEqual(denied)
  expect((await turn.request('write', { path })).status).toBe(400)
  await writeFile(join(root, 'bots', channel.ownerBotId, 'bot.json'), JSON.stringify({ projects: [] }))
  for (const name of ['read', 'edit', 'write']) expect(await guard(name)).toEqual(denied)
  await turn.finish()
  expect(await guard('read')).toEqual(denied)
})

it('keeps a running project turn scoped while reconciliation refreshes the bot directory', async ({ onTestFinished }) => {
  const { kernel, channels, start, root } = await fixture(onTestFinished, [])
  await channels.reconcileProjectChannels(['reports'])
  await kernel.ensureProjectBot('reports')
  const channel = (await channels.getChannelByRootProject('reports'))!
  for (const project of ['reports', 'other']) {
    const dir = join(root, 'projects', project)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'AGENTS.md'), 'Original')
  }
  const turn = await start('Review project files', channel.id)
  await turn.call('load_tools', { groups: ['docs_read', 'docs_write'] })
  const load = botConfig.loadBotAgents
  let pause!: () => void, resume!: () => void
  const paused = new Promise<void>(resolve => { pause = resolve })
  const resumed = new Promise<void>(resolve => { resume = resolve })
  const scan = vi.spyOn(botConfig, 'loadBotAgents').mockImplementationOnce(async (...args) => {
    pause()
    await resumed
    return load(...args)
  })
  const refresh = kernel.reconcileProjectBots(new Set(), new Set(['reports']))
  try {
    await paused
    const path = 'projects/other/AGENTS.md'
    const decisions = await Promise.all(['read', 'edit', 'write'].map(toolName => turn.guard!({ toolName, input: { path } })))
    expect(await turn.call('workspace_files_list', {})).toEqual({ files: ['projects/reports/AGENTS.md'] })
    expect(decisions).toEqual(Array(3).fill({ block: true, reason: expect.any(String) }))
    await writeFile(join(root, 'bots', channel.ownerBotId, 'bot.json'), JSON.stringify({ projects: [] }))
    expect(await turn.call('workspace_files_list', {})).toEqual({ files: [] })
  } finally {
    resume()
    scan.mockRestore()
    await refresh
    await turn.finish()
  }
})

it('restores native groups within the current allowlist and keeps enrichment read-only', async () => {
  const tools = agentToolSpecs([], { allProjects: true })
  let restored: BotToolGroup[] = []
  const options = { tools, preloaded: [], currentPermissions: async () => [], async save(groups: BotToolGroup[]) { restored = groups } }
  await createToolLoading({ ...options, restored }).load(JSON.stringify({ groups: ['docs_read', 'docs_write'] }))
  expect(createToolLoading({ ...options, restored }).initial).toEqual(expect.arrayContaining(['workspace_files_list', 'read', 'edit', 'write', 'workspace_vcs_commit']))
  const enrichment = createToolLoading({ ...options, restored, preloaded: ['docs_read'], tools: tools.filter(tool => enrichmentTools.has(tool.name)) })
  expect(enrichment.initial).toEqual(['project_describe', 'workspace_files_list', 'read'])
  await expect(enrichment.load(JSON.stringify({ groups: ['docs_write'] }))).rejects.toThrow('available tool groups')
})
