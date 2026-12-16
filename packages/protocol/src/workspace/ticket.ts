import type { ProposalDecision } from '../channel.ts'
import { canPlanTicket, type TicketStatus } from '../common/index.ts'
import type { ReadScope } from '../common/scope.ts'
import type { ActivityReadState, TicketActivityMarkReadParams, TicketActivityParams, TicketActivityResult } from '../daemon/index.ts'
import type { AdmissionView, ResourceSnapshot } from './router-resources.ts'
import type { CiLogPage, RouterOptions, RuntimeTodoRecord, SlotLease, TickResult } from './ticket-router.ts'
import type { CreateInput, DeliveryInput, IntentAuthority, IntentChanges, IntentTree, ProposalCopy, ReopenTarget, SyncWorkInput,
  TicketCiView, TicketFile, TicketFileRead, TicketFilter, TicketInstructionInput, TicketLinks, TicketMessageAttachments, TicketDeliveryMeta, TicketQueueRow, TicketResolution,
  TicketSessionInput, TicketSummary, TicketSummaryFilter, TicketSummaryResult, TicketUploadRefs, TicketView, UpdateInput } from './ticket-types.ts'
import type { TicketChangesParams, TicketChangesResult, TicketDiffParams, TicketDiffResult } from './ticket-changes.ts'

export function needsTicketAttention(row: Pick<TicketQueueRow, 'type' | 'status' | 'reviewNeeded'>): boolean {
  return row.status !== 'done' && row.status !== 'cancelled' &&
    (row.reviewNeeded === true || (!canPlanTicket(row.type) && row.status === 'blocked'))
}

interface Key { key: string }
interface Actor { actor?: string }
interface Authority { intentAuthority?: IntentAuthority }
interface Inputs {
  'ticket.lock': Key & Actor & { locked: boolean }
  'ticket.proposal.create': Key & Actor & ProposalCopy & { changes: IntentChanges }
  'ticket.proposal.resolve': Key & Actor & { proposalId: string; decision: ProposalDecision }
  'ticket.tree': Pick<TicketFilter, 'project' | 'includeArchived'> & { rootProject?: string; scope?: ReadScope }
  'ticket.startSync': Key & Actor & { reason?: string; entry?: 'ui' | 'cli' }
  'ticket.syncPlanned': Key & Actor & { summary: string; tasks?: SyncWorkInput[]; questions?: string[] }
  'ticket.botReply': Key & Actor & { text: string }
  'ticket.instruct': Key & Actor & TicketInstructionInput & TicketUploadRefs
  'ticket.activity': TicketActivityParams
  'ticket.activity.markRead': TicketActivityMarkReadParams
  'ticket.list': TicketFilter & { scope?: ReadScope }
  'ticket.summaries': TicketSummaryFilter & { scope?: ReadScope; revision?: string }
  'ticket.get': Key & { scope?: ReadScope }
  'ticket.evidence': Key & { scope?: ReadScope }
  'ticket.ci.log': Key & { uri: string; cursor?: number }
  'ticket.changes': TicketChangesParams
  'ticket.diff': TicketDiffParams
  'ticket.file.read': Key & { id: string }
  'ticket.create': CreateInput & Actor & TicketUploadRefs
  'ticket.update': Key & UpdateInput & Actor & Authority & TicketUploadRefs
  'ticket.attachment.upload': { name: string; data: string }
  'ticket.transition': Key & Actor & { to: TicketStatus; reason?: string; resolution?: TicketResolution; close?: boolean }
  'ticket.reopen': Key & Actor & { to?: ReopenTarget; reason?: string }
  'ticket.deliver': Key & DeliveryInput
  'ticket.close': Key & Actor & { reason?: string; resolution?: TicketResolution }
  'ticket.link': Key & Actor & Authority & TicketLinks & { parent?: string }
  'ticket.unlink': Key & Actor & Authority & TicketLinks & { parent?: null }
  'ticket.spec': Key & Actor & Authority & Pick<UpdateInput, 'specs'>
  'ticket.comment': Key & TicketMessageAttachments & { body: string; author?: string }
  'ticket.links': Key & TicketLinks & Actor & Authority & { remove?: boolean }
  'ticket.session.add': Key & TicketSessionInput & Actor
  'ticket.session.update': Key & TicketSessionInput & Actor
  'router.tick': Partial<RouterOptions>
  'router.status': Record<never, never>
  'router.drain': Record<never, never>
  'router.resume': Record<never, never>
  'ticket.runtime.list': { project?: string; status?: RuntimeTodoRecord['status'] }
  'ticket.runtime.get': { id: string }
}
export type TicketMethod = keyof Inputs
export type TicketParams = { [M in TicketMethod]: Inputs[M] & { workspace?: string } }
/** `active` counts running leases; `paused` counts leases held for work paused at a turn boundary. */
export type RouterStatus = { draining: boolean; heartbeat: string | null; active: number; paused: number; limit: number; max: number; slots: SlotLease[]; controller: AdmissionView; resources: ResourceSnapshot }
export interface SyncDispatch { ticket: TicketView; stories: string[]; sessionId: string; channelId?: string; threadRootId?: string }
export interface BotReplyResult { botId: string; channelId: string; threadRootId: string; messageId: string }
interface Results {
  'ticket.tree': IntentTree
  'ticket.startSync': SyncDispatch
  'ticket.botReply': BotReplyResult
  'ticket.activity': TicketActivityResult
  'ticket.activity.markRead': ActivityReadState
  'ticket.list': TicketSummary[]
  'ticket.summaries': TicketSummaryResult
  'ticket.get': TicketView & { ci: TicketCiView; files: TicketFile[] }
  'ticket.evidence': Pick<TicketView, 'key' | 'type' | 'env'> & {
    meta: Pick<TicketDeliveryMeta, 'acceptance_evidence' | 'todo_id' | 'candidate_commit'> | null
  }
  'ticket.ci.log': CiLogPage
  'ticket.changes': TicketChangesResult
  'ticket.diff': TicketDiffResult
  'ticket.file.read': TicketFileRead
  'ticket.attachment.upload': { id: string; token: string }
  'router.status': RouterStatus
  'router.drain': { ok: true; draining: true; active: number; paused: number }
  'router.resume': { ok: true; draining: false; active: number; paused: number }
  'router.tick': TickResult
  'ticket.runtime.list': RuntimeTodoRecord[]
  'ticket.runtime.get': RuntimeTodoRecord
}
export type TicketResults = { [M in TicketMethod]: M extends keyof Results ? Results[M] : TicketView }
