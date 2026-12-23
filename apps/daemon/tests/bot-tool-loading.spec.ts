import { BOT_PERMISSIONS, type BotPermission } from '@wrenyard/protocol/agent'
import type { ToolSpec } from '@wrenyard/ai/transport'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService, piArgs, type PiLaunchSpec } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { openPlannerTools } from '../lib/daemon/services/planner-tools.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

const core = ['message', 'load_tools', 'instruction']
const model = 'fixture/bot'

async function fixture(onTestFinished: (fn: () => Promise<void>) => void, grants: readonly BotPermission[]) {
  const root = await mkdtemp(join(tmpdir(), 'bot-tool-loading-'))
  const stateRoot = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  const bots = join(root, 'bots'), directory = join(bots, 'helper')
  await mkdir(bots)
  await createBotDirectory(directory, { name: 'Helper', body: 'Help with reports.' })
  await writeFile(join(directory, 'bot.json'), JSON.stringify({ tools: Object.fromEntries(BOT_PERMISSIONS.map(key => [key, grants.includes(key)])) }))
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir: root })
  const runtime = new PiRuntimeService({ readConfig })
  const calls: { spec: PiLaunchSpec; finish: () => void }[] = []
  vi.spyOn(runtime, 'launch').mockImplementation(async spec => {
    let finish!: () => void
    const completion = new Promise<void>(resolve => { finish = resolve })
    calls.push({ spec, finish })
    return { runId: spec.runId, pid: 0, model, subscribe: () => () => {}, kill: async () => { finish() }, wait: async () => {
      await completion
      return { exitCode: 0, model, reasoningEffort: 'default', outputStarted: false, timedOut: false, cancelled: false }
    } }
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
    await expect.poll(() => calls.length).toBe(next + 1)
    const { spec, finish } = calls[next]
    return { ...(await openExtension(spec)), spec, finish: async () => {
      finish()
      await expect.poll(() => kernel.busy).toBe(false)
    } }
  }
  return {
    rpc, kernel, channels, turn, root,
    start: (text: string, target = channelId) => turn(() => channels.postMessage({ channelId: target, text, authorKind: 'user', authorId: 'user' })),
  }
}

// Run the generated extension against the same hard allowlist and startup hook Pi uses.
async function openExtension(spec: PiLaunchSpec) {
  const argv = piArgs({ ...spec, model, reasoningEffort: 'default' })
  const allowed = argv[argv.indexOf('--tools') + 1].split(',')
  type RegisteredTool = ToolSpec & { execute: (id: string, args: object) => Promise<{ content: { text: string }[] }> }
  const registered = new Map<string, RegisteredTool>()
  let active = allowed
  let start: (() => void) | undefined
  const { default: register } = await import(/* @vite-ignore */ pathToFileURL(spec.bot!.extension).href)
  register({
    registerTool: (tool: RegisteredTool) => registered.set(tool.name, tool),
    on: (event: string, handler: () => void) => { if (event === 'session_start') start = handler },
    setActiveTools: (names: string[]) => { active = names.filter(name => allowed.includes(name) && registered.has(name)) },
    getActiveTools: () => active,
  })
  expect([...registered.keys()]).toEqual(allowed)
  start?.()
  for (const [key, value] of Object.entries(spec.env ?? {})) vi.stubEnv(key, value)
  return {
    allowed,
    specs: () => active.map(name => registered.get(name)!),
    request: (name: string, args: object) => fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST',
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
  expect(JSON.stringify(first.specs()).length).toBeLessThanOrEqual(4_000)
  expect(first.spec.bot!.system.match(/^- (\w+): /gm)).toEqual(expect.arrayContaining([
    '- ticket_read: ', '- ticket_write: ', '- docs_read: ', '- docs_write: ', '- card: ',
    '- agent: ', '- memory: ', '- routine: ', '- history: ',
  ]))
  expect(first.allowed).toContain('ticket_create')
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
  expect(second.spec.bot!.sessionDir).not.toBe(first.spec.bot!.sessionDir)
  expect(second.specs().map(tool => tool.name)).toEqual(core)
  expect((await second.request('ticket_show', { key: ticket.key })).status).toBe(400)
  await second.finish()
})

it('omits ungranted groups from the directory and rejects a mixed request without activating any group', async ({ onTestFinished }) => {
  const { start } = await fixture(onTestFinished, [])
  const turn = await start('Open the reports')
  expect(turn.spec.bot!.system).not.toContain('- agent:')
  expect(turn.allowed).not.toContain('agent')
  expect(turn.allowed).not.toContain('message')
  expect(turn.allowed).toEqual(expect.arrayContaining(['ticket_create', 'workspace_doc_create', 'channel_post_card', 'routine']))
  await expect(turn.call('load_tools', { groups: ['ticket_read', 'agent'] })).rejects.toThrow(
    'Choose one or more available tool groups: ticket_read, ticket_write, docs_read, docs_write, card, memory, routine, history',
  )
  await expect(turn.call('load_tools', { groups: ['unknown'] })).rejects.toThrow(/available tool groups/)
  expect(turn.specs().map(tool => tool.name)).toEqual(['load_tools', 'instruction'])
  expect((await turn.request('ticket_create', { title: 'Unapproved report' })).status).toBe(400)
  expect(await turn.call('load_tools', { groups: ['ticket_read', 'docs_read'] })).toMatchObject({ tools: expect.arrayContaining(['ticket_list', 'workspace_doc_read']) })
  expect(await turn.call('ticket_list', {})).toEqual([])
  await turn.finish()
})

// Source: Channel ask_question and tiered Bot authority spec, section 3.1.
it('ST-1 提问工具只属于项目频道 Bot', async ({ onTestFinished }) => {
  const { kernel, channels, turn, start, rpc, root } = await fixture(onTestFinished, BOT_PERMISSIONS)
  await channels.reconcileProjectChannels(['reports'])
  await kernel.ensureProjectBot('reports')
  const channel = (await channels.getChannelByRootProject('reports'))!
  const options = [{ id: 'csv', label: 'CSV' }, { id: 'json', label: 'JSON' }]

  const owner = await start('Which format?', channel.id)
  expect(owner.specs().map(tool => tool.name)).toEqual([...core, 'ask_question'])
  const schema = owner.specs().find(tool => tool.name === 'ask_question')!.parameters as { properties: Record<string, { items?: { properties: object } }> }
  expect(Object.keys(schema.properties)).toEqual(['prompt', 'summary', 'options', 'ticketKey'])
  expect(Object.keys(schema.properties.options.items!.properties)).toEqual(['id', 'label'])
  await owner.call('load_tools', { groups: ['card'] })
  expect(JSON.stringify(owner.specs().find(tool => tool.name === 'channel_post_card'))).not.toContain('"decision"')
  await expect(owner.call('channel_post_card', { channelId: channel.id, card: { kind: 'decision', decisionId: 'format', prompt: 'Which format?', options } })).rejects.toThrow('ask_question')
  const asked = await owner.call('ask_question', { prompt: 'Which format?', options })
  expect(await channels.getMessage(channel.id, asked.messageId)).toMatchObject({ threadRootId: asked.threadRootId, cards: [{ kind: 'decision', prompt: 'Which format?', options }] })
  await owner.finish()

  const routine = (botId: string) => turn(() => kernel.wakeRoutine({ id: '01234567', botId, prompt: 'Check the queue', intervalMinutes: 60,
    state: 'active', createdAt: new Date().toISOString(), runCount: 0 }))
  for (const wake of [() => routine(channel.ownerBotId), () => routine('helper'), () => start('Hello')]) {
    const other = await wake()
    expect(other.allowed).not.toContain('ask_question')
    expect((await other.request('ask_question', { prompt: 'Which format?', options })).status).toBe(400)
    await other.finish()
  }

  const { key } = await rpc.invoke('ticket.create', { title: 'Export reports', project: 'reports' }) as { key: string }
  const ticketBot = await turn(async () => { void rpc.invoke('ticket.chat.send', { key, message: 'Check this ticket' }).catch(() => {}) })
  expect(ticketBot.spec.owner?.kind).toBe('ticket-bot')
  expect(ticketBot.allowed).not.toContain('ask_question')
  await ticketBot.finish()
  const planner = await openPlannerTools(rpc, join(root, 'planner'), root, 'reports', key, 'planner-session')
  onTestFinished(() => planner.close())
  expect(planner.tools).not.toContain('ask_question')
})
