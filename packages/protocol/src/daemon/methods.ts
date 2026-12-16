import type {
  TicketActivityMarkReadParams, TicketActivityMarkReadResult, TicketActivityParams, TicketActivityResult,
  UpdateStatusParams, UpdateStatusResult,
} from './workspace-activity.ts'
import type { RpcMethod } from '../common/methods.ts'
import type {
  DaemonShutdownParams,
  DaemonShutdownResult,
  DaemonStatusParams,
  DaemonStatusResult,
  HealthPingParams,
  HealthPingResult,
} from './types.ts'

export interface DaemonMethods {
  'ticket.activity': RpcMethod<TicketActivityParams, TicketActivityResult>
  'ticket.activity.markRead': RpcMethod<TicketActivityMarkReadParams, TicketActivityMarkReadResult>
  'update.status': RpcMethod<UpdateStatusParams, UpdateStatusResult>
  'daemon.status': RpcMethod<DaemonStatusParams, DaemonStatusResult>
  'daemon.shutdown': RpcMethod<DaemonShutdownParams, DaemonShutdownResult>
  'health.ping': RpcMethod<HealthPingParams, HealthPingResult>
}
