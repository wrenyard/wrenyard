import { toolRequest } from './bot-tool-transport.ts'
import { EventEmitter } from 'node:events'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { hostname as osHostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotPermission } from '@wrenyard/protocol/agent'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { TicketEventBus } from '../lib/core/ticket/event-bus.mts'
import { mergeTicketJsonFile } from '../lib/core/ticket/merge.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { AgentExecutor, type AgentEventListener, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import type { BotAgentEntry } from '../lib/daemon/services/bot-agents/config.mts'
import {
  createBotAgentKernel,
  defineBotAgent,
  PIPELINE_MAINTENANCE_POLICY,
  type BotAgentKernel,
} from '../lib/daemon/services/bot-agents/kernel.mts'
import {
  pipelineFailurePrompt,
  pipelineFixCompletedPrompt,
  pipelineFixCompletedWakeKey,
  type PipelineFailureEscalation,
  type PipelineFixCompleted,
} from '../lib/daemon/services/bot-agents/pipeline-failure.mts'
import { agentToolSpecs, createAgentToolRunner } from '../lib/daemon/services/bot-agents/tools.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import {
  PIPELINE_LOG_TRUNCATION_MARKER,
  PipelineService,
  type BranchGitRunner,
  type PipelineSpawnFn,
} from '../lib/daemon/services/pipelines/index.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import { WrenyardEventBus } from '../lib/events/event-bus.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerPipelineHandlers } from '../lib/server/handlers/pipeline.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerWorkspaceDocHandlers } from '../lib/server/handlers/workspace-doc.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

interface FakeChildRecord {
  command: string
  args: readonly string[]
  options: SpawnOptions
  child: FakeChildProcess
}

class FakeChildProcess extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  pid: number

  constructor(pid: number) {
    super()
    this.pid = pid
  }

  unref(): this {
    return this
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    const sig = typeof signal === 'string' ? signal : 'SIGTERM'
    queueMicrotask(() => this.emitExit(null, sig))
    return true
  }

  emitExit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.stdout.end()
    this.stderr.end()
    this.emit('close', code, signal)
  }
}

function createFakeSpawner(
  onSpawn?: (record: FakeChildRecord) => void,
): { spawnFn: PipelineSpawnFn; records: FakeChildRecord[] } {
  let nextPid = 54000
  const records: FakeChildRecord[] = []
  const spawnFn: PipelineSpawnFn = (command, args, options) => {
    const child = new FakeChildProcess(nextPid++)
    const record: FakeChildRecord = { command, args, options, child }
    records.push(record)
    onSpawn?.(record)
    return child as unknown as ChildProcess
  }
  return { spawnFn, records }
}

function createFakeGitRunner(): BranchGitRunner {
  return async (_cwd, args) => {
    if (args[0] === 'symbolic-ref') return { code: 0, stdout: 'main\n', stderr: '' }
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return { code: 0, stdout: 'abcdef1234567890abcdef1234567890abcdef12\n', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

async function rawToolCall(spec: AgentRunSpec, name: string, args: object = {}) {
  const response = await toolRequest(spec.env!.WRENYARD_BOT_TOOL_URL, {
    method: 'POST',
    headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }),
  })
  return { status: response.status, text: await response.text() }
}

async function callTool<T = unknown>(spec: AgentRunSpec, name: string, args: object = {}): Promise<T> {
  const res = await rawToolCall(spec, name, args)
  if (res.status !== 200) throw new Error(res.text)
  return JSON.parse(res.text) as T
}

async function writeProjectFile(
  workspaceRoot: string,
  projectPath: string,
  checkoutPath: string,
  hostName: string,
  pipelinesYaml?: string,
): Promise<void> {
  const segments = projectPath.split('/')
  const name = segments[segments.length - 1]!
  const dir = join(workspaceRoot, 'projects', ...segments)
  await mkdir(dir, { recursive: true })
  const lines = [
    `name: ${name}`,
    `description: Test project ${projectPath}`,
    'hosts:',
    `  ${hostName}: ${checkoutPath}`,
  ]
  if (pipelinesYaml) {
    lines.push('automation:', '  pipelines:', pipelinesYaml)
  }
  await writeFile(join(dir, `${name}.wyproj`), `${lines.join('\n')}\n`, 'utf8')
}

function makeBotEntry(id: string, tools: BotPermission[]): BotAgentEntry {
  return {
    id,
    location: 'device',
    directory: `/config/bots/${id}`,
    configPath: `/config/bots/${id}/bot.json`,
    identityPath: `/config/bots/${id}/IDENTITY.md`,
    memoryDir: `/config/bots/${id}/memory`,
    routinesDir: `/config/bots/${id}/routines`,
    primary: false,
    warnings: [],
    change: { config: '', identity: '', agents: '', memory: '', routines: '' },
    signature: '',
    configText: '',
    identityText: '',
    agentsText: '',
    config: { primary: false, enabled: true, notifications: true, pinned: false, tools },
    identity: { name: id, body: '' },
  }
}

const tempRoots: string[] = []
const cleanupCallbacks: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!
    await fn().catch(() => {})
  }
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  invalidateProjectCache()
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function createMaintenanceHarness(options?: {
  onSpawn?: (record: FakeChildRecord) => void
  onTurn?: (spec: AgentRunSpec) => string | Promise<string>
  maxLogBytes?: number
}) {
  const root = await mkdtemp(join(tmpdir(), 'wrenyard-bot-pipeline-maint-'))
  tempRoots.push(root)
  const workspaceRoot = join(root, 'workspace')
  const stateRoot = join(root, 'state')
  const pipelineStateDir = join(stateRoot, 'pipelines', 'ws-maint-test')
  const suiteCheckout = join(root, 'repo-suite')
  const otherCheckout = join(root, 'repo-other')
  await mkdir(workspaceRoot, { recursive: true })
  await mkdir(join(suiteCheckout, '.git', 'refs', 'heads'), { recursive: true })
  await mkdir(join(otherCheckout, '.git', 'refs', 'heads'), { recursive: true })
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)

  const hostName = osHostname()
  await writeProjectFile(
    workspaceRoot,
    'suite',
    suiteCheckout,
    hostName,
    [
      '    - id: root-ci',
      '      name: Suite Root CI',
      '      env: dev-mac',
      '      trigger:',
      '        kind: manual',
      '      command: pnpm check:root',
      '      escalate_on_failure: true',
    ].join('\n'),
  )
  await writeProjectFile(
    workspaceRoot,
    'suite/portal',
    suiteCheckout,
    hostName,
    [
      '    - id: portal-ci',
      '      name: Portal CI',
      '      env: dev-mac',
      '      trigger:',
      '        kind: manual',
      '      command: pnpm test:portal',
      '      escalate_on_failure: true',
    ].join('\n'),
  )
  await writeProjectFile(
    workspaceRoot,
    'other',
    otherCheckout,
    hostName,
    [
      '    - id: other-ci',
      '      name: Other Project CI',
      '      env: dev-mac',
      '      trigger:',
      '        kind: manual',
      '      command: pnpm test:other',
      '      escalate_on_failure: true',
    ].join('\n'),
  )

  const rpc = new RpcRouter()
  const config = normalizeWrenyardServiceConfig(
    { workspace: { root: workspaceRoot }, router: { intervalMs: 120_000 }, models: { default: { model: 'bot-model' } } },
    { configDir: root },
  )
  const runtime = new AgentExecutor({ readConfig: () => config })
  const subscribers = new Set<AgentEventListener>()
  vi.spyOn(runtime, 'subscribe').mockImplementation((listener) => {
    subscribers.add(listener)
    return () => { subscribers.delete(listener) }
  })

  const turns: AgentRunSpec[] = []
  let respond = options?.onTurn ?? (() => 'ok')
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, runOpts) => {
    turns.push(spec)
    const emit: AgentEventListener = (event) => {
      runOpts?.onEvent?.(event)
      for (const listener of subscribers) listener(event)
    }
    const reply = await respond(spec)
    emit({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: reply })
    return {
      runId: spec.meta.runId,
      pid: 0,
      model: 'bot-model',
      subscribe: () => () => {},
      cancel: async () => {},
      result: Promise.resolve({
        status: 'completed' as const,
        finalText: reply,
        exitCode: 0,
        model: 'bot-model',
        reasoningEffort: 'default',
        outputStarted: true,
        timedOut: false,
        cancelled: false,
      }),
    }
  })

  const persistence = createJsonlPersistence({ workspaceRoot, stateRoot })
  const docs = createDocumentAuthority({ workspaceRoot, stateRoot, persistence })
  const workspaceDocs = new WorkspaceDocService(workspaceRoot, docs)
  const store = new ChannelStore({ workspaceRoot, stateRoot })
  const events = new TicketEventBus()
  const botStateDir = join(stateRoot, 'bots')

  const makeKernel = () => createBotAgentKernel({
    ticketEvents: events,
    workspaceRoot,
    workspaceBotsDir: join(workspaceRoot, 'bots'),
    deviceBotsDir: join(root, 'device'),
    stateDir: botStateDir,
    channels: store,
    rpc,
    piRuntime: runtime,
    log: () => {},
    deliverTicketMessage: (ticket, trigger, author) => tickets.chat!.receiveMessage(ticket, trigger, author),
  })

  let kernel: BotAgentKernel = makeKernel()
  const bridge = new ChannelTicketBridge(workspaceRoot, store, error => { throw error }, events)
  const budget = await fixedBudget()
  const tickets = new TicketRouterService(workspaceRoot, () => config, budget, runtime, bridge, events, id => kernel.hasBot(id))
  const sessions = new TicketSessionService(workspaceRoot, tickets.engine.projects, runtime, () => config)

  const spawner = createFakeSpawner(options?.onSpawn)
  const pipelines = new PipelineService({
    workspaceRoot,
    stateDir: pipelineStateDir,
    currentEnvName: () => 'dev-mac',
    hostname: () => hostName,
    spawnFn: spawner.spawnFn,
    gitRunner: createFakeGitRunner(),
    eventBus: new WrenyardEventBus(),
    ...(options?.maxLogBytes !== undefined ? { maxLogBytes: options.maxLogBytes } : {}),
    onFailureEscalation: async (payload) => {
      await kernel.wakePipelineFailure(payload)
    },
  })

  registerTicketHandlers(rpc, tickets, runtime, () => config, (...args) => kernel.deliverMessage(...args), sessions)
  registerWorkspaceDocHandlers(rpc, workspaceDocs)
  registerProjectHandlers(rpc, { workspaceRoot })
  registerChannelHandlers(rpc, store, bridge, (...args) => kernel.channelActivity(...args))
  registerAgentHandlers(rpc, { kernel })
  registerPipelineHandlers(rpc, { pipelines })

  bridge.wakePipelineFixCompleted = (ch, payload) => kernel.wakePipelineFixCompleted(ch, payload)
  bridge.wakeStoryAcVerification = (ch, req) => kernel.wakeStoryAcVerification(ch, req)
  bridge.botRunnable = id => kernel.runnable(id)

  await store.reconcileProjectChannels(['suite', 'other'])
  await kernel.start()
  await kernel.reconcileProjectBots(new Set(['suite', 'other']), new Set())
  await pipelines.start()

  const suiteChannel = (await store.getChannelByRootProject('suite'))!

  const idle = async () => {
    while (kernel.busy || kernel.list().some(bot => bot.queued)) {
      await setImmediate()
    }
    expect(kernel.list().map(bot => bot.error).filter(Boolean)).toEqual([])
  }

  cleanupCallbacks.push(async () => {
    await pipelines.stop()
    await tickets.stop()
    budget.close()
    await kernel.stop()
  })

  return {
    root,
    workspaceRoot,
    botStateDir,
    pipelineStateDir,
    rpc,
    store,
    bridge,
    tickets,
    pipelines,
    spawner,
    suiteChannel,
    turns,
    getKernel: () => kernel,
    setRespond: (fn: (spec: AgentRunSpec) => string | Promise<string>) => { respond = fn },
    restartKernel: async () => {
      await kernel.stop()
      kernel = makeKernel()
      await kernel.start()
      await kernel.reconcileProjectBots(new Set(['suite', 'other']), new Set())
      return kernel
    },
    idle,
  }
}

describe('Bot pipeline tool exposure, scoping, and redaction', () => {
  it('exposes pipeline_list/logs/run only to Project Owner Bots and keeps non-project Bots unaffected', () => {
    const ownerTools = agentToolSpecs(['message'], { allProjects: false }).map(t => t.name)
    expect(ownerTools).toEqual(expect.arrayContaining(['pipeline_list', 'pipeline_logs', 'pipeline_run']))

    const nonProjectTools = agentToolSpecs(['message', 'agent']).map(t => t.name)
    expect(nonProjectTools).not.toContain('pipeline_list')
    expect(nonProjectTools).not.toContain('pipeline_logs')
    expect(nonProjectTools).not.toContain('pipeline_run')
  })

  it('enforces strict root+subproject scope and log redaction across pipeline_list, pipeline_logs, pipeline_run, and ticket_create', async () => {
    const syntheticPortalSecret = ['sk', 'live', 'portalsecret99887766'].join('-')
    const syntheticOtherSecret = ['sk', 'live', 'otherprojectsecret5544'].join('-')

    const harness = await createMaintenanceHarness({
      onSpawn: (record) => {
        const cmd = record.args.join(' ')
        queueMicrotask(() => {
          if (cmd.includes('test:portal')) {
            record.child.stderr.write(`Portal failure token=Bearer ${syntheticPortalSecret}\n`)
            record.child.emitExit(0)
          } else if (cmd.includes('test:other')) {
            record.child.stderr.write(`Other secret output ${syntheticOtherSecret}\n`)
            record.child.emitExit(0)
          } else {
            record.child.stdout.write('root ok\n')
            record.child.emitExit(0)
          }
        })
      },
    })

    const { run: portalRun } = await harness.pipelines.trigger({ project: 'suite/portal', pipelineId: 'portal-ci' })
    const { run: otherRun } = await harness.pipelines.trigger({ project: 'other', pipelineId: 'other-ci' })
    await harness.pipelines.waitForActiveRuns()
    const spawnsBeforeTurn = harness.spawner.records.length

    harness.setRespond(async (spec) => {
      // Load the pipeline tool group explicitly in a normal user conversation turn.
      const loaded = await callTool<{ tools: string[] }>(spec, 'load_tools', { groups: ['pipeline', 'ticket_write'] })
      expect(loaded.tools).toEqual(expect.arrayContaining(['pipeline_list', 'pipeline_logs', 'pipeline_run']))

      // 1. pipeline_list without filter returns ONLY suite & suite/portal, never other,
      // and omits raw shell config.command from Bot-facing summaries.
      const listedAll = await callTool<{ pipelines: Array<{ project: string; config: Record<string, unknown> }> }>(spec, 'pipeline_list', {})
      expect(listedAll.pipelines.map(p => `${p.project}:${String(p.config.id)}`)).toEqual([
        'suite:root-ci',
        'suite/portal:portal-ci',
      ])
      for (const summary of listedAll.pipelines) {
        expect('command' in summary.config).toBe(false)
      }
      expect(JSON.stringify(listedAll)).not.toContain('pnpm check:root')
      expect(JSON.stringify(listedAll)).not.toContain('pnpm test:portal')

      // 2. pipeline_list for authorized subproject succeeds; cross-project or traversal is rejected.
      const listedSub = await callTool<{ pipelines: Array<{ project: string }> }>(spec, 'pipeline_list', { project: 'suite/portal' })
      expect(listedSub.pipelines).toHaveLength(1)
      expect(listedSub.pipelines[0]!.project).toBe('suite/portal')

      const refusedOtherList = await rawToolCall(spec, 'pipeline_list', { project: 'other' })
      expect(refusedOtherList.status).toBe(400)
      expect(refusedOtherList.text).toContain('authorized project scope')

      const refusedTraversalList = await rawToolCall(spec, 'pipeline_list', { project: 'suite/../other' })
      expect(refusedTraversalList.status).toBe(400)

      // 3. pipeline_logs on authorized subproject returns redacted logs (with or without explicit project).
      const portalLogs = await callTool<{ runId: string; content: string }>(spec, 'pipeline_logs', {
        runId: portalRun.runId,
        project: 'suite/portal',
        pipelineId: 'portal-ci',
      })
      expect(portalLogs.runId).toBe(portalRun.runId)
      expect(portalLogs.content).toContain('[REDACTED]')
      expect(portalLogs.content).not.toContain(syntheticPortalSecret)

      const portalLogsImplicit = await callTool<{ runId: string; content: string }>(spec, 'pipeline_logs', {
        runId: portalRun.runId,
      })
      expect(portalLogsImplicit.content).toContain('[REDACTED]')
      expect(portalLogsImplicit.content).not.toContain(syntheticPortalSecret)

      // 4. pipeline_logs on unauthorized project (explicit, omitted project, or spoofed project) is rejected.
      const refusedOtherLogsExplicit = await rawToolCall(spec, 'pipeline_logs', {
        runId: otherRun.runId,
        project: 'other',
        pipelineId: 'other-ci',
      })
      expect(refusedOtherLogsExplicit.status).toBe(400)
      expect(refusedOtherLogsExplicit.text).not.toContain(syntheticOtherSecret)

      const refusedOtherLogsImplicit = await rawToolCall(spec, 'pipeline_logs', {
        runId: otherRun.runId,
      })
      expect(refusedOtherLogsImplicit.status).toBe(400)
      expect(refusedOtherLogsImplicit.text).not.toContain(syntheticOtherSecret)

      const refusedOtherLogsSpoofed = await rawToolCall(spec, 'pipeline_logs', {
        runId: otherRun.runId,
        project: 'suite/portal',
      })
      expect(refusedOtherLogsSpoofed.status).toBe(400)
      expect(refusedOtherLogsSpoofed.text).not.toContain(syntheticOtherSecret)

      // 5. pipeline_run on authorized subproject triggers cleanly; cross-project is rejected without spawning.
      const triggered = await callTool<{ run: { project: string; pipelineId: string; triggerReason: string } }>(spec, 'pipeline_run', {
        project: 'suite/portal',
        pipelineId: 'portal-ci',
        reason: 'Rerun verification after fix',
      })
      expect(triggered.run).toMatchObject({
        project: 'suite/portal',
        pipelineId: 'portal-ci',
        triggerReason: 'Rerun verification after fix',
      })

      const refusedOtherRun = await rawToolCall(spec, 'pipeline_run', {
        project: 'other',
        pipelineId: 'other-ci',
        reason: 'Should be rejected',
      })
      expect(refusedOtherRun.status).toBe(400)
      expect(refusedOtherRun.text).toContain('authorized project scope')

      // 6. ticket_create with cross-project pipeline_failure link is rejected for scoped Bot.
      const refusedCrossLink = await rawToolCall(spec, 'ticket_create', {
        type: 'bug',
        project: 'suite/portal',
        title: 'Invalid cross-project pipeline link',
        pipeline_failure: { pipelineKey: 'other:other-ci', runId: otherRun.runId },
      })
      expect(refusedCrossLink.status).toBe(400)
      expect(refusedCrossLink.text).toContain('authorized project scope')

      // 7. Revoking grants immediately blocks pipeline_list / pipeline_run.
      await writeFile(join(harness.root, 'device', 'suite-bot', 'bot.json'), JSON.stringify({ projects: [] }))
      const emptyAfterRevoke = await callTool<{ pipelines: unknown[] }>(spec, 'pipeline_list', {})
      expect(emptyAfterRevoke.pipelines).toEqual([])
      const refusedAfterRevoke = await rawToolCall(spec, 'pipeline_run', {
        project: 'suite/portal',
        pipelineId: 'portal-ci',
      })
      expect(refusedAfterRevoke.status).toBe(400)

      return 'checked'
    })

    await harness.store.postMessage({
      channelId: harness.suiteChannel.id,
      authorKind: 'user',
      authorId: 'user',
      text: 'Check pipeline tools',
    })
    await harness.idle()
    await harness.pipelines.waitForActiveRuns()

    // Exactly one new pipeline run was spawned (for suite/portal:portal-ci); other:other-ci was never spawned again.
    expect(harness.spawner.records.length).toBe(spawnsBeforeTurn + 1)
    expect(harness.spawner.records.at(-1)!.args.join(' ')).toContain('test:portal')
  })

  it('omits config.command from Bot pipeline_list while preserving summary metadata and redacting lastRun error and review', async () => {
    const inlineCmdToken = ['cmd', 'inline', 'secret', '99887766'].join('_')
    const errorSecret = ['run', 'error', 'secret', '55443322'].join('_')
    const reviewSecret = ['review', 'summary', 'secret', '11223344'].join('_')
    const findingSecret = ['review', 'finding', 'secret', '66778899'].join('_')

    const runner = createAgentToolRunner({
      rpc: {
        invoke: vi.fn(async (method: string) => {
          if (method === 'pipeline.list') {
            return {
              pipelines: [
                {
                  project: 'suite/portal',
                  config: {
                    id: 'deploy-prod',
                    name: 'Portal Deploy',
                    env: 'dev-mac',
                    enabled: true,
                    trigger: { kind: 'schedule', cron: '0 3 * * *' },
                    review: ['security'],
                    command: `API_KEY="${inlineCmdToken}" curl -H "Authorization: Bearer ${inlineCmdToken}" https://deploy.example.invalid`,
                    detached: false,
                    notify: 'failure',
                    escalate_on_failure: true,
                  },
                  local: true,
                  enabled: true,
                  pendingCoalesce: false,
                  nextRunAt: '2026-12-30T03:00:00.000Z',
                  lastRun: {
                    runId: 'pl-deploy-1',
                    project: 'suite/portal',
                    pipelineId: 'deploy-prod',
                    pipelineName: 'Portal Deploy',
                    env: 'dev-mac',
                    status: 'failed',
                    triggerType: 'schedule',
                    triggerSource: 'schedule',
                    triggerReason: 'scheduled',
                    detached: false,
                    createdAt: '2026-12-29T03:00:00.000Z',
                    finishedAt: '2026-12-29T03:01:00.000Z',
                    error: `deploy failed password="abc\\"${errorSecret}"`,
                    review: {
                      status: 'blocked',
                      checks: ['security'],
                      summary: `blocked with token=${reviewSecret}`,
                      findings: [
                        {
                          kind: 'security',
                          severity: 'high',
                          summary: `found Authorization: Bearer ${findingSecret}`,
                        },
                      ],
                      reviewedAt: '2026-12-29T03:00:30.000Z',
                    },
                  },
                },
              ],
            }
          }
          throw new Error(`unexpected rpc method: ${method}`)
        }),
      },
    })

    const outcome = await runner(
      { id: 'call-1', name: 'pipeline_list', arguments: '{}' },
      {
        botId: 'suite-bot',
        directory: '/tmp/bot',
        routinesDir: '/tmp/bot/routines',
        workspaceRoot: '/tmp/workspace',
        currentPermissions: async () => [],
        currentProjectScope: async () => new Set(['suite']),
        refreshIdentity: () => {},
        startTask: async () => ({ taskId: 't1', nodeId: 'n1' }),
        listTasks: () => [],
        cancelTask: async () => ({ cancelled: false }),
        messageScope: () => ({ sender: { kind: 'bot', id: 'suite-bot' }, from: '@suite-bot', allowed: [] }),
        message: () => {},
      },
    )

    expect('status' in outcome && outcome.status).toBe('done')
    const rawResult = 'result' in outcome && typeof outcome.result === 'string' ? outcome.result : ''
    expect(rawResult).not.toContain(inlineCmdToken)
    expect(rawResult).not.toContain('curl -H')
    expect(rawResult).not.toContain(errorSecret)
    expect(rawResult).not.toContain(reviewSecret)
    expect(rawResult).not.toContain(findingSecret)

    const parsed = JSON.parse(rawResult) as {
      pipelines: Array<{
        project: string
        local: boolean
        enabled: boolean
        nextRunAt?: string
        config: Record<string, unknown>
        lastRun?: {
          runId: string
          status: string
          error?: string
          review?: { summary: string; findings: Array<{ summary: string }> }
        }
      }>
    }
    expect(parsed.pipelines).toHaveLength(1)
    const summary = parsed.pipelines[0]!
    expect(summary.project).toBe('suite/portal')
    expect(summary.local).toBe(true)
    expect(summary.enabled).toBe(true)
    expect(summary.nextRunAt).toBe('2026-12-30T03:00:00.000Z')
    expect('command' in summary.config).toBe(false)
    expect(summary.config).toEqual({
      id: 'deploy-prod',
      name: 'Portal Deploy',
      env: 'dev-mac',
      enabled: true,
      trigger: { kind: 'schedule', cron: '0 3 * * *' },
      review: ['security'],
      detached: false,
      notify: 'failure',
      escalate_on_failure: true,
    })
    expect(summary.lastRun?.runId).toBe('pl-deploy-1')
    expect(summary.lastRun?.status).toBe('failed')
    expect(summary.lastRun?.error).toBe('deploy failed password=[REDACTED]')
    expect(summary.lastRun?.review?.summary).toBe('blocked with token=[REDACTED]')
    expect(summary.lastRun?.review?.findings[0]?.summary).toBe('found Authorization: [REDACTED]')
  })

  it('redacts triggerReason and pipelineName and omits host logPath in Bot pipeline_list and pipeline_run summaries', async () => {
    const reasonApiKey = ['reason', 'apikey', 'secret', '112233'].join('_')
    const reasonToken = ['reason', 'token', 'secret', '445566'].join('-')
    const nameSecret = ['pipeline', 'name', 'secret', '778899'].join('_')
    const errorSecret = ['run', 'err', 'secret', '990011'].join('_')
    const reviewSecret = ['run', 'rev', 'secret', '223344'].join('_')
    const hostLogPath = join(tmpdir(), 'wrenyard-host-state', 'pipelines', 'ws-1', 'runs', 'pl-run-secret-1.log')

    const baseRun = {
      runId: 'pl-run-secret-1',
      project: 'suite/portal',
      pipelineId: 'deploy-prod',
      pipelineName: `Deploy token=${nameSecret}`,
      env: 'dev-mac',
      status: 'failed' as const,
      triggerType: 'manual' as const,
      triggerSource: 'manual' as const,
      triggerReason: `Manual rerun api_key=${reasonApiKey} Authorization: Token ${reasonToken}`,
      detached: false,
      createdAt: '2026-12-29T04:00:00.000Z',
      finishedAt: '2026-12-29T04:01:00.000Z',
      error: `deploy failed token=${errorSecret}`,
      review: {
        status: 'blocked' as const,
        checks: ['security'] as const,
        summary: `blocked Proxy-Authorization: ApiKey ${reviewSecret}`,
        findings: [],
        reviewedAt: '2026-12-29T04:00:30.000Z',
      },
      logPath: hostLogPath,
    }

    const runner = createAgentToolRunner({
      rpc: {
        invoke: vi.fn(async (method: string) => {
          if (method === 'pipeline.list') {
            return {
              pipelines: [
                {
                  project: 'suite/portal',
                  config: {
                    id: 'deploy-prod',
                    name: `Deploy token=${nameSecret}`,
                    env: 'dev-mac',
                    enabled: true,
                    trigger: { kind: 'manual' },
                    review: ['security'],
                    command: 'pnpm deploy',
                    detached: false,
                    notify: 'failure',
                  },
                  local: true,
                  enabled: true,
                  pendingCoalesce: false,
                  lastRun: baseRun,
                },
              ],
            }
          }
          if (method === 'pipeline.trigger') {
            return { run: baseRun }
          }
          throw new Error(`unexpected rpc method: ${method}`)
        }),
      },
    })

    const toolCtx = {
      botId: 'suite-bot',
      directory: '/tmp/bot',
      routinesDir: '/tmp/bot/routines',
      workspaceRoot: '/tmp/workspace',
      currentPermissions: async () => [],
      currentProjectScope: async () => new Set(['suite']),
      refreshIdentity: () => {},
      startTask: async () => ({ taskId: 't1', nodeId: 'n1' }),
      listTasks: () => [],
      cancelTask: async () => ({ cancelled: false }),
      messageScope: () => ({ sender: { kind: 'bot' as const, id: 'suite-bot' }, from: '@suite-bot', allowed: [] }),
      message: () => {},
    }

    const listOutcome = await runner(
      { id: 'call-list', name: 'pipeline_list', arguments: '{}' },
      toolCtx,
    )
    expect('status' in listOutcome && listOutcome.status).toBe('done')
    const listRaw = 'result' in listOutcome && typeof listOutcome.result === 'string' ? listOutcome.result : ''
    for (const leaked of [reasonApiKey, reasonToken, nameSecret, errorSecret, reviewSecret, hostLogPath]) {
      expect(listRaw).not.toContain(leaked)
    }
    const listParsed = JSON.parse(listRaw) as {
      pipelines: Array<{
        config: { name: string }
        lastRun?: Record<string, unknown>
      }>
    }
    expect(listParsed.pipelines[0]!.config.name).toBe('Deploy token=[REDACTED]')
    const listedRun = listParsed.pipelines[0]!.lastRun!
    expect('logPath' in listedRun).toBe(false)
    expect(listedRun.pipelineName).toBe('Deploy token=[REDACTED]')
    expect(listedRun.triggerReason).toBe('Manual rerun api_key=[REDACTED] Authorization: [REDACTED]')
    expect(listedRun.error).toBe('deploy failed token=[REDACTED]')
    expect((listedRun.review as { summary: string }).summary).toBe('blocked Proxy-Authorization: [REDACTED]')

    const runOutcome = await runner(
      {
        id: 'call-run',
        name: 'pipeline_run',
        arguments: JSON.stringify({
          project: 'suite/portal',
          pipelineId: 'deploy-prod',
          reason: `Manual rerun api_key=${reasonApiKey} Authorization: Token ${reasonToken}`,
        }),
      },
      toolCtx,
    )
    expect('status' in runOutcome && runOutcome.status).toBe('done')
    const runRaw = 'result' in runOutcome && typeof runOutcome.result === 'string' ? runOutcome.result : ''
    for (const leaked of [reasonApiKey, reasonToken, nameSecret, errorSecret, reviewSecret, hostLogPath]) {
      expect(runRaw).not.toContain(leaked)
    }
    const runParsed = JSON.parse(runRaw) as { run: Record<string, unknown> }
    expect('logPath' in runParsed.run).toBe(false)
    expect(runParsed.run.pipelineName).toBe('Deploy token=[REDACTED]')
    expect(runParsed.run.triggerReason).toBe('Manual rerun api_key=[REDACTED] Authorization: [REDACTED]')
    expect(runParsed.run.error).toBe('deploy failed token=[REDACTED]')
    expect((runParsed.run.review as { summary: string }).summary).toBe('blocked Proxy-Authorization: [REDACTED]')
  })

  it('prevents Bot pipeline_logs from bypassing credential redaction via prefix-skipping offset, limit, or tailLines', async () => {
    const bearerBody = ['BotBearerSecret', '9988776655443322'].join('_')
    const ghpBody = ['BotGhpSecret', '1122334455667788'].join('')
    const authBody = ['BotAuthSecret', '4455667788990011'].join('_')
    const ghpToken = ['ghp', ghpBody].join('_')

    const rawLog = [
      `line1 Bearer ${bearerBody}`,
      `line2 ${ghpToken}`,
      `line3 Authorization: Bearer ${authBody}`,
    ].join('\n') + '\n'

    const harness = await createMaintenanceHarness({
      onSpawn: (record) => {
        queueMicrotask(() => {
          record.child.stderr.write(rawLog)
          record.child.emitExit(0)
        })
      },
    })

    const { run } = await harness.pipelines.trigger({ project: 'suite/portal', pipelineId: 'portal-ci' })
    await harness.pipelines.waitForActiveRuns()

    const sensitiveFragments = [
      bearerBody,
      bearerBody.slice(0, 10),
      bearerBody.slice(-10),
      ghpBody,
      ghpBody.slice(0, 10),
      ghpBody.slice(-10),
      authBody,
      authBody.slice(0, 10),
      authBody.slice(-10),
    ]

    const rawBuf = Buffer.from(rawLog, 'utf8')
    const prefixSkipOffsets = [
      rawBuf.indexOf('Bearer ') + 'Bearer '.length,
      rawBuf.indexOf('ghp_') + 'ghp_'.length,
      rawBuf.indexOf('Authorization: ') + 'Authorization: '.length,
      rawBuf.indexOf('Authorization: Bearer ') + 'Authorization: Bearer '.length,
    ]

    let verified = false
    harness.setRespond(async (spec) => {
      await callTool<{ tools: string[] }>(spec, 'load_tools', { groups: ['pipeline'] })

      // Crafted offsets skipping Bearer / ghp_ / Authorization prefixes and small limits must never leak secrets.
      for (const offset of prefixSkipOffsets) {
        for (const limit of [10, 18, 36]) {
          const page = await callTool<{
            runId: string
            content: string
            offset: number
            nextOffset: number
            truncated: boolean
            eof: boolean
          }>(spec, 'pipeline_logs', {
            runId: run.runId,
            project: 'suite/portal',
            pipelineId: 'portal-ci',
            offset,
            limit,
          })
          expect(page.runId).toBe(run.runId)
          for (const fragment of sensitiveFragments) {
            expect(page.content).not.toContain(fragment)
          }
        }
      }

      // Crafted tailLines + small limit cutting into the Authorization line must also never leak secrets.
      const tailPage = await callTool<{
        content: string
        offset: number
        nextOffset: number
        truncated: boolean
        eof: boolean
      }>(spec, 'pipeline_logs', {
        runId: run.runId,
        project: 'suite/portal',
        pipelineId: 'portal-ci',
        tailLines: 1,
        limit: 16,
      })
      expect(Buffer.byteLength(tailPage.content, 'utf8')).toBeLessThanOrEqual(16)
      expect(tailPage.eof).toBe(true)
      for (const fragment of sensitiveFragments) {
        expect(tailPage.content).not.toContain(fragment)
      }

      // Sequential pagination reconstructs the exact redacted log with consistent offsets.
      let offset = 0
      let reconstructed = ''
      let pages = 0
      while (true) {
        const page = await callTool<{
          content: string
          offset: number
          nextOffset: number
          truncated: boolean
          eof: boolean
        }>(spec, 'pipeline_logs', {
          runId: run.runId,
          project: 'suite/portal',
          pipelineId: 'portal-ci',
          offset,
          limit: 20,
        })
        expect(page.offset).toBe(offset)
        expect(page.truncated).toBe(false)
        reconstructed += page.content
        offset = page.nextOffset
        pages++
        if (page.eof) break
        if (pages > 20) throw new Error('bot pipeline_logs pagination did not terminate')
      }
      expect(pages).toBeGreaterThan(2)
      expect(reconstructed).toBe(
        'line1 Bearer [REDACTED]\nline2 [REDACTED]\nline3 Authorization: [REDACTED]\n',
      )

      verified = true
      return 'redaction pagination verified'
    })

    await harness.store.postMessage({
      channelId: harness.suiteChannel.id,
      authorKind: 'user',
      authorId: 'user',
      text: 'Verify redacted pipeline_logs pagination',
    })
    await harness.idle()
    expect(verified).toBe(true)
  })

  it('withholds active unterminated credential lines and honors UTF-8 byte limits in Bot pipeline_logs', async () => {
    let activeChild: FakeChildRecord['child'] | undefined
    const harness = await createMaintenanceHarness({
      onSpawn: (record) => {
        activeChild = record.child
      },
    })

    const { run } = await harness.pipelines.trigger({ project: 'suite/portal', pipelineId: 'portal-ci' })
    await vi.waitFor(() => expect(activeChild).toBeDefined())

    const partialGhp1 = ['ghp', 'BotHalf12345'].join('_')
    const partialGhp2 = ['67890abcdefghijk'].join('')

    // Write one complete CJK line and pause mid-ghp_ credential without newline.
    activeChild!.stdout.write(`中\n${partialGhp1}`)
    await vi.waitFor(async () => {
      const probe = await harness.pipelines.logs({ runId: run.runId, offset: 0, limit: 64 })
      expect(probe.content).toBe('中\n')
    })

    let verified = false
    harness.setRespond(async (spec) => {
      await callTool<{ tools: string[] }>(spec, 'load_tools', { groups: ['pipeline'] })

      // limit=1 on 3-byte UTF-8 character advances cleanly without U+FFFD corruption.
      const limitOne = await callTool<{
        content: string
        offset: number
        nextOffset: number
        eof: boolean
      }>(spec, 'pipeline_logs', {
        runId: run.runId,
        project: 'suite/portal',
        pipelineId: 'portal-ci',
        offset: 0,
        limit: 1,
      })
      expect(limitOne.content).toBe('中')
      expect(limitOne.content).not.toContain('\uFFFD')
      expect(limitOne.offset).toBe(0)
      expect(limitOne.nextOffset).toBe(Buffer.byteLength('中', 'utf8'))
      expect(limitOne.eof).toBe(false)

      const limitOneNext = await callTool<{
        content: string
        offset: number
        nextOffset: number
        eof: boolean
      }>(spec, 'pipeline_logs', {
        runId: run.runId,
        project: 'suite/portal',
        pipelineId: 'portal-ci',
        offset: limitOne.nextOffset,
        limit: 1,
      })
      expect(limitOneNext.content).toBe('\n')
      expect(limitOneNext.offset).toBe(limitOne.nextOffset)
      expect(limitOneNext.nextOffset).toBe(Buffer.byteLength('中\n', 'utf8'))
      expect(limitOneNext.eof).toBe(false)

      // Active run must withhold the incomplete ghp_ trailing line.
      const activePage = await callTool<{
        content: string
        offset: number
        nextOffset: number
        eof: boolean
      }>(spec, 'pipeline_logs', {
        runId: run.runId,
        project: 'suite/portal',
        pipelineId: 'portal-ci',
        offset: 0,
        limit: 64,
      })
      expect(activePage.content).toBe('中\n')
      expect(activePage.nextOffset).toBe(Buffer.byteLength('中\n', 'utf8'))
      expect(activePage.eof).toBe(false)
      expect(activePage.content).not.toContain('ghp')
      expect(activePage.content).not.toContain('BotHalf')

      // Finish the credential line and exit the run, then resume from previous nextOffset.
      activeChild!.stdout.write(`${partialGhp2}\n`)
      activeChild!.emitExit(0)
      await harness.pipelines.waitForActiveRuns()

      const resumed = await callTool<{
        content: string
        offset: number
        nextOffset: number
        eof: boolean
      }>(spec, 'pipeline_logs', {
        runId: run.runId,
        project: 'suite/portal',
        pipelineId: 'portal-ci',
        offset: activePage.nextOffset,
        limit: 64,
      })
      expect(resumed.offset).toBe(activePage.nextOffset)
      expect(resumed.content).toBe('[REDACTED]\n')
      expect(resumed.nextOffset).toBeGreaterThanOrEqual(activePage.nextOffset)
      expect(resumed.eof).toBe(true)

      // Sequential limit=1 pagination over the terminal log advances through multi-byte UTF-8 and reconstructs exact redacted text.
      let seqOffset = 0
      let seqReconstructed = ''
      let seqPages = 0
      while (true) {
        const seqPage = await callTool<{
          content: string
          offset: number
          nextOffset: number
          eof: boolean
        }>(spec, 'pipeline_logs', {
          runId: run.runId,
          project: 'suite/portal',
          pipelineId: 'portal-ci',
          offset: seqOffset,
          limit: 1,
        })
        const pageBytes = Buffer.byteLength(seqPage.content, 'utf8')
        expect(seqPage.content).not.toContain('\uFFFD')
        expect(seqPage.offset).toBe(seqOffset)
        expect(seqPage.nextOffset - seqPage.offset).toBe(pageBytes)
        expect(seqPage.nextOffset).toBeGreaterThan(seqOffset)
        seqReconstructed += seqPage.content
        seqOffset = seqPage.nextOffset
        seqPages++
        if (seqPage.eof) break
        if (seqPages > 30) throw new Error('bot limit=1 pagination did not terminate')
      }
      expect(seqReconstructed).toBe('中\n[REDACTED]\n')

      verified = true
      return 'active partial line and UTF-8 bounds verified'
    })

    await harness.store.postMessage({
      channelId: harness.suiteChannel.id,
      authorKind: 'user',
      authorId: 'user',
      text: 'Verify active partial line and UTF-8 pagination',
    })
    await harness.idle()
    expect(verified).toBe(true)
  })

  it('does not re-redact paginated Bot pipeline_logs slices or corrupt limit and nextOffset on token=[ boundaries', async () => {
    const rawSecret = ['BotKvSecret', '1234567890abcdef'].join('_')
    const harness = await createMaintenanceHarness({
      onSpawn: (record) => {
        queueMicrotask(() => {
          record.child.stdout.write(`token=${rawSecret}\n`)
          record.child.emitExit(0)
        })
      },
    })

    const { run } = await harness.pipelines.trigger({ project: 'suite/portal', pipelineId: 'portal-ci' })
    await harness.pipelines.waitForActiveRuns()

    let verified = false
    harness.setRespond(async (spec) => {
      await callTool<{ tools: string[] }>(spec, 'load_tools', { groups: ['pipeline'] })

      // Slicing at limit=7 yields `token=[` which must NOT be expanded to `token=[REDACTED]`
      // by a secondary post-pagination redaction pass.
      const firstPage = await callTool<{
        content: string
        offset: number
        nextOffset: number
        truncated: boolean
        eof: boolean
      }>(spec, 'pipeline_logs', {
        runId: run.runId,
        project: 'suite/portal',
        pipelineId: 'portal-ci',
        offset: 0,
        limit: 7,
      })
      expect(firstPage.content).toBe('token=[')
      expect(Buffer.byteLength(firstPage.content, 'utf8')).toBe(7)
      expect(firstPage.offset).toBe(0)
      expect(firstPage.nextOffset).toBe(7)
      expect(firstPage.eof).toBe(false)

      // Sequential pagination with limit=7 reconstructs the exact redacted line without drift.
      let offset = 0
      let reconstructed = ''
      let pages = 0
      while (true) {
        const page = await callTool<{
          content: string
          offset: number
          nextOffset: number
          truncated: boolean
          eof: boolean
        }>(spec, 'pipeline_logs', {
          runId: run.runId,
          project: 'suite/portal',
          pipelineId: 'portal-ci',
          offset,
          limit: 7,
        })
        const pageBytes = Buffer.byteLength(page.content, 'utf8')
        expect(pageBytes).toBeLessThanOrEqual(7)
        expect(page.offset).toBe(offset)
        expect(page.nextOffset - page.offset).toBe(pageBytes)
        expect(page.content).not.toContain(rawSecret)
        reconstructed += page.content
        offset = page.nextOffset
        pages++
        if (page.eof) break
        if (pages > 10) throw new Error('bot token=[ pagination did not terminate')
      }
      expect(reconstructed).toBe('token=[REDACTED]\n')
      expect(offset).toBe(Buffer.byteLength('token=[REDACTED]\n', 'utf8'))

      verified = true
      return 'bot post-redaction pagination contract verified'
    })

    await harness.store.postMessage({
      channelId: harness.suiteChannel.id,
      authorKind: 'user',
      authorId: 'user',
      text: 'Verify Bot pipeline_logs does not re-redact paginated slices',
    })
    await harness.idle()
    expect(verified).toBe(true)
  })

  it('does not leak truncated partial credentials in Bot pipeline_logs when truncation hits between marker detection and streaming read', async () => {
    const markerLen = Buffer.byteLength(PIPELINE_LOG_TRUNCATION_MARKER, 'utf8')
    const prefixLine = 'bot-complete-line-before-cap-'.repeat(4) + '\n'
    const prefixBytes = Buffer.byteLength(prefixLine, 'utf8')
    expect(prefixBytes).toBeGreaterThan(markerLen)

    const partialBearerFragment = ['Bearer ', 'BotRace99'].join('')
    const fullBearerRest = '0123456789abcdef\n'
    const maxLogBytes = prefixBytes + Buffer.byteLength(partialBearerFragment, 'utf8')

    let activeChild: FakeChildRecord['child'] | undefined
    const harness = await createMaintenanceHarness({
      maxLogBytes,
      onSpawn: (record) => {
        activeChild = record.child
      },
    })

    const { run } = await harness.pipelines.trigger({ project: 'suite/portal', pipelineId: 'portal-ci' })
    await vi.waitFor(() => expect(activeChild).toBeDefined())
    const logPath = join(harness.pipelineStateDir, 'runs', `${run.runId}.log`)

    activeChild!.stdout.write(prefixLine)
    await vi.waitFor(async () => {
      const info = await stat(logPath).catch(() => undefined)
      expect(info?.size).toBe(prefixBytes)
    })

    let verified = false
    harness.setRespond(async (spec) => {
      await callTool<{ tools: string[] }>(spec, 'load_tools', { groups: ['pipeline'] })

      const probeHandle = await open(logPath, 'r')
      const fileHandleProto = Object.getPrototypeOf(probeHandle) as {
        read: (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number | null,
        ) => Promise<{ bytesRead: number; buffer: Buffer }>
      }
      await probeHandle.close()

      const originalRead = fileHandleProto.read
      let markerChecked = false
      let raceInjected = false
      const readSpy = vi.spyOn(fileHandleProto, 'read').mockImplementation(async function (
        this: unknown,
        buffer: Buffer,
        offset: number,
        length: number,
        position: number | null,
      ) {
        if (!markerChecked && position === prefixBytes - markerLen && length === markerLen) {
          const res = await originalRead.call(this, buffer, offset, length, position)
          markerChecked = true
          return res
        }
        if (markerChecked && !raceInjected && position === 0) {
          raceInjected = true
          activeChild!.stdout.write(`${partialBearerFragment}${fullBearerRest}`)
          await vi.waitFor(async () => {
            const info = await stat(logPath)
            expect(info.size).toBe(maxLogBytes + markerLen)
          })
        }
        return originalRead.call(this, buffer, offset, length, position)
      })

      try {
        const racedBotPage = await callTool<{
          content: string
          offset: number
          nextOffset: number
          truncated: boolean
          eof: boolean
        }>(spec, 'pipeline_logs', {
          runId: run.runId,
          project: 'suite/portal',
          pipelineId: 'portal-ci',
          offset: 0,
          limit: 512,
        })
        expect(markerChecked).toBe(true)
        expect(raceInjected).toBe(true)
        expect(racedBotPage.content).toBe(prefixLine)
        expect(racedBotPage.nextOffset).toBe(prefixBytes)
        expect(racedBotPage.content).not.toContain('Bearer')
        expect(racedBotPage.content).not.toContain('BotRace')
      } finally {
        readSpy.mockRestore()
      }

      const rawDisk = await readFile(logPath, 'utf8')
      expect(rawDisk).toContain(partialBearerFragment)
      expect(rawDisk).toContain(PIPELINE_LOG_TRUNCATION_MARKER)

      activeChild!.emitExit(0)
      await harness.pipelines.waitForActiveRuns()

      const afterBotPage = await callTool<{
        content: string
        offset: number
        nextOffset: number
        truncated: boolean
        eof: boolean
      }>(spec, 'pipeline_logs', {
        runId: run.runId,
        project: 'suite/portal',
        pipelineId: 'portal-ci',
        offset: 0,
        limit: 512,
      })
      expect(afterBotPage.truncated).toBe(true)
      expect(afterBotPage.content).toBe(`${prefixLine}${PIPELINE_LOG_TRUNCATION_MARKER}`)
      expect(afterBotPage.content).not.toContain('Bearer')
      expect(afterBotPage.content).not.toContain('BotRace')

      verified = true
      return 'bot cap truncation race verified'
    })

    await harness.store.postMessage({
      channelId: harness.suiteChannel.id,
      authorKind: 'user',
      authorId: 'user',
      text: 'Verify Bot pipeline_logs stays safe during cap truncation race',
    })
    await harness.idle()
    expect(verified).toBe(true)
  })
})

describe('Ticket pipeline_failure storage, claim preservation, and 3-way merge safety', () => {
  it('persists pipeline_failure through create, claim, delivery, and merges cleanly across devices', async () => {
    const harness = await createMaintenanceHarness()

    // Invalid pipeline_failure.pipelineKey is rejected.
    await expect(harness.rpc.invoke('ticket.create', {
      type: 'bug',
      project: 'suite/portal',
      title: 'Malformed pipeline link',
      pipeline_failure: { pipelineKey: 'invalid-no-colon', runId: 'pl-1' },
    })).rejects.toThrow(/pipelineKey/)

    const created = await harness.rpc.invoke('ticket.create', {
      type: 'bug',
      project: 'suite/portal',
      title: 'Fix portal pipeline regression',
      pipeline_failure: { pipelineKey: 'suite/portal:portal-ci', runId: 'pl-fail-10' },
    }) as { key: string; meta: { pipeline_failure?: { pipelineKey: string; runId: string } } | null }
    expect(created.meta?.pipeline_failure).toEqual({
      pipelineKey: 'suite/portal:portal-ci',
      runId: 'pl-fail-10',
    })

    // Claiming the ticket for Router dispatch must preserve meta.pipeline_failure.
    const claimed = TicketBoard.run(harness.workspaceRoot, false, b =>
      b.claim(created.key, { todo_id: 'abcd1234', worktree_id: 'wt-1', branch: 'wrenyard/wt-1' }))
    expect(claimed.meta?.pipeline_failure).toEqual({
      pipelineKey: 'suite/portal:portal-ci',
      runId: 'pl-fail-10',
    })

    // Delivery merge preserves meta.pipeline_failure.
    const merged = TicketBoard.run(harness.workspaceRoot, false, b => recordMerge(b, created.key))
    expect(merged.meta?.pipeline_failure).toEqual({
      pipelineKey: 'suite/portal:portal-ci',
      runId: 'pl-fail-10',
    })

    // 3-way JSON merge preserves meta.pipeline_failure without conflict.
    const baseDoc = {
      key: 'SUITE-1',
      status: 'todo',
      updated_at: '2026-12-29T01:00:00.000Z',
      created_at: '2026-12-29T01:00:00.000Z',
      comments: [],
      history: [],
      blocks: [],
      blocked_by: [],
      labels: [],
      spec_paths: [],
      spec_tests: [],
      meta: { pipeline_failure: { pipelineKey: 'suite/portal:portal-ci', runId: 'pl-fail-10' }, attempts: 0 },
    }
    const oursDoc = {
      ...baseDoc,
      status: 'in_progress',
      updated_at: '2026-12-29T01:05:00.000Z',
      meta: { ...baseDoc.meta, attempts: 1 },
    }
    const theirsDoc = {
      ...baseDoc,
      labels: ['ci'],
      updated_at: '2026-12-29T01:06:00.000Z',
    }
    const mergeResult = mergeTicketJsonFile('tickets/SUITE-1.json', {
      base: JSON.stringify(baseDoc),
      ours: JSON.stringify(oursDoc),
      theirs: JSON.stringify(theirsDoc),
    })
    expect(mergeResult.ok).toBe(true)
    if (mergeResult.ok) {
      const mergedDoc = JSON.parse(mergeResult.content) as { meta?: { pipeline_failure?: unknown } }
      expect(mergedDoc.meta?.pipeline_failure).toEqual({
        pipelineKey: 'suite/portal:portal-ci',
        runId: 'pl-fail-10',
      })
    }
  })
})

describe('Fix-completed [pipeline.fix_completed] wake idempotency and end-to-end rerun loop', () => {
  it('ignores non-done or unlinked tickets, deduplicates wakes across restarts, and wakes on distinct fix tickets', async () => {
    const harness = await createMaintenanceHarness()

    // 1. Unlinked bug completed to done -> no wake.
    const unlinked = await harness.rpc.invoke('ticket.create', {
      type: 'bug',
      project: 'suite/portal',
      title: 'Regular bug without pipeline link',
    }) as { key: string }
    const unlinkedDone = TicketBoard.run(harness.workspaceRoot, false, b => {
      b.move(unlinked.key, 'in_progress', 'local')
      return recordMerge(b, unlinked.key)
    })
    expect(await harness.bridge.notifyPipelineFixCompleted(unlinkedDone)).toBe(false)
    expect(harness.turns).toHaveLength(0)

    // 2. Linked bug cancelled (wontfix) -> no wake.
    const cancelled = await harness.rpc.invoke('ticket.create', {
      type: 'bug',
      project: 'suite/portal',
      title: 'Cancelled pipeline bug',
      pipeline_failure: { pipelineKey: 'suite/portal:portal-ci', runId: 'pl-cancel-1' },
    }) as { key: string }
    const closedCancelled = await harness.rpc.invoke('ticket.close', {
      key: cancelled.key,
      reason: 'Superseded',
      resolution: 'wontfix',
    }) as Parameters<ChannelTicketBridge['notifyPipelineFixCompleted']>[0]
    expect(await harness.bridge.notifyPipelineFixCompleted(closedCancelled)).toBe(false)
    expect(harness.turns).toHaveLength(0)

    // 3. Linked bug completed to done (resolution === 'done') -> wakes once and persists wakeKey.
    const fixTicket = await harness.rpc.invoke('ticket.create', {
      type: 'bug',
      project: 'suite/portal',
      title: 'Fix portal CI build script',
      pipeline_failure: { pipelineKey: 'suite/portal:portal-ci', runId: 'pl-fail-99' },
    }) as { key: string }
    const fixDone = TicketBoard.run(harness.workspaceRoot, false, b => {
      b.claim(fixTicket.key, { todo_id: 'feed1234', worktree_id: 'wt-fix', branch: 'wrenyard/wt-fix' })
      return recordMerge(b, fixTicket.key)
    })

    await harness.tickets.engine.notifyPipelineFixCompleted!(fixDone)
    await harness.idle()
    expect(harness.turns).toHaveLength(1)
    expect(harness.turns[0]!.prompt).toContain('[pipeline.fix_completed]')
    expect(harness.turns[0]!.prompt).toContain(fixTicket.key)
    expect(harness.turns[0]!.prompt).toContain('suite/portal:portal-ci')
    expect(harness.turns[0]!.prompt).toContain('pl-fail-99')
    expect(harness.turns[0]!.prompt).toContain('pipeline_list')
    expect(harness.turns[0]!.prompt).toContain('pipeline_run')

    const expectedWakeKey = pipelineFixCompletedWakeKey({
      pipelineKey: 'suite/portal:portal-ci',
      ticketKey: fixTicket.key,
    })
    expect(expectedWakeKey).toBe(`pipeline.fix_completed:suite/portal:portal-ci:${fixTicket.key}`)
    const persisted = JSON.parse(await readFile(join(harness.botStateDir, 'kernel.json'), 'utf8')) as {
      bots: Record<string, { wakeKeys?: string[] }>
    }
    expect(persisted.bots['suite-bot']?.wakeKeys).toContain(expectedWakeKey)

    // Duplicate notifications in-memory AND after kernel restart are deduplicated.
    expect(await harness.bridge.notifyPipelineFixCompleted(fixDone)).toBe(true)
    await harness.idle()
    expect(harness.turns).toHaveLength(1)

    await harness.restartKernel()
    expect(await harness.bridge.notifyPipelineFixCompleted(fixDone)).toBe(true)
    await harness.idle()
    expect(harness.turns).toHaveLength(1)

    // A different fix ticket for the same pipeline DOES wake again.
    const secondFix = await harness.rpc.invoke('ticket.create', {
      type: 'bug',
      project: 'suite/portal',
      title: 'Second fix for portal CI',
      pipeline_failure: { pipelineKey: 'suite/portal:portal-ci', runId: 'pl-fail-100' },
    }) as { key: string }
    const secondDone = TicketBoard.run(harness.workspaceRoot, false, b => {
      b.claim(secondFix.key, { todo_id: 'feed5678', worktree_id: 'wt-fix-2', branch: 'wrenyard/wt-fix-2' })
      return recordMerge(b, secondFix.key)
    })
    expect(await harness.bridge.notifyPipelineFixCompleted(secondDone)).toBe(true)
    await harness.idle()
    expect(harness.turns).toHaveLength(2)
  })

  it('closes the full loop: pipeline fails -> Bot inspects & files linked bug -> fix merges -> [pipeline.fix_completed] wakes Bot -> Bot checks status & triggers pipeline_run to green', async () => {
    let portalAttempt = 0
    const harness = await createMaintenanceHarness({
      onSpawn: (record) => {
        if (!record.args.join(' ').includes('test:portal')) return
        portalAttempt += 1
        const attempt = portalAttempt
        queueMicrotask(() => {
          if (attempt === 1) {
            record.child.stderr.write('FAIL tests/portal.spec.ts: null session\n')
            record.child.emitExit(1)
          } else {
            record.child.stdout.write('PASS tests/portal.spec.ts: all green\n')
            record.child.emitExit(0)
          }
        })
      },
    })

    let filedBugKey: string | undefined
    let failedRunId: string | undefined
    let rerunRunId: string | undefined

    harness.setRespond(async (spec) => {
      if (spec.prompt.includes('[pipeline.fix_completed] 关联失败流水线')) {
        // Pipeline tools are preloaded automatically on [pipeline.fix_completed] without load_tools.
        const list = await callTool<{ pipelines: Array<{ config: { id: string }; lastRun?: { runId: string; status: string } }> }>(
          spec,
          'pipeline_list',
          { project: 'suite/portal' },
        )
        expect(list.pipelines[0]!.lastRun).toMatchObject({ runId: failedRunId, status: 'failed' })

        const rerun = await callTool<{ run: { runId: string; triggerReason: string } }>(
          spec,
          'pipeline_run',
          {
            project: 'suite/portal',
            pipelineId: 'portal-ci',
            reason: `Fix ticket ${filedBugKey} merged; rerunning portal CI`,
          },
        )
        rerunRunId = rerun.run.runId
        return 'triggered rerun'
      }

      if (spec.prompt.includes('[pipeline.failed] 自动化流水线')) {
        // Pipeline tools are preloaded automatically on [pipeline.failed] without load_tools.
        const list = await callTool<{ pipelines: Array<{ project: string; config: { id: string }; lastRun?: { runId: string; status: string } }> }>(
          spec,
          'pipeline_list',
          { project: 'suite/portal' },
        )
        const portal = list.pipelines.find(p => p.config.id === 'portal-ci')!
        expect(portal.lastRun?.status).toBe('failed')
        failedRunId = portal.lastRun!.runId

        const logs = await callTool<{ content: string }>(spec, 'pipeline_logs', {
          runId: failedRunId,
          project: 'suite/portal',
          pipelineId: 'portal-ci',
        })
        expect(logs.content).toContain('null session')

        // File linked bug ticket with pipeline_failure metadata.
        const created = await callTool<{ key: string; status: string; meta: { pipeline_failure?: { pipelineKey: string; runId: string } } }>(
          spec,
          'ticket_create',
          {
            type: 'bug',
            project: 'suite/portal',
            title: 'Fix portal null session failure',
            description: `Triggered by suite/portal:portal-ci (${failedRunId}).`,
            pipeline_failure: { pipelineKey: 'suite/portal:portal-ci', runId: failedRunId },
          },
        )
        expect(created.status).toBe('todo')
        expect(created.meta.pipeline_failure).toEqual({
          pipelineKey: 'suite/portal:portal-ci',
          runId: failedRunId,
        })
        filedBugKey = created.key
        return 'filed linked bug'
      }

      return 'unexpected'
    })

    // Step 1: Initial pipeline run fails -> wakes Owner Bot -> files linked bug.
    const { run: initialRun } = await harness.pipelines.trigger({ project: 'suite/portal', pipelineId: 'portal-ci' })
    await harness.pipelines.waitForActiveRuns()
    await harness.idle()

    expect(failedRunId).toBe(initialRun.runId)
    expect(filedBugKey).toBeDefined()
    expect(harness.turns).toHaveLength(1)

    // Step 2: Fix bug is claimed and merged to done -> triggers [pipeline.fix_completed] -> Bot reruns pipeline.
    const mergedTicket = TicketBoard.run(harness.workspaceRoot, false, b => {
      b.claim(filedBugKey!, { todo_id: '11223344', worktree_id: 'wt-loop', branch: 'wrenyard/wt-loop' })
      return recordMerge(b, filedBugKey!)
    })
    await harness.tickets.engine.notifyPipelineFixCompleted!(mergedTicket)
    await harness.idle()
    await harness.pipelines.waitForActiveRuns()

    expect(harness.turns).toHaveLength(2)
    expect(rerunRunId).toBeDefined()
    expect(rerunRunId).not.toBe(failedRunId)

    // Step 3: Verify latest run is now succeeded with the rerun reason.
    const finalSummary = harness.pipelines.list({ project: 'suite/portal' }).pipelines[0]!
    expect(finalSummary.lastRun).toMatchObject({
      runId: rerunRunId,
      status: 'succeeded',
      triggerReason: `Fix ticket ${filedBugKey} merged; rerunning portal CI`,
    })
  })
})

describe('Project Owner Bot pipeline maintenance policy and prompts', () => {
  it('injects PIPELINE_MAINTENANCE_POLICY only into Project Owner Bots', () => {
    const owner = defineBotAgent(makeBotEntry('suite-bot', ['message']), [], 'suite')
    expect(owner.system).toContain(PIPELINE_MAINTENANCE_POLICY)
    expect(owner.system).toContain('pipeline_list')
    expect(owner.system).toContain('pipeline_logs')
    expect(owner.system).toContain('pipeline_run')
    expect(owner.system).toContain('[pipeline.fix_completed]')
    expect(owner.system).toContain('decision card')

    const nonProject = defineBotAgent(makeBotEntry('helper', ['message']), [])
    expect(nonProject.system).not.toContain(PIPELINE_MAINTENANCE_POLICY)
  })

  it('includes linked ticket creation, fix-completed rerun loop, and single-rerun anti-loop guidance in pipeline prompts', () => {
    const escalation: PipelineFailureEscalation = {
      pipelineKey: 'suite/portal:portal-ci',
      project: 'suite/portal',
      pipelineId: 'portal-ci',
      pipelineName: 'Portal CI',
      runId: 'pl-run-1',
      env: 'dev-mac',
      triggerKind: 'schedule',
      triggerSource: 'schedule',
      triggerReason: 'Scheduled 03:00',
      exitCode: 1,
      signal: null,
      logTail: 'AssertionError: expected true to be false',
      logTruncated: false,
    }
    const failPrompt = pipelineFailurePrompt(escalation, 'suite')
    expect(failPrompt).toContain('status: failed')
    expect(failPrompt).toContain('"status": "failed"')
    expect(failPrompt).toContain('失败上下文：')
    expect(failPrompt).toContain('pipeline_failure: { pipelineKey: "suite/portal:portal-ci", runId: "pl-run-1" }')
    expect(failPrompt).toContain('[pipeline.fix_completed]')
    expect(failPrompt).toContain('pipeline_run')
    expect(failPrompt).toContain('单次防循环上限')
    expect(failPrompt).toContain('decision')

    const blockedEscalation: PipelineFailureEscalation = {
      pipelineKey: 'suite/portal:nightly-publish',
      project: 'suite/portal',
      pipelineId: 'nightly-publish',
      pipelineName: 'Nightly Publish',
      runId: 'pl-blocked-1',
      status: 'blocked',
      env: 'dev-mac',
      triggerKind: 'schedule',
      triggerSource: 'schedule',
      triggerReason: 'Scheduled 03:00',
      error: 'security review found leaked secret',
      reviewVerdict: {
        status: 'blocked',
        checks: ['security', 'privacy'],
        summary: 'security review found leaked secret',
        findings: [
          {
            kind: 'security',
            severity: 'high',
            file: 'src/config.ts',
            line: 14,
            rule: 'no-secret',
            summary: 'Found static credential in config module',
          },
        ],
        reviewedAt: '2026-12-30T03:00:05.000Z',
        fromSha: '1111111111111111111111111111111111111111',
        toSha: '2222222222222222222222222222222222222222',
      },
      logTail: '[pipeline] pre-execution review (security, privacy): blocked - security review found leaked secret',
      logTruncated: false,
    }
    const blockedPrompt = pipelineFailurePrompt(blockedEscalation, 'suite')
    expect(blockedPrompt).toContain('[pipeline.failed]')
    expect(blockedPrompt).toContain('前置审查阻断')
    expect(blockedPrompt).toContain('status: blocked')
    expect(blockedPrompt).toContain('"status": "blocked"')
    expect(blockedPrompt).toContain('审查阻断上下文：')
    expect(blockedPrompt).toContain('前置审查阻断摘要：')
    expect(blockedPrompt).toContain('[security/high] (src/config.ts:14) [rule: no-secret] Found static credential in config module')
    expect(blockedPrompt).toContain('pipeline_failure: { pipelineKey: "suite/portal:nightly-publish", runId: "pl-blocked-1" }')
    expect(blockedPrompt).toContain('[pipeline.fix_completed]')
    expect(blockedPrompt).toContain('pipeline_run')
    expect(blockedPrompt).toContain('decision')

    const fixCompleted: PipelineFixCompleted = {
      ticketKey: 'SUITE-1',
      ticketTitle: 'Fix portal CI regression',
      project: 'suite/portal',
      pipelineKey: 'suite/portal:portal-ci',
      pipelineProject: 'suite/portal',
      pipelineId: 'portal-ci',
      failedRunId: 'pl-run-1',
      commit: '1234567890abcdef1234567890abcdef12345678',
      mergedBranch: 'main',
    }
    const completedPrompt = pipelineFixCompletedPrompt(fixCompleted, 'suite')
    expect(completedPrompt).toContain('[pipeline.fix_completed]')
    expect(completedPrompt).toContain('SUITE-1')
    expect(completedPrompt).toContain('1234567890abcdef1234567890abcdef12345678')
    expect(completedPrompt).toContain('pipeline_list')
    expect(completedPrompt).toContain('pipeline_run')
    expect(completedPrompt).toContain('单次防循环上限')
    expect(completedPrompt).toContain('decision')
  })
})
