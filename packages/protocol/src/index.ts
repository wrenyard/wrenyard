/**
 * IPC contract composition. Each feature owns its own method and notification
 * maps. Conflicting inherited definitions are errors, not overrides.
 */
import type {
  RpcTypedNotification,
  RpcTypedNotificationOf,
  RpcTypedRequest,
  RpcTypedRequestOf,
  RpcTypedResponse,
  RpcTypedSuccessResponse,
  RpcTypedSuccessResponseOf,
} from './common/methods.ts'
import type { AgentMethods } from './agent/methods.ts'
import type { ChannelMethods } from './channel.ts'
import type { DaemonMethods } from './daemon/methods.ts'
import type { EventMethods } from './event/methods.ts'
import type { GatewayMethods } from './gateway/methods.ts'
import type { ModelSettingsMethods } from './model-settings.ts'
import type { PipelineMethods } from './pipeline/methods.ts'
import type { ProviderMethods } from './provider/methods.ts'
import type { ProjectMethods } from './project/methods.ts'
import type { RoutineMethods } from './routine/methods.ts'
import type { SessionMethods } from './session/index.ts'
import type { StorageMethods } from './storage/methods.ts'
import type { WorkspaceMethods } from './workspace/methods.ts'

export interface ProtocolMethods
  extends AgentMethods,
    ChannelMethods,
    DaemonMethods,
    EventMethods,
    GatewayMethods,
    ModelSettingsMethods,
    PipelineMethods,
    ProviderMethods,
    ProjectMethods,
    RoutineMethods,
    SessionMethods,
    StorageMethods,
    WorkspaceMethods {}
/** No notification channels are part of the composed protocol yet. */
export interface ProtocolNotifications {}

export type ProtocolMethod = keyof ProtocolMethods
export type ProtocolNotification = keyof ProtocolNotifications

/** Requests preserve the method/params relationship, including union arguments. */
export type ProtocolRequest<Method extends ProtocolMethod = ProtocolMethod> =
  RpcTypedRequest<ProtocolMethods, Method>
export type ProtocolSuccessResponse<Method extends ProtocolMethod> =
  RpcTypedSuccessResponse<ProtocolMethods, Method>
export type ProtocolResponse<Method extends ProtocolMethod, ErrorData = unknown> =
  RpcTypedResponse<ProtocolMethods, Method, ErrorData>
export type ProtocolRequestUnion = RpcTypedRequestOf<ProtocolMethods>

/** Responses have no method discriminator. Correlate using the request id. */
export type ProtocolSuccessUnion = RpcTypedSuccessResponseOf<ProtocolMethods>
export type ProtocolTypedNotification<Notification extends ProtocolNotification> =
  RpcTypedNotification<ProtocolNotifications, Notification>
export type ProtocolNotificationUnion = RpcTypedNotificationOf<ProtocolNotifications>

export * from './agent/index.ts'
export * from './channel.ts'
export * from './common/index.ts'
export * from './daemon/index.ts'
export * from './event/index.ts'
export * from './gateway/index.ts'
export * from './model-display.ts'
export * from './model-settings.ts'
export * from './pipeline/index.ts'
export * from './provider/index.ts'
export * from './project/index.ts'
export * from './routine/index.ts'
export * from './session/index.ts'
export * from './storage/index.ts'
export * from './workspace/index.ts'
