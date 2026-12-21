/**
 * Typed JSON-RPC params/results and JSON schemas for the channel methods.
 *
 * The daemon manages root-project bindings. Every channel carries a mandatory
 * non-empty `ownerBotId`. Messages live in the channel main feed or, with
 * `threadRootId`, in one level of thread under a main-feed message. Rich cards
 * are a closed discriminated union of five kinds.
 */

import { CHANNEL_ATTACHMENT_TYPES, MAX_CHANNEL_ATTACHMENT_BYTES, MAX_CHANNEL_VIDEO_BYTES, DECISION_OPTION_LABEL_MAX_LENGTH, DECISION_PROMPT_MAX_LENGTH, DECISION_REPLY_MAX_LENGTH, DECISION_SUMMARY_MAX_LENGTH, PROPOSAL_DECISIONS } from '@wrenyard/protocol/channel'
import { messageOriginSchema } from './message-origin.mts'
import { BOT_ACTIVITY_STATUSES, MAX_TICKET_ATTACHMENTS_PER_UPLOAD, TICKET_IMAGE_TYPES } from '@wrenyard/protocol/common'
import { TICKET_STATUSES } from '../../core/ticket/types.mts'
import type { JsonSchema } from '../jsonrpc.mts'

export type {
  ChannelBotActivity,
  ChannelBotActivityStatus,
  ChannelRecord,
  ChannelMessage,
  ChannelAuthorKind,
  ChannelThreadSummary,
  RichCardKind,
  RichCardPayload,
  ChannelCreateParams,
  ChannelCreateResult,
  ChannelListParams,
  ChannelListResult,
  ChannelReadMarkParams,
  ChannelReadMarkResult,
  ChannelGetParams,
  ChannelGetResult,
  ChannelUpdateParams,
  ChannelUpdateResult,
  ChannelAttachmentUploadParams,
  ChannelAttachmentUploadResult,
  ChannelMessagePostParams,
  ChannelMessagePostResult,
  ChannelMessageListParams,
  ChannelMessageListResult,
  ChannelThreadReplyParams,
  ChannelThreadReplyResult,
  ChannelThreadListParams,
  ChannelThreadListResult,
  ChannelCardActionParams,
  ChannelCardActionResult,
  ChannelCardPostParams,
  ChannelCardPostResult,
} from '@wrenyard/protocol/channel'

const nonEmpty = { type: 'string', minLength: 1, pattern: '\\S' } as const satisfies JsonSchema
const idString = { type: 'string', minLength: 1 } as const satisfies JsonSchema
const count = { type: 'integer', minimum: 0 } as const satisfies JsonSchema

const ownerBotIdProperty = {
  ...nonEmpty,
  description: 'Required non-empty bot id. The Owner Bot answers every message that mentions no bot.',
} as const satisfies JsonSchema

const memberBotIdsProperty = {
  type: 'array',
  items: nonEmpty,
  description: 'Bot ids taking part in the channel. The owner is always included.',
} as const satisfies JsonSchema

const authorKindProperty = {
  type: 'string',
  enum: ['user', 'bot', 'system'],
} as const satisfies JsonSchema

// ─── Rich cards ─────────────────────────────────────────────────────

const ticketCardSchema = {
  type: 'object',
  required: ['kind', 'ticketKey', 'title', 'status', 'project', 'specSummary'],
  properties: {
    kind: { const: 'ticket' },
    ticketKey: nonEmpty,
    title: nonEmpty,
    status: nonEmpty,
    project: { anyOf: [{ type: 'null' }, idString], description: 'The ticket project, or null for a ticket bound to no project.' },
    summary: { type: 'string', description: 'Plain-language first paragraph captured with an external reply.' },
    escalation: { type: 'object', required: ['reason', 'summary'], additionalProperties: false,
      properties: { reason: nonEmpty, summary: nonEmpty, repairAttempts: count, suggestedOptions: { type: 'array', items: nonEmpty } } },
    specSummary: {
      type: 'object',
      required: ['passed', 'total'],
      properties: { passed: count, total: count },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

const evidenceCardSchema = {
  type: 'object',
  required: ['kind', 'ticketKey', 'summary', 'artifacts'],
  properties: {
    kind: { const: 'evidence' },
    ticketKey: nonEmpty,
    summary: { type: 'string' },
    artifacts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['uri', 'mediaType'],
        properties: { uri: nonEmpty, mediaType: { type: 'string', enum: ['image', 'video'] } },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

const liveRunCardSchema = {
  type: 'object',
  required: ['kind', 'runId', 'actor', 'model', 'status', 'summary'],
  properties: {
    kind: { const: 'live-run' },
    runId: nonEmpty,
    ticketKey: nonEmpty,
    actor: nonEmpty,
    model: nonEmpty,
    fallbackUsed: { type: 'boolean' },
    status: { type: 'string', enum: ['running', 'done', 'failed'] },
    summary: { type: 'string' },
    elapsedMs: { type: 'integer', minimum: 0 },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

const decisionCard = (transitionTargets: readonly string[]) => ({
  type: 'object',
  required: ['kind', 'decisionId', 'prompt', 'options'],
  properties: {
    kind: { const: 'decision' },
    decisionId: nonEmpty,
    ticketKey: nonEmpty,
    reviewMessageId: { ...idString, description: 'Ticket review message assigned by the daemon. Omit when posting a new decision.' },
    escalationThreadRootId: { ...idString, description: 'Escalation discussion root assigned by the daemon. Omit when posting a new decision.' },
    prompt: { ...nonEmpty, description: `One plain-language title sentence stating the decision and identifying the linked ticket, if any, up to ${DECISION_PROMPT_MAX_LENGTH} characters when posted.` },
    summary: { type: 'string', description: `One plain-language sentence with the context the owner needs to decide from the card without opening the ticket, up to ${DECISION_SUMMARY_MAX_LENGTH} characters when posted. Omit when the title alone is enough.` },
    options: {
      type: 'array',
      minItems: 1,
      description: 'Offer 2–3 options.',
      items: {
        type: 'object',
        required: ['id', 'label'],
        properties: { id: nonEmpty, label: { ...nonEmpty, description: `Use 2–8 characters for the button text, up to ${DECISION_OPTION_LABEL_MAX_LENGTH} when posted.` }, action: { oneOf: [{
          type: 'object', required: ['type', 'kind'], additionalProperties: false,
          properties: { type: { const: 'ticket.instruct' }, kind: { const: 'approve' },
            text: { ...nonEmpty, description: 'Optional delivery instructions for the ticket Bot.' } },
        }, {
          type: 'object', required: ['type', 'to'], additionalProperties: false,
          properties: { type: { const: 'ticket.transition' }, to: { type: 'string', enum: transitionTargets }, reason: nonEmpty },
        }, {
          type: 'object', required: ['type', 'proposalId', 'decision'], additionalProperties: false,
          properties: { type: { const: 'ticket.proposal.resolve' }, proposalId: nonEmpty, decision: { type: 'string', enum: PROPOSAL_DECISIONS } },
        }] } },
        additionalProperties: false,
      },
    },
    resolvedOptionId: nonEmpty,
  },
  additionalProperties: false,
} as const satisfies JsonSchema)

const decisionCardSchema = decisionCard(TICKET_STATUSES)

const diffTbdCardSchema = {
  type: 'object',
  required: ['kind', 'ticketKey', 'commitCount', 'summary'],
  properties: {
    kind: { const: 'diff-tbd' },
    ticketKey: nonEmpty,
    commitCount: count,
    summary: { type: 'string' },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const richCardPayloadSchema = {
  description: "One rich card, discriminated on kind: 'ticket', 'evidence', 'live-run', 'decision' or 'diff-tbd'.",
  oneOf: [ticketCardSchema, evidenceCardSchema, liveRunCardSchema, decisionCardSchema, diffTbdCardSchema],
} as const satisfies JsonSchema

const postableRichCardSchema = {
  ...richCardPayloadSchema,
  oneOf: [ticketCardSchema, evidenceCardSchema, liveRunCardSchema,
    decisionCard(TICKET_STATUSES.filter(status => status !== 'blocked')), diffTbdCardSchema],
} as const satisfies JsonSchema

// ─── Records ─────────────────────────────────────────────────────────

const externalChannelMetaSchema = {
  type: 'object',
  required: ['connectorId', 'platform', 'chatType', 'chatId'],
  properties: {
    connectorId: nonEmpty,
    platform: nonEmpty,
    chatType: { type: 'string', enum: ['dm', 'group'] },
    chatId: nonEmpty,
    chatTitle: nonEmpty,
  },
  additionalProperties: false,
} as const satisfies JsonSchema

/** The daemon returns the root binding on default channels. */
const channelRecordSchema = {
  type: 'object',
  required: ['id', 'name', 'ownerBotId', 'memberBotIds', 'createdAt'],
  properties: {
    id: idString,
    name: nonEmpty,
    rootProject: nonEmpty,
    external: externalChannelMetaSchema,
    topic: { type: 'string' },
    ownerBotId: ownerBotIdProperty,
    memberBotIds: memberBotIdsProperty,
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

const channelMessageSchema = {
  type: 'object',
  required: ['id', 'channelId', 'authorId', 'authorKind', 'text', 'createdAt'],
  properties: {
    id: idString,
    channelId: idString,
    threadRootId: idString,
    authorId: nonEmpty,
    authorName: nonEmpty,
    origin: messageOriginSchema,
    authorKind: authorKindProperty,
    text: { type: 'string' },
    cards: { type: 'array', items: richCardPayloadSchema },
    ticketKey: nonEmpty,
    attachments: { type: 'array', maxItems: MAX_TICKET_ATTACHMENTS_PER_UPLOAD, items: {
      type: 'object', additionalProperties: false, required: ['name', 'mime', 'bytes', 'sha256'],
      allOf: [
        { if: { properties: { mime: { enum: TICKET_IMAGE_TYPES } } }, then: { required: ['width', 'height'] } },
        { if: { properties: { mime: { pattern: '^video/' } } }, else: { properties: { bytes: { maximum: MAX_CHANNEL_ATTACHMENT_BYTES } } } },
      ],
      properties: { name: { ...nonEmpty, maxLength: 100 }, mime: { enum: CHANNEL_ATTACHMENT_TYPES },
        width: { type: 'integer', minimum: 1 }, height: { type: 'integer', minimum: 1 },
        bytes: { type: 'integer', minimum: 1, maximum: MAX_CHANNEL_VIDEO_BYTES }, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' } },
    } },
    deliveryError: nonEmpty,
    createdAt: { type: 'string' },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

const channelResultSchema = {
  type: 'object',
  required: ['channel'],
  properties: { channel: channelRecordSchema },
  additionalProperties: false,
} as const satisfies JsonSchema

const messageResultSchema = {
  type: 'object',
  required: ['message'],
  properties: { message: channelMessageSchema },
  additionalProperties: false,
} as const satisfies JsonSchema

// ─── channel.create / list / get / update ─────────────────────────────

export const channelCreateParamsSchema = {
  type: 'object',
  description: 'Create a topic channel with a required Owner Bot.',
  required: ['name', 'ownerBotId'],
  properties: {
    name: { ...nonEmpty, maxLength: 80 },
    topic: { type: 'string', maxLength: 500 },
    ownerBotId: ownerBotIdProperty,
    memberBotIds: memberBotIdsProperty,
  },
  additionalProperties: false,
} as const satisfies JsonSchema
export const channelCreateResultSchema = channelResultSchema

export const channelListParamsSchema = {
  type: 'object',
  properties: { includeDecisions: { type: 'boolean' } },
  additionalProperties: false,
} as const satisfies JsonSchema
export const channelListResultSchema = {
  type: 'object',
  required: ['channels'],
  properties: { channels: { type: 'array', items: channelRecordSchema }, unreadChannelIds: { type: 'array', items: idString }, decisions: { type: 'array', items: {
    type: 'object', required: ['channelName', 'channelId', 'messageId', 'threadRootId', 'cardIndex', 'card', 'text', 'createdAt', 'evidence'], additionalProperties: false,
    properties: { channelName: { type: 'string' }, channelId: idString, messageId: idString, threadRootId: idString, cardIndex: count, card: decisionCardSchema,
      text: { type: 'string' }, createdAt: { type: 'string', minLength: 1 }, evidence: { type: 'array', items: evidenceCardSchema } },
  } } },
  additionalProperties: false,
} as const satisfies JsonSchema

export const channelGetParamsSchema = {
  type: 'object',
  required: ['channelId'],
  properties: { channelId: idString },
  additionalProperties: false,
} as const satisfies JsonSchema
export const channelGetResultSchema = channelResultSchema
export const channelReadMarkParamsSchema = channelGetParamsSchema
export const channelReadMarkResultSchema = {
  type: 'object',
  required: ['channelId', 'cursor'],
  properties: { channelId: idString, cursor: { anyOf: [{ type: 'null' }, {
    type: 'object', required: ['messageId', 'createdAt'], additionalProperties: false,
    properties: { messageId: idString, createdAt: idString },
  }] } },
  additionalProperties: false,
} as const satisfies JsonSchema

export const channelUpdateParamsSchema = {
  type: 'object',
  description: 'Update channel metadata. Root project channels reject changes to name and ownerBotId (channel_field_invalid). Pass topic null to clear the topic.',
  required: ['channelId'],
  properties: {
    channelId: idString,
    name: { ...nonEmpty, maxLength: 80 },
    topic: { anyOf: [{ type: 'null' }, { type: 'string', maxLength: 500 }] },
    ownerBotId: ownerBotIdProperty,
    memberBotIds: memberBotIdsProperty,
  },
  additionalProperties: false,
} as const satisfies JsonSchema
export const channelUpdateResultSchema = channelResultSchema

// ─── Messages, threads and cards ──────────────────────────────────────

export const channelAttachmentUploadParamsSchema = {
  type: 'object', required: ['channelId', 'name', 'data'], additionalProperties: false,
  properties: { channelId: idString, name: { ...idString, maxLength: 100 }, data: { type: 'string' } },
} as const satisfies JsonSchema
export const channelAttachmentUploadResultSchema = {
  type: 'object', required: ['token'], additionalProperties: false, properties: { token: idString },
} as const satisfies JsonSchema

const postProperties = {
  channelId: idString,
  authorId: nonEmpty,
  authorKind: authorKindProperty,
  origin: messageOriginSchema,
  text: { type: 'string', maxLength: 40_000 },
  cards: { type: 'array', maxItems: 20, items: postableRichCardSchema },
  uploads: { type: 'array', maxItems: MAX_TICKET_ATTACHMENTS_PER_UPLOAD, items: idString },
} as const

export const channelMessagePostParamsSchema = {
  type: 'object',
  description: 'Post one message to the channel main feed with text, rich cards, or staged attachments.',
  required: ['channelId', 'authorId', 'authorKind'],
  properties: postProperties,
  additionalProperties: false,
} as const satisfies JsonSchema
export const channelMessagePostResultSchema = messageResultSchema

export const channelThreadReplyParamsSchema = {
  type: 'object',
  description: 'Reply in the thread of an existing main-feed message of the same channel. Threads do not nest.',
  required: ['channelId', 'threadRootId', 'authorId', 'authorKind'],
  properties: { ...postProperties, threadRootId: idString },
  additionalProperties: false,
} as const satisfies JsonSchema
export const channelThreadReplyResultSchema = messageResultSchema

const actionTarget = { channelId: idString, messageId: idString, cardIndex: count }
export const channelCardActionParamsSchema = {
  oneOf: [
    { type: 'object', required: ['channelId', 'messageId', 'action'], additionalProperties: false,
      properties: { ...actionTarget, action: { enum: ['approve_todo', 'reopen'] } } },
    { type: 'object', required: ['channelId', 'messageId', 'action', 'optionId'], additionalProperties: false,
      properties: { ...actionTarget, action: { const: 'resolve_decision' }, optionId: nonEmpty,
        reply: { type: 'string', maxLength: DECISION_REPLY_MAX_LENGTH, description: 'Optional one-line reply to the project Bot.' } } },
  ],
} as const satisfies JsonSchema
export const channelCardActionResultSchema = {
  type: 'object', required: ['card'], additionalProperties: false,
  properties: { card: { oneOf: [ticketCardSchema, decisionCardSchema] } },
} as const satisfies JsonSchema

export const channelCardPostParamsSchema = {
  type: 'object',
  description: 'Post one typed rich card. Post decision cards directly to the root project channel main feed by omitting threadRootId. Write prompt as one title sentence identifying the decision and any linked ticket. Write summary as one sentence that gives the owner enough context to decide in the card. Set ticketKey for decisions about a ticket so the card can show its current evidence images. Offer 2–3 options with 2–8 characters each. For delivery approval, set ticketKey and use action {"type":"ticket.instruct","kind":"approve"} so the ticket Bot completes delivery or closes the review. The ticket stays in review when the user clicks. Keep technical details and disposition notes in the discussion thread.',
  required: ['channelId', 'authorId', 'authorKind', 'card'],
  properties: {
    channelId: idString,
    authorId: nonEmpty,
    authorKind: authorKindProperty,
    card: postableRichCardSchema,
    text: { type: 'string', maxLength: 40_000 },
    threadRootId: idString,
  },
  additionalProperties: false,
} as const satisfies JsonSchema
export const channelCardPostResultSchema = messageResultSchema

export const channelMessageListParamsSchema = {
  type: 'object',
  description: 'List the channel main feed, oldest first: the newest limit messages, or the limit messages before the one with the given id. Thread replies are never included.',
  required: ['channelId'],
  properties: {
    channelId: idString,
    limit: { type: 'integer', minimum: 1, maximum: 1000 },
    before: idString,
  },
  additionalProperties: false,
} as const satisfies JsonSchema
const activeRunsSchema = {
  type: 'array',
  items: {
    type: 'object', additionalProperties: false,
    required: ['botId', 'status', 'startedAt', 'updatedAt'],
    properties: {
      botId: idString, status: { enum: BOT_ACTIVITY_STATUSES },
      threadRootId: idString, replyToMessageId: idString, error: { type: 'string' },
      startedAt: { type: 'string' }, updatedAt: { type: 'string' },
    },
  },
} as const satisfies JsonSchema

export const channelMessageListResultSchema = {
  type: 'object',
  required: ['messages', 'hasMore', 'threads'],
  properties: {
    activeRuns: activeRunsSchema,
    messages: { type: 'array', items: channelMessageSchema },
    hasMore: { type: 'boolean' },
    threads: {
      type: 'array',
      items: {
        type: 'object',
        required: ['threadRootId', 'replyCount', 'lastReplyAt'],
        properties: { threadRootId: idString, replyCount: { type: 'integer', minimum: 1 }, lastReplyAt: { type: 'string' } },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
} as const satisfies JsonSchema

export const channelThreadListParamsSchema = {
  type: 'object',
  required: ['channelId', 'threadRootId'],
  properties: {
    channelId: idString,
    threadRootId: idString,
    limit: { type: 'integer', minimum: 1, maximum: 200 },
    before: idString,
  },
  additionalProperties: false,
} as const satisfies JsonSchema
export const channelThreadListResultSchema = {
  type: 'object',
  required: ['root', 'replies', 'hasMore', 'totalReplies'],
  properties: {
    activeRuns: activeRunsSchema,
    root: channelMessageSchema,
    replies: { type: 'array', items: channelMessageSchema },
    hasMore: { type: 'boolean' },
    totalReplies: { type: 'integer', minimum: 0 },
  },
  additionalProperties: false,
} as const satisfies JsonSchema
