export type KnownWrenyardEventKind =
  | 'workflow.run.started'
  | 'workflow.run.completed'
  | 'workflow.run.failed'
  | 'workflow.run.checkpointed'

export type WrenyardEventKind = KnownWrenyardEventKind | (string & {})

export type WrenyardEventSeverity = 'info' | 'success' | 'warning' | 'error'

export interface WrenyardEventRefs {
  executionId?: string
  sessionId?: string
  project?: string
  connectionId?: string
}

export interface WrenyardEvent {
  id: string
  kind: WrenyardEventKind
  source: string
  severity: WrenyardEventSeverity
  refs: WrenyardEventRefs
  data?: Record<string, unknown>
  occurredAt: string
}

export interface WrenyardEventSink {
  handle(event: WrenyardEvent): void | Promise<void>
}
