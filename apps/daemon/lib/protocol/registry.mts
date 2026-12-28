import { ticketSessionMethods, type TicketSessionParams, type TicketSessionResults } from './methods/ticket-session.mts'
import { ticketMethods, type TicketParams, type TicketResults } from './methods/ticket.mts'
import type { BotAlertSettings, BotAlertUpdate } from '@wrenyard/protocol/agent'
import type { ModelSettingsSetParams, ModelSettingsSnapshot } from '@wrenyard/protocol'
import {
  modelSettingsGetSchema, modelSettingsResultSchema, modelSettingsSetSchema,
} from './methods/model-settings.mts'
import type { JsonSchema } from './jsonrpc.mts'
import type {
  WorkspaceSwitchParams,
  WorkspaceSwitchResult,
  WorkspaceSyncParams,
  WorkspaceSyncResult,
} from '@wrenyard/protocol/workspace'
import { workspaceSyncStatusSchema } from '@wrenyard/protocol/daemon'
export type {
  WorkspaceSwitchOutcome,
  WorkspaceSwitchParams,
  WorkspaceSwitchResult,
  WorkspaceSyncParams,
  WorkspaceSyncResult,
} from '@wrenyard/protocol/workspace'
import {
  sessionListParamsSchema, sessionListResultSchema,
  sessionSendParamsSchema, sessionSendResultSchema,
  sessionInterruptParamsSchema, sessionInterruptResultSchema,
  sessionEventsParamsSchema, sessionEventsResultSchema,
  sessionContextInspectParamsSchema, sessionContextInspectResultSchema,
  sessionMediaReadParamsSchema, sessionMediaReadResultSchema,
  sessionUpdateMetadataParamsSchema, sessionUpdateMetadataResultSchema,
  type SessionListParams, type SessionListResult,
  type SessionSendParams, type SessionSendResult,
  type SessionInterruptParams, type SessionInterruptResult,
  type SessionEventsParams, type SessionEventsResult,
  type SessionContextInspectParams, type SessionContextInspectResult,
  type SessionMediaReadParams, type SessionMediaReadResult,
  type SessionUpdateMetadataParams, type SessionUpdateMetadataResult,
} from './methods/session.mts'
export type {
  SessionListParams, SessionListResult,
  SessionSendParams, SessionSendResult,
  SessionInterruptParams, SessionInterruptResult,
  SessionEventsParams, SessionEventsResult,
  SessionContextInspectParams, SessionContextInspectResult,
  SessionMediaReadParams, SessionMediaReadResult,
  SessionUpdateMetadataParams, SessionUpdateMetadataResult,
} from './methods/session.mts'
import {
  pipelineListParamsSchema, pipelineListResultSchema,
  pipelineRunsParamsSchema, pipelineRunsResultSchema,
  pipelineLogsParamsSchema, pipelineLogsResultSchema,
  pipelineTriggerParamsSchema, pipelineTriggerResultSchema,
  pipelineStopParamsSchema, pipelineStopResultSchema,
  pipelineToggleParamsSchema, pipelineToggleResultSchema,
  type PipelineListParams, type PipelineListResult,
  type PipelineRunsParams, type PipelineRunsResult,
  type PipelineLogsParams, type PipelineLogsResult,
  type PipelineTriggerParams, type PipelineTriggerResult,
  type PipelineStopParams, type PipelineStopResult,
  type PipelineToggleParams, type PipelineToggleResult,
} from './methods/pipeline.mts'
export type {
  PipelineConfig, PipelineSummary, PipelineRunSummary, PipelineReviewVerdict,
  PipelineListParams, PipelineListResult,
  PipelineRunsParams, PipelineRunsResult,
  PipelineLogsParams, PipelineLogsResult,
  PipelineTriggerParams, PipelineTriggerResult,
  PipelineStopParams, PipelineStopResult,
  PipelineToggleParams, PipelineToggleResult,
} from './methods/pipeline.mts'
import {
  routineListParamsSchema, routineListResultSchema,
  routineCreateParamsSchema, routineCreateResultSchema,
  routineUpdateParamsSchema, routineUpdateResultSchema,
  routineRunParamsSchema, routineRunResultSchema,
  routineDeleteParamsSchema, routineDeleteResultSchema,
  routineHistoryParamsSchema, routineHistoryResultSchema,
  type RoutineListParams, type RoutineListResult,
  type RoutineCreateParams, type RoutineCreateResult,
  type RoutineUpdateParams, type RoutineUpdateResult,
  type RoutineRunParams, type RoutineRunResult,
  type RoutineDeleteParams, type RoutineDeleteResult,
  type RoutineHistoryParams, type RoutineHistoryResult,
} from './methods/routine.mts'
import {
  agentListParamsSchema, agentListResultSchema,
  agentPermissionsListResultSchema, agentPermissionUpdateParamsSchema, agentPermissionUpdateResultSchema,
  agentGetParamsSchema, agentGetResultSchema,
  agentCreateParamsSchema, agentCreateResultSchema,
  agentUpdateParamsSchema, agentUpdateResultSchema,
  agentDeleteParamsSchema, agentDeleteResultSchema,
  agentMemoryListParamsSchema, agentMemoryListResultSchema,
  agentEventsParamsSchema, agentEventsResultSchema,
  agentSearchMessagesParamsSchema, agentSearchMessagesResultSchema,
  agentWakeParamsSchema, agentWakeResultSchema,
  agentGroupEventsParamsSchema, agentGroupEventsResultSchema,
  agentGroupSendParamsSchema, agentGroupSendResultSchema,
  type AgentBotSummary,
  type AgentListParams, type AgentListResult,
  type AgentPermissionsListResult, type AgentPermissionUpdateParams, type AgentPermissionUpdateResult,
  type AgentGetParams, type AgentGetResult,
  type AgentCreateParams, type AgentCreateResult,
  type AgentUpdateParams, type AgentUpdateResult,
  type AgentDeleteParams, type AgentDeleteResult,
  type AgentMemoryListParams, type AgentMemoryListResult,
  type AgentEventsParams, type AgentEventsResult,
  type AgentSearchMessageMatch, type AgentSearchMessagesParams, type AgentSearchMessagesResult,
  type AgentWakeParams, type AgentWakeResult,
  type AgentGroupEventsParams, type AgentGroupEventsResult,
  type AgentGroupSendParams, type AgentGroupSendResult,
  type BotAvatarColor, type BotAvatarConfig, type BotAvatarShape,
  type GroupMessage,
} from './methods/agent.mts'
export type {
  AgentBotSummary,
  AgentListParams, AgentListResult,
  AgentGetParams, AgentGetResult,
  AgentCreateParams, AgentCreateResult,
  AgentUpdateParams, AgentUpdateResult,
  AgentDeleteParams, AgentDeleteResult,
  AgentMemoryListParams, AgentMemoryListResult,
  AgentEventsParams, AgentEventsResult,
  AgentSearchMessageMatch, AgentSearchMessagesParams, AgentSearchMessagesResult,
  AgentWakeParams, AgentWakeResult,
  AgentGroupEventsParams, AgentGroupEventsResult,
  AgentGroupSendParams, AgentGroupSendResult,
  BotAvatarColor, BotAvatarConfig, BotAvatarShape,
  GroupMessage,
} from './methods/agent.mts'
import {
  barkTestSchema, botAlertSettingsSchema, botAlertUpdateSchema,
  connectorDeleteParamsSchema, connectorDeleteResultSchema,
  connectorListParamsSchema, connectorListResultSchema,
  connectorSaveParamsSchema, connectorSaveResultSchema,
  connectorSetEnabledParamsSchema, connectorSetEnabledResultSchema,
  connectorTestParamsSchema, connectorTestResultSchema,
  type ConnectorDeleteParams, type ConnectorDeleteResult,
  type ConnectorListParams, type ConnectorListResult,
  type ConnectorSaveParams, type ConnectorSaveResult,
  type ConnectorSetEnabledParams, type ConnectorSetEnabledResult,
  type ConnectorTestParams, type ConnectorTestResult,
} from './methods/connector.mts'
export type {
  ConnectorDeleteParams, ConnectorDeleteResult,
  ConnectorListParams, ConnectorListResult,
  ConnectorSaveParams, ConnectorSaveResult,
  ConnectorSetEnabledParams, ConnectorSetEnabledResult,
  ConnectorTestParams, ConnectorTestResult,
} from './methods/connector.mts'
export type {
  RoutineState, RoutineRecord,
  RoutineRunStatus, RoutineRunTrigger, RoutineRunRecord,
  RoutineListParams, RoutineListResult,
  RoutineCreateParams, RoutineCreateResult,
  RoutineUpdateParams, RoutineUpdateResult,
  RoutineRunParams, RoutineRunResult,
  RoutineDeleteParams, RoutineDeleteResult,
  RoutineHistoryParams, RoutineHistoryResult,
} from './methods/routine.mts'
import {
  daemonShutdownParamsSchema,
  daemonShutdownResultSchema,
  daemonStatusParamsSchema,
  daemonStatusResultSchema,
  updateStatusParamsSchema,
  updateStatusResultSchema,
  type UpdateStatusParams,
  type UpdateStatusResult,
  type DaemonShutdownParams,
  type DaemonShutdownResult,
  type DaemonStatusParams,
  type DaemonStatusResult,
} from './methods/daemon.mts'
import {
  eventListParamsSchema,
  eventListResultSchema,
  type EventListParams,
  type EventListResult,
} from './methods/event.mts'
import {
  healthPingParamsSchema,
  healthPingResultSchema,
  type HealthPingParams,
  type HealthPingResult,
} from './methods/health.mts'
import {
  gatewayConnectionParamsSchema,
  gatewayConnectionResultSchema,
  gatewaySettingsParamsSchema,
  gatewaySettingsResultSchema,
  gatewaySettingsSaveParamsSchema,
  gatewaySettingsSaveResultSchema,
  gatewayHealthParamsSchema,
  gatewayHealthResultSchema,
  type GatewayConnectionParams,
  type GatewayConnectionResult,
  type GatewaySettingsParams,
  type GatewaySettingsResult,
  type GatewaySettingsSaveParams,
  type GatewaySettingsSaveResult,
  type GatewayHealthParams,
  type GatewayHealthResult,
} from './methods/gateway.mts'
export type {
  GatewayConnectionParams,
  GatewayConnectionResult,
  GatewaySettingsParams,
  GatewaySettingsResult,
  GatewaySettingsSaveParams,
  GatewaySettingsSaveResult,
  GatewayHealthParams,
  GatewayHealthResult,
} from './methods/gateway.mts'
import {
  providerConfigureParamsSchema,
  providerConfigureResultSchema,
  providerListParamsSchema,
  providerListResultSchema,
  providerQuotaParamsSchema,
  providerQuotaResultSchema,
  providerSignInParamsSchema,
  providerSignInResultSchema,
  type ProviderConfigureParams,
  type ProviderConfigureResult,
  type ProviderListParams,
  type ProviderListResult,
  type ProviderQuotaParams,
  type ProviderQuotaResult,
  type ProviderSignInParams,
  type ProviderSignInResult,
} from './methods/provider.mts'
export type { ProviderConfigureParams, ProviderConfigureResult, ProviderListParams, ProviderListResult, ProviderQuotaParams, ProviderQuotaResult, ProviderSignInParams, ProviderSignInResult } from './methods/provider.mts'
import {
  projectCatalogParamsSchema,
  projectCatalogResultSchema,
  projectCommitParamsSchema,
  projectCommitResultSchema,
  projectDeliverySettingsResultSchema,
  projectDescribeParamsSchema,
  projectDescribeResultSchema,
  projectDiffParamsSchema,
  projectDiffResultSchema,
  projectListParamsSchema,
  projectListResultSchema,
  projectPullParamsSchema,
  projectPullResultSchema,
  projectPushParamsSchema,
  projectPushResultSchema,
  projectProbeParamsSchema,
  projectProbeResultSchema,
  projectRegisterParamsSchema,
  projectRegisterResultSchema,
  projectStatusParamsSchema,
  projectStatusResultSchema,
  projectWorktreeCreateParamsSchema,
  projectWorktreeCreateResultSchema,
  projectWorktreeListParamsSchema,
  projectWorktreeListResultSchema,
  projectWorktreeMergeParamsSchema,
  projectWorktreeMergeResultSchema,
  projectWorktreeRebaseParamsSchema,
  projectWorktreeRebaseResultSchema,
  projectWorktreeRemoveParamsSchema,
  projectWorktreeRemoveResultSchema,
  type ProjectCatalogParams,
  type ProjectCommitParams,
  type ProjectCommitResult,
  type ProjectDescribeParams,
  type ProjectDescribeResult,
  type ProjectDiffParams,
  type ProjectDiffResult,
  type ProjectListParams,
  type ProjectListResult,
  type ProjectPullParams,
  type ProjectPullResult,
  type ProjectPushParams,
  type ProjectPushResult,
  type ProjectProbeParams,
  type ProjectProbeResult,
  type ProjectRegisterParams,
  type ProjectRegisterResult,
  type ProjectStatusParams,
  type ProjectStatusResult,
  type ProjectWorktreeCreateParams,
  type ProjectWorktreeCreateResult,
  type ProjectWorktreeListParams,
  type ProjectWorktreeListResult,
  type ProjectWorktreeMergeParams,
  type ProjectWorktreeMergeResult,
  type ProjectWorktreeRebaseParams,
  type ProjectWorktreeRebaseResult,
  type ProjectWorktreeRemoveParams,
  type ProjectWorktreeRemoveResult,
} from './methods/project.mts'
import type { ProjectCatalogResult, ProjectDeliverySettingsResult } from '@wrenyard/protocol/project'
import {
  projectCommitLogParamsSchema,
  projectCommitLogResultSchema,
  type ProjectCommitLogParams,
  type ProjectCommitLogResult,
} from './methods/project.mts'
import {
  workspaceDocListParamsSchema,
  workspaceDocListResultSchema,
  workspaceDocReadParamsSchema,
  workspaceDocReadResultSchema,
  workspaceDocCreateParamsSchema,
  workspaceDocCreateResultSchema,
  workspaceDocUpdateParamsSchema,
  workspaceDocUpdateResultSchema,
  workspaceDocEditParamsSchema,
  workspaceDocDeleteParamsSchema,
  workspaceDocDeleteResultSchema,
  type WorkspaceDocListParams,
  type WorkspaceDocListResult,
  type WorkspaceDocReadParams,
  type WorkspaceDocReadResult,
  type WorkspaceDocCreateParams,
  type WorkspaceDocCreateResult,
  type WorkspaceDocUpdateParams,
  type WorkspaceDocUpdateResult,
  type WorkspaceDocEditParams,
  type WorkspaceDocDeleteParams,
  type WorkspaceDocDeleteResult,
} from './methods/workspace-doc.mts'
import {
  channelCreateParamsSchema, channelCreateResultSchema,
  channelListParamsSchema, channelListResultSchema,
  channelReadMarkParamsSchema, channelReadMarkResultSchema,
  channelGetParamsSchema, channelGetResultSchema,
  channelUpdateParamsSchema, channelUpdateResultSchema,
  channelAttachmentUploadParamsSchema, channelAttachmentUploadResultSchema,
  channelMessagePostParamsSchema, channelMessagePostResultSchema,
  channelMessageListParamsSchema, channelMessageListResultSchema,
  channelThreadReplyParamsSchema, channelThreadReplyResultSchema,
  channelThreadListParamsSchema, channelThreadListResultSchema,
  channelCardActionParamsSchema, channelCardActionResultSchema,
  channelCardPostParamsSchema, channelCardPostResultSchema,
  type ChannelCreateParams, type ChannelCreateResult,
  type ChannelListParams, type ChannelListResult,
  type ChannelReadMarkParams, type ChannelReadMarkResult,
  type ChannelGetParams, type ChannelGetResult,
  type ChannelUpdateParams, type ChannelUpdateResult,
  type ChannelAttachmentUploadParams, type ChannelAttachmentUploadResult,
  type ChannelMessagePostParams, type ChannelMessagePostResult,
  type ChannelMessageListParams, type ChannelMessageListResult,
  type ChannelThreadReplyParams, type ChannelThreadReplyResult,
  type ChannelThreadListParams, type ChannelThreadListResult,
  type ChannelCardActionParams, type ChannelCardActionResult,
  type ChannelCardPostParams, type ChannelCardPostResult,
} from './methods/channel.mts'
export type {
  ChannelRecord, ChannelMessage, ChannelAuthorKind, ChannelThreadSummary, RichCardKind, RichCardPayload,
  ChannelCreateParams, ChannelCreateResult,
  ChannelListParams, ChannelListResult,
  ChannelReadMarkParams, ChannelReadMarkResult,
  ChannelGetParams, ChannelGetResult,
  ChannelUpdateParams, ChannelUpdateResult,
  ChannelAttachmentUploadParams, ChannelAttachmentUploadResult,
  ChannelMessagePostParams, ChannelMessagePostResult,
  ChannelMessageListParams, ChannelMessageListResult,
  ChannelThreadReplyParams, ChannelThreadReplyResult,
  ChannelThreadListParams, ChannelThreadListResult,
  ChannelCardActionParams, ChannelCardActionResult,
  ChannelCardPostParams, ChannelCardPostResult,
} from './methods/channel.mts'
import {
  workspaceVcsStatusParamsSchema,
  workspaceVcsStatusResultSchema,
  workspaceVcsDiffParamsSchema,
  workspaceVcsDiffResultSchema,
  workspaceVcsCommitParamsSchema,
  workspaceVcsCommitResultSchema,
  workspaceVcsPushParamsSchema,
  workspaceVcsPushResultSchema,
  workspaceVcsPullParamsSchema,
  workspaceVcsPullResultSchema,
  type WorkspaceVcsStatusParams,
  type WorkspaceVcsStatusResult,
  type WorkspaceVcsDiffParams,
  type WorkspaceVcsDiffResult,
  type WorkspaceVcsCommitParams,
  type WorkspaceVcsCommitResult,
  type WorkspaceVcsPushParams,
  type WorkspaceVcsPushResult,
  type WorkspaceVcsPullParams,
  type WorkspaceVcsPullResult,
} from './methods/workspace-vcs.mts'
export type {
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
} from './methods/workspace-vcs.mts'
import {
  storageUsageParamsSchema,
  storageUsageResultSchema,
  storageCleanupPreviewParamsSchema,
  storageCleanupPreviewResultSchema,
  storageCleanupRunParamsSchema,
  storageCleanupRunResultSchema,
  type StorageUsageParams,
  type StorageUsageResult,
  type CleanupPreviewParams,
  type CleanupPreviewResult,
  type CleanupRunParams,
  type CleanupRunResult,
} from './methods/storage.mts'

export type {
  StorageCategoryId,
  StorageCategoryUsage,
  StorageDeviceIdentity,
  StorageRootInfo,
  StorageUsageParams,
  StorageUsageResult,
  StorageUsageSnapshot,
  StorageUsageStatus,
  StorageCleanupCategoryId,
  StorageCleanupCategoryPolicy,
  StorageCleanupCategorySummary,
  StorageCleanupOutcome,
  StorageCleanupOutcomeStatus,
  StorageCleanupPathEvidence,
  StorageCleanupPolicy,
  StorageCleanupRunRecord,
  CleanupPreviewParams,
  CleanupPreviewResult,
  CleanupRunParams,
  CleanupRunResult,
} from './methods/storage.mts'

export type {
  DaemonShutdownParams,
  DaemonShutdownResult,
  DaemonStatusParams,
  DaemonStatusResult,
} from './methods/daemon.mts'
export type {
  EventListParams,
  EventListResult,
} from './methods/event.mts'
export type {
  HealthPingParams,
  HealthPingResult,
} from './methods/health.mts'
export type {
  ProjectCommitLogParams,
  ProjectCommitLogResult,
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
  ProjectProbeParams,
  ProjectProbeResult,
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
} from './methods/project.mts'
export type {
  WorkspaceDocKind,
  WorkspaceDocEntry,
  WorkspaceDocEdit,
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
} from './methods/workspace-doc.mts'
export {
  workspaceDocListParamsSchema,
  workspaceDocListResultSchema,
  workspaceDocReadParamsSchema,
  workspaceDocReadResultSchema,
  workspaceDocCreateParamsSchema,
  workspaceDocCreateResultSchema,
  workspaceDocUpdateParamsSchema,
  workspaceDocUpdateResultSchema,
  workspaceDocEditParamsSchema,
  workspaceDocDeleteParamsSchema,
  workspaceDocDeleteResultSchema,
} from './methods/workspace-doc.mts'

// ── workspace.switch ──────────────────────────────────────────────────
// The daemon-owned idle-only workspace hot switch. Its wire types live in
// @wrenyard/protocol/workspace next to the workspace.doc.* / workspace.vcs.*
// types; only the JSON schemas remain declared here.

export const workspaceSwitchParamsSchema = {
  type: 'object',
  required: ['root'],
  properties: {
    root: { type: 'string', minLength: 1, description: 'Workspace root to switch the daemon to.' },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const workspaceSwitchResultSchema = {
  type: 'object',
  required: ['ok', 'outcome'],
  properties: {
    ok: { type: 'boolean' },
    outcome: {
      enum: ['switched', 'busy', 'invalid', 'shutting_down', 'pinned', 'unavailable', 'error'],
      description: 'Closed outcome of the switch request.',
    },
    workspace_root: { type: 'string', description: 'Canonical workspace root in effect after a successful switch.' },
    message: { type: 'string', description: 'Reason a switch was refused.' },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

// ── workspace.sync ────────────────────────────────────────────────────

export const workspaceSyncParamsSchema = {
  type: 'object',
  additionalProperties: false,
} as const satisfies JsonSchema

export const workspaceSyncResultSchema = workspaceSyncStatusSchema

export interface MethodSchema<TParams = unknown, TResult = unknown> {
  params: JsonSchema
  result: JsonSchema
  /** Short, factual description of what the method does and its safety rules. */
  description?: string
  _params?: TParams
  _result?: TResult
}

export interface WrenyardMethodParams extends TicketParams, TicketSessionParams {
  'daemon.shutdown': DaemonShutdownParams
  'update.status': UpdateStatusParams
  'daemon.status': DaemonStatusParams
  'health.ping': HealthPingParams
  'gateway.connection': GatewayConnectionParams
  'gateway.settings': GatewaySettingsParams
  'config.models.get': { refresh?: boolean }
  'config.models.set': ModelSettingsSetParams
  'gateway.settings.save': GatewaySettingsSaveParams
  'gateway.health': GatewayHealthParams
  'provider.list': ProviderListParams
  'provider.configure': ProviderConfigureParams
  'provider.quota': ProviderQuotaParams
  'provider.signIn': ProviderSignInParams
  'event.list': EventListParams
  'storage.usage': StorageUsageParams
  'storage.cleanup.preview': CleanupPreviewParams
  'storage.cleanup.run': CleanupRunParams
  'project.list': ProjectListParams
  'project.catalog': ProjectCatalogParams
  'project.deliverySettings': ProjectListParams
  'project.describe': ProjectDescribeParams
  'project.status': ProjectStatusParams
  'project.pull': ProjectPullParams
  'project.push': ProjectPushParams
  'project.diff': ProjectDiffParams
  'project.commit': ProjectCommitParams
  'project.worktree.list': ProjectWorktreeListParams
  'project.worktree.create': ProjectWorktreeCreateParams
  'project.worktree.remove': ProjectWorktreeRemoveParams
  'project.worktree.merge': ProjectWorktreeMergeParams
  'project.worktree.rebase': ProjectWorktreeRebaseParams
  'project.commitLog': ProjectCommitLogParams
  'project.probe': ProjectProbeParams
  'project.add': ProjectProbeResult
  'project.register': ProjectRegisterParams
  'workspace.doc.list': WorkspaceDocListParams
  'workspace.doc.read': WorkspaceDocReadParams
  'workspace.doc.create': WorkspaceDocCreateParams
  'workspace.doc.update': WorkspaceDocUpdateParams
  'workspace.doc.edit': WorkspaceDocEditParams
  'workspace.doc.delete': WorkspaceDocDeleteParams
  'workspace.vcs.status': WorkspaceVcsStatusParams
  'workspace.vcs.diff': WorkspaceVcsDiffParams
  'workspace.vcs.commit': WorkspaceVcsCommitParams
  'workspace.vcs.push': WorkspaceVcsPushParams
  'workspace.vcs.pull': WorkspaceVcsPullParams
  'workspace.switch': WorkspaceSwitchParams
  'workspace.sync': WorkspaceSyncParams
  'session.list': SessionListParams
  'session.send': SessionSendParams
  'session.interrupt': SessionInterruptParams
  'session.events': SessionEventsParams
  'session.context.inspect': SessionContextInspectParams
  'session.media.read': SessionMediaReadParams
  'session.updateMetadata': SessionUpdateMetadataParams
  'routine.list': RoutineListParams
  'routine.create': RoutineCreateParams
  'routine.update': RoutineUpdateParams
  'routine.run': RoutineRunParams
  'routine.delete': RoutineDeleteParams
  'routine.history': RoutineHistoryParams
  'agent.list': AgentListParams
  'agent.permissions.list': AgentListParams
  'agent.permissions.update': AgentPermissionUpdateParams
  'agent.get': AgentGetParams
  'agent.create': AgentCreateParams
  'agent.update': AgentUpdateParams
  'agent.delete': AgentDeleteParams
  'agent.memory.list': AgentMemoryListParams
  'agent.events': AgentEventsParams
  'agent.searchMessages': AgentSearchMessagesParams
  'agent.wake': AgentWakeParams
  'agent.group.events': AgentGroupEventsParams
  'agent.group.send': AgentGroupSendParams
  'channel.create': ChannelCreateParams
  'channel.list': ChannelListParams
  'channel.read.mark': ChannelReadMarkParams
  'channel.get': ChannelGetParams
  'channel.update': ChannelUpdateParams
  'channel.attachment.upload': ChannelAttachmentUploadParams
  'channel.message.post': ChannelMessagePostParams
  'channel.message.list': ChannelMessageListParams
  'channel.thread.reply': ChannelThreadReplyParams
  'channel.thread.list': ChannelThreadListParams
  'channel.card.action': ChannelCardActionParams
  'channel.card.post': ChannelCardPostParams
  'agent.alerts.get': Record<string, never>
  'agent.alerts.set': BotAlertUpdate
  'agent.alerts.testBark': { url?: string }
  'connector.list': ConnectorListParams
  'connector.save': ConnectorSaveParams
  'connector.setEnabled': ConnectorSetEnabledParams
  'connector.delete': ConnectorDeleteParams
  'connector.test': ConnectorTestParams
  'pipeline.list': PipelineListParams
  'pipeline.runs': PipelineRunsParams
  'pipeline.logs': PipelineLogsParams
  'pipeline.trigger': PipelineTriggerParams
  'pipeline.stop': PipelineStopParams
  'pipeline.toggle': PipelineToggleParams
}

export interface WrenyardMethodResults extends TicketResults, TicketSessionResults {
  'daemon.shutdown': DaemonShutdownResult
  'update.status': UpdateStatusResult
  'daemon.status': DaemonStatusResult
  'health.ping': HealthPingResult
  'gateway.connection': GatewayConnectionResult
  'gateway.settings': GatewaySettingsResult
  'config.models.get': ModelSettingsSnapshot
  'config.models.set': ModelSettingsSnapshot
  'gateway.settings.save': GatewaySettingsSaveResult
  'gateway.health': GatewayHealthResult
  'provider.list': ProviderListResult
  'provider.configure': ProviderConfigureResult
  'provider.quota': ProviderQuotaResult
  'provider.signIn': ProviderSignInResult
  'event.list': EventListResult
  'storage.usage': StorageUsageResult
  'storage.cleanup.preview': CleanupPreviewResult
  'storage.cleanup.run': CleanupRunResult
  'project.list': ProjectListResult
  'project.catalog': ProjectCatalogResult
  'project.deliverySettings': ProjectDeliverySettingsResult
  'project.describe': ProjectDescribeResult
  'project.status': ProjectStatusResult
  'project.pull': ProjectPullResult
  'project.push': ProjectPushResult
  'project.diff': ProjectDiffResult
  'project.commit': ProjectCommitResult
  'project.worktree.list': ProjectWorktreeListResult
  'project.worktree.create': ProjectWorktreeCreateResult
  'project.worktree.remove': ProjectWorktreeRemoveResult
  'project.worktree.merge': ProjectWorktreeMergeResult
  'project.worktree.rebase': ProjectWorktreeRebaseResult
  'project.commitLog': ProjectCommitLogResult
  'project.probe': ProjectProbeResult
  'project.add': ProjectRegisterResult
  'project.register': ProjectRegisterResult
  'workspace.doc.list': WorkspaceDocListResult
  'workspace.doc.read': WorkspaceDocReadResult
  'workspace.doc.create': WorkspaceDocCreateResult
  'workspace.doc.update': WorkspaceDocUpdateResult
  'workspace.doc.edit': WorkspaceDocUpdateResult
  'workspace.doc.delete': WorkspaceDocDeleteResult
  'workspace.vcs.status': WorkspaceVcsStatusResult
  'workspace.vcs.diff': WorkspaceVcsDiffResult
  'workspace.vcs.commit': WorkspaceVcsCommitResult
  'workspace.vcs.push': WorkspaceVcsPushResult
  'workspace.vcs.pull': WorkspaceVcsPullResult
  'workspace.switch': WorkspaceSwitchResult
  'workspace.sync': WorkspaceSyncResult
  'session.list': SessionListResult
  'session.send': SessionSendResult
  'session.interrupt': SessionInterruptResult
  'session.events': SessionEventsResult
  'session.context.inspect': SessionContextInspectResult
  'session.media.read': SessionMediaReadResult
  'session.updateMetadata': SessionUpdateMetadataResult
  'routine.list': RoutineListResult
  'routine.create': RoutineCreateResult
  'routine.update': RoutineUpdateResult
  'routine.run': RoutineRunResult
  'routine.delete': RoutineDeleteResult
  'routine.history': RoutineHistoryResult
  'agent.list': AgentListResult
  'agent.permissions.list': AgentPermissionsListResult
  'agent.permissions.update': AgentPermissionUpdateResult
  'agent.get': AgentGetResult
  'agent.create': AgentCreateResult
  'agent.update': AgentUpdateResult
  'agent.delete': AgentDeleteResult
  'agent.memory.list': AgentMemoryListResult
  'agent.events': AgentEventsResult
  'agent.searchMessages': AgentSearchMessagesResult
  'agent.wake': AgentWakeResult
  'agent.group.events': AgentGroupEventsResult
  'agent.group.send': AgentGroupSendResult
  'channel.create': ChannelCreateResult
  'channel.list': ChannelListResult
  'channel.read.mark': ChannelReadMarkResult
  'channel.get': ChannelGetResult
  'channel.update': ChannelUpdateResult
  'channel.attachment.upload': ChannelAttachmentUploadResult
  'channel.message.post': ChannelMessagePostResult
  'channel.message.list': ChannelMessageListResult
  'channel.thread.reply': ChannelThreadReplyResult
  'channel.thread.list': ChannelThreadListResult
  'channel.card.action': ChannelCardActionResult
  'channel.card.post': ChannelCardPostResult
  'agent.alerts.get': BotAlertSettings
  'agent.alerts.set': BotAlertSettings
  'agent.alerts.testBark': { sent: true }
  'connector.list': ConnectorListResult
  'connector.save': ConnectorSaveResult
  'connector.setEnabled': ConnectorSetEnabledResult
  'connector.delete': ConnectorDeleteResult
  'connector.test': ConnectorTestResult
  'pipeline.list': PipelineListResult
  'pipeline.runs': PipelineRunsResult
  'pipeline.logs': PipelineLogsResult
  'pipeline.trigger': PipelineTriggerResult
  'pipeline.stop': PipelineStopResult
  'pipeline.toggle': PipelineToggleResult
}

export type WrenyardMethod = keyof WrenyardMethodParams & keyof WrenyardMethodResults
export type MethodParams<TMethod extends WrenyardMethod> = WrenyardMethodParams[TMethod]
export type MethodResult<TMethod extends WrenyardMethod> = WrenyardMethodResults[TMethod]

export const methodRegistry: {
  readonly [TMethod in WrenyardMethod]: MethodSchema<MethodParams<TMethod>, MethodResult<TMethod>>
} = {
  ...ticketMethods,
  ...ticketSessionMethods,
  'daemon.shutdown': {
    params: daemonShutdownParamsSchema,
    result: daemonShutdownResultSchema,
  },
  'update.status': { params: updateStatusParamsSchema, result: updateStatusResultSchema },
  'daemon.status': {
    params: daemonStatusParamsSchema,
    result: daemonStatusResultSchema,
  },
  'health.ping': {
    params: healthPingParamsSchema,
    result: healthPingResultSchema,
  },
  'gateway.connection': {
    params: gatewayConnectionParamsSchema,
    result: gatewayConnectionResultSchema,
  },
  'config.models.get': {
    params: modelSettingsGetSchema,
    result: modelSettingsResultSchema,
  },
  'config.models.set': {
    params: modelSettingsSetSchema,
    result: modelSettingsResultSchema,
  },
  'gateway.settings': {
    params: gatewaySettingsParamsSchema,
    result: gatewaySettingsResultSchema,
    description: 'Read the configured worker model over IPC. An empty result follows the local Pi default.',
  },
  'gateway.settings.save': {
    params: gatewaySettingsSaveParamsSchema,
    result: gatewaySettingsSaveResultSchema,
    description: 'Retired. Configure providers and authentication in Pi.',
  },
  'gateway.health': {
    params: gatewayHealthParamsSchema,
    result: gatewayHealthResultSchema,
    description: 'Read passive per-route gateway health statistics from recent traffic. IPC-only; observational and never changes route state or admission.',
  },
  'provider.list': {
    params: providerListParamsSchema,
    result: providerListResultSchema,
  },
  'provider.configure': {
    params: providerConfigureParamsSchema,
    result: providerConfigureResultSchema,
  },
  'provider.quota': {
    params: providerQuotaParamsSchema,
    result: providerQuotaResultSchema,
  },
  'provider.signIn': {
    params: providerSignInParamsSchema,
    result: providerSignInResultSchema,
  },
  'event.list': {
    params: eventListParamsSchema,
    result: eventListResultSchema,
  },
  'storage.usage': {
    params: storageUsageParamsSchema,
    result: storageUsageResultSchema,
    description: 'Read-only WY data directory usage snapshot',
  },
  'storage.cleanup.preview': {
    params: storageCleanupPreviewParamsSchema,
    result: storageCleanupPreviewResultSchema,
    description: 'Read-only preview of eligible managed-artifact cleanup',
  },
  'storage.cleanup.run': {
    params: storageCleanupRunParamsSchema,
    result: storageCleanupRunResultSchema,
    description: 'Execute eligible managed-artifact cleanup',
  },
  'project.list': {
    params: projectListParamsSchema,
    result: projectListResultSchema,
  },
  'project.catalog': {
    params: projectCatalogParamsSchema,
    result: projectCatalogResultSchema,
  },
  'project.deliverySettings': {
    params: projectListParamsSchema,
    result: projectDeliverySettingsResultSchema,
    description: 'Read delivery branch settings for all registered projects, regardless of local checkout availability.',
  },
  'project.describe': {
    params: projectDescribeParamsSchema,
    result: projectDescribeResultSchema,
  },
  'project.status': {
    params: projectStatusParamsSchema,
    result: projectStatusResultSchema,
    description: 'Read-only status of a project checkout and its worktrees. Never fetches, pulls, commits, or changes files.',
  },
  'project.pull': {
    params: projectPullParamsSchema,
    result: projectPullResultSchema,
    description: 'Fast-forward only pull of the current branch from origin. Refuses when the tree is dirty or the branch has diverged; never merges or rebases.',
  },
  'project.push': {
    params: projectPushParamsSchema,
    result: projectPushResultSchema,
    description: 'Push the current branch to origin only. Requires a clean working tree and never pushes to any other remote or with force.',
  },
  'project.diff': {
    params: projectDiffParamsSchema,
    result: projectDiffResultSchema,
    description: 'Read-only working-tree diff of a project or worktree checkout, optionally limited to paths or the staged index. Changes nothing.',
  },
  'project.commit': {
    params: projectCommitParamsSchema,
    result: projectCommitResultSchema,
    description: 'Commit exactly the listed files in a project or worktree checkout. Refuses with file_unchanged, foreign_staged, or staged_mismatch when the staged set does not match the requested files.',
  },
  'project.worktree.list': {
    params: projectWorktreeListParamsSchema,
    result: projectWorktreeListResultSchema,
    description: 'List the managed git worktrees of one project. Read-only.',
  },
  'project.worktree.create': {
    params: projectWorktreeCreateParamsSchema,
    result: projectWorktreeCreateResultSchema,
    description: 'Create a managed git worktree for one project on a new or existing branch.',
  },
  'project.worktree.remove': {
    params: projectWorktreeRemoveParamsSchema,
    result: projectWorktreeRemoveResultSchema,
    description: 'Remove a managed git worktree without merging its branch.',
  },
  'project.worktree.merge': {
    params: projectWorktreeMergeParamsSchema,
    result: projectWorktreeMergeResultSchema,
    description: 'Rebase a clean worktree onto its target branch, fast-forward the target, then remove the worktree. Refuses on a dirty worktree, a diverged or stale target, or a non-fast-forward merge.',
  },
  'project.worktree.rebase': {
    params: projectWorktreeRebaseParamsSchema,
    result: projectWorktreeRebaseResultSchema,
    description: 'Rebase a clean worktree onto its target branch in the worktree only. Never touches the base checkout or the target branch; on conflict it aborts the rebase and reports the conflicting paths and the target commits that touched them.',
  },
  'project.commitLog': {
    params: projectCommitLogParamsSchema,
    result: projectCommitLogResultSchema,
  },
  'project.probe': {
    params: projectProbeParamsSchema,
    result: projectProbeResultSchema,
    description: 'Inspect a local Git root and suggest a project name, default local branch and delivery checks without writing files.',
  },
  'project.add': {
    params: projectProbeResultSchema,
    result: projectRegisterResultSchema,
    description: 'Verify the Git root and register the confirmed project settings.',
  },
  'project.register': {
    params: projectRegisterParamsSchema,
    result: projectRegisterResultSchema,
    description: "Register a project by writing projects/<id>/<last segment>.wyproj. The id is '/'-separated segments matching [A-Za-z0-9._-] and may be nested such as gol/arts; the command refuses an id that already exists, whether as a .wyproj or as a legacy .fmproj. When omitted, the git remote and default branch are detected from the checkout.",
  },
  'workspace.doc.list': {
    params: workspaceDocListParamsSchema,
    result: workspaceDocListResultSchema,
    description: 'List the documents of one registered project, optionally limited to one kind, sorted by kind then name. Root library documents whose frontmatter projects includes the project are merged with the transitional projects/<project>/docs directory; a root document wins over a transitional document of the same name, and every entry carries its workspace-relative path. Read-only.',
  },
  'workspace.doc.read': {
    params: workspaceDocReadParamsSchema,
    result: workspaceDocReadResultSchema,
    description: 'Read one ordinary project document by project/kind/name, trying the root library document that declares the project first and the transitional projects/<project>/docs directory next, or the existing registered project AGENTS.md by project/id: "AGENTS.md". Returns a version token for update or edit. Read-only.',
  },
  'workspace.doc.create': {
    params: workspaceDocCreateParamsSchema,
    result: workspaceDocCreateResultSchema,
    description: 'Create one document in the root library docs/<kind directory>/<today>/<slug>.md for a registered project. name is a short lowercase slug and the date prefix is added automatically. The frontmatter declares the project: added when the content has none, otherwise the project joins the existing projects and every other key survives. Refuses with exists when the document already exists, bad_name when name is not a short lowercase slug, unknown_project when the project is not registered, bad_kind when the kind is not spec, report or handoff and bad_frontmatter when the content has frontmatter that is not a readable YAML mapping.',
  },
  'workspace.doc.update': {
    params: workspaceDocUpdateParamsSchema,
    result: workspaceDocUpdateResultSchema,
    description: 'Overwrite an existing ordinary project document or the existing registered project AGENTS.md addressed by id: "AGENTS.md". base_version comes from doc.read; stale versions conflict. A root library document must keep the project in its frontmatter projects or the update is refused with bad_frontmatter.',
  },
  'workspace.doc.edit': {
    params: workspaceDocEditParamsSchema,
    result: workspaceDocUpdateResultSchema,
    description: 'Apply ordered unique literal edits to an existing ordinary project document or the existing registered project AGENTS.md addressed by id: "AGENTS.md". Ordinary base_version is optional; AGENTS.md requires it and nonempty edits/old text. A root library document must keep the project in its frontmatter projects or the edit is refused with bad_frontmatter.',
  },
  'workspace.doc.delete': {
    params: workspaceDocDeleteParamsSchema,
    result: workspaceDocDeleteResultSchema,
    description: "Delete exactly one document of a registered project. name is a full name returned by workspace.doc.list or workspace.doc.create and base_version comes from workspace.doc.read, so a document changed since it was read is not deleted. Refuses with missing when the document does not exist, not_a_file when it is not a regular document, and conflict when base_version no longer matches.",
  },
  'workspace.vcs.status': {
    params: workspaceVcsStatusParamsSchema,
    result: workspaceVcsStatusResultSchema,
    description: "Read-only working-tree status of the workspace's own git repository. Operates only on the workspace's own git repository and refuses with workspace_not_repository otherwise. Changes nothing.",
  },
  'workspace.vcs.diff': {
    params: workspaceVcsDiffParamsSchema,
    result: workspaceVcsDiffResultSchema,
    description: "Read-only working-tree diff of the workspace's own git repository, optionally limited to paths or the staged index. Operates only on the workspace's own git repository and refuses with workspace_not_repository otherwise. Changes nothing.",
  },
  'workspace.vcs.commit': {
    params: workspaceVcsCommitParamsSchema,
    result: workspaceVcsCommitResultSchema,
    description: "Commit exactly the listed files in the workspace's own git repository. Only the listed files are staged and committed; it refuses with file_unchanged, foreign_staged or staged_mismatch when the staged set does not match. Operates only on the workspace's own git repository and refuses with workspace_not_repository otherwise.",
  },
  'workspace.vcs.push': {
    params: workspaceVcsPushParamsSchema,
    result: workspaceVcsPushResultSchema,
    description: "Push the current branch to origin only in the workspace's own git repository. Pushes only to origin on the current branch, never force and never with tags, and the workspace repository may hold uncommitted files. Operates only on the workspace's own git repository and refuses with workspace_not_repository otherwise.",
  },
  'workspace.vcs.pull': {
    params: workspaceVcsPullParamsSchema,
    result: workspaceVcsPullResultSchema,
    description: "Fast-forward only pull of the current branch from origin in the workspace's own git repository. The pull requires a clean tree and never merges or rebases. Operates only on the workspace's own git repository and refuses with workspace_not_repository otherwise.",
  },
  'workspace.switch': {
    params: workspaceSwitchParamsSchema,
    result: workspaceSwitchResultSchema,
    description: 'Idle-only workspace hot switch. Rebinds every daemon workspace-scoped service (ticket routing, workspace documents, RPC routes, sessions, bots and scheduler) to the requested root and persists workspace.root, keeping the daemon process, instance lock, database, execution runtime and IPC endpoint alive. Refuses with busy while any execution, session turn or in-flight workspace operation remains, and never mutates config on a refused or failed switch.',
  },
  'workspace.sync': {
    params: workspaceSyncParamsSchema,
    result: workspaceSyncResultSchema,
    description: "Run one workspace sync round now and return its status. The daemon commits only the allowlisted official workspace paths (tickets/, bots/, docs/, memories/, MEMORY.md, instructions/, projects/, AGENTS.md, .gitignore), skipping files larger than 10 MB, then fetches origin, fast-forwards or rebases while stashing and restoring every other local change, and pushes the current branch without force. A round already in progress is followed by one more round so the result includes the caller's latest edits. Returns enabled: false without touching Git when workspace sync is disabled.",
  },
  'session.list': { params: sessionListParamsSchema, result: sessionListResultSchema },
  'session.send': { params: sessionSendParamsSchema, result: sessionSendResultSchema },
  'session.interrupt': { params: sessionInterruptParamsSchema, result: sessionInterruptResultSchema },
  'session.events': { params: sessionEventsParamsSchema, result: sessionEventsResultSchema },
  'session.context.inspect': {
    params: sessionContextInspectParamsSchema,
    result: sessionContextInspectResultSchema,
  },
  'session.media.read': {
    params: sessionMediaReadParamsSchema,
    result: sessionMediaReadResultSchema,
  },
  'session.updateMetadata': {
    params: sessionUpdateMetadataParamsSchema,
    result: sessionUpdateMetadataResultSchema,
  },
  'routine.list': { params: routineListParamsSchema, result: routineListResultSchema },
  'routine.create': { params: routineCreateParamsSchema, result: routineCreateResultSchema },
  'routine.update': { params: routineUpdateParamsSchema, result: routineUpdateResultSchema },
  'routine.run': { params: routineRunParamsSchema, result: routineRunResultSchema },
  'routine.delete': { params: routineDeleteParamsSchema, result: routineDeleteResultSchema },
  'routine.history': { params: routineHistoryParamsSchema, result: routineHistoryResultSchema },
  'agent.list': { params: agentListParamsSchema, result: agentListResultSchema },
  'agent.permissions.list': { params: agentListParamsSchema, result: agentPermissionsListResultSchema },
  'agent.permissions.update': { params: agentPermissionUpdateParamsSchema, result: agentPermissionUpdateResultSchema },
  'agent.get': { params: agentGetParamsSchema, result: agentGetResultSchema },
  'agent.create': { params: agentCreateParamsSchema, result: agentCreateResultSchema },
  'agent.update': { params: agentUpdateParamsSchema, result: agentUpdateResultSchema },
  'agent.delete': { params: agentDeleteParamsSchema, result: agentDeleteResultSchema },
  'agent.memory.list': { params: agentMemoryListParamsSchema, result: agentMemoryListResultSchema },
  'agent.events': { params: agentEventsParamsSchema, result: agentEventsResultSchema },
  'agent.searchMessages': { params: agentSearchMessagesParamsSchema, result: agentSearchMessagesResultSchema },
  'agent.wake': { params: agentWakeParamsSchema, result: agentWakeResultSchema },
  'agent.group.events': { params: agentGroupEventsParamsSchema, result: agentGroupEventsResultSchema },
  'agent.group.send': { params: agentGroupSendParamsSchema, result: agentGroupSendResultSchema },
  'channel.create': {
    params: channelCreateParamsSchema,
    result: channelCreateResultSchema,
    description: 'Create a topic channel. Refuses with channel_owner_required without a non-empty ownerBotId, channel_name_invalid/channel_name_taken on a bad or duplicate name, and channel_field_invalid on any other field.',
  },
  'channel.list': { params: channelListParamsSchema, result: channelListResultSchema, description: 'List channels, oldest first, with their unread channel IDs.' },
  'channel.read.mark': { params: channelReadMarkParamsSchema, result: channelReadMarkResultSchema, description: 'Mark a channel read through its latest message. Human callers only.' },
  'channel.get': { params: channelGetParamsSchema, result: channelGetResultSchema, description: 'Read one channel. Refuses with channel_not_found. Read-only.' },
  'channel.update': {
    params: channelUpdateParamsSchema,
    result: channelUpdateResultSchema,
    description: 'Update channel metadata. Root project channels reject changes to name and ownerBotId (channel_field_invalid). Pass topic null to clear the topic.',
  },
  'channel.attachment.upload': { params: channelAttachmentUploadParamsSchema, result: channelAttachmentUploadResultSchema, description: 'Stage a verified attachment for a message in this channel.' },
  'channel.message.post': { params: channelMessagePostParamsSchema, result: channelMessagePostResultSchema, description: channelMessagePostParamsSchema.description },
  'channel.message.list': { params: channelMessageListParamsSchema, result: channelMessageListResultSchema, description: 'List one page of the channel main feed with thread reply summaries, oldest first: the newest limit messages, or the page before a message id. hasMore tells whether earlier messages remain. Thread replies are never part of the main feed. Read-only.' },
  'channel.thread.reply': { params: channelThreadReplyParamsSchema, result: channelThreadReplyResultSchema, description: 'Reply in the thread of a main-feed message. Refuses with thread_root_not_found or thread_root_invalid (threads do not nest).' },
  'channel.thread.list': { params: channelThreadListParamsSchema, result: channelThreadListResultSchema, description: 'Read one page of a thread: its main-feed root and the newest replies, oldest first. Pass before to load earlier replies. hasMore and totalReplies describe the remaining history. Read-only.' },
  'channel.card.action': { params: channelCardActionParamsSchema, result: channelCardActionResultSchema, description: 'Approve or reopen the ticket on a card, or answer a decision card. An answer wakes only the channel Owner Bot.' },
  'channel.card.post': { params: channelCardPostParamsSchema, result: channelCardPostResultSchema, description: channelCardPostParamsSchema.description },
  'agent.alerts.get': { params: connectorListParamsSchema, result: botAlertSettingsSchema },
  'agent.alerts.set': { params: botAlertUpdateSchema, result: botAlertSettingsSchema },
  'agent.alerts.testBark': barkTestSchema,
  'connector.list': {
    params: connectorListParamsSchema,
    result: connectorListResultSchema,
    description: 'List every external connector of this device with its status. Reports only whether each credential field is configured; IPC-only and never a Bot tool.',
  },
  'connector.save': {
    params: connectorSaveParamsSchema,
    result: connectorSaveResultSchema,
    description: 'Create one external connector, or update the one with the given id. Validates like the config loader, writes connectors.json atomically with mode 0600 and applies the change at once. An omitted or blank credential field keeps the stored value. IPC-only and never a Bot tool.',
  },
  'connector.setEnabled': {
    params: connectorSetEnabledParamsSchema,
    result: connectorSetEnabledResultSchema,
    description: 'Switch one external connector on or off and apply it at once. IPC-only and never a Bot tool.',
  },
  'connector.delete': {
    params: connectorDeleteParamsSchema,
    result: connectorDeleteResultSchema,
    description: 'Remove one external connector and stop it. IPC-only and never a Bot tool.',
  },
  'connector.test': {
    params: connectorTestParamsSchema,
    result: connectorTestResultSchema,
    description: 'Run a read-only connectivity probe for an external connector using provided credentials or stored ones by id. IPC-only and never a Bot tool.',
  },
  'pipeline.list': { params: pipelineListParamsSchema, result: pipelineListResultSchema, description: pipelineListParamsSchema.description },
  'pipeline.runs': { params: pipelineRunsParamsSchema, result: pipelineRunsResultSchema, description: pipelineRunsParamsSchema.description },
  'pipeline.logs': { params: pipelineLogsParamsSchema, result: pipelineLogsResultSchema, description: pipelineLogsParamsSchema.description },
  'pipeline.trigger': { params: pipelineTriggerParamsSchema, result: pipelineTriggerResultSchema, description: pipelineTriggerParamsSchema.description },
  'pipeline.stop': { params: pipelineStopParamsSchema, result: pipelineStopResultSchema, description: pipelineStopParamsSchema.description },
  'pipeline.toggle': { params: pipelineToggleParamsSchema, result: pipelineToggleResultSchema, description: pipelineToggleParamsSchema.description },
}

export function isWrenyardMethod(method: string): method is WrenyardMethod {
  return Object.prototype.hasOwnProperty.call(methodRegistry, method)
}

export function getMethodSchema(method: string): MethodSchema | undefined {
  if (!isWrenyardMethod(method)) return undefined
  return methodRegistry[method]
}

/** The public description of a registered method, or undefined when unknown. */
export function describeMethod(
  method: string,
): { name: string; description: string; params: JsonSchema } | undefined {
  const schema = getMethodSchema(method)
  if (!schema) return undefined
  return {
    name: method,
    description: schema.description ?? '',
    params: schema.params,
  }
}
