import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { BOT_PERMISSIONS, type BotPermission } from '@wrenyard/protocol/agent'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService, piArgs, type PiLaunchSpec } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createBotDirectory, validateConfig } from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { agentToolSpecs, createAgentToolRunner, type AgentToolContext } from '../lib/daemon/services/bot-agents/tools.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerWorkspaceDocHandlers } from '../lib/server/handlers/workspace-doc.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

const baselineTools = ['memory', 'routine', 'ticket_list', 'ticket_create', 'channel_post_card', 'workspace_doc_create', 'workspace_doc_read']

it.each([
  ['agent', { op: 'start', task: 'Check the export' }],
  ['message', { to: '@chief', text: 'Check reports' }],
] as const)('hides %s and rejects stale calls before dispatch', async (permission, args) => {
  const granted = BOT_PERMISSIONS.filter(name => name !== permission)
  const specs = agentToolSpecs(granted)
  const names = specs.map(tool => tool.name)
  expect(names).toEqual(expect.arrayContaining(baselineTools))
  expect(names).not.toContain(permission)
  const invoke = vi.fn()
  const run = createAgentToolRunner({ rpc: { invoke } })
  const context = { currentPermissions: async (): Promise<readonly BotPermission[]> => granted } as AgentToolContext
  expect(await run({ name: permission, arguments: JSON.stringify(args) }, context)).toEqual({ status: 'failed', result: `Permission disabled: ${permission}` })
  expect(invoke).not.toHaveBeenCalled()
})

const legacyTools = { session: true, workspace: { format: 'markdown' }, ticket: false, docs: false, memory: false, routine: false, bash: true, message: false, todo: true }

it('defaults only message to on and gives agent precedence over session', () => {
  expect(validateConfig('{}').tools).toEqual(['message'])
  expect(validateConfig(JSON.stringify({ tools: legacyTools })).tools).toEqual(['agent'])
  expect(validateConfig(JSON.stringify({ tools: { ...legacyTools, agent: false } })).tools).toEqual([])
})

const trigger = { id: 'report-update', on: 'ticket.commented', filter: { project: 'reports' }, channelId: 'reports', prompt: 'Read the report update' }

async function startKernel(onTestFinished: (fn: () => Promise<void>) => void) {
  const root = await mkdtemp(join(tmpdir(), 'bot-permissions-'))
  const stateRoot = join(root, 'state')
  const workspaceBotsDir = join(root, 'bots')
  const directory = join(workspaceBotsDir, 'helper')
  const configPath = join(directory, 'bot.json')
  await mkdir(workspaceBotsDir)
  await createBotDirectory(directory, { name: 'Helper', body: '' })
  await writeFile(configPath, JSON.stringify({ primary: true, tools: legacyTools }))
  const projectDir = join(root, 'projects', 'reports')
  await mkdir(projectDir, { recursive: true })
  await writeFile(join(projectDir, 'reports.wyproj'), JSON.stringify({ name: 'reports', description: 'Reports project', hosts: { [hostname()]: root } }))
  const readConfig = () => normalizeWrenyardServiceConfig({ envName: 'Fixture' }, { configDir: root })
  const runtime = new PiRuntimeService({ readConfig })
  const channels = new ChannelStore({ workspaceRoot: root, stateRoot })
  const rpc = new RpcRouter()
  const persistence = createJsonlPersistence({ workspaceRoot: root, stateRoot })
  const docs = new WorkspaceDocService(root, createDocumentAuthority({ workspaceRoot: root, stateRoot, persistence }))
  const bridge = new ChannelTicketBridge(root, channels, error => { throw error })
  const tickets = new TicketRouterService(root, readConfig, await fixedBudget(), runtime, bridge)
  const kernel = createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir, deviceBotsDir: join(root, 'device'), stateDir: join(stateRoot, 'bots'),
    piRuntime: runtime, readConfig, rpc, channels, log: () => {} })
  onTestFinished(async () => {
    await kernel.stop()
    await tickets.stop()
    await rm(root, { recursive: true, force: true })
  })
  registerAgentHandlers(rpc, { kernel })
  registerTicketHandlers(rpc, tickets, runtime, readConfig)
  registerProjectHandlers(rpc, { workspaceRoot: root })
  registerWorkspaceDocHandlers(rpc, docs)
  await mkdir(join(workspaceBotsDir, 'invalid'))
  await writeFile(join(workspaceBotsDir, 'invalid', 'bot.json'), '{"projects":false}')
  await kernel.ensureProjectBot('reports')
  await kernel.start()
  const ipc = { transport: 'ipc' }
  const update = (id: string, permission: BotPermission, enabled: boolean) => rpc.invoke('agent.permissions.update', { id, permission, enabled }, ipc)
  return { root, directory, configPath, kernel, rpc, runtime, update, ipc }
}

// Windows compatibility audit: a manual bot id becomes a directory name.
it('refuses reserved device names when creating a bot', async ({ onTestFinished }) => {
  const { rpc, ipc } = await startKernel(onTestFinished)
  await expect(rpc.invoke('agent.create', { id: 'con', name: 'Helper' }, ipc)).rejects.toMatchObject({ data: { code: 'agent_invalid' } })
})

it('migrates permission aliases on save and preserves primary, triggers and other grants', async ({ onTestFinished }) => {
  const { configPath, rpc, ipc, update } = await startKernel(onTestFinished)
  const current = { primary: true, enabled: true, triggers: [trigger], tools: legacyTools }
  await writeFile(configPath, JSON.stringify(current))
  expect(await rpc.invoke('agent.permissions.list', {}, ipc)).toMatchObject({ bots: [
    { bot: { id: 'helper', primary: true }, projects: '*', permissions: ['agent'] },
    { bot: { id: 'invalid' }, projects: null, permissions: null },
    { bot: { id: 'reports-bot' }, project: 'reports', projects: ['reports'], permissions: ['message'] },
  ] })
  expect(await rpc.invoke('agent.list', {}, ipc)).toMatchObject({ bots: [{ id: 'helper' }, { id: 'invalid' }] })
  await expect(rpc.invoke('agent.permissions.update', { id: 'helper', permission: 'bash', enabled: true }, ipc)).rejects.toThrow()
  const projects = ['reports']
  const save = { id: 'helper', projects }
  await expect(rpc.invoke('agent.permissions.update', save, { actor: 'bot:helper' })).rejects.toThrow('only available over IPC')
  await expect(rpc.invoke('agent.permissions.update', { ...save, projects: ['../x'] }, ipc)).rejects.toThrow()
  expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual(current)
  expect(await rpc.invoke('agent.permissions.update', save, ipc)).toEqual({ permissions: ['agent'] })
  expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual({ ...current, projects, tools: { agent: true, message: false } })
  expect(await update('helper', 'message', true)).toEqual({ permissions: ['agent', 'message'] })
  expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual({ ...current, projects, tools: { agent: true, message: true } })
  expect(await update('reports-bot', 'agent', true)).toEqual({ permissions: ['agent', 'message'] })
})

it('applies agent changes during a private turn while retired switches never block writes', async ({ onTestFinished }) => {
  const { kernel, rpc, runtime, update } = await startKernel(onTestFinished)
  let recordLaunch!: (spec: PiLaunchSpec) => void
  const launched = new Promise<PiLaunchSpec>(resolve => { recordLaunch = resolve })
  let finish!: () => void
  const completed = new Promise<void>(resolve => { finish = resolve })
  vi.spyOn(runtime, 'launch').mockImplementation(async spec => {
    if (spec.owner?.kind === 'bot-wake') recordLaunch(spec)
    return { runId: spec.runId, pid: 0, model: 'fixture/bot', subscribe: () => () => {}, kill: async () => { finish() },
      wait: async () => {
        await completed
        return { exitCode: 0, model: 'fixture/bot', reasoningEffort: 'default', outputStarted: false, timedOut: false, cancelled: false }
      } }
  })
  kernel.wake('helper', 'Create a ticket')
  try {
    const spec = await launched
    const argv = piArgs({ ...spec, model: 'fixture/bot', reasoningEffort: 'default' })
    expect(argv).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp', '--no-context-files', '--no-skills']))
    expect(spec.bot?.tools).toContain('ticket_create')
    expect(spec.bot?.system).not.toContain('Ticket management is disabled')
    expect(spec.bot?.tools).not.toContain('message')
    expect(await readFile(spec.bot!.extension, 'utf8')).toContain('pi.setActiveTools(["load_tools","instruction"])')
    for (const name of ['bash', 'edit', 'write', 'agent.permissions.update']) expect(spec.bot?.tools).not.toContain(name)
    let nextCall = 0
    const call = (name: string, args: Record<string, unknown>) => fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, {
      method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
      body: JSON.stringify({ id: `call-${++nextCall}`, name, arguments: JSON.stringify(args) }),
    })
    expect((await call('load_tools', { groups: ['ticket_read', 'ticket_write', 'docs_read', 'docs_write', 'memory', 'routine', 'agent'] })).status).toBe(200)
    expect((await call('ticket_create', { title: 'Allowed ticket', type: 'task', status: 'backlog' })).status).toBe(200)
    const before = await rpc.invoke('ticket.list', {})
    expect(before).toMatchObject([{ title: 'Allowed ticket' }])
    const created = await call('workspace_doc_create', { project: 'reports', kind: 'spec', name: 'export-format', content: 'Export uses CSV.' })
    expect(created.status).toBe(200)
    const doc = await created.json() as { name: string }
    const read = await call('workspace_doc_read', { project: 'reports', kind: 'spec', name: doc.name })
    expect(read.status).toBe(200)
    expect(await read.text()).toContain('Export uses CSV.')
    expect((await call('memory', { op: 'save', name: 'format', description: 'Export format', type: 'project', content: 'Use CSV.' })).status).toBe(200)
    const memory = await call('memory', { op: 'read', name: 'format' })
    expect(memory.status).toBe(200)
    expect(await memory.text()).toContain('Use CSV.')
    expect((await call('routine', { op: 'create', text: 'Check reports', intervalMinutes: 60 })).status).toBe(200)
    expect(await (await call('routine', { op: 'list' })).text()).toContain('Check reports')
    expect(await update('helper', 'agent', false)).toEqual({ permissions: [] })
    expect(kernel.list().find(bot => bot.id === 'helper')?.tools).not.toContain('agent')
    const start = { op: 'start', task: 'Check the export' }
    const refused = await call('agent', start)
    expect(refused.status).toBe(400)
    expect(await refused.text()).toBe('Permission disabled: agent')
    expect((await call('agent.permissions.update', { id: 'helper', permission: 'agent', enabled: true })).status).toBe(400)
    await update('helper', 'agent', true)
    expect(await (await call('agent', { op: 'list' })).json()).toEqual([])
    expect(await (await call('agent', start)).json()).toMatchObject({ taskId: expect.stringMatching(/^task-/) })
  } finally {
    finish()
  }
})
