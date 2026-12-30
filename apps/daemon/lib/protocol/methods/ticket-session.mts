import { BOT_ACTIVITY_STATUSES, PLAN_STEP_STATUSES, TICKET_REVIEW_FOCUSES } from '@wrenyard/protocol/common'
import type { TicketSessionMethod } from '@wrenyard/protocol/workspace'
import { EXTERNAL_SESSION_ROLES, TICKET_SESSION_KINDS, TICKET_SESSION_STATUSES, type AcceptanceArtifactMeta } from '../../core/ticket/types.mts'
import { messageAttachments } from './ticket-attachments.mts'
import { richCardPayloadSchema } from './channel.mts'
import type { JsonSchema } from '../jsonrpc.mts'

export type { TicketSessionEventOptions, TicketSessionEventPage, TicketSessionMethod, TicketSessionParams, TicketSessionResults,
  TicketThreadMessage } from '@wrenyard/protocol/workspace'

/** A journal record of the ticket channel. The thread feed maps it to `TicketThreadMessage`. */
export interface TicketChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  text: string
  attachments?: string[]
  author?: string
  evidence?: AcceptanceArtifactMeta[]
  createdAt: string
}

const text = { type: 'string', pattern: '\\S' }
const cursor = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
const botOrigin = { type: 'object', required: ['by', 'turns'], properties: {
  by: { const: 'ticket-bot' }, turns: { type: 'array', minItems: 1, items: text },
} }
const origin = { oneOf: [botOrigin, { type: 'object', required: ['by', 'id'], properties: { by: { const: 'bot' }, id: text } }, { type: 'object', required: ['by'], properties: { by: { enum: ['router', 'user'] } } }] }
const sessionLink = { type: 'object', required: ['sessionId', 'title', 'status', 'model', 'createdAt'], properties: {
  sessionId: text, title: text, status: { enum: TICKET_SESSION_STATUSES }, model: text, createdAt: text, elapsedMs: { type: 'number', minimum: 0 },
} }
const reviewFocus = { anyOf: [
  { type: 'string', enum: TICKET_REVIEW_FOCUSES },
  { type: 'array', minItems: 1, items: { type: 'string', enum: TICKET_REVIEW_FOCUSES } },
] }
const ref = { type: 'object', required: ['sessionId', 'kind', 'model', 'status', 'createdAt', 'updatedAt'], properties: {
  sessionId: text, kind: { enum: TICKET_SESSION_KINDS }, model: text, status: { enum: TICKET_SESSION_STATUSES }, createdAt: text, updatedAt: text, piSessionId: text,
  focus: reviewFocus, origin, legacyStart: { const: true },
  initialStatus: { enum: TICKET_SESSION_STATUSES }, initialUpdatedAt: text, initialModel: text,
  continuations: { type: 'array', items: { type: 'object', required: ['runId', 'createdAt'], properties: {
    runId: text, createdAt: text, updatedAt: text, status: { enum: TICKET_SESSION_STATUSES }, model: text, origin: botOrigin,
  } } },
} }
const planStep = { type: 'object', required: ['title', 'status'], additionalProperties: false, properties: {
  title: { type: 'string' }, status: { type: 'string', enum: PLAN_STEP_STATUSES },
} }
const planSummary = { type: 'object', required: ['completed', 'total'], additionalProperties: false, properties: {
  completed: { type: 'integer', minimum: 0 }, total: { type: 'integer', minimum: 1 }, current: { type: 'string' },
  steps: { type: 'array', items: planStep },
} }
const summary = { ...ref, properties: { ...ref.properties,
  round: { type: 'integer', minimum: 1 }, toolCalls: { type: 'integer', minimum: 0 }, elapsedMs: { type: 'number', minimum: 0 },
  priorElapsedMs: { type: 'number', minimum: 0 }, activeStartedAt: text, plan: planSummary } }
function method(fields: Record<string, JsonSchema>, required: string[], result: JsonSchema) {
  return { params: { type: 'object', properties: { key: text, workspace: text, ...fields }, required: ['key', ...required], additionalProperties: false }, result }
}
const threadEvent = { oneOf: [
  { type: 'object', required: ['kind'], properties: { kind: {
    enum: ['status', 'rebase', 'ci', 'integration_failed', 'merged', 'commit', 'worktree', 'proposal', 'ac', 'e2e', 'archived', 'notice'],
  } } },
  { type: 'object', required: ['kind', 'round', 'session', 'absorbed'], properties: {
    kind: { const: 'round' }, round: { type: 'integer', minimum: 1 }, session: sessionLink, absorbed: { type: 'array', items: text },
  } },
  { type: 'object', required: ['kind', 'session'], properties: { kind: { const: 'session' }, session: sessionLink } },
] }
const threadMessage = { type: 'object', required: ['id', 'authorId', 'authorKind', 'text', 'createdAt'], properties: {
  id: text, authorId: text, authorKind: { enum: ['user', 'bot', 'system'] }, authorName: text, text: { type: 'string' },
  created_tasks: { type: 'array', items: text }, covered_tasks: { type: 'array', items: text },
  cards: { type: 'array', items: richCardPayloadSchema }, event: threadEvent,
  attachments: { type: 'array', items: text }, sessions: { type: 'array', items: sessionLink }, createdAt: text,
} }
/** The ticket Bot at work: typing (with optional live action detail) or failed. */
const botActivity = { type: 'object', additionalProperties: false, required: ['botId', 'status', 'startedAt', 'updatedAt'], properties: {
  botId: { const: 'ticket-bot' }, status: { enum: BOT_ACTIVITY_STATUSES }, detail: { type: 'string' }, error: { type: 'string' },
  startedAt: text, updatedAt: text,
} }
export const ticketSessionMethods = {
  'ticket.chat.list': method({ limit: { type: 'integer', minimum: 1, maximum: 200 }, before: text }, [], { type: 'object', required: ['messages', 'activeRuns', 'hasMore', 'totalCount'], additionalProperties: false,
    properties: { messages: { type: 'array', items: threadMessage }, activeRuns: { type: 'array', maxItems: 1, items: botActivity }, hasMore: { type: 'boolean' }, totalCount: { type: 'integer', minimum: 0 } } }),
  'ticket.chat.send': method({ message: { type: 'string' }, ...messageAttachments }, ['message'], threadMessage),
  'ticket.session.start': method({ message: text, role: { enum: EXTERNAL_SESSION_ROLES }, focus: reviewFocus }, ['message'], ref),
  'ticket.session.send': method({ sessionId: text, message: text }, ['sessionId', 'message'], ref),
  'ticket.session.list': method({}, [], { type: 'array', items: summary }),
  'ticket.session.events': method({ sessionId: text, cursor, limit: { type: 'integer', minimum: 1, maximum: 1000 },
    direction: { enum: ['forward', 'backward'] }, view: { enum: ['raw', 'transcript'] } }, ['sessionId'], {
    type: 'object', required: ['events', 'nextCursor', 'startCursor', 'offsets', 'atStart'], properties: {
      events: { type: 'array', items: { type: 'object' } }, nextCursor: cursor, startCursor: cursor,
      offsets: { type: 'array', items: cursor }, atStart: { type: 'boolean' }, hasMore: { type: 'boolean' },
    },
  }),
  'ticket.session.interrupt': method({ sessionId: text }, ['sessionId'], ref),
} satisfies Record<TicketSessionMethod, { params: JsonSchema; result: JsonSchema }>
