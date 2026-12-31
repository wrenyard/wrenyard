import { createHash, randomUUID } from 'node:crypto'
import { getWrenyardEventBus, publishWrenyardEvent } from '../events/event-bus.mts'
import { AdmissionAlerts } from '../core/resources/admission-controller.mts'
import { resolveEnvName } from '../config/env-name.mts'
import { findModelSlot } from '../config/endpoint.mts'
import { TicketRouterService } from './services/ticket-router-service.mts'
import { TicketSessionService } from './services/ticket-session-service.mts'
import { SelfUpdate } from './services/self-update.mts'
import { PREVIOUS_SUITE_VERSION_ENV, REJECTED_SUITE_VERSION_ENV, SELF_UPDATE_EXIT_CODE } from '../layout/managed-install.mts'
import { bundledSuiteRoot, bundledSuiteVersion, runningFromBundle } from '../layout/suite-root.mts'
import { ProjectManager } from '../core/project/manager.mts'
import { WorktreeLeaseCoordinator } from '../core/project/lease-coordinator.mts'
import { runRecoveryBarrier } from '../core/project/recovery-barrier.mts'
import { WorktreeDiskPreflight } from '../core/router/worktree-disk-preflight.mts'
import { ResourceBudgetManager } from '../core/resources/budget-manager.mts'
import { SystemResourceSampler, type MachineResources, type ResourceSampler } from '../core/resources/sampler.mts'
import { TicketBoard } from '../core/ticket/store.mts'
import { TicketEventBus } from '../core/ticket/event-bus.mts'
import { registerTicketHandlers } from '../server/handlers/ticket.mts'
import { AgentExecutor } from './execution/index.mts'
import { flushDaemonLog, writeDaemonLog } from './daemon-log.mts'
import { existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { closeDb, initDb, runIncrementalVacuum, setSlowQueryLogger } from '../db/connection.mts'
import { ensureIncrementalAutoVacuum } from '../db/auto-vacuum-convert.mts'
import type { WrenyardDatabase } from '../db/types.mts'
import type { WrenyardServiceConfig } from '../config/index.mts'
import { FileDurabilityError } from '../core/workspace/file-io.mts'
import { disabledWeb, startWebServer } from '../server/web-server.mts'
import { relayTunnelFor, type RelayTunnel } from '../server/relay-tunnel.mts'
import { loadOrCreateNodeId, meshFor, type MeshRuntime } from '../mesh/index.mts'
import { RpcRouter } from '../server/rpc-router.mts'
import { startEventLoopDelayMonitor } from '../server/event-loop-monitor.mts'
import { registerModelSettingsHandlers } from '../server/handlers/model-settings.mts'
import { registerCoreHandlers, readProcessIdentity, type CoreRpcHandlerOptions } from '../server/handlers/core.mts'
import { createIpcServer, type IpcServer } from '../control/ipc-server.mts'
import { registerSessionHandlers } from '../server/handlers/session.mts'
import { registerRoutineHandlers } from '../server/handlers/routine.mts'
import { registerPipelineHandlers } from '../server/handlers/pipeline.mts'
import { registerAgentHandlers } from '../server/handlers/agent.mts'
import { registerConnectorHandlers } from '../server/handlers/connector.mts'
import { registerChannelHandlers } from '../server/handlers/channel.mts'
import { INVALID_PARAMS, ProtocolError } from '@wrenyard/protocol/common'
import { drainManagedCleanup, isManagedCleanupRunning, resetManagedCleanupShutdown, scheduleManagedCleanup, stopManagedCleanup } from '../core/storage/cleanup.mts'
import { beginLegacyStateCleanup, isLegacyDatabaseConfined } from '../core/storage/legacy-state.mts'
import type { WorkspaceSwitchResult } from '../protocol/registry.mts'
import { createDocumentAuthority } from './services/document-authority.mts'
import { createWorkspaceMemory } from './services/workspace-memory.mts'
import { SessionService } from './services/session-service.mts'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { resolveWrenyardIpcPath } from '@wrenyard/control'
import {
  createPiModelDirectory,
  MODEL_CATALOG_CACHE_FILE,
  refreshModelDirectoryOnConfigChange,
  type PiModelDirectory,
} from './services/pi-model-directory.mts'
import { discoverCatalogAcp } from './services/acp-discovery.mts'
import { createScheduler, type Scheduler } from './services/scheduler.mts'
import { PipelineService } from './services/pipelines/service.mts'
import { registerPipelineMeshCalls } from './services/pipelines/mesh.mts'
import { migrateDeviceBots } from './services/bot-agents/device-migration.mts'
import { createBotAgentKernel, type BotAgentKernel } from './services/bot-agents/kernel.mts'
import { createConnectorManager, type ConnectorManager } from './services/bot-agents/connectors/manager.mts'
import { createTelegramConnectorFactory } from './services/bot-agents/connectors/telegram.mts'
import { createWeComConnectorFactory } from './services/bot-agents/connectors/wecom.mts'
import { registerRemoteAgentTaskCalls } from './services/bot-agents/remote-agent-tasks.mts'
import { registerRemoteReadonlyToolCalls } from './services/bot-agents/remote-readonly-tools.mts'
import { acquireInstanceLock, releaseInstanceLock } from './instance-lock.mts'
import { watchServiceConfig, WrenyardConfigManager } from '../config/manager.mts'
import { WorkspaceDocService } from './services/workspace-doc-service.mts'
import { workspaceSnapshot } from './services/workspace-snapshot.mts'
import { ChannelTicketBridge } from './services/channel-ticket-bridge.mts'
import { watchProjectDefinitions, reconcileProjectBindings } from './services/watch-project-definitions.mts'
import { MIN_ADMISSION_DISK_GB } from '@wrenyard/protocol/workspace'
import { ChannelStore } from './services/channel-store.mts'
import { isTransientWrenyardRuntime, resolveWrenyardPipelinesDir, resolveWrenyardStateRoot } from '@wrenyard/paths'
import { resolveWrenyardConfigRoot } from '@wrenyard/paths'
import { mkdir, statfs } from 'node:fs/promises'

export interface RunningWrenyardDaemon {
  db: WrenyardDatabase
  ipcPath: string
  ipcServer: IpcServer
  /** Unified domain-agnostic agent executor; close() stops all live process groups. */
  piRuntime: AgentExecutor
  /** Domain-agnostic alias for `piRuntime`. */
  executor: AgentExecutor
  /**
   * Idle-only workspace hot switch. Rebinds every workspace-scoped service to the
   * requested root and persists workspace.root while this process, its instance
   * lock, database, execution runtime and IPC endpoint stay alive. Never throws
   * for an expected refusal: the structured result carries the outcome and the
   * daemon's reason verbatim.
   */
  switchWorkspace(root: string): Promise<WorkspaceSwitchResult>
  /** Records the request, closes admission, and resolves shutdownRequested. Never drains or stops. */
  requestShutdown(reason: string, force?: boolean): void
  /** Resolves once any exit entry (RPC, signal, parent message) requested shutdown. */
  readonly shutdownRequested: Promise<void>
  /** Waits for admitted work to finish. An explicit force skips the wait. Never stops the daemon. */
  drain(): Promise<void>
  /** Idempotent close; a second call never restarts cleanup, even after a failed close. */
  stop(): Promise<void>
}

export interface WrenyardDaemonDeps { resourceSampler?: ResourceSampler }

/** Payload of the named startup notification, delivered after a successful start. */
export interface WrenyardDaemonStartedInfo {
  /** IPC endpoint the daemon is serving once start() has succeeded. */
  ipcPath: string
}

export interface WrenyardDaemonOptions {
  config: WrenyardServiceConfig
  configPath?: string
  deps?: WrenyardDaemonDeps
  /**
   * Set when the effective workspace root is pinned outside the config by
   * `WRENYARD_WORKSPACE` or the daemon's `--work-dir` CLI flag. A pinned root is
   * owned by whoever launched the process, so the in-process switch refuses with
   * an explicit `pinned` outcome instead of silently fighting the pin.
   */
  workspacePinSource?: 'environment' | 'cli'
  /**
   * Named startup notification invoked once after a successful start, before
   * run() awaits the shutdown request. The bootstrap uses it for the ready logs
   * and the parent-process 'ready' message instead of calling start() again.
   */
  onStarted?: (info: WrenyardDaemonStartedInfo) => void
}

/**
 * Concrete resources assembled by one successful start(). Pure data plus the
 * handles the drain and close steps operate on; it holds no lifecycle behavior
 * of its own, so a single WrenyardDaemon instance stays the only lifecycle owner.
 */
interface WrenyardDaemonResources {
  webServer: Awaited<ReturnType<typeof startWebServer>>
  /** The outbound connection to the relay; absent while the relay is off or the web service is not listening. */
  relayTunnel: RelayTunnel | undefined
  /** The mesh of this device: its directory of the other devices; absent while `nodes.meshToken` is not configured. */
  mesh: MeshRuntime | undefined
  ticketRouter: TicketRouterService
  runtime: WrenyardDaemonRuntime
  ipcPath: string
  ipcServer: IpcServer
  session: SessionService
  /** Daemon-owned scheduled-prompt service; stopped first on shutdown so it
   *  starts no new turns during drain. */
  scheduler: Scheduler
  /** Daemon-owned local automation pipeline execution engine. */
  pipelines: PipelineService
  stopWatchingProjects: () => Promise<void>
  /** Daemon-owned bot agent kernel; stopped with the scheduler so no bot turn
   *  starts during drain or a workspace switch. */
  botAgents: BotAgentKernel
  /** External platform connectors bound to independent bots on this device. */
  connectors: ConnectorManager
  rpcRouter: RpcRouter
  /**
   * Rebind every workspace-scoped resource to a new root and persist the
   * authoritative `workspace.root`. `session` and `scheduler`
   * on this object are replaced by the current bindings so close() tears down
   * the live workspace. Created by createWrenyardDaemonResources to reuse the
   * startup assembly and its shared dependencies.
   */
  rebindWorkspace: (requestedRoot: string) => Promise<WorkspaceSwitchResult>
  /** The workspace root sessions use; updates after an in-process switch. */
  currentWorkspaceRoot: () => string
  stopEventPolls: () => void
}

interface LowDiskState { status: 'ok' | 'low' | 'unavailable'; availableBytes: number | null; minimumBytes: number; error: string | null }

// The router is rebound in place on workspace switches. Task and pipeline handlers belong to the active workspace.
export function registerDaemonMeshCalls(
  calls: MeshRuntime['calls'],
  rpc: RpcRouter,
  tasks: () => BotAgentKernel['remoteTasks'],
  pipelines?: () => PipelineService,
): void {
  registerRemoteAgentTaskCalls(calls, tasks)
  registerRemoteReadonlyToolCalls(calls, rpc)
  if (pipelines) registerPipelineMeshCalls(calls, pipelines)
}

export const DAEMON_TICKET_MUTATION_METHODS = [
  'channel.card.action', 'channel.attachment.upload', 'ticket.attachment.upload', 'ticket.create',
  'ticket.syncPlanned', 'ticket.ac.mark', 'ticket.botReply', 'ticket.start', 'ticket.update',
  'ticket.transition', 'ticket.reopen', 'ticket.deliver', 'ticket.rework', 'ticket.comment',
  'ticket.links', 'ticket.close', 'ticket.chat.send', 'ticket.link', 'ticket.unlink', 'ticket.spec',
  'ticket.session.add', 'ticket.session.update', 'ticket.session.start', 'ticket.session.send',
  'router.tick', 'router.drain', 'router.resume',
] as const

export const DAEMON_WORKTREE_MUTATION_METHODS = [
  'project.worktree.create', 'project.worktree.remove', 'project.worktree.merge', 'project.worktree.rebase',
] as const

export const DAEMON_BLOCKED_DURING_SHUTDOWN: ReadonlySet<string> = new Set([
  ...DAEMON_TICKET_MUTATION_METHODS,
  'storage.cleanup.preview', 'storage.cleanup.run',
  ...DAEMON_WORKTREE_MUTATION_METHODS,
  'session.send', 'event.list', 'workspace.sync', 'pipeline.trigger',
])

export interface DaemonAdmissionOptions {
  isShuttingDown: () => boolean
  isSwitching?: () => boolean
  blockedDuringShutdown: ReadonlySet<string>
  blockedDuringSwitch: ReadonlySet<string>
  /** Observed for status and diagnostics only. Disk pressure is enforced by resource admission for new intake. */
  lowDiskState?: () => LowDiskState
}

export function enforceDaemonAdmission(method: string, params: unknown, options: DaemonAdmissionOptions): void {
  const longSessionPoll = method === 'session.events'
    && typeof params === 'object' && params !== null
    && 'waitMs' in params && typeof params.waitMs === 'number' && params.waitMs > 0
  if (options.isShuttingDown() && (options.blockedDuringShutdown.has(method) || longSessionPoll)) {
    throw new ProtocolError(
      { code: INVALID_PARAMS.code, message: 'Daemon is restarting and does not accept new work; retry after it is back (usually a few seconds).' },
      { code: 'daemon_shutting_down', method },
    )
  }
  if (options.isSwitching?.() === true && (options.blockedDuringSwitch.has(method) || longSessionPoll)) {
    throw new ProtocolError(
      { code: INVALID_PARAMS.code, message: 'Daemon is switching workspace and does not accept this request; retry once the switch finishes.' },
      { code: 'workspace_switch_in_progress', method },
    )
  }
}


/** Workspace-key hash used to scope per-workspace daemon state directories. */
function sha256hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function minimumFreeDiskBytes(): number {
  const raw = process.env.WRENYARD_MIN_FREE_DISK_BYTES
  if (raw === undefined) return 3 * 1024 ** 3
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 0) throw new Error('WRENYARD_MIN_FREE_DISK_BYTES must be a non-negative safe integer')
  return Number(raw)
}

/** The workspace-scoped services one root owns; replaced whole on a switch. */
interface WorkspaceScopedResources {
  eventPolls: AbortController
  leaseCoordinator: WorktreeLeaseCoordinator
  ticketRouter: TicketRouterService
  workspaceRoot: string
  workspaceDocService: WorkspaceDocService
  /** Channels, threads and rich cards of this workspace. */
  channelStore: ChannelStore
  reconcileProjectChannels: () => Promise<void>
  stopWatchingProjects: () => Promise<void>
  session: SessionService
  scheduler: Scheduler
  /** Local automation pipeline scheduling and execution service for this workspace. */
  pipelines: PipelineService
  /** Bot agent kernel for this workspace; replaced whole on a hot switch. */
  botAgents: BotAgentKernel
  /** External platform connectors for this workspace on this device. */
  connectors: ConnectorManager
  /** The external Pi sessions of this workspace's tickets: coding Workers, read-only reviewers and working sessions. */
  ticketSessions: TicketSessionService
}

/**
 * The single daemon instance and the only lifecycle owner. It holds the exit
 * request, the single-instance lock, the admitted-work drain and the created
 * resources. run() is the only lifecycle flow; a shutdown request records
 * itself on this instance at any time — including during startup — and returns
 * without waiting for the process to exit.
 */
export class WrenyardDaemon implements RunningWrenyardDaemon {
  private readonly config: WrenyardServiceConfig
  private readonly configPath: string | undefined
  private readonly deps: WrenyardDaemonDeps
  private readonly onStarted: ((info: WrenyardDaemonStartedInfo) => void) | undefined
  /** Non-undefined when WRENYARD_WORKSPACE / --work-dir pins the workspace root. */
  private readonly workspacePinSource: 'environment' | 'cli' | undefined
  /**
   * The workspace-switch gate. Entered synchronously before any await, so a
   * second switch and every new admitting/workspace-mutating request is refused
   * for the whole switch instead of racing the state swap.
   */
  private switching = false

  private resources: WrenyardDaemonResources | undefined
  private closePromise: Promise<void> | undefined
  /** Held outside resources so a shutdown requested during startup still stops it. */
  private scheduler: Scheduler | undefined
  /** Pipeline service held outside resources so a shutdown requested during startup still stops scheduling. */
  private pipelines: PipelineService | undefined
  /** Bot agent kernel held outside resources for the same reason as the scheduler. */
  private botAgents: BotAgentKernel | undefined
  private readonly lockPath: string
  private lockHeld = false
  private lowDiskState: LowDiskState = { status: 'unavailable', availableBytes: null, minimumBytes: minimumFreeDiskBytes(), error: 'Initial state-volume sample has not completed' }
  private lowDiskTimer: ReturnType<typeof setInterval> | undefined
  private cleanupTimer: ReturnType<typeof setInterval> | undefined
  private memoryConsolidationInitialTimer: ReturnType<typeof setTimeout> | undefined
  private memoryConsolidationTimer: ReturnType<typeof setInterval> | undefined
  private stopEventLoopMonitor: (() => void) | undefined
  private stopConfigRefresh: (() => void) | undefined

  private readonly selfUpdate: SelfUpdate
  private shutdownExitCode = 0
  private shutdownRequestedFlag = false
  private shutdownForce = false
  private shutdownRequestedResolve: (() => void) | undefined
  private readonly shutdownRequestedPromise: Promise<void>

  constructor(options: WrenyardDaemonOptions) {
    this.config = options.config
    this.configPath = options.configPath
    this.deps = options.deps ?? {}
    this.onStarted = options.onStarted
    // An explicit pin wins; otherwise the pin is detected from the launch
    // environment so a daemon started with WRENYARD_WORKSPACE or --work-dir
    // refuses the hot switch even when the bootstrap did not say so.
    this.workspacePinSource = options.workspacePinSource
      ?? detectWorkspacePinSource(this.configPath, this.config)
    this.lockPath = join(resolveWrenyardStateRoot(), 'daemon.lock')
    this.selfUpdate = new SelfUpdate({
      bundled: runningFromBundle,
      suiteRoot: bundledSuiteRoot,
      currentVersion: bundledSuiteVersion,
      config: this.config.update,
      previousVersion: process.env[PREVIOUS_SUITE_VERSION_ENV],
      rejectedVersion: process.env[REJECTED_SUITE_VERSION_ENV],
      drain: async () => { await this.resources?.ticketRouter.drain() },
      resume: async () => { await this.resources?.ticketRouter.resume() },
      isIdle: () => this.isIdle(),
      tickEnded: () => this.resources?.ticketRouter.tickEnded(),
      switchWhenIdle: async publish => {
        if (this.shutdownRequestedFlag || this.switching || !this.isIdle()) return false
        // Use the same admission gate as a workspace switch throughout publication.
        this.switching = true
        try {
          if (!await publish()) return false
          this.shutdownExitCode = SELF_UPDATE_EXIT_CODE
          this.requestShutdown('node self-update')
          return true
        } finally {
          this.switching = false
        }
      },
      log: writeDaemonLog,
    })
    this.shutdownRequestedPromise = new Promise<void>((resolve) => {
      this.shutdownRequestedResolve = resolve
    })
  }

  /**
   * Sole daemon flow: start, wait for a shutdown request, drain admitted work,
   * then close. The returned code is the process exit code.
   */
  async run(): Promise<number> {
    let code = 0
    try {
      await this.start()
      await this.shutdownRequestedPromise
      // Let the shutdown reply reach its transport before close tears down sockets.
      await new Promise<void>((resolve) => setImmediate(resolve))
      await this.drain()
      // A forced or expired drain stops active work before releasing resources.
      if (this.shutdownForce) await this.cancelActiveWork()
    } catch (error) {
      writeDaemonLog('error', 'daemon failed', error)
      code = 1
    }
    try {
      await this.close()
    } catch (error) {
      writeDaemonLog('warn', 'daemon close failed', error)
      await flushDaemonLog()
      code = 1
    }
    return this.shutdownExitCode || code
  }

  /**
   * Acquires the single-instance lock as its first step, then bootstraps. A
   * second start on an already-started instance is a no-op. The named startup
   * notification fires once after a successful start; if it throws, start()
   * rejects so run() closes the resources instead of running on with no parent
   * ready signal. The lock is held until close().
   */
  async start(): Promise<void> {
    if (this.closePromise) {
      await this.closePromise
      this.closePromise = undefined
    }
    if (this.resources) return
    acquireInstanceLock(this.lockPath, {
      pid: process.pid,
      mode: readProcessIdentity().mode,
      startedAt: new Date().toISOString(),
    })
    this.lockHeld = true

    let runtime: WrenyardDaemonRuntime | undefined
    try {
      await mkdir(resolveWrenyardStateRoot(), { recursive: true })
      // The identity of this device comes first: a damaged identity file stops the daemon before anything else starts.
      const nodeId = await loadOrCreateNodeId(resolveWrenyardStateRoot())
      const config = this.configPath ? watchServiceConfig(this.configPath, this.config) : undefined
      this.stopConfigRefresh = config?.close
      await config?.refresh()
      runtime = await bootstrapWrenyardDaemonRuntime(config?.read ?? (() => this.config), this.configPath, this.deps.resourceSampler)
      const directory = runtime.directory
      config?.setOnChange((next, previous) => {
        refreshModelDirectoryOnConfigChange(
          directory,
          next,
          previous,
          {
            onError: error => writeDaemonLog('warn', 'model directory probe failed', error),
            onModelsConfigChanged: () => {
              void publishWrenyardEvent({
                id: randomUUID(),
                kind: 'config.models.updated',
                source: 'config-watcher',
                severity: 'info',
                refs: {},
                occurredAt: new Date().toISOString(),
              })
            },
          },
        )
      })
      await this.sampleLowDisk()
      this.lowDiskTimer = setInterval(() => { void this.sampleLowDisk() }, 30_000)
      this.lowDiskTimer.unref?.()
      // A daemon started again in the same process must be able to admit and
      // schedule cleanup after a previous close stopped it.
      resetManagedCleanupShutdown()
      // Scheduled and RPC runs share the managed cleanup queue and shutdown fence.
      // Worktree recovery has no interval of its own: it follows each scheduled cleanup round.
      this.cleanupTimer = scheduleManagedCleanup(
        () => this.switching || this.shutdownRequestedFlag ? undefined : this.resources?.currentWorkspaceRoot(),
        (category, error) => writeDaemonLog('warn', `scheduled ${category} cleanup failed`, error),
        () => this.resources?.ticketRouter.engine.requestWorktreeSweep(),
        this.configPath,
      )
      setSlowQueryLogger((info) => writeDaemonLog('warn', 'slow database query', info))
      const budget = runtime.budget
      this.stopEventLoopMonitor = startEventLoopDelayMonitor({
        log: writeDaemonLog,
        onWindow: window => budget.observeEventLoop(window),
        admission: () => budget.admission(),
        onStop: () => budget.resetEventLoop(),
      })
      this.resources = await createWrenyardDaemonResources(this.config, runtime, {
        configPath: this.configPath,
        refreshConfig: config?.refresh,
        nodeId,
        requestShutdown: this.requestShutdown,
        isIdle: () => this.isIdle(),
        selfUpdateStatus: () => this.selfUpdate.status(),
        isShuttingDown: () => this.shutdownRequestedFlag || this.closePromise !== undefined,
        isSwitching: () => this.switching,
        workspaceSwitch: (root) => this.switchWorkspace(root),
        workspacePinned: () => this.workspacePinSource !== undefined,
        onScheduler: (scheduler) => { this.scheduler = scheduler },
        onPipelines: (pipelines) => { this.pipelines = pipelines },
        onBotAgents: (botAgents) => { this.botAgents = botAgents },
        lowDiskState: () => this.lowDiskState,
      })
    } catch (error) {
      this.stopConfigRefresh?.()
      this.stopConfigRefresh = undefined
      if (runtime) {
        // Preserve runtime resource cleanup (pi shutdown + db
        // release) through the one shared teardown. Individual cleanup failures
        // are logged by the teardown; its aggregate is swallowed so a cleanup
        // failure can never replace the original startup error the caller sees.
        await teardownDaemonResources({
          piRuntime: runtime.piRuntime,
          budget: runtime.budget,
          releaseDb: releaseDaemonDb,
        }).catch(() => {})
      }
      this.stopEventLoopMonitor?.()
      this.stopEventLoopMonitor = undefined
      throw error
    }
    const resources = this.resources
    if (resources) {
      this.scheduleWorkspaceMemoryConsolidation(() => resources.currentWorkspaceRoot())
    }
    if (!this.shutdownRequestedFlag) await this.selfUpdate.start()
    if (resources && this.onStarted) this.onStarted({ ipcPath: resources.ipcPath })
    await flushDaemonLog()
  }

  /**
   * Records the request, closes admission and resolves shutdownRequested.
   * Synchronous and idempotent; the force flag only escalates false -> true.
   * RPC, signals and the parent message all bind straight to it.
   */
  readonly requestShutdown = (reason: string, force = false): void => {
    this.shutdownForce ||= force
    // Stop the scheduler first: no scheduled fire may start a new turn once a
    // shutdown is requested, and drain only waits for admitted work. This runs
    // even before resources exist, so a request during startup stops the
    // scheduler the instance was handed.
    // Close pi admission and kill groups before asking their owners to settle.
    void this.resources?.runtime.piRuntime.shutdown().catch(error => writeDaemonLog('warn', 'pi runtime shutdown failed', error))
    void this.resources?.ticketRouter.stop().catch(error => writeDaemonLog('warn', 'ticket router shutdown failed', error))
    this.scheduler?.stop()
    this.pipelines?.beginDrain(reason, this.shutdownForce)
    this.resources?.ticketRouter.engine.leaseCoordinator.cancelAllWaiters('Daemon is shutting down.')
    void this.botAgents?.stop()
    writeDaemonLog('info', `shutdown requested: reason=${JSON.stringify(reason)} force=${this.shutdownForce}`)
    this.shutdownRequestedFlag = true
    this.resolveShutdownRequested()
  }

  private resolveShutdownRequested = (): void => {
    const resolve = this.shutdownRequestedResolve
    this.shutdownRequestedResolve = undefined
    resolve?.()
  }

  /** Resolves once any exit entry (RPC, signal, parent message) requested shutdown. */
  get shutdownRequested(): Promise<void> {
    return this.shutdownRequestedPromise
  }

  /**
   * True when no admitted work remains. Missing resources (never started or
   * already closed) count as not idle. Never throws; each authoritative check
   * runs sequentially so a slow check cannot race a sibling.
   */
  isIdle(): boolean {
    const resources = this.resources
    if (!resources) return false
    return !resources.session.hasRunningTurns()
      // An in-flight scheduler tick is work in progress: a switch must not stage
      // over a schedule that is mid-fire.
      && !resources.ticketRouter.ticking
      && !resources.scheduler.ticking
      && !resources.pipelines.hasActiveAttachedRuns()
      && resources.rpcRouter.activeWorkRequestCount === 0
      && !resources.botAgents.busy
      && resources.runtime.piRuntime.activeCount === 0
  }
  /**
   * Idle-only workspace hot switch. The gate is entered synchronously before
   * any await so a second switch and every new admitting/workspace-mutating
   * request is refused for the whole operation, then the daemon is required to
   * be idle, with no active execution, session
   * turn or in-flight workspace operation — before any state is touched.
   *
   * Never throws for an expected refusal; the structured result reports busy,
   * shutting_down, pinned, invalid or unavailable with an actionable message.
   * The gate is released on every path, including a failed rebind.
   */
  async switchWorkspace(root: string): Promise<WorkspaceSwitchResult> {
    if (this.shutdownRequestedFlag || this.closePromise) {
      return { ok: false, outcome: 'shutting_down', message: 'Daemon 正在关闭，无法切换工作区' }
    }
    if (this.workspacePinSource !== undefined) {
      return {
        ok: false,
        outcome: 'pinned',
        message: this.workspacePinSource === 'environment'
          ? '当前工作区由 WRENYARD_WORKSPACE 环境变量管理，无法在运行中切换；请调整启动环境后重启 daemon'
          : '当前工作区由 daemon 的 --work-dir 启动参数管理，无法在运行中切换；请去掉该参数后重启 daemon',
      }
    }
    if (this.switching) {
      return { ok: false, outcome: 'busy', message: '另一个工作区切换正在进行，请稍后重试' }
    }
    this.switching = true
    try {
      const resources = this.resources
      if (!resources) return { ok: false, outcome: 'unavailable', message: 'daemon 尚未启动' }
      if (!this.isIdle() || isManagedCleanupRunning()) {
        return { ok: false, outcome: 'busy', message: '后台仍有任务或正在维护，请完成后再切换工作区' }
      }
      if (this.shutdownRequestedFlag) {
        return { ok: false, outcome: 'shutting_down', message: 'Daemon 正在关闭，无法切换工作区' }
      }
      try {
        return await resources.rebindWorkspace(root)
      } catch (error) {
        // The rebind stages before publishing, so an unexpected failure leaves
        // the previous root and config in place; report it as a structured
        // outcome rather than a protocol error.
        return {
          ok: false,
          outcome: 'error',
          message: `切换工作区失败，已保留原工作区：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    } finally {
      // Released on every path: a refused switch, a failed rebind and a thrown
      // persistence error all leave the daemon able to serve and switch again.
      this.switching = false
    }
  }

  /**
   * Non-blocking workspace memory consolidation: one delayed pass after attach,
   * then on a fixed interval. Failures are logged only; timers are unref'd and
   * cleared on close().
   */
  private scheduleWorkspaceMemoryConsolidation(workspaceRoot: () => string | undefined): void {
    if (this.memoryConsolidationInitialTimer) clearTimeout(this.memoryConsolidationInitialTimer)
    this.memoryConsolidationInitialTimer = undefined
    if (this.memoryConsolidationTimer) clearInterval(this.memoryConsolidationTimer)
    this.memoryConsolidationTimer = undefined

    const runPass = (): void => {
      const root = workspaceRoot()
      if (root === undefined) return
      void createWorkspaceMemory(root).consolidate().then((report) => {
        writeDaemonLog('info', 'workspace memory consolidation', {
          merged: report.merged.length,
          mergedNames: report.merged.slice(0, MEMORY_CONSOLIDATION_LOG_NAME_LIMIT),
          pruned: report.pruned.length,
          prunedNames: report.pruned.slice(0, MEMORY_CONSOLIDATION_LOG_NAME_LIMIT),
          indexRebuilt: report.indexRebuilt,
        })
      }).catch((error: unknown) => {
        writeDaemonLog('warn', 'workspace memory consolidation failed', error)
      })
    }

    this.memoryConsolidationInitialTimer = setTimeout(() => {
      this.memoryConsolidationInitialTimer = undefined
      runPass()
    }, MEMORY_CONSOLIDATION_INITIAL_DELAY_MS)
    this.memoryConsolidationInitialTimer.unref?.()
    this.memoryConsolidationTimer = setInterval(runPass, MEMORY_CONSOLIDATION_INTERVAL_MS)
    this.memoryConsolidationTimer.unref?.()
  }

  /**
   * Waits for admitted work to finish by polling isIdle() every 200ms until the
   * daemon is idle, an explicit force skips the wait, or non-exempt work exceeds
   * SHUTDOWN_DRAIN_TIMEOUT_MS. Already-spawned isolated-checkout CI pipelines are
   * exempt from the 20s auto-kill limit on normal graceful restart and wait for
   * natural completion unless explicitly forced (`--force` or a second signal).
   */
  async drain(): Promise<void> {
    if (!this.resources) return
    await drainShutdownWork({
      timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
      pollMs: 200,
      isForced: () => this.shutdownForce,
      isIdle: () => !this.resources || this.isIdle(),
      hasNonExemptWork: () => this.hasNonExemptWork(),
      hasDrainExemptPipelines: () => this.resources?.pipelines.hasActiveDrainExemptRuns() === true,
      cancelNonExemptWork: () => this.cancelNonExemptWork(),
      onTimeoutEscalation: () => {
        writeDaemonLog('warn', `shutdown drain exceeded ${SHUTDOWN_DRAIN_TIMEOUT_MS}ms; cancelling active work`)
        this.shutdownForce = true
      },
      onExemptTimeoutNotice: () => {
        const blockers = this.resources?.pipelines.blockingShutdownRuns() ?? []
        writeDaemonLog('info', `shutdown drain exceeded ${SHUTDOWN_DRAIN_TIMEOUT_MS}ms; continuing to wait for spawned isolated-checkout pipelines`, {
          blockingPipelines: blockers,
        })
      },
    })
  }

  private hasNonExemptWork(): boolean {
    const resources = this.resources
    if (!resources) return false
    return resources.session.hasRunningTurns()
      || resources.ticketRouter.ticking
      || resources.scheduler.ticking
      || resources.pipelines.hasNonExemptActiveAttachedRuns()
      || resources.rpcRouter.activeWorkRequestCount > 0
      || resources.botAgents.busy
      || resources.runtime.piRuntime.activeCount > 0
  }

  private async cancelNonExemptWork(): Promise<void> {
    const resources = this.resources
    if (!resources) return
    try {
      await resources.runtime.piRuntime.shutdown()
    } catch (error) {
      writeDaemonLog('warn', 'pi runtime non-exempt drain cancellation failed', error)
    }
    try {
      await resources.session.close()
    } catch (error) {
      writeDaemonLog('warn', 'session non-exempt drain cancellation failed', error)
    }
    try {
      await resources.pipelines.stopNonExemptRuns()
    } catch (error) {
      writeDaemonLog('warn', 'pipeline non-exempt drain cancellation failed', error)
    }
  }

  /**
   * Stop active pi and session work after forced drain.
   */
  private async cancelActiveWork(): Promise<void> {
    const resources = this.resources
    if (!resources) return
    try {
      await resources.runtime.piRuntime.shutdown()
    } catch (error) {
      writeDaemonLog('warn', 'pi runtime forced shutdown failed', error)
    }
    try {
      await resources.session.close()
    } catch (error) {
      writeDaemonLog('warn', 'session force cancellation failed', error)
    }
    try {
      await resources.pipelines.stop()
    } catch (error) {
      writeDaemonLog('warn', 'pipeline service forced shutdown failed', error)
    }
  }

  /**
   * Alias of close() for the started-daemon surface: a caller that only starts a
   * daemon (tests) stops it directly instead of running the full run() flow.
   */
  readonly stop = (): Promise<void> => this.close()

  /** Idempotent close; a second call never restarts cleanup, even after a failed close. */
  readonly close = (): Promise<void> => this.closePromise ??= this.closeResources()

  private async closeResources(): Promise<void> {
    this.resources?.stopEventPolls()
    this.stopConfigRefresh?.()
    this.stopConfigRefresh = undefined
    const updateStopped = this.selfUpdate.stop()
    if (this.lowDiskTimer) clearInterval(this.lowDiskTimer)
    this.lowDiskTimer = undefined
    if (this.cleanupTimer) clearInterval(this.cleanupTimer)
    this.cleanupTimer = undefined
    if (this.memoryConsolidationInitialTimer) clearTimeout(this.memoryConsolidationInitialTimer)
    this.memoryConsolidationInitialTimer = undefined
    if (this.memoryConsolidationTimer) clearInterval(this.memoryConsolidationTimer)
    this.memoryConsolidationTimer = undefined
    // Cut off cleanup admission, ask the in-flight run to stop before its next
    // removal or DB batch, and drain the queue before releasing the database.
    // On timeout the cleanup fence keeps any suspended run from resuming SQL
    // against a released database.
    stopManagedCleanup()
    await updateStopped
    const cleanupDrained = await drainManagedCleanup(SHUTDOWN_DRAIN_TIMEOUT_MS)
    if (!cleanupDrained) {
      writeDaemonLog('warn', `cleanup drain exceeded ${SHUTDOWN_DRAIN_TIMEOUT_MS}ms; remaining cleanup is fenced and will not resume SQL`)
    }
    setSlowQueryLogger(null)
    const resources = this.resources
    this.resources = undefined
    try {
      if (resources) {
        await teardownDaemonResources({
          ticketRouter: resources.ticketRouter,
          session: resources.session,
          scheduler: resources.scheduler,
          pipelines: resources.pipelines,
          stopWatchingProjects: resources.stopWatchingProjects,
          connectors: resources.connectors,
          botAgents: resources.botAgents,
          piRuntime: resources.runtime.piRuntime,
          budget: resources.runtime.budget,
          mesh: resources.mesh,
          relayTunnel: resources.relayTunnel,
          webServer: resources.webServer,
          ipcServer: resources.ipcServer,
          releaseDb: releaseDaemonDb,
        })
      }
    } finally {
      this.stopEventLoopMonitor?.()
      this.stopEventLoopMonitor = undefined
      // Release even when start() failed before resources existed, so a failed
      // bootstrap can never leave this process owning the lock.
      if (this.lockHeld) {
        releaseInstanceLock(this.lockPath)
        this.lockHeld = false
      }
      await flushDaemonLog()
    }
  }

  private async sampleLowDisk(): Promise<void> {
    const previous = this.lowDiskState.status
    try {
      const info = await statfs(resolveWrenyardStateRoot())
      const availableBytes = Number(info.bavail) * Number(info.bsize)
      this.lowDiskState = { status: availableBytes < this.lowDiskState.minimumBytes ? 'low' : 'ok', availableBytes, minimumBytes: this.lowDiskState.minimumBytes, error: null }
    } catch (error) {
      this.lowDiskState = { ...this.lowDiskState, status: 'unavailable', error: error instanceof Error ? error.message : String(error) }
    }
    if (previous !== this.lowDiskState.status) writeDaemonLog(this.lowDiskState.status === 'ok' ? 'info' : 'warn', `state volume disk status ${previous} -> ${this.lowDiskState.status}`)
  }

  // Resource getters expose the started daemon's resources directly, so there is
  // no separate lifecycle-bearing wrapper object to keep in sync.
  get db(): WrenyardDatabase { return this.requireResources().runtime.db }
  get ipcPath(): string { return this.requireResources().ipcPath }
  get ipcServer(): IpcServer { return this.requireResources().ipcServer }
  get piRuntime(): AgentExecutor { return this.requireResources().runtime.piRuntime }
  get executor(): AgentExecutor { return this.requireResources().runtime.piRuntime }

  private requireResources(): WrenyardDaemonResources {
    if (!this.resources) throw new Error('Wrenyard daemon has not started')
    return this.resources
  }
}

let activeDaemonDbUsers = 0

/**
 * Compatibility factory for callers that start a daemon without running the full
 * run() flow (tests and support tooling). It creates the single WrenyardDaemon
 * instance, awaits start(), and returns that same instance typed as
 * RunningWrenyardDaemon — there is no second daemon, no second lifecycle, and no
 * plain view holding bound copies of its methods.
 *
 * Production does not use this: the bootstrap constructs `new WrenyardDaemon(...)`
 * and awaits `run()` directly.
 */
export async function startWrenyardDaemon(
  config: WrenyardServiceConfig,
  deps: WrenyardDaemonDeps = {},
  options: { configPath?: string } = {},
): Promise<RunningWrenyardDaemon> {
  const daemon = new WrenyardDaemon({ config, configPath: options.configPath, deps })
  try {
    await daemon.start()
  } catch (error) {
    await daemon.close().catch((closeError: unknown) => {
      writeDaemonLog('warn', 'daemon cleanup after failed start failed', closeError)
    })
    throw error
  }
  return daemon
}

/**
 * Assembles and returns the concrete resources one successful start owns. A
 * named, readable data-returning helper — it holds no lifecycle behavior; the
 * WrenyardDaemon instance drives start/drain/close over the returned data. The
 * RPC router binds the instance's real requestShutdown exactly once here.
 */
async function createWrenyardDaemonResources(
  config: WrenyardServiceConfig,
  runtime: WrenyardDaemonRuntime,
  options: {
    configPath?: string
    refreshConfig?: () => Promise<void>
    /** The identity of this device, read or created before the runtime started. */
    nodeId: string
    requestShutdown: (reason: string, force: boolean) => void
    isIdle?: () => boolean
    selfUpdateStatus?: CoreRpcHandlerOptions['selfUpdateStatus']
    isShuttingDown: () => boolean
    /** True while a workspace hot switch holds the gate; refuses new work. */
    isSwitching?: () => boolean
    lowDiskState?: () => LowDiskState
    /** Daemon-owned workspace hot switch backing the workspace.switch RPC. */
    workspaceSwitch?: (root: string) => Promise<WorkspaceSwitchResult>
    /** True when WRENYARD_WORKSPACE / --work-dir pins the workspace root. */
    workspacePinned?: () => boolean
    /** Receives the scheduler as soon as it exists, before the IPC server. */
    onScheduler?: (scheduler: Scheduler) => void
    /** Receives the pipeline service as soon as it exists, before the IPC server. */
    onPipelines?: (pipelines: PipelineService) => void
    /** Receives the bot agent kernel as soon as it exists, before the IPC server. */
    onBotAgents?: (botAgents: BotAgentKernel) => void
  },
): Promise<WrenyardDaemonResources> {
  const startedAt = Date.now()
  const envName = resolveEnvName(config)
  const authoritativeConfigPath = new WrenyardConfigManager().resolvePath(options.configPath)
  // The session feature invokes allowlisted workspace methods through this one
  // router, so the router exists before the workspace bindings are assembled.
  let webServer: WrenyardDaemonResources['webServer'] | undefined
  const rpcRouter = new RpcRouter({
    // Per-request attribution warns on slow (>200ms) and failed IPC requests;
    // only method/duration/ok is reported, never params or results.
    onRequestEnd: ({ method, durationMs, ok }) => {
      if (ok && /^(channel|ticket|router|workspace)\./.test(method) && /\.(create|update|post|reply|action|transition|deliver|reopen|merge|push|switch|send|interrupt|start)$/.test(method)) {
        webServer?.broadcast({ kind: 'workspace.changed', data: { method } })
      }
      if (!ok) {
        writeDaemonLog('warn', 'failed IPC request', { method, durationMs })
      } else if (durationMs >= 200) {
        writeDaemonLog('warn', 'slow IPC request', { method, durationMs })
      }
    },
  })
  registerModelSettingsHandlers(rpcRouter, authoritativeConfigPath, {
    refresh: options.refreshConfig,
    directory: runtime.directory,
  })
  const sessionStateRoot = resolveWrenyardStateRoot()
  // A device that configured the shared credential keeps a directory of the other devices. The health check
  // answers with the identity of this device and, when the mesh is on, with that directory. A device with a
  // public address also becomes a gateway on the same web service: other devices connect to it, and it
  // forwards requests to them.
  const mesh = meshFor(config.nodes, { nodeId: options.nodeId, envName: () => resolveEnvName(runtime.readConfig()),
    version: bundledSuiteVersion, stateRoot: sessionStateRoot, log: writeDaemonLog, web: config.web, transient: isTransientWrenyardRuntime() })
  const ipcPath = resolveWrenyardIpcPath(process.env, { config })
  const retired = (): never => {
    throw new ProtocolError({ code: INVALID_PARAMS.code, message: 'Capability retired. Manage models and authentication in Pi.' }, { code: 'retired' })
  }

  const createBindings = async (workspaceRoot: string): Promise<WorkspaceScopedResources> => {
    // init never blocks on document state: it only emits a bounded
    // presence-only diagnostic for a preserved legacy document-commit.json.
    const sessionPersistence = createJsonlPersistence({ workspaceRoot, stateRoot: sessionStateRoot })
    await sessionPersistence.init()
    const documentAuthority = createDocumentAuthority({
      workspaceRoot,
      stateRoot: sessionStateRoot,
      persistence: sessionPersistence,
    })
    if (await documentAuthority.hasLegacyPending()) {
      console.warn('wrenyard: a preserved legacy document-commit.json exists; it is left untouched and the current document on disk should be reread')
    }
    const workspaceDocService = new WorkspaceDocService(workspaceRoot, documentAuthority)
    const channelStore: ChannelStore = new ChannelStore({ stateRoot: sessionStateRoot, workspaceRoot,
      envName: () => resolveEnvName(runtime.readConfig()),
      botName: id => botAgents.list().find(bot => bot.id === id)?.name })
    let ticketRouterRef: TicketRouterService | undefined
    const sharedProjectManager = new ProjectManager({
      workspaceRoot,
      readWorktreeConfig: () => runtime.readConfig().router,
      isRetiring: id => ticketRouterRef?.engine.isRetiringSlot(id) ?? false,
    })
    const sharedDiskPreflight = new WorktreeDiskPreflight({ log: writeDaemonLog })
    const leaseCoordinator = new WorktreeLeaseCoordinator({
      manager: sharedProjectManager,
      diskPreflight: sharedDiskPreflight,
      readMinFreeDiskMb: () => runtime.readConfig().router?.minFreeDiskMb,
      isDraining: () => options.isShuttingDown() || options.isSwitching?.() === true,
      requireRecoveryBarrier: true,
      log: writeDaemonLog,
    })
    const pipelines = new PipelineService({
      workspaceRoot,
      stateDir: resolveWrenyardPipelinesDir(workspaceRoot),
      currentEnvName: () => resolveEnvName(runtime.readConfig()),
      readConfig: runtime.readConfig,
      piRuntime: runtime.piRuntime,
      eventBus: getWrenyardEventBus(),
      leaseCoordinator,
      canRun: () => !options.isShuttingDown() && options.isSwitching?.() !== true,
      // Late binding: botAgents is constructed right below and started before pipelines.start().
      onFailureEscalation: async (payload) => {
        await botAgents.wakePipelineFailure(payload)
      },
      log: writeDaemonLog,
    })
    let projectRefresh = Promise.resolve()
    const reconcileProjectChannels = () => {
      const refresh = projectRefresh.then(async () => {
        await reconcileProjectBindings(workspaceRoot, channelStore, botAgents)
        await pipelines.reload()
      })
      projectRefresh = refresh.catch(() => {})
      return refresh
    }
    const ticketEvents = new TicketEventBus()
    // One external Pi session service serves the ticket channel and the Story sync alignment reviews alike.
    const ticketSessions = new TicketSessionService(workspaceRoot, new ProjectManager({ workspaceRoot, readWorktreeConfig: () => runtime.readConfig().router }), runtime.piRuntime, runtime.readConfig)
    const channelBridge = new ChannelTicketBridge(workspaceRoot, channelStore, error => writeDaemonLog('warn', 'ticket channel delivery failed', error), ticketEvents)
    const session = new SessionService({ workspaceRoot, stateRoot: sessionStateRoot, persistence: sessionPersistence,
      runtime: runtime.piRuntime, snapshot: () => workspaceSnapshot(workspaceRoot, workspaceDocService),
      directory: runtime.directory,
      readConfig: runtime.readConfig,
    })
    // The daemon-owned scheduler persists to the same state root as the session
    // ledger. A due routine wakes its owning bot agent through the `wake`
    // callback instead of sending into a session; the bot agent kernel owns the
    // bot registry and turn loop. Until it attaches, a wake is rejected and the
    // routine records `lastError`. The scheduler stays workspace-scoped, so no
    // routine can fire into another workspace's bots. It shares the daemon's
    // single diagnostic sink.
    // Device-only bots and each bot's routines on this device live in
    // `<config root>/bots`; an older `bot-agents` directory is moved there once.
    const deviceBotsDir = join(resolveWrenyardConfigRoot(), 'bots')
    for (const note of await migrateDeviceBots(join(resolveWrenyardConfigRoot(), 'bot-agents'), deviceBotsDir)) {
      writeDaemonLog('warn', note)
    }
    const scheduler = createScheduler({
      statePath: join(sessionStateRoot, 'routines.json'),
      historyDir: join(sessionStateRoot, 'routines-history', sha256hex(workspaceRoot)),
      // Late binding: the kernel is constructed right below the scheduler, so a
      // routine fire can only ever run once the kernel exists.
      wake: (routine, meta) => botAgents.wakeRoutine(routine, meta),
      busy: routine => botAgents.routineBusy(routine),
      workspaceRoot,
      log: writeDaemonLog,
      // Admission gate: the daemon suppresses scheduler fires while a hot switch
      // or shutdown is staging, so a suppressed scheduler cannot start a prompt
      // after isIdle was observed.
      canRun: () => !options.isShuttingDown() && options.isSwitching?.() !== true,
      // Routine files on this device are the definitions.
      routinesDir: botId => join(deviceBotsDir, botId, 'routines'),
    })
    const botAgents: BotAgentKernel = createBotAgentKernel({
      workspaceRoot,
      workspaceBotsDir: join(workspaceRoot, 'bots'),
      deviceBotsDir,
      syncRoutines: (botId, routines) => scheduler.sync(botId, routines),
      removeRoutines: botId => scheduler.removeForBot(botId),
      routines: scheduler,
      stateDir: join(sessionStateRoot, 'bot-agents', sha256hex(workspaceRoot)),
      piRuntime: runtime.piRuntime,
      nodeId: options.nodeId,
      mesh,
      readConfig: runtime.readConfig,
      rpc: rpcRouter,
      channels: channelStore,
      deliverTicketMessage: (ticket, trigger, author) => {
        if (!ticketRouter.chat) throw new Error('The ticket conversation service is unavailable.')
        return ticketRouter.chat.receiveMessage(ticket, trigger, author)
      },
      ticketEvents,
      log: (level, message) => writeDaemonLog(level, message),
    })
    const allowMockConnector = !runningFromBundle && process.env.WRENYARD_ALLOW_MOCK_CONNECTOR === '1'
    const connectors = createConnectorManager({
      configPath: join(dirname(authoritativeConfigPath), 'connectors.json'),
      stateDir: join(sessionStateRoot, 'connectors', sha256hex(workspaceRoot)),
      allowMock: allowMockConnector,
      ...(allowMockConnector ? { mockStateDir: join(sessionStateRoot, 'mock-connectors') } : {}),
      platforms: { wecom: createWeComConnectorFactory(), telegram: createTelegramConnectorFactory() },
      channels: channelStore,
      proactiveEnabled: id => runtime.readConfig().botAlerts?.connectors?.[id] !== false,
      alertEnabled: id => runtime.readConfig().botAlerts?.connectors?.[id] === true,
      botNotificationsEnabled: botId => botAgents.notificationsEnabled(botId),
      webBaseUrl: () => {
        const cfg = runtime.readConfig()
        return cfg.web?.allowedOrigins?.[0] ?? cfg.nodes?.mesh?.publicUrl ?? (cfg.nodes?.relay.enabled ? cfg.nodes.relay.url : undefined)
      },
      wakeExternal: request => botAgents.wakeExternal(request),
      // A decision pressed in Telegram goes through the same channel as one clicked in the Web App.
      actOnCard: params => channelBridge.act(params),
      log: (level, message) => writeDaemonLog(level, message),
    })
    botAgents.attachConnectors(connectors)
    channelBridge.wakeEscalation = botAgents.wakeEscalation
    channelBridge.wakeOwner = botAgents.wakeOwner
    channelBridge.wakeEnrichment = botAgents.wakeEnrichment
    channelBridge.wakeStoryAcVerification = botAgents.wakeStoryAcVerification
    channelBridge.wakePipelineFixCompleted = botAgents.wakePipelineFixCompleted
    channelBridge.botRunnable = id => botAgents.runnable(id)
    const stopWatchingProjects = watchProjectDefinitions(workspaceRoot, reconcileProjectChannels,
      error => writeDaemonLog('warn', 'project channel refresh failed', error))
    try { await reconcileProjectChannels() } catch (error) {
      await stopWatchingProjects()
      throw error
    }
    const ticketRouter = new TicketRouterService(
      workspaceRoot,
      runtime.readConfig,
      runtime.budget,
      runtime.piRuntime,
      channelBridge,
      ticketEvents,
      botAgents.hasBot,
      writeDaemonLog,
      undefined,
      leaseCoordinator,
    )
    ticketRouterRef = ticketRouter
    ticketRouter.botAlerts = botAgents.alerts
    ticketRouter.backgroundTasks = botAgents.backgroundTasks
    ticketRouter.channelActivity = botAgents.ticketActivity
    try {
      const release = await ticketRouter.engine.state.tryRouterLock()
      if (!release) throw new Error('The Router lock is held.')
      try {
        const migrated = existsSync(join(workspaceRoot, 'tickets'))
          ? await TicketBoard.mutateAsync(workspaceRoot, board => board.migrateACItems())
          : 0
        writeDaemonLog('info', `Ticket AC items migrated: ${migrated}`)
      } finally { await release() }
    } catch (error) {
      writeDaemonLog('warn', 'Ticket AC migration failed. It will retry on startup', error)
    }
    return {
      eventPolls: new AbortController(),
      leaseCoordinator,
      ticketRouter,
      workspaceRoot,
      workspaceDocService,
      channelStore,
      reconcileProjectChannels,
      stopWatchingProjects,
      session,
      scheduler,
      pipelines,
      botAgents,
      connectors,
      ticketSessions,
    }
  }

  /** Point the core RPC options at one binding set, before re-registering routes. */
  const applyBindings = (bindings: WorkspaceScopedResources): void => {
    coreOptions.workspaceRoot = bindings.workspaceRoot
    coreOptions.workspaceConfigured = true
    coreOptions.workspaceDocService = bindings.workspaceDocService
  }

  /**
   * (Re)register every workspace-scoped route against the current options and
   * bindings. `registerCoreHandlers` overwrites the project, workspace VCS,
   * document and switch handlers in place, so a
   * switch rebinds the routes without a second router or a second construction.
   */
  const registerWorkspaceRoutes = (bindings: WorkspaceScopedResources): void => {
    coreOptions.projectManager = bindings.ticketRouter.engine.projects
    coreOptions.leaseCoordinator = bindings.leaseCoordinator
    coreOptions.onProjectsChanged = bindings.reconcileProjectChannels
    coreOptions.eventPollSignal = bindings.eventPolls.signal
    registerCoreHandlers(rpcRouter, coreOptions)
    registerSessionHandlers(rpcRouter, { session: bindings.session })
    registerRoutineHandlers(rpcRouter, { scheduler: bindings.scheduler })
    registerPipelineHandlers(rpcRouter, { pipelines: bindings.pipelines, mesh, log: writeDaemonLog })
    registerAgentHandlers(rpcRouter, { kernel: bindings.botAgents })
    registerConnectorHandlers(rpcRouter, {
      connectors: bindings.connectors,
      configPath: authoritativeConfigPath,
      refreshConfig: options.refreshConfig,
      log: writeDaemonLog,
    })
    registerTicketHandlers(rpcRouter, bindings.ticketRouter, runtime.piRuntime, runtime.readConfig, bindings.botAgents.deliverMessage, bindings.ticketSessions)
    registerChannelHandlers(rpcRouter, bindings.channelStore, bindings.ticketRouter.channelBridge, bindings.botAgents.channelActivity)
  }

  let coreOptions: CoreRpcHandlerOptions
  const restoreResourceSlots = async (bindings: WorkspaceScopedResources) => {
    try {
      await bindings.ticketRouter.engine.reconcile({ deferDeliveries: true })
      await bindings.ticketRouter.engine.restoreResources()
    } catch (error) { writeDaemonLog('warn', 'resource slot restore failed', error) }
  }
  const runWorkspaceRecoveryBarrier = async (bindings: WorkspaceScopedResources) => {
    try {
      await runRecoveryBarrier({
        coordinator: bindings.leaseCoordinator,
        pipelineStore: bindings.pipelines.store,
        log: writeDaemonLog,
      })
    } catch (error) {
      writeDaemonLog('warn', 'worktree recovery barrier failed', error)
      bindings.leaseCoordinator.markRecoveryComplete()
    }
  }
  await runtime.piRuntime.recoverOrphans()
  let workspaceScoped: WorkspaceScopedResources
  try {
    workspaceScoped = await createBindings(config.workspaceRoot)
  } catch (error) {
    await mesh?.close().catch(() => {})
    throw error
  }
  await restoreResourceSlots(workspaceScoped)
  // Unified Recovery Barrier completes before IPC, Router dispatch, or Pipeline triggers open.
  await runWorkspaceRecoveryBarrier(workspaceScoped)
  // A previous daemon may have died with external Pi sessions still marked running; settle them from their results before anything lists them.
  await workspaceScoped.ticketSessions.reconcileAll()
  await runtime.piRuntime.startManagedBash()
  const admissionAlerts = new AdmissionAlerts()
  let diskBrakeCleanupArmed = false
  const notifyAdmission = ({ diskFreeGB }: MachineResources) => {
    if (diskFreeGB === null || diskFreeGB >= MIN_ADMISSION_DISK_GB) diskBrakeCleanupArmed = false
    else if (!diskBrakeCleanupArmed) {
      diskBrakeCleanupArmed = true
      void workspaceScoped.ticketRouter.engine.projects.sweepInactiveWorkerTemps(
        runtime.budget.activeWorkerTodoIds(), runtime.budget.activeWorkerTicketKeys())
        .catch(error => writeDaemonLog('warn', 'worker temporary directory disk-brake cleanup failed', error))
    }
    const now = Date.now()
    const alert = admissionAlerts.observe(runtime.budget.admission(), diskFreeGB, now)
    if (!alert) return
    void publishWrenyardEvent({ id: randomUUID(), kind: alert.kind, source: 'admission-controller',
      severity: alert.kind === 'system.resource_brake' ? 'error' : 'warning', refs: {},
      data: { reason: alert.reason }, occurredAt: new Date(now).toISOString() })
  }
  await runtime.budget.start(notifyAdmission)
  coreOptions = {
    webStatus: () => webServer?.status ?? disabledWeb,
    workspaceSyncStatus: () => workspaceScoped.ticketRouter.workspaceSync.status,
    workspaceSync: () => workspaceScoped.ticketRouter.workspaceSync.triggerNow(),
    envName,
    startedAt,
    workspaceRoot: config.workspaceRoot,
    workspaceConfigured: options.workspacePinned?.() || !config.workspaceFallback,
    configPath: authoritativeConfigPath,
    isShuttingDown: options.isShuttingDown,
    isSwitching: options.isSwitching,
    workspaceSwitch: options.workspaceSwitch,
    resourceSnapshot: () => runtime.budget.snapshot(),
    daemonActiveWork: () => ({ activeExecutionCount: runtime.piRuntime.activeCount }),
    blockingPipelines: () => workspaceScoped.pipelines.blockingShutdownRuns(),
    lowDiskState: options.lowDiskState,
    workspaceDocService: workspaceScoped.workspaceDocService,
    gatewayConnection: async () => ({ models: (await runtime.directory.read()).models }),
    gatewaySettings: async () => ({ defaultWorkerModel: findModelSlot(runtime.readConfig(), 'worker')?.primary.model }),
    gatewayHealth: async () => ({ generatedAt: new Date().toISOString(), routes: [], providers: [], pools: [] }),
    gatewaySettingsSave: retired,
    providerList: async () => ({ providers: [] }),
    providerConfigure: retired,
    providerQuota: async params => params.forceRefresh ? retired() : { providers: [], fetchedAt: Date.now() },
    providerSignIn: retired,
    // Protocol-validated RPC shutdown binds once to the instance's real
    // requestShutdown; no local request cache or forwarding indirection.
    shutdown: options.requestShutdown,
    isIdle: options.isIdle,
    selfUpdateStatus: options.selfUpdateStatus,
  }
  // Bind every workspace-scoped route before anything can reach them, and hand
  // the initial scheduler to the daemon instance before the IPC server exists so
  // a shutdown that arrives during startup can still stop it.
  registerWorkspaceRoutes(workspaceScoped)
  await restoreResourceSlots(workspaceScoped)
  options.onScheduler?.(workspaceScoped.scheduler)
  options.onPipelines?.(workspaceScoped.pipelines)
  options.onBotAgents?.(workspaceScoped.botAgents)

  // During drain, preserve status/cancel/signals and the calls required by
  // admitted work. New top-level dispatch, worktree mutations, and long polling
  // cannot hold the daemon open or mutate leases after the shutdown request is accepted.
  const ticketMutations = DAEMON_TICKET_MUTATION_METHODS
  const databaseCleanupMethods = ['storage.cleanup.preview', 'storage.cleanup.run']
  const blockedDuringShutdown = DAEMON_BLOCKED_DURING_SHUTDOWN
  // The same rule while a workspace hot switch holds the gate: no new admitting
  // work and no new workspace-mutating request may start, so the state swap
  // cannot be raced by an operation that captured the previous root. The switch
  // method itself is deliberately absent: a concurrent switch is refused by the
  // gate's owner with an actionable `busy` result instead of a protocol error.
  const blockedDuringSwitch = new Set([
    ...ticketMutations, ...databaseCleanupMethods, 'ticket.session.interrupt', 'event.list',
    'session.send', 'session.interrupt',
    'project.add', 'project.register', 'project.pull', 'project.push', 'project.commit',
    ...DAEMON_WORKTREE_MUTATION_METHODS,
    'workspace.vcs.commit', 'workspace.vcs.push', 'workspace.vcs.pull', 'workspace.sync',
    'workspace.doc.create', 'workspace.doc.update', 'workspace.doc.edit', 'workspace.doc.delete',
    'routine.create', 'routine.update', 'routine.run', 'routine.delete',
    'pipeline.trigger', 'pipeline.stop', 'pipeline.toggle',
    'agent.wake', 'agent.create', 'agent.update', 'agent.delete', 'agent.permissions.update',
    'channel.create', 'channel.update', 'channel.message.post', 'channel.thread.reply', 'channel.card.post',
    'connector.save', 'connector.setEnabled', 'connector.delete',
  ])
  // In-flight requests that mutate workspace-scoped state or admit work count
  // against idleness, so a switch also waits for / refuses while a project,
  // document, VCS, session or scheduler mutation is still running. The cleanup
  // queue has its own drain. Long polls also stay outside the work count.
  const trackedWorkMethods = [
    ...ticketMutations, 'storage.cleanup.preview', 'ticket.session.interrupt',
    'session.send', 'session.interrupt',
    'project.add', 'project.register', 'project.pull', 'project.push', 'project.commit',
    ...DAEMON_WORKTREE_MUTATION_METHODS,
    'workspace.vcs.commit', 'workspace.vcs.push', 'workspace.vcs.pull', 'workspace.sync',
    'workspace.doc.create', 'workspace.doc.update', 'workspace.doc.edit', 'workspace.doc.delete',
    'routine.create', 'routine.update', 'routine.run', 'routine.delete',
    'pipeline.trigger', 'pipeline.stop', 'pipeline.toggle',
    'agent.wake', 'agent.create', 'agent.update', 'agent.delete', 'agent.permissions.update',
    'channel.create', 'channel.update', 'channel.message.post', 'channel.thread.reply', 'channel.card.post',
    'connector.save', 'connector.setEnabled', 'connector.delete',
  ]
  rpcRouter.setAdmissionGate((method, params) => enforceDaemonAdmission(method, params, {
    isShuttingDown: options.isShuttingDown,
    isSwitching: options.isSwitching,
    blockedDuringShutdown,
    blockedDuringSwitch,
    lowDiskState: options.lowDiskState,
  }), trackedWorkMethods)

  const startWorkspaceBots = async (bindings: WorkspaceScopedResources) => {
    const ready = bindings.botAgents.start()
    // Queue persisted instructions now. Delivery can take the board lock once startup reconciliation finishes.
    await bindings.ticketRouter.chat?.reconcile(ready)
    await ready
  }

  let ipcServer: IpcServer | undefined
  try {
    // A first channel post or backlog creation can arrive as soon as IPC listens.
    // Load the owners and subscribe to messages before accepting either request.
    if (!options.isShuttingDown()) await workspaceScoped.scheduler.prepare()
    if (!options.isShuttingDown()) await startWorkspaceBots(workspaceScoped)
    ipcServer = await createIpcServer({
      path: ipcPath,
      onMessage: (message, signal) =>
        rpcRouter.handleMessage(message, { transport: 'ipc', ...(signal ? { signal } : {}) }),
    })
  } catch (error) {
    // Bootstrap owns the execution runtime and database until IPC is ready.
    await teardownDaemonResources({
      ...workspaceScoped, ipcServer, mesh,
    }).catch(() => {})
    throw error
  }
  if (!ipcServer) throw new Error('failed to start IPC server')
  const runningIpcServer = ipcServer
  // Begin scheduled-prompt polling only after the IPC server is listening, so
  // the scheduler never fires into a session whose clients cannot reach it yet.
  // A shutdown requested during startup skips start entirely: no interval is
  // armed and the stopped scheduler stays stopped.
  if (!options.isShuttingDown()) await workspaceScoped.scheduler.start()
  if (!options.isShuttingDown()) await workspaceScoped.pipelines.start()
  const startRouter = (bindings: WorkspaceScopedResources) => bindings.ticketRouter.start(
    () => !options.isShuttingDown() && !options.isSwitching?.(),
    error => writeDaemonLog('warn', 'ticket router tick failed', error),
  )
  if (!options.isShuttingDown()) startRouter(workspaceScoped)

  /**
   * Rebind every workspace-scoped resource to a new root and persist the
   * authoritative workspace.root. Ordering is staging-first: the complete new
   * binding set is built, the previous scheduler is flushed and the new snapshot
   * prepared (no schedule fires), shutdown/idleness are rechecked, then the config
   * is written, the live handles and routes are swapped, the previous workspace
   * is retired, and only then does the new scheduler tick. A failure before the
   * swap discards the staged bindings and leaves the previous root and config
   * usable. Staging the target session may begin (or resume interrupting) stale
   * ledger recovery for the target workspace, so the pre-publish guard also
   * refuses while a target turn is running or recovering — that recovery work
   * never crosses the publish boundary. The process, instance lock, DB,
   * execution runtime, gateway and IPC endpoint are never touched.
   */
  async function rebindWorkspace(requestedRoot: string): Promise<WorkspaceSwitchResult> {
    let targetRoot: string
    try {
      targetRoot = await resolveWorkspaceSwitchTarget(requestedRoot)
    } catch (error) {
      return { ok: false, outcome: 'invalid', message: error instanceof Error ? error.message : String(error) }
    }
    const previous = workspaceScoped
    if (previous.workspaceRoot === targetRoot) {
      if (!coreOptions.workspaceConfigured) {
        await new WrenyardConfigManager().updateUserDataAsync(authoritativeConfigPath, data => {
          data.workspace = { ...(data.workspace ?? {}), root: targetRoot }
        })
        coreOptions.workspaceConfigured = true
      }
      return { ok: true, outcome: 'switched', workspace_root: targetRoot }
    }
    // Stage the new bindings without publishing them: routes and admission still
    // point at the live set, so this admits no work and fires no schedule.
    const staged = await createBindings(targetRoot)
    try {
      // Flush the previous scheduler before the staged one reads the shared state
      // file, so no recent mutation or legacy association is lost or misassigned,
      // then load the new snapshot without firing any schedule.
      await previous.scheduler.flush()
      await staged.scheduler.prepare()
      // The switch gate prevents new event SQL. Drain already submitted reads
      // before publishing routes for the new workspace.
      await runtime.db.idle()
    } catch (error) {
      await teardownWorkspaceBindings(staged)
      return {
        ok: false,
        outcome: 'error',
        message: `工作区切换准备失败，已保留原工作区：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    // Recheck after every await: a shutdown or newly admitted work that appeared
    // during staging must refuse the switch instead of being published over.
    if (options.isShuttingDown()) {
      await teardownWorkspaceBindings(staged)
      return { ok: false, outcome: 'shutting_down', message: 'Daemon 正在关闭，无法切换工作区' }
    }
    if (options.isIdle && !(await options.isIdle())) {
      await teardownWorkspaceBindings(staged)
      return { ok: false, outcome: 'busy', message: '后台仍有任务或正在维护，请完成后再切换工作区' }
    }
    // The staged target session may itself be running stale-ledger recovery: a
    // target turn in flight must not be cancelled across the publish, so refuse
    // before the config write. Recheck shutdown synchronously one last time now
    // that the final await has returned, so nothing new is admitted here.
    if (options.isShuttingDown()) {
      await teardownWorkspaceBindings(staged)
      return { ok: false, outcome: 'shutting_down', message: 'Daemon 正在关闭，无法切换工作区' }
    }
    if (staged.session.hasRunningTurns()) {
      await teardownWorkspaceBindings(staged)
      return { ok: false, outcome: 'busy', message: '目标工作区仍有正在运行的会话，请完成后再切换工作区' }
    }
    let durabilityWarning: string | undefined
    try {
      await new WrenyardConfigManager().updateUserDataAsync(authoritativeConfigPath, data => {
        data.workspace = { ...(data.workspace ?? {}), root: targetRoot }
      })
    } catch (error) {
      if (!(error instanceof FileDurabilityError)) {
        await teardownWorkspaceBindings(staged)
        return {
          ok: false,
          outcome: 'error',
          message: `工作区配置写入失败，已保留原工作区：${error instanceof Error ? error.message : String(error)}`,
        }
      }
      // Rename already published the new root. Finish the switch against the file on disk.
      durabilityWarning = '已切换工作区，但配置目录同步失败，无法确认重启后仍使用此工作区。'
      writeDaemonLog('warn', 'workspace config directory sync failed after publishing')
    }
    // Publish synchronously — no await between here and the swap, so no request
    // observes a half-switched daemon. The previous scheduler is still alive but
    // its admission callback suppresses ticks while the switch gate is held.
    previous.eventPolls.abort()
    staged.ticketRouter.engine.draining = previous.ticketRouter.engine.draining
    workspaceScoped = staged
    applyBindings(staged)
    registerWorkspaceRoutes(staged)
    resources.ticketRouter = staged.ticketRouter
    resources.session = staged.session
    resources.scheduler = staged.scheduler
    resources.pipelines = staged.pipelines
    resources.stopWatchingProjects = staged.stopWatchingProjects
    resources.botAgents = staged.botAgents
    resources.connectors = staged.connectors
    options.onScheduler?.(staged.scheduler)
    options.onPipelines?.(staged.pipelines)
    options.onBotAgents?.(staged.botAgents)
    void options.refreshConfig?.()
    // Retire the previous workspace before enabling new ticks: its scheduler
    // stops and its workspace-hashed session ledger is closed (history stays on
    // disk), so the old and new writers never overlap.
    await teardownWorkspaceBindings(previous)
    await restoreResourceSlots(staged)
    // Unified Recovery Barrier runs on workspace hot switch before Router dispatch and Pipeline triggers open.
    await runWorkspaceRecoveryBarrier(staged)
    // Enable the staged workspace only now that the old writer is gone: load its
    // routines, start its bot agent kernel, then let the scheduler poll. A
    // routine that is already due fires on the scheduler's first tick and must
    // find a started kernel. The switch has already published, so a start
    // failure is logged and never reported as a retained old workspace.
    if (!options.isShuttingDown()) {
      try {
        await staged.scheduler.prepare()
      } catch (error) {
        writeDaemonLog('warn', 'scheduler failed to prepare after workspace switch', error)
      }
      try {
        await startWorkspaceBots(staged)
      } catch (error) {
        writeDaemonLog('warn', 'bot agent kernel failed to start after workspace switch', error)
      }
      try {
        await staged.scheduler.start()
        startRouter(staged)
      } catch (error) {
        writeDaemonLog('warn', 'scheduler failed to start after workspace switch', error)
      }
      try {
        await staged.pipelines.start()
      } catch (error) {
        writeDaemonLog('warn', 'pipeline service failed to start after workspace switch', error)
      }
    }
    return { ok: true, outcome: 'switched', workspace_root: targetRoot, ...(durabilityWarning && { message: durabilityWarning }) }
  }

  // Lifecycle (shutdown latch, drain waits, close) lives on the WrenyardDaemon
  // instance; this helper only returns the assembled resources. The session,
  // scheduler and task service are replaced by rebindWorkspace,
  // so close() and the resource getters always observe the current workspace.
  if (mesh) {
    registerDaemonMeshCalls(
      mesh.calls,
      rpcRouter,
      () => workspaceScoped.botAgents.remoteTasks,
      () => workspaceScoped.pipelines,
    )
  }
  webServer = await startWebServer({ ipcPath, web: config.web, nodes: config.nodes, nodeId: options.nodeId, mesh,
    envName, workspace: () => workspaceScoped.workspaceRoot,
    channels: () => workspaceScoped.channelStore, currentEnvName: () => resolveEnvName(runtime.readConfig()),
    bark: () => runtime.readConfig().botAlerts?.bark,
    warn: error => writeDaemonLog('warn', 'web listener unavailable', error), logPush: writeDaemonLog })
  // The first sample precedes the Web Push event subscription.
  notifyAdmission(runtime.budget.snapshot().machine)
  // Once the web service listens, the mesh connects to the other gateways: a request they forward is handed to that service.
  mesh?.start(webServer.status)
  // Once the web service listens, a device with the relay switched on goes online on it through the outbound tunnel.
  const relayTunnel = relayTunnelFor(config.nodes, webServer.status, {
    version: bundledSuiteVersion, envName: () => resolveEnvName(runtime.readConfig()), log: writeDaemonLog })
  const resources: WrenyardDaemonResources = {
    webServer,
    relayTunnel,
    mesh,
    ticketRouter: workspaceScoped.ticketRouter,
    runtime,
    ipcPath,
    ipcServer: runningIpcServer,
    session: workspaceScoped.session,
    scheduler: workspaceScoped.scheduler,
    pipelines: workspaceScoped.pipelines,
    stopWatchingProjects: workspaceScoped.stopWatchingProjects,
    botAgents: workspaceScoped.botAgents,
    connectors: workspaceScoped.connectors,
    rpcRouter,
    rebindWorkspace,
    currentWorkspaceRoot: () => workspaceScoped.workspaceRoot,
    stopEventPolls: () => workspaceScoped.eventPolls.abort(),
  }
  return resources
}

/**
 * Detect whether the daemon's effective workspace root is pinned outside the
 * config by the launch environment: an explicit `WRENYARD_WORKSPACE`, or the
 * `--work-dir` CLI flag (which the bootstrap applies on top of the loaded
 * config, so the effective root no longer matches the root the config alone
 * declares). A pinned root is owned by whoever launched the process, so the
 * in-process switch refuses with an explicit reason instead of fighting the pin.
 */
function detectWorkspacePinSource(
  configPath: string | undefined,
  config: WrenyardServiceConfig,
): 'environment' | 'cli' | undefined {
  if (process.env.WRENYARD_WORKSPACE?.trim()) return 'environment'
  try {
    const manager = new WrenyardConfigManager()
    const resolvedPath = manager.resolvePath(configPath)
    const declared = manager.loadUserData(configPath).data.workspace?.root
    const declaredRoot = typeof declared === 'string' && declared.trim()
      ? (isAbsolute(declared.trim()) ? resolve(declared.trim()) : resolve(dirname(resolvedPath), declared.trim()))
      // No config-declared root: the config alone resolves the root to the
      // config directory (normalizeWrenyardServiceConfig's fallback).
      : resolve(dirname(resolvedPath))
    return resolve(config.workspaceRoot) === declaredRoot ? undefined : 'cli'
  } catch {
    // An unreadable config cannot prove the root is unpinned; leave it
    // unpinned so a read hiccup does not disable the switch on a live daemon.
    return undefined
  }
}

/**
 * Resolve and validate a requested workspace root for the hot switch.
 *
 * The workspace identity is the *lexical* absolute path (`resolve`), exactly
 * the identity the boot config root already has (`normalizeWrenyardServiceConfig`
 * resolves `workspace.root` with `resolve`) and the identity the session-ledger
 * and scheduler keys are hashed from. `realpath` is used only to prove the
 * target exists and is a directory; it must never become the persisted or
 * ledger key. Canonicalizing a symlink would give one workspace two identities:
 * on macOS `/tmp` is a symlink to `/private/tmp`, so realpathing a re-selected
 * `/tmp/... ` root would rewrite `workspace.root` to `/private/tmp/...`, open a
 * second, empty ledger directory under that hash, and hide the workspace's
 * existing session history and schedules still stored under the lexical key.
 */
async function resolveWorkspaceSwitchTarget(requested: string): Promise<string> {
  const trimmed = typeof requested === 'string' ? requested.trim() : ''
  if (!trimmed) throw new Error('请输入 workspace 路径')
  // Lexical absolute form: normalize `.`/`..` against the cwd without following
  // symlinks, so it stays identical to the boot binding and the ledger key.
  const lexical = resolve(trimmed)
  let real: string
  try {
    real = await realpath(lexical)
  } catch {
    throw new Error(`工作区目录不存在：${trimmed}`)
  }
  if (!(await stat(real)).isDirectory()) {
    throw new Error(`工作区路径不是目录：${lexical}`)
  }
  return lexical
}

/**
 * Retire one workspace's session and scheduler. The scheduler stops first so no
 * late fire starts a turn in the session being closed; both failures are logged
 * rather than thrown, because the switch has already published its new state.
 */
async function teardownWorkspaceBindings(bindings: WorkspaceScopedResources): Promise<void> {
  bindings.leaseCoordinator.cancelAllWaiters('Workspace is switching or shutting down.')
  await bindings.ticketRouter.stop()
  await bindings.stopWatchingProjects()
  try {
    bindings.scheduler.stop()
  } catch (error) {
    writeDaemonLog('warn', 'workspace scheduler shutdown failed', error)
  }
  try {
    await bindings.pipelines.stop()
  } catch (error) {
    writeDaemonLog('warn', 'workspace pipeline service shutdown failed', error)
  }
  try {
    await bindings.connectors.stop()
  } catch (error) {
    writeDaemonLog('warn', 'workspace external connectors shutdown failed', error)
  }
  try {
    await bindings.botAgents.stop()
  } catch (error) {
    writeDaemonLog('warn', 'workspace bot agent kernel shutdown failed', error)
  }
  try {
    await bindings.session.close()
  } catch (error) {
    writeDaemonLog('warn', 'workspace session shutdown failed', error)
  }
}

/**
 * Ordered optional handles for the one resource teardown. Every field is a
 * concrete handle the single owner happens to hold; a caller omits whatever it
 * does not own, so a partial start tears down only what it already built. There
 * is no per-handle lifecycle behavior here, only the fixed teardown order.
 */
export interface DaemonResourceTeardownHandles {
  ticketRouter?: TicketRouterService
  /** Started first, awaited last: its async handle teardown overlaps the rest. */
  session?: SessionService
  /** Stopped before the session so no scheduled fire starts a new turn during teardown. */
  scheduler?: Scheduler
  /** Local automation pipeline service; stops attached runs and leaves detached groups running. */
  pipelines?: PipelineService
  /** Stopped with the scheduler so no bot agent turn starts during teardown. */
  botAgents?: BotAgentKernel
  /** External connectors stopped before bot agents so no new external messages arrive during teardown. */
  connectors?: ConnectorManager
  /**
   * Refuses new pi launches and SIGKILLs every live pi process group before the
   * bot kernel and session wait on their turns, so no pi child outlives the daemon.
   */
  piRuntime?: { shutdown(): Promise<void> }
  budget?: { close(): Promise<void> }
  /** Closed before the web service that reports on it, and before the relay tunnel that may carry its traffic. */
  mesh?: { close(): Promise<void> }
  /** Closed first, so no local request outlives the web server it was addressed to. */
  relayTunnel?: RelayTunnel
  webServer?: { close(): Promise<void> }
  ipcServer?: IpcServer
  stopWatchingProjects?: () => Promise<void>
  /** Released after the HTTP close settles; set only by whoever retained the DB. */
  releaseDb?: () => Promise<void>
}

/**
 * The single resource teardown shared by normal close and both partial-start
 * Close every supplied handle and report the first failure after cleanup.
 */
export async function teardownDaemonResources(handles: DaemonResourceTeardownHandles): Promise<void> {
  let firstError: unknown
  let hasError = false
  const recordFailure = (message: string, error: unknown): void => {
    writeDaemonLog('warn', message, error)
    if (!hasError) {
      hasError = true
      firstError = error
    }
  }
  // Stop the scheduler before the session closes: a late fire must not start a
  // new turn while the ledger and providers are being torn down.
  const piStopped = handles.piRuntime?.shutdown().catch(error => recordFailure('pi runtime shutdown failed', error))
  try { await handles.mesh?.close() } catch (error) { recordFailure('mesh shutdown failed', error) }
  try { await handles.relayTunnel?.close() } catch (error) { recordFailure('relay tunnel shutdown failed', error) }
  try { await handles.webServer?.close() } catch (error) { recordFailure('web server shutdown failed', error) }
  try { await handles.ticketRouter?.stop() } catch (error) { recordFailure('ticket router shutdown failed', error) }
  if (handles.scheduler) {
    try {
      handles.scheduler.stop()
    } catch (error) {
      recordFailure('scheduler shutdown failed', error)
    }
  }
  if (handles.pipelines) {
    try {
      await handles.pipelines.stop()
    } catch (error) {
      recordFailure('pipeline service shutdown failed', error)
    }
  }
  try { await handles.stopWatchingProjects?.() } catch (error) { recordFailure('project watcher shutdown failed', error) }
  await piStopped
  // Stop the bot agent kernel at the same point: a late bot turn must not start
  // while the ledger and providers are being torn down.
  if (handles.connectors) {
    try {
      await handles.connectors.stop()
    } catch (error) {
      recordFailure('external connectors shutdown failed', error)
    }
  }
  if (handles.botAgents) {
    try {
      await handles.botAgents.stop()
    } catch (error) {
      recordFailure('bot agent kernel shutdown failed', error)
    }
  }
  await handles.budget?.close()
  // Stop the session backend immediately after: it owns the append-only ledger
  // and the workspace documents it writes, and must not observe a closed
  // gateway.
  if (handles.session) {
    try {
      await handles.session.close()
    } catch (error) {
      recordFailure('session shutdown failed', error)
    }
  }
  if (handles.ipcServer) {
    try {
      await handles.ipcServer.close()
    } catch (error) {
      recordFailure('IPC server shutdown failed', error)
    }
  }
  try {
    await handles.releaseDb?.()
  } catch (error) {
    recordFailure('database release failed', error)
  }

  if (hasError) throw firstError
}

interface WrenyardDaemonRuntime {
  db: WrenyardDatabase
  readConfig: () => WrenyardServiceConfig
  directory: PiModelDirectory
  /** Daemon-wide domain-agnostic agent executor. */
  piRuntime: AgentExecutor
  budget: ResourceBudgetManager
}

async function bootstrapWrenyardDaemonRuntime(
  readConfig: () => WrenyardServiceConfig, configPath?: string, sampler?: ResourceSampler,
): Promise<WrenyardDaemonRuntime> {
  const stateRoot = resolveWrenyardStateRoot()
  const dbPath = join(stateRoot, 'wrenyard.db')
  let legacy: Awaited<ReturnType<typeof beginLegacyStateCleanup>>
  const migrationErrors: string[] = []
  try {
    legacy = await beginLegacyStateCleanup(stateRoot, configPath)
  } catch (error) {
    migrationErrors.push(`state cleanup: ${error instanceof Error ? error.message : String(error)}`)
  }
  let migrateLedger = false
  try {
    migrateLedger = isLegacyDatabaseConfined(await realpath(stateRoot), dbPath)
    if (!migrateLedger) migrationErrors.push('database path is linked or outside the state filesystem; protected')
    // Convert a NONE database off-thread so the schema migration can reclaim
    // pages incrementally after it drops the retired tables.
    if (migrateLedger) await ensureIncrementalAutoVacuum(dbPath)
  } catch (error) {
    migrationErrors.push(`database preparation: ${error instanceof Error ? error.message : String(error)}`)
  }
  const db = await initDb(dbPath, {
    skipLegacyLedger: !migrateLedger,
    onLegacyMigrationError: error => {
      migrationErrors.push(`ledger migration: ${error instanceof Error ? error.message : String(error)}`)
    },
  })
  retainDaemonDb()

  try {
    if (legacy && migrateLedger) {
      let pagesReclaimed = 0
      try {
        pagesReclaimed = await runIncrementalVacuum(db)
        const [checkpoint] = await db.pragma<Array<{ busy: number }>>('wal_checkpoint(TRUNCATE)')
        if (checkpoint?.busy) throw new Error('database checkpoint is busy')
        if (!legacy.failed && !migrationErrors.length) await legacy.complete()
      } catch (error) {
        migrationErrors.push(`space reclamation: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (legacy.failed) migrationErrors.push(`${legacy.failed} state entries could not be removed`)
      writeDaemonLog(migrationErrors.length ? 'warn' : 'info', 'legacy cleanup summary', {
        removed: legacy.removed, protected: legacy.protected, pagesReclaimed, errors: migrationErrors,
      })
    } else if (migrationErrors.length) {
      writeDaemonLog('warn', 'legacy cleanup summary', { errors: migrationErrors })
    }
    const log = (level: 'info' | 'warn', message: string, meta?: unknown) => writeDaemonLog(level, message, meta)
    const budget = new ResourceBudgetManager(sampler ?? new SystemResourceSampler(resolveWrenyardStateRoot()), log)
    // The catalog merges the local Pi models with the models of the installed ACP clients, read from `acp.clients` on every pass.
    const directory = createPiModelDirectory(undefined, {
      cachePath: join(stateRoot, MODEL_CATALOG_CACHE_FILE),
      discoverAcp: () => discoverCatalogAcp({ customClients: readConfig().acp?.clients }),
      log,
      onUpdate: () => {
        void publishWrenyardEvent({
          id: randomUUID(),
          kind: 'config.models.updated',
          source: 'model-directory',
          severity: 'info',
          refs: {},
          occurredAt: new Date().toISOString(),
        })
      },
    })
    // Warm the catalog asynchronously without blocking daemon startup; reads hit the persisted snapshot immediately.
    void directory.warmup().catch(error => writeDaemonLog('warn', 'model directory probe failed', error))
    // Unified domain-agnostic agent executor for Bot turns, Router workers and Ticket sessions.
    const piRuntime = new AgentExecutor({ readConfig, budget, log,
      resolveReasoningEfforts: async model => (await directory.lookup(model))?.reasoningEfforts,
    })

    return { db, readConfig, directory, piRuntime, budget }
  } catch (error) {
    await releaseDaemonDb().catch(closeError => writeDaemonLog('warn', 'database release failed', closeError))
    throw error
  }
}

function retainDaemonDb(): void {
  activeDaemonDbUsers += 1
}

async function releaseDaemonDb(): Promise<void> {
  if (activeDaemonDbUsers > 0) activeDaemonDbUsers -= 1
  if (activeDaemonDbUsers === 0) await closeDb()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export { writeDaemonLog } from './daemon-log.mts'

/**
 * Bound for the graceful drain on a requested shutdown. Once the drain
 * exceeds this, non-exempt work escalates to the forced path while already-spawned
 * isolated-checkout CI runs continue waiting for natural completion unless
 * explicitly forced (`--force` or a second signal).
 */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 20_000

export interface DrainShutdownWorkOptions {
  timeoutMs?: number
  pollMs?: number
  isForced: () => boolean
  isIdle: () => boolean
  hasNonExemptWork: () => boolean
  hasDrainExemptPipelines: () => boolean
  cancelNonExemptWork?: () => Promise<void> | void
  onTimeoutEscalation: () => void
  onExemptTimeoutNotice?: (elapsedMs: number) => void
  now?: () => number
  wait?: (ms: number) => Promise<void>
}

export async function drainShutdownWork(options: DrainShutdownWorkOptions): Promise<{
  forced: boolean
  exemptWaited: boolean
}> {
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_DRAIN_TIMEOUT_MS
  const pollMs = options.pollMs ?? 200
  const now = options.now ?? Date.now
  const wait = options.wait ?? sleep
  const startedAt = now()
  const deadline = startedAt + timeoutMs
  let nonExemptCancelledAtTimeout = false
  let exemptWaited = false

  while (!options.isForced() && !options.isIdle()) {
    if (now() >= deadline) {
      if (options.hasDrainExemptPipelines()) {
        if (!exemptWaited) {
          exemptWaited = true
          options.onExemptTimeoutNotice?.(Math.max(0, now() - startedAt))
        }
        if (!nonExemptCancelledAtTimeout && options.hasNonExemptWork()) {
          nonExemptCancelledAtTimeout = true
          await options.cancelNonExemptWork?.()
        }
      } else {
        options.onTimeoutEscalation()
        return { forced: true, exemptWaited }
      }
    }
    await wait(pollMs)
  }

  return { forced: options.isForced(), exemptWaited }
}

/** Delay before the first workspace memory consolidation pass after attach (60 seconds). */
const MEMORY_CONSOLIDATION_INITIAL_DELAY_MS = 60_000
/** Interval between workspace memory consolidation passes (24 hours). */
const MEMORY_CONSOLIDATION_INTERVAL_MS = 24 * 60 * 60 * 1000
/** Maximum memory names included per merge/prune field in consolidation logs. */
const MEMORY_CONSOLIDATION_LOG_NAME_LIMIT = 20
