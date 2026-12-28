import type { TicketType } from '../common/ticket-status.ts'

/** Read ids a cursor keeps at most: on the wire, on every node and in every browser. */
export const ACTIVITY_READ_IDS_LIMIT = 200

/** The read cursor of the activity feed: everything at or before `lastReadAt` is read, and every id in `readIds` stays read. */
export interface ActivityReadState {
  lastReadAt: string
  readIds: string[]
}

export interface TicketActivityParams {
  workspace?: string
  since?: string
  limit?: number
}

/** Merges a read cursor into this node's own cursor: the newer time and the union of the read ids apply. */
export interface TicketActivityMarkReadParams {
  workspace?: string
  lastReadAt?: string
  readIds?: string[]
}

export interface BotAlertActivity {
  id: string
  kind: 'bot.alert'
  botId: string
  title: string
  detail: string
  severity: 'info' | 'warning' | 'critical'
  at: string
  ticketKey?: string
  channelId?: string
  messageId?: string
  threadRootId?: string
  ticketType?: never
}

export type ActivityItem = BotAlertActivity | {
  id: string
  kind: 'review' | 'done'
  ticketKey: string
  ticketType: TicketType
  title: string
  at: string
  detail?: string
}

/** `readState` is this node's read cursor; an older daemon does not return it. */
export interface TicketActivityResult {
  items: ActivityItem[]
  readState?: ActivityReadState
}

export type TicketActivityMarkReadResult = ActivityReadState

export const externalUpdatePhases = ['up_to_date', 'pending', 'building', 'draining', 'switching', 'failed'] as const

export interface ExternalUpdateStatus {
  version: 1
  phase: typeof externalUpdatePhases[number]
  updatedAt: string
  current: { commit: string; slot?: string; installedAt?: string }
  target?: { commit: string; branch?: string }
  changes: Array<{ commits: string[]; subject: string; ticketKey?: string; ticketTitle?: string }>
  error?: { stage: string; summary: string; at: string }
}

export type UpdateStatusParams = Record<never, never>
export type UpdateStatusResult = { available: false } | { available: true; status: ExternalUpdateStatus; stale: boolean }
