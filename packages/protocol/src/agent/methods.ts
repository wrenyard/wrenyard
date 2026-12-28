import type { RpcMethod } from '../common/methods.ts'
import type {
  AgentCreateParams,
  AgentCreateResult,
  AgentDeleteParams,
  AgentDeleteResult,
  AgentEventsParams,
  AgentEventsResult,
  AgentGetParams,
  AgentGetResult,
  AgentGroupEventsParams,
  AgentGroupEventsResult,
  AgentGroupSendParams,
  AgentGroupSendResult,
  AgentListParams,
  AgentListResult,
  AgentPermissionsListResult,
  AgentPermissionUpdateParams,
  AgentPermissionUpdateResult,
  AgentMemoryListParams,
  AgentMemoryListResult,
  AgentSearchMessagesParams,
  AgentSearchMessagesResult,
  AgentUpdateParams,
  AgentUpdateResult,
  AgentWakeParams,
  AgentWakeResult,
  BotAlertSettings,
  BotAlertUpdate,
  ConnectorDeleteParams,
  ConnectorDeleteResult,
  ConnectorListParams,
  ConnectorListResult,
  ConnectorSaveParams,
  ConnectorSaveResult,
  ConnectorSetEnabledParams,
  ConnectorSetEnabledResult,
  ConnectorTestParams,
  ConnectorTestResult,
} from './types.ts'

export interface AgentMethods {
  'agent.list': RpcMethod<AgentListParams, AgentListResult>
  'agent.permissions.list': RpcMethod<AgentListParams, AgentPermissionsListResult>
  'agent.permissions.update': RpcMethod<AgentPermissionUpdateParams, AgentPermissionUpdateResult>
  'agent.get': RpcMethod<AgentGetParams, AgentGetResult>
  'agent.create': RpcMethod<AgentCreateParams, AgentCreateResult>
  'agent.update': RpcMethod<AgentUpdateParams, AgentUpdateResult>
  'agent.delete': RpcMethod<AgentDeleteParams, AgentDeleteResult>
  'agent.memory.list': RpcMethod<AgentMemoryListParams, AgentMemoryListResult>
  'agent.events': RpcMethod<AgentEventsParams, AgentEventsResult>
  'agent.searchMessages': RpcMethod<AgentSearchMessagesParams, AgentSearchMessagesResult>
  'agent.wake': RpcMethod<AgentWakeParams, AgentWakeResult>
  'agent.group.events': RpcMethod<AgentGroupEventsParams, AgentGroupEventsResult>
  'agent.group.send': RpcMethod<AgentGroupSendParams, AgentGroupSendResult>
  // The connector settings of this device: plain IPC methods for the settings page, never Bot tools.
  'agent.alerts.get': RpcMethod<Record<string, never>, BotAlertSettings>
  'agent.alerts.set': RpcMethod<BotAlertUpdate, BotAlertSettings>
  'agent.alerts.testBark': RpcMethod<{ url?: string }, { sent: true }>
  'connector.list': RpcMethod<ConnectorListParams, ConnectorListResult>
  'connector.save': RpcMethod<ConnectorSaveParams, ConnectorSaveResult>
  'connector.setEnabled': RpcMethod<ConnectorSetEnabledParams, ConnectorSetEnabledResult>
  'connector.delete': RpcMethod<ConnectorDeleteParams, ConnectorDeleteResult>
  'connector.test': RpcMethod<ConnectorTestParams, ConnectorTestResult>
}
