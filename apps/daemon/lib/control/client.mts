import { isTicketDeliveryRequest } from '@wrenyard/protocol/common'
import type { AgentSearchMessagesParams, AgentSearchMessagesResult, AgentWakeParams, AgentWakeResult } from '@wrenyard/protocol/agent'
import type { TicketMethod, TicketParams, TicketResults } from '../protocol/methods/ticket.mts'
import type { TicketSessionMethod, TicketSessionParams, TicketSessionResults } from '../protocol/methods/ticket-session.mts'
import type { ProviderQuotaParams, ProviderQuotaResult, ProviderConfigureParams, ProviderConfigureResult, ProviderSignInParams, ProviderSignInResult } from '@wrenyard/protocol/provider'
import type {
  CleanupPreviewParams,
  CleanupPreviewResult,
  CleanupRunParams,
  CleanupRunResult,
  DaemonShutdownParams,
  DaemonShutdownResult,
  DaemonStatusParams,
  DaemonStatusResult,
  HealthPingParams,
  HealthPingResult,
  EventListParams,
  EventListResult,
  PipelineListParams,
  PipelineListResult,
  PipelineLogsParams,
  PipelineLogsResult,
  PipelineRunsParams,
  PipelineRunsResult,
  PipelineStopParams,
  PipelineStopResult,
  PipelineToggleParams,
  PipelineToggleResult,
  PipelineTriggerParams,
  PipelineTriggerResult,
  ProjectCommitParams,
  ProjectCommitResult,
  ProjectDescribeParams,
  ProjectDescribeResult,
  ProjectDiffParams,
  ProjectDiffResult,
  ProjectListParams,
  ProjectListResult,
  ProjectPullParams,
  ProjectPullResult,
  ProjectPushParams,
  ProjectPushResult,
  ProjectRegisterParams,
  ProjectRegisterResult,
  ProjectStatusParams,
  ProjectStatusResult,
  ProjectWorktreeCreateParams,
  ProjectWorktreeCreateResult,
  ProjectWorktreeListParams,
  ProjectWorktreeListResult,
  ProjectWorktreeMergeParams,
  ProjectWorktreeMergeResult,
  ProjectWorktreeRebaseParams,
  ProjectWorktreeRebaseResult,
  ProjectWorktreeRemoveParams,
  ProjectWorktreeRemoveResult,
  SessionListParams,
  SessionListResult,
  SessionSendParams,
  SessionSendResult,
  SessionInterruptParams,
  SessionInterruptResult,
  SessionEventsParams,
  SessionEventsResult,
  SessionContextInspectParams,
  SessionContextInspectResult,
  SessionUpdateMetadataParams,
  SessionUpdateMetadataResult,
  WorkspaceVcsStatusParams,
  WorkspaceVcsStatusResult,
  WorkspaceVcsDiffParams,
  WorkspaceVcsDiffResult,
  WorkspaceVcsCommitParams,
  WorkspaceVcsCommitResult,
  WorkspaceVcsPushParams,
  WorkspaceVcsPushResult,
  WorkspaceVcsPullParams,
  WorkspaceVcsPullResult,
  WorkspaceSyncParams,
  WorkspaceSyncResult,
  WorkspaceDocListParams,
  WorkspaceDocListResult,
  WorkspaceDocReadParams,
  WorkspaceDocReadResult,
  WorkspaceDocCreateParams,
  WorkspaceDocCreateResult,
  WorkspaceDocUpdateParams,
  WorkspaceDocUpdateResult,
  WorkspaceDocEditParams,
  WorkspaceDocDeleteParams,
  WorkspaceDocDeleteResult,
  ProviderListParams,
  ProviderListResult,
  GatewayHealthParams,
  GatewayHealthResult,
} from '../protocol/registry.mts'

export interface WrenyardRequestOptions {
  /** Per-request deadline override in ms, or null to disable the client timer. */
  timeoutMs?: number | null
}

export interface WrenyardClientRpc {
  request<TResult = unknown>(
    method: string,
    params?: unknown,
    options?: WrenyardRequestOptions,
  ): Promise<TResult>
  close(error?: Error): void
  dispose(error?: Error): void
}

export interface WrenyardClientTransportLifecycle {
  close?(): void | Promise<void>
  dispose?(): void | Promise<void>
}

export interface WrenyardClientOptions {
  transport?: WrenyardClientTransportLifecycle
}

/**
 * Worktree create, remove, merge and rebase run git against the whole
 * checkout. On very large repositories they take minutes and the daemon keeps
 * no server-side deadline, so these four methods share one generous threshold
 * instead of the 30 s transport default.
 */
const LONG_OPERATION_TIMEOUT_MS = 3_600_000

export class WrenyardClient {
  private readonly rpc: WrenyardClientRpc
  private readonly transport?: WrenyardClientTransportLifecycle

  ticketRequest<M extends TicketMethod>(method: M, params: TicketParams[M]): Promise<TicketResults[M]>
  ticketRequest<M extends TicketSessionMethod>(method: M, params: TicketSessionParams[M]): Promise<TicketSessionResults[M]>
  ticketRequest(method: TicketMethod | TicketSessionMethod, params: object): Promise<unknown> {
    const waitsForWork = method === 'router.tick' || isTicketDeliveryRequest(method, params)
    return this.rpc.request(method, params, waitsForWork ? { timeoutMs: null } : undefined)
  }

  readonly daemon = {
    shutdown: (params: DaemonShutdownParams = {}): Promise<DaemonShutdownResult> => {
      return this.rpc.request<DaemonShutdownResult>('daemon.shutdown', params)
    },
    status: (params: DaemonStatusParams = {}): Promise<DaemonStatusResult> => {
      return this.rpc.request<DaemonStatusResult>('daemon.status', params)
    },
  }

  readonly health = {
    ping: (params: HealthPingParams = {}): Promise<HealthPingResult> => {
      return this.rpc.request<HealthPingResult>('health.ping', params)
    },
  }

  readonly gateway = {
    health: (params: GatewayHealthParams = {}): Promise<GatewayHealthResult> => {
      return this.rpc.request<GatewayHealthResult>('gateway.health', params)
    },
  }

  readonly provider = {
    list: (params: ProviderListParams = {}): Promise<ProviderListResult> => {
      return this.rpc.request<ProviderListResult>('provider.list', params)
    },
    configure: (params: ProviderConfigureParams): Promise<ProviderConfigureResult> => {
      return this.rpc.request<ProviderConfigureResult>('provider.configure', params)
    },
    quota: (params: ProviderQuotaParams = {}): Promise<ProviderQuotaResult> => {
      return this.rpc.request<ProviderQuotaResult>('provider.quota', params, { timeoutMs: 45_000 })
    },
    signIn: (params: ProviderSignInParams): Promise<ProviderSignInResult> => {
      return this.rpc.request<ProviderSignInResult>('provider.signIn', params)
    },
  }

  readonly event = {
    list: (params: EventListParams = {}): Promise<EventListResult> => {
      return this.rpc.request<EventListResult>('event.list', params)
    },
  }

  readonly agent = {
    /** Queue one private user message for a bot; its reply arrives in the bot's own conversation. */
    wake: (params: AgentWakeParams): Promise<AgentWakeResult> => {
      return this.rpc.request<AgentWakeResult>('agent.wake', params)
    },
    /** Search human-visible messages across a bot's private conversation ledger. */
    searchMessages: (params: AgentSearchMessagesParams): Promise<AgentSearchMessagesResult> => {
      return this.rpc.request<AgentSearchMessagesResult>('agent.searchMessages', params)
    },
  }

  readonly pipeline = {
    list: (params: PipelineListParams = {}): Promise<PipelineListResult> => {
      return this.rpc.request<PipelineListResult>('pipeline.list', params)
    },
    runs: (params: PipelineRunsParams = {}): Promise<PipelineRunsResult> => {
      return this.rpc.request<PipelineRunsResult>('pipeline.runs', params)
    },
    logs: (params: PipelineLogsParams): Promise<PipelineLogsResult> => {
      return this.rpc.request<PipelineLogsResult>('pipeline.logs', params)
    },
    trigger: (params: PipelineTriggerParams): Promise<PipelineTriggerResult> => {
      return this.rpc.request<PipelineTriggerResult>('pipeline.trigger', params)
    },
    stop: (params: PipelineStopParams): Promise<PipelineStopResult> => {
      return this.rpc.request<PipelineStopResult>('pipeline.stop', params)
    },
    toggle: (params: PipelineToggleParams): Promise<PipelineToggleResult> => {
      return this.rpc.request<PipelineToggleResult>('pipeline.toggle', params)
    },
  }

  readonly storage = {
    cleanup: {
      preview: (params: CleanupPreviewParams = {}): Promise<CleanupPreviewResult> => {
        return this.rpc.request<CleanupPreviewResult>('storage.cleanup.preview', params, { timeoutMs: 60_000 })
      },
      run: (params: CleanupRunParams = {}): Promise<CleanupRunResult> => {
        return this.rpc.request<CleanupRunResult>('storage.cleanup.run', params, { timeoutMs: 60_000 })
      },
    },
  }

  readonly session = {
    list: (params: SessionListParams = {}): Promise<SessionListResult> => {
      return this.rpc.request<SessionListResult>('session.list', params)
    },
    send: (params: SessionSendParams): Promise<SessionSendResult> => {
      return this.rpc.request<SessionSendResult>('session.send', params)
    },
    interrupt: (params: SessionInterruptParams): Promise<SessionInterruptResult> => {
      return this.rpc.request<SessionInterruptResult>('session.interrupt', params)
    },
    events: (params: SessionEventsParams): Promise<SessionEventsResult> => {
      return this.rpc.request<SessionEventsResult>('session.events', params)
    },
    updateMetadata: (params: SessionUpdateMetadataParams): Promise<SessionUpdateMetadataResult> => {
      return this.rpc.request<SessionUpdateMetadataResult>('session.updateMetadata', params)
    },
    context: {
      inspect: (params: SessionContextInspectParams): Promise<SessionContextInspectResult> => {
        return this.rpc.request<SessionContextInspectResult>('session.context.inspect', params)
      },
    },
  }

  readonly project = {
    list: (params: ProjectListParams = {}): Promise<ProjectListResult> => {
      return this.rpc.request<ProjectListResult>('project.list', params)
    },
    describe: (params: ProjectDescribeParams): Promise<ProjectDescribeResult> => {
      return this.rpc.request<ProjectDescribeResult>('project.describe', params)
    },
    status: (params: ProjectStatusParams = {}): Promise<ProjectStatusResult> => {
      return this.rpc.request<ProjectStatusResult>('project.status', params)
    },
    pull: (params: ProjectPullParams): Promise<ProjectPullResult> => {
      return this.rpc.request<ProjectPullResult>('project.pull', params)
    },
    push: (params: ProjectPushParams): Promise<ProjectPushResult> => {
      return this.rpc.request<ProjectPushResult>('project.push', params)
    },
    diff: (params: ProjectDiffParams): Promise<ProjectDiffResult> => {
      return this.rpc.request<ProjectDiffResult>('project.diff', params)
    },
    commit: (params: ProjectCommitParams): Promise<ProjectCommitResult> => {
      return this.rpc.request<ProjectCommitResult>('project.commit', params)
    },
    register: (params: ProjectRegisterParams): Promise<ProjectRegisterResult> => {
      return this.rpc.request<ProjectRegisterResult>('project.register', params)
    },
    worktree: {
      list: (params: ProjectWorktreeListParams): Promise<ProjectWorktreeListResult> => {
        return this.rpc.request<ProjectWorktreeListResult>('project.worktree.list', params)
      },
      create: (params: ProjectWorktreeCreateParams): Promise<ProjectWorktreeCreateResult> => {
        return this.rpc.request<ProjectWorktreeCreateResult>('project.worktree.create', params, { timeoutMs: LONG_OPERATION_TIMEOUT_MS })
      },
      remove: (params: ProjectWorktreeRemoveParams): Promise<ProjectWorktreeRemoveResult> => {
        return this.rpc.request<ProjectWorktreeRemoveResult>('project.worktree.remove', params, { timeoutMs: LONG_OPERATION_TIMEOUT_MS })
      },
      merge: (params: ProjectWorktreeMergeParams): Promise<ProjectWorktreeMergeResult> => {
        return this.rpc.request<ProjectWorktreeMergeResult>('project.worktree.merge', params, { timeoutMs: LONG_OPERATION_TIMEOUT_MS })
      },
      rebase: (params: ProjectWorktreeRebaseParams): Promise<ProjectWorktreeRebaseResult> => {
        return this.rpc.request<ProjectWorktreeRebaseResult>('project.worktree.rebase', params, { timeoutMs: LONG_OPERATION_TIMEOUT_MS })
      },
    },
  }

  readonly workspaceVcs = {
    status: (params: WorkspaceVcsStatusParams = {}): Promise<WorkspaceVcsStatusResult> => {
      return this.rpc.request<WorkspaceVcsStatusResult>('workspace.vcs.status', params)
    },
    diff: (params: WorkspaceVcsDiffParams = {}): Promise<WorkspaceVcsDiffResult> => {
      return this.rpc.request<WorkspaceVcsDiffResult>('workspace.vcs.diff', params)
    },
    commit: (params: WorkspaceVcsCommitParams): Promise<WorkspaceVcsCommitResult> => {
      return this.rpc.request<WorkspaceVcsCommitResult>('workspace.vcs.commit', params)
    },
    push: (params: WorkspaceVcsPushParams = {}): Promise<WorkspaceVcsPushResult> => {
      return this.rpc.request<WorkspaceVcsPushResult>('workspace.vcs.push', params)
    },
    pull: (params: WorkspaceVcsPullParams = {}): Promise<WorkspaceVcsPullResult> => {
      return this.rpc.request<WorkspaceVcsPullResult>('workspace.vcs.pull', params)
    },
  }

  /** Run one daemon workspace sync round now; may wait for a round already in progress. */
  workspaceSync(params: WorkspaceSyncParams = {}): Promise<WorkspaceSyncResult> {
    return this.rpc.request<WorkspaceSyncResult>('workspace.sync', params, { timeoutMs: LONG_OPERATION_TIMEOUT_MS })
  }

  readonly workspaceDoc = {
    list: (params: WorkspaceDocListParams): Promise<WorkspaceDocListResult> => {
      return this.rpc.request<WorkspaceDocListResult>('workspace.doc.list', params)
    },
    read: (params: WorkspaceDocReadParams): Promise<WorkspaceDocReadResult> => {
      return this.rpc.request<WorkspaceDocReadResult>('workspace.doc.read', params)
    },
    create: (params: WorkspaceDocCreateParams): Promise<WorkspaceDocCreateResult> => {
      return this.rpc.request<WorkspaceDocCreateResult>('workspace.doc.create', params)
    },
    update: (params: WorkspaceDocUpdateParams): Promise<WorkspaceDocUpdateResult> => {
      return this.rpc.request<WorkspaceDocUpdateResult>('workspace.doc.update', params)
    },
    edit: (params: WorkspaceDocEditParams): Promise<WorkspaceDocUpdateResult> => {
      return this.rpc.request<WorkspaceDocUpdateResult>('workspace.doc.edit', params)
    },
    delete: (params: WorkspaceDocDeleteParams): Promise<WorkspaceDocDeleteResult> => {
      return this.rpc.request<WorkspaceDocDeleteResult>('workspace.doc.delete', params)
    },
  }

  constructor(rpc: WrenyardClientRpc, options: WrenyardClientOptions = {}) {
    this.rpc = rpc
    this.transport = options.transport
  }

  close(error = new Error('WrenyardClient closed')): void {
    this.rpc.close(error)
    void this.transport?.close?.()
  }

  dispose(error = new Error('WrenyardClient disposed')): void {
    this.rpc.dispose(error)
    void this.transport?.dispose?.()
  }
}
