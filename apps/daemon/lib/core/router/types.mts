export { RUNTIME_TODO_STATUSES, type CiProgress, type DeliveryIntent, type LastRebaseConflict, type RouterOptions, type RuntimePause,
  type RuntimeTodoRecord, type RuntimeTodoStatus, type SlotLease, type TickResult,
  type TransientFailureReason, type TransientGateRetry, type TransientGateStage } from '@wrenyard/protocol/workspace'

export interface RouterHeartbeat {
  heartbeat: string
  active: number
  limit: number
}
