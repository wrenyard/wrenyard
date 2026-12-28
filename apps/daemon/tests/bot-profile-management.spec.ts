import { toolRequest } from './bot-tool-transport.ts'
import type {
  AgentBotSummary,
  AgentDeleteResult,
  AgentListResult,
  AgentUpdateResult,
  BotAvatarConfig,
} from '@wrenyard/protocol/agent'
import { BOT_AVATAR_COLORS, BOT_AVATAR_SHAPES } from '@wrenyard/protocol/agent'
import { access, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import type { AgentCancelReason, AgentRunHandle, AgentRunOutcome, AgentRunSpec, ToolEffects } from '../lib/daemon/execution/index.mts'
import {
  createBotDirectory,
  deleteBotDirectory,
  loadBotAgents,
  stageBotDirectoryDeletion,
  validateConfig,
} from '../lib/daemon/services/bot-agents/config.mts'
import { createConnectorManager } from '../lib/daemon/services/bot-agents/connectors/manager.mts'
import type { ConnectorFactory, ExternalConnectorHandlers, ExternalConnectorStatusSnapshot } from '../lib/daemon/services/bot-agents/connectors/types.mts'
import { createBotAgentKernel, type KernelConnectors } from '../lib/daemon/services/bot-agents/kernel.mts'
import type { WakeRuntime } from '../lib/daemon/services/bot-agents/wake-runs.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { createScheduler } from '../lib/daemon/services/scheduler.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import { parseMethodParams, parseMethodResult } from '../lib/protocol/validate.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerConnectorHandlers } from '../lib/server/handlers/connector.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const ipc = { transport: 'ipc' }

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false)
}

async function callTool(spec: AgentRunSpec, name: string, args: Record<string, unknown>) {
  const response = await toolRequest(spec.env!.WRENYARD_BOT_TOOL_URL, {
    method: 'POST',
    headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }),
  })
  const body = await response.text()
  if (!response.ok) throw new Error(body)
  return JSON.parse(body)
}

function makeFakeRuntime(handler: (spec: AgentRunSpec, options: {
  signal?: AbortSignal
  cancelPromise: Promise<AgentCancelReason>
}) => Promise<string | Partial<AgentRunOutcome>>) {
  const activeHandles = new Map<string, { cancel: (reason?: AgentCancelReason) => void }>()
  const cancelledRuns: string[] = []
  const acknowledgedRuns: string[] = []

  const runtime: WakeRuntime = {
    async run(spec, options): Promise<AgentRunHandle> {
      let resolveCancel!: (reason: AgentCancelReason) => void
      const cancelPromise = new Promise<AgentCancelReason>(resolve => { resolveCancel = resolve })
      activeHandles.set(spec.meta.runId, { cancel: (reason: AgentCancelReason = 'user') => resolveCancel(reason) })
      options?.signal?.addEventListener('abort', () => resolveCancel('user'), { once: true })

      const result = (async (): Promise<AgentRunOutcome> => {
        try {
          const out = await handler(spec, { signal: options?.signal, cancelPromise })
          if (typeof out === 'string') {
            return {
              status: 'completed',
              exitCode: 0,
              finalText: out,
              timedOut: false,
              cancelled: false,
              outputStarted: true,
              model: 'fake-model',
            }
          }
          return {
            status: out.status ?? (out.cancelled ? 'cancelled' : 'completed'),
            exitCode: out.exitCode ?? 0,
            finalText: out.finalText ?? '',
            timedOut: out.timedOut ?? false,
            cancelled: out.cancelled ?? false,
            cancelReason: out.cancelReason,
            error: out.error,
            outputStarted: out.outputStarted ?? true,
            model: out.model ?? 'fake-model',
          }
        } finally {
          activeHandles.delete(spec.meta.runId)
        }
      })()

      return {
        runId: spec.meta.runId,
        model: 'fake-model',
        result,
        subscribe: () => () => {},
        cancel: async (reason: AgentCancelReason = 'user') => {
          cancelledRuns.push(spec.meta.runId)
          activeHandles.get(spec.meta.runId)?.cancel(reason)
        },
      }
    },
    async cancel(runId, reason = 'user') {
      cancelledRuns.push(runId)
      activeHandles.get(runId)?.cancel(reason)
    },
    async interrupt(runId) {
      cancelledRuns.push(runId)
      activeHandles.get(runId)?.cancel('shutdown')
    },
    async runRecord() { return undefined },
    async prepareResume() { return undefined },
    async inspectSessionTurn() { return { completed: false, finalText: '', promptInjected: false } },
    toolEffects() {
      return {
        runId: 'fake',
        read: async () => new Map(),
        key: (id: string) => id,
        start: async () => undefined,
        finish: async () => {},
      } as unknown as ToolEffects
    },
    async acknowledge(_workspace, runId) { acknowledgedRuns.push(runId) },
    async recoverOrphans() {},
  }

  return { runtime, cancelledRuns, acknowledgedRuns }
}

describe('WY-875 bot profile management backend protocol', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length) {
      await cleanups.pop()!()
    }
  })

  it('validates AgentBotSummary notifications/pinned/avatar and agent.update/agent.delete schemas', () => {
    const avatar: BotAvatarConfig = { shape: BOT_AVATAR_SHAPES[2], color: BOT_AVATAR_COLORS[1] }
    const summary: AgentBotSummary = {
      id: 'helper',
      name: 'Helper',
      avatar,
      description: 'My assistant',
      enabled: true,
      notifications: false,
      pinned: true,
      status: 'idle',
      location: 'workspace',
      primary: false,
      directory: '/workspace/bots/helper',
      tools: ['memory'],
      queued: 0,
    }

    expect(parseMethodResult('agent.list', { bots: [summary] })).toEqual({ bots: [summary] })
    expect(parseMethodResult('agent.update', { bot: summary })).toEqual({ bot: summary })
    expect(parseMethodResult('agent.delete', { deleted: true })).toEqual({ deleted: true })

    // Missing required notifications field is rejected by schema.
    const { notifications: _dropped, ...withoutNotifications } = summary
    expect(() => parseMethodResult('agent.list', { bots: [withoutNotifications] })).toThrow()

    expect(parseMethodParams('agent.update', {
      id: 'helper',
      name: 'Renamed',
      avatar,
      description: null,
      pinned: true,
      notifications: false,
    })).toEqual({
      id: 'helper',
      name: 'Renamed',
      avatar,
      description: null,
      pinned: true,
      notifications: false,
    })

    expect(() => parseMethodParams('agent.update', { id: 'helper', avatar: { shape: 'invalid', color: 'slate' } })).toThrow()
    expect(() => parseMethodParams('agent.update', { id: 'helper', unknownField: true })).toThrow()
    expect(() => parseMethodParams('agent.delete', { id: '../escape' })).toThrow()
    expect(() => parseMethodParams('agent.delete', { id: 'helper', extra: 1 })).toThrow()
  })

  it('extends bot.json CONFIG_KEYS with notifications (default true) and pinned', () => {
    expect(validateConfig('{}')).toMatchObject({ primary: false, enabled: true, notifications: true, pinned: false })

    expect(validateConfig(JSON.stringify({ notifications: false, pinned: true }))).toMatchObject({
      notifications: false,
      pinned: true,
    })
    expect(() => validateConfig(JSON.stringify({ notifications: 'yes' }))).toThrow(/notifications must be a boolean/)
    expect(() => validateConfig(JSON.stringify({ pinned: 1 }))).toThrow(/pinned must be a boolean/)
    expect(() => validateConfig(JSON.stringify({ unexpected: true }))).toThrow(/unknown field/)
  })

  it('atomically updates IDENTITY.md (preserving body & existing fields) and bot.json, reloads summary, and broadcasts event', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wy875-update-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const workspaceBotsDir = join(root, 'bots')
    const deviceBotsDir = join(root, 'device', 'bots')
    const stateRoot = join(root, 'state')
    await mkdir(workspaceBotsDir, { recursive: true })
    await mkdir(deviceBotsDir, { recursive: true })

    const botDir = join(workspaceBotsDir, 'helper')
    await createBotDirectory(botDir, {
      name: 'Helper',
      icon: '🐦',
      description: 'Old description',
      body: '# Persona\n\nKeep this multi-line body intact.\n\n- Rule 1\n- Rule 2',
    }, true, { agent: true, message: true })
    // Add a custom frontmatter field to ensure unknown frontmatter metadata is preserved.
    const rawIdentity = await readFile(join(botDir, 'IDENTITY.md'), 'utf8')
    await writeFile(join(botDir, 'IDENTITY.md'), rawIdentity.replace('name: Helper\n', 'name: Helper\ncustomTag: keep-me\n'))
    // Add triggers and projects to bot.json to ensure existing config fields are preserved.
    await writeFile(join(botDir, 'bot.json'), JSON.stringify({
      primary: true,
      enabled: true,
      projects: ['demo'],
      tools: { agent: true, message: true },
    }, null, 2))

    const channels = new ChannelStore({ workspaceRoot: root, stateRoot })
    const rpc = new RpcRouter()
    const { runtime } = makeFakeRuntime(async () => 'ok')
    const kernel = createBotAgentKernel({
      workspaceRoot: root,
      workspaceBotsDir,
      deviceBotsDir,
      stateDir: join(stateRoot, 'bot-agents'),
      piRuntime: runtime,
      readConfig: () => normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir: root }),
      rpc,
      channels,
      log: () => {},
    })
    registerAgentHandlers(rpc, { kernel })
    await kernel.start()
    cleanups.push(() => kernel.stop())

    const events: { kind: string; data?: Record<string, unknown> }[] = []
    const unsub = getWrenyardEventBus().subscribe({ handle: e => { events.push({ kind: e.kind, data: e.data }) } })
    cleanups.push(async () => unsub())

    // Non-IPC callers are rejected.
    await expect(rpc.invoke('agent.update', { id: 'helper', name: 'Blocked' }, { actor: 'bot:helper' }))
      .rejects.toMatchObject({ data: { code: 'agent_forbidden', statusCode: 403 } })

    // Initial summary defaults notifications to true and pinned to false.
    const initial = await rpc.invoke('agent.list', {}, ipc) as AgentListResult
    expect(initial.bots[0]).toMatchObject({
      id: 'helper',
      name: 'Helper',
      icon: '🐦',
      description: 'Old description',
      notifications: true,
      pinned: false,
    })

    // Atomic update of both IDENTITY.md and bot.json.
    const updated = await rpc.invoke('agent.update', {
      id: 'helper',
      name: 'Atelier Owl',
      avatar: { shape: 'owl', color: 'cobalt' },
      description: 'Watches nightly builds',
      pinned: true,
      notifications: false,
    }, ipc) as AgentUpdateResult

    expect(updated.bot).toMatchObject({
      id: 'helper',
      name: 'Atelier Owl',
      icon: '🐦',
      avatar: { shape: 'owl', color: 'cobalt' },
      description: 'Watches nightly builds',
      pinned: true,
      notifications: false,
    })
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'agent.updated',
      data: expect.objectContaining({ botId: 'helper', workspace: root }),
    }))

    // Verify files on disk preserve body, legacy icon, custom frontmatter, and existing bot.json keys.
    const identityOnDisk = await readFile(join(botDir, 'IDENTITY.md'), 'utf8')
    expect(identityOnDisk).toContain('name: Atelier Owl')
    expect(identityOnDisk).toContain('icon: 🐦')
    expect(identityOnDisk).toContain('customTag: keep-me')
    expect(identityOnDisk).toContain('shape: owl')
    expect(identityOnDisk).toContain('color: cobalt')
    expect(identityOnDisk).toContain('# Persona\n\nKeep this multi-line body intact.\n\n- Rule 1\n- Rule 2')

    const configOnDisk = JSON.parse(await readFile(join(botDir, 'bot.json'), 'utf8'))
    expect(configOnDisk).toEqual({
      primary: true,
      enabled: true,
      projects: ['demo'],
      tools: { agent: true, message: true },
      pinned: true,
      notifications: false,
    })

    // Clearing description with null removes it from IDENTITY.md and summary.
    const cleared = await rpc.invoke('agent.update', {
      id: 'helper',
      description: null,
      pinned: false,
    }, ipc) as AgentUpdateResult
    expect(cleared.bot.description).toBeUndefined()
    expect(cleared.bot.pinned).toBe(false)
    expect(cleared.bot.notifications).toBe(false)

    // Invalid update leaves both files untouched (atomic validation before write).
    const beforeIdentity = await readFile(join(botDir, 'IDENTITY.md'), 'utf8')
    const beforeConfig = await readFile(join(botDir, 'bot.json'), 'utf8')
    await expect(rpc.invoke('agent.update', {
      id: 'helper',
      name: 'Line1\nLine2',
      notifications: true,
    }, ipc)).rejects.toMatchObject({ data: { code: 'agent_invalid', statusCode: 409 } })
    expect(await readFile(join(botDir, 'IDENTITY.md'), 'utf8')).toBe(beforeIdentity)
    expect(await readFile(join(botDir, 'bot.json'), 'utf8')).toBe(beforeConfig)

    // Unknown bot returns 404 agent_not_found.
    await expect(rpc.invoke('agent.update', { id: 'missing-bot', name: 'Nope' }, ipc))
      .rejects.toMatchObject({ data: { code: 'agent_not_found', statusCode: 404 } })
  })

  it('suppresses publishAlert, Bark, and connector sendProactive when notifications === false while preserving chat history and decision cards', async () => {
    const barkHits: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      barkHits.push(url)
      return new Response(JSON.stringify({ code: 200, message: 'success' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const barkUrl = 'https://api.day.app/test-bark-key'

    const root = await mkdtemp(join(tmpdir(), 'wy875-notify-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const workspaceBotsDir = join(root, 'bots')
    const deviceBotsDir = join(root, 'device', 'bots')
    const stateRoot = join(root, 'state')
    await mkdir(workspaceBotsDir, { recursive: true })
    await mkdir(deviceBotsDir, { recursive: true })

    await createBotDirectory(join(workspaceBotsDir, 'quiet'), { name: 'Quiet Bot', body: 'Patrol silently.' }, true, { message: true })
    await mkdir(join(root, 'projects', 'demo'), { recursive: true })
    await writeFile(join(root, 'projects', 'demo', 'demo.wyproj'), JSON.stringify({
      name: 'demo',
      description: 'Demo project',
      hosts: { [hostname()]: root },
    }))

    const channels = new ChannelStore({ workspaceRoot: root, stateRoot })
    await channels.reconcileProjectChannels(['demo'])
    const rpc = new RpcRouter()
    registerProjectHandlers(rpc, { workspaceRoot: root })

    let alertTitle = 'Muted Alert'
    let alertText = 'Check the DM history directly.'
    const { runtime } = makeFakeRuntime(async spec => {
      await callTool(spec, 'notify_user', { title: alertTitle, text: alertText, severity: 'critical' })
      return 'Done'
    })

    const logs: string[] = []
    const kernel = createBotAgentKernel({
      workspaceRoot: root,
      workspaceBotsDir,
      deviceBotsDir,
      stateDir: join(stateRoot, 'bot-agents'),
      piRuntime: runtime,
      readConfig: () => ({
        ...normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir: root }),
        botAlerts: {
          app: true,
          bark: { enabled: true, url: barkUrl, minSeverity: 'info' },
        },
      }),
      rpc,
      channels,
      log: (level, message) => { logs.push(`${level}: ${message}`) },
    })
    const sendProactive = vi.fn(async () => {})
    const connectorsStub: KernelConnectors = {
      start: async () => {},
      summariesForBot: () => [],
      canReplyWithTickets: () => false,
      sendProactive,
      enqueueReply: async () => {},
      setTyping: async () => {},
    }
    kernel.attachConnectors(connectorsStub)
    registerAgentHandlers(rpc, { kernel })
    await kernel.reconcileProjectBots(new Set(['demo']), new Set())
    await kernel.start()
    cleanups.push(() => kernel.stop())

    const seenEvents: { kind: string; data?: Record<string, unknown> }[] = []
    const unsub = getWrenyardEventBus().subscribe({ handle: e => { seenEvents.push({ kind: e.kind, data: e.data }) } })
    cleanups.push(async () => unsub())

    // Disable notifications for `quiet` bot.
    const muted = await rpc.invoke('agent.update', { id: 'quiet', notifications: false }, ipc) as AgentUpdateResult
    expect(muted.bot.notifications).toBe(false)

    // Fire a routine alert while notifications === false.
    await kernel.wakeRoutine({
      id: 'aaaa1111',
      botId: 'quiet',
      prompt: 'Check status',
      intervalMinutes: 30,
      state: 'active',
      createdAt: new Date().toISOString(),
      runCount: 0,
    })

    // Wait until the DM reply is recorded in the bot's chat ledger.
    await expect.poll(async () => (await kernel.events('quiet', 0)).events.some(e => e.type === 'reply.sent')).toBe(true)
    await expect.poll(() => !kernel.busy).toBe(true)
    expect(logs.filter(line => line.startsWith('error:'))).toEqual([])

    // Chat record IS preserved in DM history.
    const dmEvents = (await kernel.events('quiet', 0)).events
    expect(dmEvents).toContainEqual(expect.objectContaining({
      type: 'reply.sent',
      text: 'Muted Alert\nCheck the DM history directly.',
    }))
    // All proactive notification paths were silently suppressed.
    expect(seenEvents.filter(e => e.kind === 'bot.alert')).toHaveLength(0)
    expect(sendProactive).not.toHaveBeenCalled()
    expect(barkHits).toHaveLength(0)
    expect(kernel.alerts()).toHaveLength(0)

    // System-level human decision cards on a project channel remain unaffected even if the project bot is muted.
    const projectChannel = (await channels.getChannelByRootProject('demo'))!
    await rpc.invoke('agent.update', { id: projectChannel.ownerBotId, notifications: false }, ipc)
    const decisionSeen = vi.fn()
    const unsubCh = channels.subscribeMessages((_ch, msg) => {
      if (msg.cards?.some(card => card.kind === 'decision')) decisionSeen(msg)
    })
    cleanups.push(async () => unsubCh())
    await channels.postMessage({
      channelId: projectChannel.id,
      authorKind: 'bot',
      authorId: projectChannel.ownerBotId,
      text: 'Please approve release',
      cards: [{
        kind: 'decision',
        decisionId: 'dec-1',
        prompt: 'Approve release?',
        options: [{ id: 'approve', label: 'Approve' }, { id: 'reject', label: 'Reject' }],
      }],
    })
    expect(decisionSeen).toHaveBeenCalledTimes(1)

    // Re-enable notifications and verify proactive channels fire again.
    await rpc.invoke('agent.update', { id: 'quiet', notifications: true }, ipc)
    alertTitle = 'Active Alert'
    alertText = 'Notifications are back on.'
    await kernel.wakeRoutine({
      id: 'aaaa2222',
      botId: 'quiet',
      prompt: 'Check status again',
      intervalMinutes: 30,
      state: 'active',
      createdAt: new Date().toISOString(),
      runCount: 0,
    })

    await expect.poll(() => kernel.alerts()).toHaveLength(1)
    await expect.poll(() => sendProactive.mock.calls.length).toBe(1)
    await expect.poll(() => barkHits.length).toBe(1)
    expect(seenEvents.filter(e => e.kind === 'bot.alert')).toHaveLength(1)
  })

  it('refuses deleting system-managed project bots with agent_protected and cascade-deletes custom bots cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wy875-delete-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const workspaceBotsDir = join(root, 'bots')
    const configDir = join(root, 'config')
    const deviceBotsDir = join(configDir, 'bots')
    const stateRoot = join(root, 'state')
    const connectorsPath = join(configDir, 'connectors.json')
    await mkdir(workspaceBotsDir, { recursive: true })
    await mkdir(deviceBotsDir, { recursive: true })

    // Register a project so `demo-bot` is a system-managed project channel bot.
    await mkdir(join(root, 'projects', 'demo'), { recursive: true })
    await writeFile(join(root, 'projects', 'demo', 'demo.wyproj'), JSON.stringify({
      name: 'demo',
      description: 'Demo project',
      hosts: { [hostname()]: root },
    }))

    // Create two workspace custom bots (`victim` and `survivor`) and one device-only custom bot (`local-bot`).
    await createBotDirectory(join(workspaceBotsDir, 'victim'), { name: 'Victim', body: 'Will be deleted.' }, false, { agent: true, message: true })
    await createBotDirectory(join(workspaceBotsDir, 'survivor'), { name: 'Survivor', body: 'Must remain intact.' }, true, { message: true })
    await createBotDirectory(join(deviceBotsDir, 'local-bot'), { name: 'Local Bot', body: 'Device only.' }, false, { message: true })

    const channels = new ChannelStore({ workspaceRoot: root, stateRoot })
    await channels.reconcileProjectChannels(['demo'])
    const rpc = new RpcRouter()
    registerProjectHandlers(rpc, { workspaceRoot: root })

    // Hold `victim`'s turn open until cancelled by `agent.delete`.
    let releaseTurnStarted!: () => void
    const turnStarted = new Promise<void>(resolve => { releaseTurnStarted = resolve })
    const { runtime, cancelledRuns } = makeFakeRuntime(async (spec, { cancelPromise }) => {
      if (spec.meta.owner?.kind === 'bot-wake') {
        releaseTurnStarted()
      }
      const reason = await cancelPromise
      return { exitCode: 1, cancelled: true, cancelReason: reason, outputStarted: false }
    })

    const scheduler = createScheduler({
      statePath: join(stateRoot, 'routines.json'),
      wake: async () => {},
      workspaceRoot: root,
      routinesDir: botId => join(deviceBotsDir, botId, 'routines'),
    })
    await scheduler.prepare()
    cleanups.push(async () => scheduler.stop())

    const kernel = createBotAgentKernel({
      workspaceRoot: root,
      workspaceBotsDir,
      deviceBotsDir,
      syncRoutines: (botId, routines) => scheduler.sync(botId, routines),
      removeRoutines: botId => scheduler.removeForBot(botId),
      routines: scheduler,
      stateDir: join(stateRoot, 'bot-agents'),
      piRuntime: runtime,
      readConfig: () => normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir }),
      rpc,
      channels,
      log: () => {},
    })

    const connectors = createConnectorManager({
      configPath: connectorsPath,
      stateDir: join(stateRoot, 'connectors'),
      allowMock: true,
      channels,
      botNotificationsEnabled: botId => kernel.notificationsEnabled(botId),
      wakeExternal: kernel.wakeExternal,
      log: () => {},
    })
    kernel.attachConnectors(connectors)
    registerAgentHandlers(rpc, { kernel })
    registerConnectorHandlers(rpc, { connectors, configPath: join(configDir, 'config.json') })

    await kernel.reconcileProjectBots(new Set(['demo']), new Set())
    await kernel.start()
    await connectors.start()
    cleanups.push(() => connectors.stop())
    cleanups.push(() => kernel.stop())

    // Create routines for `victim` and `survivor` (persisted in routines.json + routine .md files).
    const victimRoutine1 = scheduler.create({ botId: 'victim', prompt: 'Check logs', intervalMinutes: 15 })
    const victimRoutine2 = scheduler.create({ botId: 'victim', prompt: 'Check disk', intervalMinutes: 30 })
    const survivorRoutine = scheduler.create({ botId: 'survivor', prompt: 'Keep running', intervalMinutes: 60 })
    await scheduler.flush()
    expect(await exists(join(deviceBotsDir, 'victim', 'routines', `${victimRoutine1.id}.md`))).toBe(true)
    expect(await exists(join(deviceBotsDir, 'victim', 'routines', `${victimRoutine2.id}.md`))).toBe(true)

    // Create connectors bound to `victim` (2 connectors with secrets) and `survivor` (1 connector with secret).
    const VICTIM_SECRET = 'secret-token-victim-must-be-wiped'
    const SURVIVOR_SECRET = 'secret-token-survivor-must-stay'
    const c1 = await connectors.save({
      platform: 'mock',
      botId: 'victim',
      members: [{ id: 'u1', displayName: 'Alice' }],
      credentials: { token: VICTIM_SECRET },
    })
    const c2 = await connectors.save({
      platform: 'mock',
      botId: 'victim',
      members: [{ id: 'u2', displayName: 'Bob' }],
      credentials: { token: `${VICTIM_SECRET}-2` },
    })
    const cSurvivor = await connectors.save({
      platform: 'mock',
      botId: 'survivor',
      members: [{ id: 'u3', displayName: 'Carol' }],
      credentials: { token: SURVIVOR_SECRET },
    })
    expect(connectors.list().map(c => c.id)).toEqual([c1.id, c2.id, cSurvivor.id])

    // 1. Built-in project channel bots MUST be protected (`agent_protected`, 403).
    await expect(rpc.invoke('agent.delete', { id: 'demo-bot' }, ipc))
      .rejects.toMatchObject({ data: { code: 'agent_protected', statusCode: 403 } })
    await expect(rpc.invoke('agent.delete', { id: 'workspace-bot' }, ipc))
      .rejects.toMatchObject({ data: { code: 'agent_protected', statusCode: 403 } })
    expect(await exists(join(workspaceBotsDir, 'demo-bot'))).toBe(true)

    // Non-IPC callers are rejected.
    await expect(rpc.invoke('agent.delete', { id: 'victim' }, { actor: 'bot:victim' }))
      .rejects.toMatchObject({ data: { code: 'agent_forbidden', statusCode: 403 } })

    // Unknown bot returns 404 agent_not_found.
    await expect(rpc.invoke('agent.delete', { id: 'does-not-exist' }, ipc))
      .rejects.toMatchObject({ data: { code: 'agent_not_found', statusCode: 404 } })

    // Start an active turn + queued wake for `victim`.
    kernel.wake('victim', 'First active prompt')
    kernel.wake('victim', 'Second queued prompt')
    await turnStarted

    const events: { kind: string; data?: Record<string, unknown> }[] = []
    const unsub = getWrenyardEventBus().subscribe({ handle: e => { events.push({ kind: e.kind, data: e.data }) } })
    cleanups.push(async () => unsub())

    // 2. Delete custom workspace bot `victim`.
    const deleted = await rpc.invoke('agent.delete', { id: 'victim' }, ipc) as AgentDeleteResult
    expect(deleted).toEqual({ deleted: true })

    // Active run was cancelled and kernel is no longer busy.
    expect(cancelledRuns.length).toBeGreaterThanOrEqual(1)
    expect(kernel.busy).toBe(false)

    // Routines removed from scheduler, routines.json, and filesystem; survivor's routine stays.
    expect(scheduler.list('victim').routines).toEqual([])
    expect(scheduler.list('survivor').routines.map(r => r.id)).toEqual([survivorRoutine.id])
    const storedRoutines = JSON.parse(await readFile(join(stateRoot, 'routines.json'), 'utf8')) as { routines: { botId: string }[] }
    expect(storedRoutines.routines.some(r => r.botId === 'victim')).toBe(false)
    expect(await exists(join(deviceBotsDir, 'victim', 'routines'))).toBe(false)
    expect(await exists(join(deviceBotsDir, 'victim'))).toBe(false)

    // Connectors bound to `victim` removed from live manager AND connectors.json (credentials completely erased).
    expect(connectors.list().map(c => c.id)).toEqual([cSurvivor.id])
    expect(connectors.summariesForBot('victim')).toEqual([])
    const rawConnectors = await readFile(connectorsPath, 'utf8')
    expect(rawConnectors).not.toContain(VICTIM_SECRET)
    expect(rawConnectors).not.toContain('"victim"')
    expect(rawConnectors).toContain(SURVIVOR_SECRET)

    // Definition directory deleted with no staging leftovers; survivor's directory stays.
    expect(await exists(join(workspaceBotsDir, 'victim'))).toBe(false)
    expect((await readdir(workspaceBotsDir)).filter(name => name.startsWith('.deleting-'))).toEqual([])
    expect(await exists(join(workspaceBotsDir, 'survivor'))).toBe(true)

    // Bot list reloaded and `agent.deleted` broadcast.
    const afterList = await rpc.invoke('agent.list', {}, ipc) as AgentListResult
    expect(afterList.bots.map(b => b.id)).not.toContain('victim')
    expect(afterList.bots.map(b => b.id)).toContain('survivor')
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'agent.deleted',
      data: expect.objectContaining({ botId: 'victim', workspace: root }),
    }))

    // 3. Delete device-only custom bot `local-bot`.
    expect(await exists(join(deviceBotsDir, 'local-bot'))).toBe(true)
    const deletedLocal = await rpc.invoke('agent.delete', { id: 'local-bot' }, ipc) as AgentDeleteResult
    expect(deletedLocal).toEqual({ deleted: true })
    expect(await exists(join(deviceBotsDir, 'local-bot'))).toBe(false)
    expect((await readdir(deviceBotsDir)).filter(name => name.startsWith('.deleting-'))).toEqual([])
    expect((await rpc.invoke('agent.list', {}, ipc) as AgentListResult).bots.map(b => b.id)).not.toContain('local-bot')
  })

  it('drops queued proactive alerts on retry after notifications is set to false while keeping decision card delivery intact', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wy875-queued-alert-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const workspaceBotsDir = join(root, 'bots')
    const configDir = join(root, 'config')
    const deviceBotsDir = join(configDir, 'bots')
    const stateRoot = join(root, 'state')
    const connectorsPath = join(configDir, 'connectors.json')
    await mkdir(workspaceBotsDir, { recursive: true })
    await mkdir(deviceBotsDir, { recursive: true })

    await createBotDirectory(join(workspaceBotsDir, 'watcher'), { name: 'Watcher', body: 'Watch alerts.' }, true, { message: true })
    await mkdir(join(root, 'projects', 'demo'), { recursive: true })
    await writeFile(join(root, 'projects', 'demo', 'demo.wyproj'), JSON.stringify({
      name: 'demo',
      description: 'Demo project',
      hosts: { [hostname()]: root },
    }))

    const channels = new ChannelStore({ workspaceRoot: root, stateRoot })
    await channels.reconcileProjectChannels(['demo'])
    const rpc = new RpcRouter()
    registerProjectHandlers(rpc, { workspaceRoot: root })
    const { runtime } = makeFakeRuntime(async () => 'ok')
    const kernel = createBotAgentKernel({
      workspaceRoot: root,
      workspaceBotsDir,
      deviceBotsDir,
      stateDir: join(stateRoot, 'bot-agents'),
      piRuntime: runtime,
      readConfig: () => normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir }),
      rpc,
      channels,
      log: () => {},
    })

    let failProactiveOnce = true
    const proactiveSent: { botId: string; chatId: string; text: string }[] = []
    const buttonsSent: { botId: string; chatId: string; text: string }[] = []
    const flakyFactory: ConnectorFactory = (entry) => {
      let handlers: ExternalConnectorHandlers | undefined
      let status: ExternalConnectorStatusSnapshot = { status: 'disconnected' }
      return {
        async start(next) {
          handlers = next
          status = { status: 'connected' }
          handlers.onStatusChange(status)
        },
        async stop() {
          status = { status: 'disconnected' }
          handlers = undefined
        },
        status: () => status,
        async send() {},
        async sendProactive(chatId, text) {
          if (failProactiveOnce) {
            failProactiveOnce = false
            throw new Error('temporary network timeout')
          }
          proactiveSent.push({ botId: entry.botId, chatId, text })
        },
        async sendButtons(chatId, text) {
          buttonsSent.push({ botId: entry.botId, chatId, text })
          return `${chatId}:msg-1`
        },
      }
    }

    const connectors = createConnectorManager({
      configPath: connectorsPath,
      stateDir: join(stateRoot, 'connectors'),
      platforms: { flaky: flakyFactory },
      channels,
      proactiveEnabled: () => true,
      alertEnabled: () => true,
      botNotificationsEnabled: botId => kernel.notificationsEnabled(botId),
      actOnCard: async () => ({ card: {} as never }),
      wakeExternal: kernel.wakeExternal,
      log: () => {},
    })
    kernel.attachConnectors(connectors)
    registerAgentHandlers(rpc, { kernel })
    await kernel.reconcileProjectBots(new Set(['demo']), new Set())
    await kernel.start()
    cleanups.push(() => connectors.stop())
    cleanups.push(() => kernel.stop())

    const projectChannel = (await channels.getChannelByRootProject('demo'))!
    await connectors.save({
      platform: 'flaky',
      botId: 'watcher',
      members: [{ id: 'u1', displayName: 'Alice' }],
      credentials: { token: 'secret-flaky-1' },
    })
    await connectors.save({
      platform: 'flaky',
      botId: projectChannel.ownerBotId,
      members: [{ id: 'u1', displayName: 'Alice' }],
      credentials: { token: 'secret-flaky-2' },
    })

    // 1. Queue an alert while notifications === true; first delivery attempt fails transiently so it remains pending.
    await connectors.sendProactive('watcher', 'alert-queued-1', 'Transiently delayed alert')
    expect(proactiveSent).toEqual([])
    const queuedState = JSON.parse(await readFile(join(stateRoot, 'connectors', 'state.json'), 'utf8')) as {
      decisionPushes: { botId?: string; status: string; text: string }[]
    }
    expect(queuedState.decisionPushes).toContainEqual(expect.objectContaining({
      botId: 'watcher',
      status: 'pending',
      text: 'Transiently delayed alert',
    }))

    // 2. Turn notifications off before retry: flushOutbox must discard the pending alert and NEVER call sendProactive.
    await rpc.invoke('agent.update', { id: 'watcher', notifications: false }, ipc)
    expect(kernel.notificationsEnabled('watcher')).toBe(false)
    await connectors.flushOutbox()
    expect(proactiveSent).toEqual([])

    const afterMutedFlush = JSON.parse(await readFile(join(stateRoot, 'connectors', 'state.json'), 'utf8')) as {
      decisionPushes: { botId?: string; status: string; text: string }[]
    }
    expect(afterMutedFlush.decisionPushes).toContainEqual(expect.objectContaining({
      botId: 'watcher',
      status: 'failed',
      text: 'Transiently delayed alert',
    }))

    // 3. Re-enabling notifications later must NOT resurrect the discarded muted-period alert.
    await rpc.invoke('agent.update', { id: 'watcher', notifications: true }, ipc)
    await connectors.flushOutbox()
    expect(proactiveSent).toEqual([])

    // 4. Independent human decision card delivery remains unaffected when the project bot has notifications === false.
    await rpc.invoke('agent.update', { id: projectChannel.ownerBotId, notifications: false }, ipc)
    await channels.postMessage({
      channelId: projectChannel.id,
      authorKind: 'bot',
      authorId: projectChannel.ownerBotId,
      text: 'Approve deploy?',
      cards: [{
        kind: 'decision',
        decisionId: 'dec-muted-bot',
        prompt: 'Deploy to production?',
        options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
      }],
    })
    await expect.poll(() => buttonsSent.length).toBe(1)
    expect(buttonsSent[0]).toMatchObject({ botId: projectChannel.ownerBotId, chatId: 'u1' })
  })

  it('refuses agent.update when device bots root or bot directory is a symlink and leaves outside files untouched', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wy875-update-symlink-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const workspaceBotsDir = join(root, 'bots')
    const configDir = join(root, 'config')
    const deviceBotsDir = join(configDir, 'bots')
    const outsideDeviceRoot = join(root, 'outside-device-bots')
    const stateRoot = join(root, 'state')
    await mkdir(workspaceBotsDir, { recursive: true })
    await mkdir(configDir, { recursive: true })
    await mkdir(outsideDeviceRoot, { recursive: true })

    // Case 1: Device bots root itself is a symlink pointing outside.
    const outsideBotDir = join(outsideDeviceRoot, 'sneaky')
    await createBotDirectory(outsideBotDir, { name: 'Outside Bot', body: 'Do not modify me.' }, false, { message: true })
    const initialOutsideIdentity = await readFile(join(outsideBotDir, 'IDENTITY.md'), 'utf8')
    const initialOutsideConfig = await readFile(join(outsideBotDir, 'bot.json'), 'utf8')
    await symlink(outsideDeviceRoot, deviceBotsDir)

    const channels = new ChannelStore({ workspaceRoot: root, stateRoot })
    const rpc = new RpcRouter()
    const { runtime } = makeFakeRuntime(async () => 'ok')
    const kernel = createBotAgentKernel({
      workspaceRoot: root,
      workspaceBotsDir,
      deviceBotsDir,
      stateDir: join(stateRoot, 'bot-agents'),
      piRuntime: runtime,
      readConfig: () => normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir }),
      rpc,
      channels,
      log: () => {},
    })
    registerAgentHandlers(rpc, { kernel })
    await kernel.start()
    cleanups.push(() => kernel.stop())

    await expect(rpc.invoke('agent.update', {
      id: 'sneaky',
      name: 'Escaped Name',
      notifications: false,
      pinned: true,
    }, ipc)).rejects.toMatchObject({ data: { code: 'agent_invalid', statusCode: 409 } })

    expect(await readFile(join(outsideBotDir, 'IDENTITY.md'), 'utf8')).toBe(initialOutsideIdentity)
    expect(await readFile(join(outsideBotDir, 'bot.json'), 'utf8')).toBe(initialOutsideConfig)

    // Case 2: Valid device bots root at startup, then swapped to a symlink before agent.update runs.
    const root2 = await mkdtemp(join(tmpdir(), 'wy875-update-swap-'))
    cleanups.push(() => rm(root2, { recursive: true, force: true }))
    const workspaceBotsDir2 = join(root2, 'bots')
    const configDir2 = join(root2, 'config')
    const deviceBotsDir2 = join(configDir2, 'bots')
    const outsideTarget2 = join(root2, 'outside-target')
    const stateRoot2 = join(root2, 'state')
    await mkdir(workspaceBotsDir2, { recursive: true })
    await mkdir(deviceBotsDir2, { recursive: true })
    await mkdir(outsideTarget2, { recursive: true })

    await createBotDirectory(join(deviceBotsDir2, 'local'), { name: 'Local Bot', body: 'Safe.' }, false, { message: true })
    await createBotDirectory(join(outsideTarget2, 'local'), { name: 'External Secret', body: 'Hands off.' }, false, { message: true })
    const externalIdBefore = await readFile(join(outsideTarget2, 'local', 'IDENTITY.md'), 'utf8')
    const externalCfgBefore = await readFile(join(outsideTarget2, 'local', 'bot.json'), 'utf8')

    const channels2 = new ChannelStore({ workspaceRoot: root2, stateRoot: stateRoot2 })
    const rpc2 = new RpcRouter()
    const kernel2 = createBotAgentKernel({
      workspaceRoot: root2,
      workspaceBotsDir: workspaceBotsDir2,
      deviceBotsDir: deviceBotsDir2,
      stateDir: join(stateRoot2, 'bot-agents'),
      piRuntime: runtime,
      readConfig: () => normalizeWrenyardServiceConfig({ workspace: { root: root2 } }, { configDir: configDir2 }),
      rpc: rpc2,
      channels: channels2,
      log: () => {},
    })
    registerAgentHandlers(rpc2, { kernel: kernel2 })
    await kernel2.start()
    cleanups.push(() => kernel2.stop())

    // Replace real deviceBotsDir2 with a symlink to outsideTarget2 before any background poll runs.
    await rm(deviceBotsDir2, { recursive: true, force: true })
    await symlink(outsideTarget2, deviceBotsDir2)

    await expect(rpc2.invoke('agent.update', {
      id: 'local',
      name: 'Overwritten',
      notifications: false,
    }, ipc)).rejects.toMatchObject({ data: { code: 'agent_invalid', statusCode: 409 } })

    expect(await readFile(join(outsideTarget2, 'local', 'IDENTITY.md'), 'utf8')).toBe(externalIdBefore)
    expect(await readFile(join(outsideTarget2, 'local', 'bot.json'), 'utf8')).toBe(externalCfgBefore)
  })

  it('refuses path traversal and symlink escapes when deleting a bot directory and keeps state consistent on failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wy875-safety-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const botsRoot = join(root, 'bots')
    const outsideTarget = join(root, 'outside-secret')
    await mkdir(botsRoot, { recursive: true })
    await mkdir(outsideTarget, { recursive: true })
    await writeFile(join(outsideTarget, 'precious.txt'), 'do not delete')

    // Symlink inside botsRoot pointing outside must be rejected and target preserved.
    await symlink(outsideTarget, join(botsRoot, 'escape-bot'))
    expect((await lstat(join(botsRoot, 'escape-bot'))).isSymbolicLink()).toBe(true)
    await expect(deleteBotDirectory(botsRoot, 'escape-bot', root)).rejects.toThrow(/symlink|escapes/)
    expect(await exists(join(outsideTarget, 'precious.txt'))).toBe(true)

    // Traversal / illegal ids must be rejected.
    await expect(deleteBotDirectory(botsRoot, '../outside-secret', root)).rejects.toThrow(/unsafe bot id/)
    await expect(deleteBotDirectory(botsRoot, 'con', root)).rejects.toThrow(/unsafe bot id/)
    expect(await exists(join(outsideTarget, 'precious.txt'))).toBe(true)

    // Atomic stage-rename moves `<root>/<id>` out immediately and scanRoot ignores `.deleting-*` without warnings.
    await createBotDirectory(join(botsRoot, 'staged-bot'), { name: 'Staged Bot', body: 'Detach me.' }, false, { message: true })
    const stagedDir = await stageBotDirectoryDeletion(botsRoot, 'staged-bot', root)
    expect(await exists(join(botsRoot, 'staged-bot'))).toBe(false)
    expect(await exists(stagedDir)).toBe(true)
    const scanWhileStaged = await loadBotAgents({ workspace: botsRoot, device: join(root, 'device-empty') })
    expect(scanWhileStaged.bots.map(b => b.id)).not.toContain('staged-bot')
    expect(scanWhileStaged.warnings).toEqual([])
    await rm(stagedDir, { recursive: true, force: true })

    // Successful deleteBotDirectory removes the target directory and leaves no staging directory behind.
    await createBotDirectory(join(botsRoot, 'clean-bot'), { name: 'Clean Bot', body: 'Remove me.' }, false, { message: true })
    await deleteBotDirectory(botsRoot, 'clean-bot', root)
    expect(await exists(join(botsRoot, 'clean-bot'))).toBe(false)
    expect((await readdir(botsRoot)).filter(name => name.startsWith('.deleting-'))).toEqual([])

    // Failed agent.delete keeps disk directory, connector credentials, and bot list consistent.
    const root2 = await mkdtemp(join(tmpdir(), 'wy875-delete-consistency-'))
    cleanups.push(() => rm(root2, { recursive: true, force: true }))
    const workspaceBotsDir2 = join(root2, 'bots')
    const configDir2 = join(root2, 'config')
    const deviceBotsDir2 = join(configDir2, 'bots')
    const stateRoot2 = join(root2, 'state')
    const connectorsPath2 = join(configDir2, 'connectors.json')
    await mkdir(workspaceBotsDir2, { recursive: true })
    await mkdir(deviceBotsDir2, { recursive: true })
    await createBotDirectory(join(workspaceBotsDir2, 'keep-on-fail'), { name: 'Keep On Fail', body: 'Stay.' }, true, { message: true })

    const channels2 = new ChannelStore({ workspaceRoot: root2, stateRoot: stateRoot2 })
    const rpc2 = new RpcRouter()
    const { runtime } = makeFakeRuntime(async () => 'ok')
    const kernel2 = createBotAgentKernel({
      workspaceRoot: root2,
      workspaceBotsDir: workspaceBotsDir2,
      deviceBotsDir: deviceBotsDir2,
      stateDir: join(stateRoot2, 'bot-agents'),
      piRuntime: runtime,
      readConfig: () => normalizeWrenyardServiceConfig({ workspace: { root: root2 } }, { configDir: configDir2 }),
      rpc: rpc2,
      channels: channels2,
      log: () => {},
    })
    const connectors2 = createConnectorManager({
      configPath: connectorsPath2,
      stateDir: join(stateRoot2, 'connectors'),
      allowMock: true,
      channels: channels2,
      botNotificationsEnabled: botId => kernel2.notificationsEnabled(botId),
      wakeExternal: kernel2.wakeExternal,
      log: () => {},
    })
    let failRemoveConnectors = true
    kernel2.attachConnectors({
      ...connectors2,
      removeForBot: async (botId, hooks) => {
        if (failRemoveConnectors) throw new Error('simulated connectors.json write failure')
        return connectors2.removeForBot(botId, hooks)
      },
    })
    registerAgentHandlers(rpc2, { kernel: kernel2 })
    await kernel2.start()
    cleanups.push(() => connectors2.stop())
    cleanups.push(() => kernel2.stop())

    const KEEP_SECRET = 'secret-must-survive-failed-delete'
    await connectors2.save({
      platform: 'mock',
      botId: 'keep-on-fail',
      members: [{ id: 'u1', displayName: 'Alice' }],
      credentials: { token: KEEP_SECRET },
    })

    // 1. If connector removal fails, directory is rolled back, credentials stay intact, and bot list matches disk.
    await expect(rpc2.invoke('agent.delete', { id: 'keep-on-fail' }, ipc)).rejects.toThrow(/simulated connectors\.json write failure/)
    expect(await exists(join(workspaceBotsDir2, 'keep-on-fail'))).toBe(true)
    expect((await readdir(workspaceBotsDir2)).filter(name => name.startsWith('.deleting-'))).toEqual([])
    expect(await readFile(connectorsPath2, 'utf8')).toContain(KEEP_SECRET)
    expect((await rpc2.invoke('agent.list', {}, ipc) as AgentListResult).bots.map(b => b.id)).toContain('keep-on-fail')

    // 2. If bot directory is swapped to a symlink before delete, pre-flight fails before clearing credentials.
    failRemoveConnectors = false
    const outside2 = join(root2, 'outside-2')
    await mkdir(outside2, { recursive: true })
    await writeFile(join(outside2, 'stay.txt'), 'keep')
    await rm(join(workspaceBotsDir2, 'keep-on-fail'), { recursive: true, force: true })
    await symlink(outside2, join(workspaceBotsDir2, 'keep-on-fail'))

    await expect(rpc2.invoke('agent.delete', { id: 'keep-on-fail' }, ipc))
      .rejects.toMatchObject({ data: { code: 'agent_invalid', statusCode: 409 } })
    expect(await exists(join(outside2, 'stay.txt'))).toBe(true)
    expect(await readFile(connectorsPath2, 'utf8')).toContain(KEEP_SECRET)

    // 3. Once connectors.json has been written and credentials erased, a subsequent failure
    //    (e.g., connector state persist / reload / stopRuntime throwing) must NOT rename the
    //    bot directory back, keeping the bot removed from disk & list and credentials erased.
    const root3 = await mkdtemp(join(tmpdir(), 'wy875-delete-post-commit-fail-'))
    cleanups.push(() => rm(root3, { recursive: true, force: true }))
    const workspaceBotsDir3 = join(root3, 'bots')
    const configDir3 = join(root3, 'config')
    const deviceBotsDir3 = join(configDir3, 'bots')
    const stateRoot3 = join(root3, 'state')
    const connectorsStateDir3 = join(stateRoot3, 'connectors')
    const connectorsPath3 = join(configDir3, 'connectors.json')
    await mkdir(workspaceBotsDir3, { recursive: true })
    await mkdir(deviceBotsDir3, { recursive: true })
    await createBotDirectory(join(workspaceBotsDir3, 'post-commit-fail'), { name: 'Post Commit Fail', body: 'Stay deleted.' }, false, { message: true })
    await createBotDirectory(join(workspaceBotsDir3, 'other-bot'), { name: 'Other Bot', body: 'Untouched.' }, true, { message: true })

    const channels3 = new ChannelStore({ workspaceRoot: root3, stateRoot: stateRoot3 })
    const rpc3 = new RpcRouter()
    const kernel3 = createBotAgentKernel({
      workspaceRoot: root3,
      workspaceBotsDir: workspaceBotsDir3,
      deviceBotsDir: deviceBotsDir3,
      stateDir: join(stateRoot3, 'bot-agents'),
      piRuntime: runtime,
      readConfig: () => normalizeWrenyardServiceConfig({ workspace: { root: root3 } }, { configDir: configDir3 }),
      rpc: rpc3,
      channels: channels3,
      log: () => {},
    })
    const connectors3 = createConnectorManager({
      configPath: connectorsPath3,
      stateDir: connectorsStateDir3,
      allowMock: true,
      channels: channels3,
      botNotificationsEnabled: botId => kernel3.notificationsEnabled(botId),
      wakeExternal: kernel3.wakeExternal,
      log: () => {},
    })
    kernel3.attachConnectors(connectors3)
    registerAgentHandlers(rpc3, { kernel: kernel3 })
    await kernel3.start()
    await connectors3.start()
    cleanups.push(() => connectors3.stop())
    cleanups.push(() => kernel3.stop())

    const ERASED_SECRET = 'secret-erased-before-persist-error'
    const SURVIVING_SECRET = 'secret-for-other-bot'
    await connectors3.save({
      platform: 'mock',
      botId: 'post-commit-fail',
      members: [{ id: 'u1', displayName: 'Alice' }],
      credentials: { token: ERASED_SECRET },
    })
    await connectors3.save({
      platform: 'mock',
      botId: 'other-bot',
      members: [{ id: 'u2', displayName: 'Bob' }],
      credentials: { token: SURVIVING_SECRET },
    })

    // Replace connectors stateDir with a regular file so connector manager's `persist()` throws
    // AFTER `removeConnectorsForBot` has already written connectors.json and erased credentials.
    await rm(connectorsStateDir3, { recursive: true, force: true })
    await writeFile(connectorsStateDir3, 'block-mkdir-persist')

    await expect(rpc3.invoke('agent.delete', { id: 'post-commit-fail' }, ipc)).rejects.toThrow()

    // Directory must remain moved out of `<root>/<id>` (never renamed back).
    expect(await exists(join(workspaceBotsDir3, 'post-commit-fail'))).toBe(false)
    // Bot list must match disk (bot is gone; sibling bot remains).
    const remainingBots = (await rpc3.invoke('agent.list', {}, ipc) as AgentListResult).bots.map(b => b.id)
    expect(remainingBots).not.toContain('post-commit-fail')
    expect(remainingBots).toContain('other-bot')
    // Credentials must remain deleted from connectors.json and live connector list.
    const connectorsAfterFailure = await readFile(connectorsPath3, 'utf8')
    expect(connectorsAfterFailure).not.toContain(ERASED_SECRET)
    expect(connectorsAfterFailure).not.toContain('"post-commit-fail"')
    expect(connectorsAfterFailure).toContain(SURVIVING_SECRET)
    expect(connectors3.summariesForBot('post-commit-fail')).toEqual([])
  })
})
