import { admissionStatus, type ResourceSnapshot } from '@wrenyard/protocol/workspace'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { readUpdateStatus } from '../../core/activity/update-status.mts'
import { bundledSuiteRoot, bundledSuiteVersion, runningFromBundle } from '../../layout/suite-root.mts'
import { resolveEnvName } from '../../config/env-name.mts'
import { getDb, type DatabaseConnection } from '../../db/connection.mts'
import { listDbEvents, maxEventId } from '../../events/event-query.mts'
import { appendGeneration, isCaughtUpCursor, recordCaughtUpCursor, subscribeAppendWaiter } from '../../events/append-notify.mts'
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  ProtocolError,
} from '@wrenyard/protocol/common'
import type {
  DaemonShutdownResult,
  DaemonStatusResult,
  EventListResult,
  GatewayConnectionResult,
  GatewayHealthResult,
  GatewaySettingsResult,
  GatewaySettingsSaveParams,
  GatewaySettingsSaveResult,
  WorkspaceSwitchResult,
} from '../../protocol/registry.mts'
import type { RpcRouter } from '../rpc-router.mts'
import type { ProjectManager } from '../../core/project/manager.mts'
import type { WorktreeLeaseCoordinator } from '../../core/project/lease-coordinator.mts'
import { registerProjectHandlers } from './project.mts'
import { registerStorageHandlers } from './storage.mts'
import { registerWorkspaceVcsHandlers } from './workspace-vcs.mts'
import { registerWorkspaceDocHandlers, type WorkspaceDocHandlerService } from './workspace-doc.mts'
import { WRENYARD_PROTOCOL_VERSION } from '@wrenyard/control'

export interface DaemonActiveWorkCounts {
  activeExecutionCount: number
}

export interface CoreRpcHandlerOptions {
  projectManager?: ProjectManager
  leaseCoordinator?: WorktreeLeaseCoordinator
  onProjectsChanged?: () => Promise<void>
  lowDiskState?: () => { status: 'ok' | 'low' | 'unavailable'; availableBytes: number | null; minimumBytes: number; error: string | null }
  startedAt: number
  workspaceRoot: string
  workspaceConfigured?: boolean
  configPath?: string
  /** Device name reported by `daemon.status`; defaults to the host name. */
  envName?: string
  resourceSnapshot?: () => ResourceSnapshot
  webStatus?: () => NonNullable<DaemonStatusResult['web']>
  selfUpdateStatus?: () => NonNullable<DaemonStatusResult['selfUpdate']>
  workspaceSyncStatus?: () => NonNullable<DaemonStatusResult['workspaceSync']>
  /** Runs one workspace sync round now for `workspace.sync`; absent when no sync service is bound. */
  workspaceSync?: () => Promise<NonNullable<DaemonStatusResult['workspaceSync']>>
  shutdown?: (reason: string, force: boolean) => void
  /**
   * Reports whether the daemon has no admitted work. Optional so a context
   * without a live daemon fails closed (`idle: false`).
   */
  isIdle?: () => boolean
  /**
   * Reports whether a shutdown has been requested. The only admission rule now
   * is `shutting_down`: no new top-level work is accepted once the daemon is
   * stopping. Optional so a context without a live daemon never claims one.
   */
  isShuttingDown?: () => boolean
  /**
   * Reports whether a workspace hot switch is currently in progress. Optional so
   * a context without a live daemon never claims one.
   */
  isSwitching?: () => boolean
  /** Aborted when the workspace that registered these routes is retired. */
  eventPollSignal?: AbortSignal
  /**
   * Daemon-owned workspace hot switch. It rebinds every workspace-scoped service
   * and persists workspace.root while the process, lock, database and IPC
   * endpoint stay alive. Optional: when absent `workspace.switch` still answers,
   * reporting `unavailable` instead of being silently dropped.
   */
  workspaceSwitch?: (root: string) => Promise<WorkspaceSwitchResult>
  /**
   * Authoritative active-work counts for `daemon.status`. Optional so a context
   * without a live daemon reports zeros rather than fabricating counts.
   */
  daemonActiveWork?: () => DaemonActiveWorkCounts | Promise<DaemonActiveWorkCounts>
  /** Active non-detached pipeline runs currently blocking shutdown/restart drain. */
  blockingPipelines?: () => NonNullable<DaemonStatusResult['blockingPipelines']>
  /** Workspace doc service for workspace.doc.* RPC methods. */
  workspaceDocService?: WorkspaceDocHandlerService
  /** IPC-only local Pi model directory. */
  gatewayConnection?: () => Promise<GatewayConnectionResult>
  /** IPC-only read of the configured worker model. */
  gatewaySettings?: () => Promise<GatewaySettingsResult>
  /** Compatibility handler for the retired gateway write method. */
  gatewaySettingsSave?: (params: GatewaySettingsSaveParams) => Promise<GatewaySettingsSaveResult>
  /** IPC-only passive gateway health snapshot from recent request traffic. */
  gatewayHealth?: () => Promise<GatewayHealthResult>
  providerList?: () => Promise<import('../../protocol/methods/provider.mts').ProviderListResult>
  providerConfigure?: (params: import('../../protocol/methods/provider.mts').ProviderConfigureParams) => Promise<import('../../protocol/methods/provider.mts').ProviderConfigureResult>
  providerQuota?: (params: import('../../protocol/methods/provider.mts').ProviderQuotaParams) => Promise<import('../../protocol/methods/provider.mts').ProviderQuotaResult>
  providerSignIn?: (params: import('../../protocol/methods/provider.mts').ProviderSignInParams) => Promise<import('../../protocol/methods/provider.mts').ProviderSignInResult>
}

export type CoreRpcTransport = 'ipc'

export function readProcessIdentity(): {
  mode: 'source' | 'installed'
  version: string
  checkout?: string
  node: string
} {
  return {
    mode: runningFromBundle ? 'installed' : 'source',
    version: bundledSuiteVersion,
    ...(runningFromBundle ? {} : { checkout: bundledSuiteRoot }),
    node: process.execPath,
  }
}

export interface CoreRpcContext {
  transport?: CoreRpcTransport
}

export function registerCoreHandlers(router: RpcRouter, options: CoreRpcHandlerOptions): void {
  router.register('health.ping', async () => {
    const result: {
      ok: true
      uptimeMs: number
      protocolVersion: number
      identity: ReturnType<typeof readProcessIdentity>
    } = {
      ok: true as const,
      uptimeMs: Math.max(0, Date.now() - options.startedAt),
      // Integer protocol version the control-client handshake validates against.
      protocolVersion: WRENYARD_PROTOCOL_VERSION,
      identity: readProcessIdentity(),
    }
    return result
  })
  if (options.gatewayConnection) {
    router.register('gateway.connection', async (_params, _message, context) => {
      const rpcContext = coreRpcContextFromUnknown(context)
      if (rpcContext.transport !== 'ipc') {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: 'gateway.connection is only available over IPC' },
          { code: 'gateway_connection_forbidden', statusCode: 403, transport: rpcContext.transport ?? 'unknown' },
        )
      }
      return options.gatewayConnection!()
    })
  }
  if (options.gatewaySettings) {
    router.register('gateway.settings', async (_params, _message, context) => {
      const rpcContext = coreRpcContextFromUnknown(context)
      if (rpcContext.transport !== 'ipc') {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: 'gateway.settings is only available over IPC' },
          { code: 'gateway_settings_forbidden', statusCode: 403, transport: rpcContext.transport ?? 'unknown' },
        )
      }
      return options.gatewaySettings!()
    })
  }
  if (options.gatewayHealth) {
    router.register('gateway.health', async (_params, _message, context) => {
      const rpcContext = coreRpcContextFromUnknown(context)
      if (rpcContext.transport !== 'ipc') {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: 'gateway.health is only available over IPC' },
          { code: 'gateway_health_forbidden', statusCode: 403, transport: rpcContext.transport ?? 'unknown' },
        )
      }
      return options.gatewayHealth!()
    })
  }
  if (options.gatewaySettingsSave) {
    router.register('gateway.settings.save', async (params, _message, context) => {
      const rpcContext = coreRpcContextFromUnknown(context)
      if (rpcContext.transport !== 'ipc') {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: 'gateway.settings.save is only available over IPC' },
          { code: 'gateway_settings_forbidden', statusCode: 403, transport: rpcContext.transport ?? 'unknown' },
        )
      }
      return options.gatewaySettingsSave!(params)
    })
  }
  if (options.providerList && options.providerConfigure) {
    router.register('provider.list', async (_params, _message, context) => {
      const rpcContext = coreRpcContextFromUnknown(context)
      if (rpcContext.transport !== 'ipc') {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: 'provider.list is only available over IPC' },
          { code: 'provider_list_forbidden', statusCode: 403, transport: rpcContext.transport ?? 'unknown' },
        )
      }
      return options.providerList!()
    })
    router.register('provider.configure', async (params, _message, context) => {
      const rpcContext = coreRpcContextFromUnknown(context)
      if (rpcContext.transport !== 'ipc') {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: 'provider.configure is only available over IPC' },
          { code: 'provider_configure_forbidden', statusCode: 403, transport: rpcContext.transport ?? 'unknown' },
        )
      }
      return options.providerConfigure!(params)
    })
  }
  // provider.quota is IPC-only, like provider.list/configure: it acquires live
  // per-provider quota from the injected feature service and never leaks a
  // credential. The daemon provides the callback; the feature owns acquisition.
  if (options.providerQuota) {
    router.register('provider.quota', async (params, _message, context) => {
      const rpcContext = coreRpcContextFromUnknown(context)
      if (rpcContext.transport !== 'ipc') {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: 'provider.quota is only available over IPC' },
          { code: 'provider_quota_forbidden', statusCode: 403, transport: rpcContext.transport ?? 'unknown' },
        )
      }
      return options.providerQuota!(params)
    })
  }
  if (options.providerSignIn) {
    router.register('provider.signIn', async (params, _message, context) => {
      const rpcContext = coreRpcContextFromUnknown(context)
      if (rpcContext.transport !== 'ipc') {
        throw new ProtocolError(
          { code: INVALID_PARAMS.code, message: 'provider.signIn is only available over IPC' },
          { code: 'provider_sign_in_forbidden', statusCode: 403, transport: rpcContext.transport ?? 'unknown' },
        )
      }
      return options.providerSignIn!(params)
    })
  }
  const eventPollSignal = options.eventPollSignal
  router.register('event.list', async (params, _message, context) => {
    const db = getDb()
    const transportSignal = (context as { signal?: AbortSignal } | undefined)?.signal
    const signals = [db.signal]
    if (eventPollSignal) signals.push(eventPollSignal)
    if (transportSignal) signals.push(transportSignal)
    const signal = AbortSignal.any(signals)
    const stopped = () => signal.aborted || options.isSwitching?.() === true
    const limit = params.limit ?? 100
    const waitMs = typeof params.waitMs === 'number' && Number.isInteger(params.waitMs) && params.waitMs > 0
      ? Math.min(params.waitMs, EVENT_LIST_MAX_WAIT_MS)
      : 0
    let since = params.since ?? 0
    const emptyPage = (): EventListResult => ({ events: [], count: 0, cursor: since })
    try {
      if (stopped()) return emptyPage()
      if (params.tail === true && params.since === undefined) since = await maxEventId(db)
      if (stopped()) return emptyPage()
      if (waitMs === 0) {
        const page = await listEventPage(db, since, limit)
        return stopped() ? emptyPage() : page
      }

      // A commit during the initial read settles the waiter even if wait() has
      // yet to start. A known caught-up cursor skips the initial query.
      const waiter = subscribeAppendWaiter(db)
      try {
        if (!isCaughtUpCursor(db, since)) {
          const page = await listCaughtUpPage(db, since, limit, stopped)
          if (stopped()) return emptyPage()
          if (page.events.length > 0) return page
        }
        if (!(await waiter.wait(waitMs, signal)) || stopped()) return emptyPage()
        const page = await listCaughtUpPage(db, since, limit, stopped)
        return stopped() ? emptyPage() : page
      } finally {
        waiter.cancel()
      }
    } catch (error) {
      if (stopped()) return emptyPage()
      throw error
    }
  })
  router.register('daemon.shutdown', (params, _message, context) => {
    const rpcContext = coreRpcContextFromUnknown(context)
    if (rpcContext.transport !== 'ipc') {
      throw new ProtocolError(
        { code: INVALID_PARAMS.code, message: 'daemon.shutdown is only available over IPC' },
        {
          code: 'daemon_shutdown_forbidden',
          statusCode: 403,
          transport: rpcContext.transport ?? 'unknown',
        },
      )
    }
    if (!options.shutdown) {
      throw new ProtocolError(
        { code: INTERNAL_ERROR.code, message: 'daemon.shutdown is not available in this runtime' },
        { code: 'daemon_shutdown_unavailable' },
      )
    }
    const reason = typeof params.reason === 'string' && params.reason.trim()
      ? params.reason.trim()
      : 'daemon.shutdown'
    // Set the admission flag before acknowledging the request. The daemon's
    // tick owns the eventual stop; only an explicit force skips its drain.
    options.shutdown(reason, params.force === true)
    return {
      ok: true,
      shutting_down: true,
      reason,
    } satisfies DaemonShutdownResult
  })
  // workspace.switch is registered unconditionally: it is the workspace
  // lifecycle surface and must not disappear with any optional dependency. It is
  // IPC-only (an administrative owner action, like daemon.shutdown) and always
  // answers with a structured result — a refused switch is a fact, not a
  // protocol error, so the caller can show the daemon's reason verbatim. The
  // daemon is the only authority for the outcome; this surface never mutates
  // config itself.
  router.register('workspace.switch', async (params, _message, context) => {
    const rpcContext = coreRpcContextFromUnknown(context)
    if (rpcContext.transport !== 'ipc') {
      throw new ProtocolError(
        { code: INVALID_PARAMS.code, message: 'workspace.switch is only available over IPC' },
        { code: 'workspace_switch_forbidden', statusCode: 403, transport: rpcContext.transport ?? 'unknown' },
      )
    }
    if (!options.workspaceSwitch) {
      return {
        ok: false,
        outcome: 'unavailable',
        message: 'workspace.switch is not available in this runtime',
      } satisfies WorkspaceSwitchResult
    }
    return options.workspaceSwitch(params.root)
  })
  // workspace.sync answers with a status object even without a sync service,
  // so the CLI can report the reason instead of a missing-method error.
  router.register('workspace.sync', async () => options.workspaceSync
    ? options.workspaceSync()
    : { enabled: false, result: 'skipped' as const, reason: 'Workspace sync is not available in this runtime.' })
  // daemon.status is registered unconditionally: it is the lifecycle surface
  // (shutdown + idle + active counts) and must not disappear with any optional
  // dependency.
  router.register('update.status', () => readUpdateStatus(resolveWrenyardStateRoot()))
  router.register('daemon.status', async () => {
    const counts = options.daemonActiveWork
      ? await options.daemonActiveWork()
      : { activeExecutionCount: 0 }
    return {
      ok: true as const,
      workspaceRoot: options.workspaceRoot,
      workspaceConfigured: options.workspaceConfigured ?? true,
      envName: resolveEnvName(options),
      ...(options.workspaceSyncStatus && { workspaceSync: options.workspaceSyncStatus() }),
      version: bundledSuiteVersion,
      web: options.webStatus?.() ?? { enabled: false, port: null, url: null },
      shutting_down: options.isShuttingDown?.() === true,
      idle: options.isIdle?.() ?? false,
      ...(options.selfUpdateStatus ? { selfUpdate: options.selfUpdateStatus() } : {}),
      ...(options.resourceSnapshot && { admission: admissionStatus(options.resourceSnapshot()) }),
      ...(options.blockingPipelines ? { blockingPipelines: options.blockingPipelines() } : {}),
      ...counts,
      lowDisk: options.lowDiskState?.() ?? { status: 'unavailable' as const, availableBytes: null, minimumBytes: 3 * 1024 ** 3, error: 'Low-disk monitor unavailable' },
    } satisfies DaemonStatusResult
  })
  const projectOptions = { workspaceRoot: options.workspaceRoot, onProjectsChanged: options.onProjectsChanged }
  registerProjectHandlers(router, options, options.projectManager)

  registerStorageHandlers(router, () => options.workspaceRoot, options.configPath)

  registerWorkspaceVcsHandlers(router, projectOptions)

  registerWorkspaceDocHandlers(router, options.workspaceDocService)


}

function coreRpcContextFromUnknown(value: unknown): CoreRpcContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const record = value as { transport?: unknown }
  return {
    ...(isCoreRpcTransport(record.transport) ? { transport: record.transport } : {}),
  }
}

function isCoreRpcTransport(value: unknown): value is CoreRpcTransport {
  return value === 'ipc'
}

/** Upper bound for the event.list server-side wait, matching the params schema. */
const EVENT_LIST_MAX_WAIT_MS = 30_000

async function listEventPage(db: DatabaseConnection, since: number, limit: number): Promise<EventListResult> {
  const events = await listDbEvents(db, since, limit)
  const lastEvent = events.at(-1)
  return {
    events,
    count: events.length,
    cursor: typeof lastEvent?.id === 'number' ? lastEvent.id : since,
  }
}

/**
 * Read one event page and, when the append generation stayed stable across
 * the read, record the returned cursor as caught up. An exhausted (short)
 * page at a stable generation means the cursor covers every committed row, so
 * the next wait renewal with the same cursor can skip SQL; a generation bump
 * invalidates the watermark on the next append wake.
 */
async function listCaughtUpPage(db: DatabaseConnection, since: number, limit: number, stopped: () => boolean): Promise<EventListResult> {
  const generation = appendGeneration(db)
  const page = await listEventPage(db, since, limit)
  if (!stopped() && page.events.length < limit && appendGeneration(db) === generation) {
    recordCaughtUpCursor(db, page.cursor)
  }
  return page
}
