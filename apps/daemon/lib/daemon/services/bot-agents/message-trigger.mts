import { createHash } from 'node:crypto'
import type { ToolSpec } from '@wrenyard/ai/transport'
import { MAX_TICKET_ATTACHMENTS_PER_UPLOAD } from '@wrenyard/protocol/common'
import { BOT_ID_PATTERN } from '@wrenyard/protocol/agent'
import {
  DECISION_MAX_OPTIONS,
  DECISION_MIN_OPTIONS,
  DECISION_OPTION_LABEL_MAX_LENGTH,
  DECISION_PROMPT_MAX_LENGTH,
  DECISION_STALE,
  DECISION_SUMMARY_MAX_LENGTH,
  projectBotId,
  rootProjectOf,
  type ChannelAttachment,
  type DecisionOption,
  type EvidenceArtifactMediaType,
  type RichCardPayload,
} from '@wrenyard/protocol/channel'
import { channelEscalationPolicy, escalationCategories, type EscalationCategory } from '../../../core/ticket/rework-policy.mts'
import type { TicketView } from '../../../core/ticket/types.mts'
import { KEY_PATTERN } from '../../../core/ticket/persistence.mts'
import { CHANNEL_MESSAGE_MAX_CARDS, CHANNEL_MESSAGE_TEXT_MAX_LENGTH } from '../channel-store.mts'
import { assertTextLimit } from './human-replies.mts'

/** How an address is written. The literal "#root" is a placeholder, never an address. */
const ADDRESSING = 'Use "#<root>" for a project channel, "#<root>:<threadId>" for an existing thread, "#<KEY>" for an execution ticket (case-insensitive) or "@<botId>" for a private message to a Bot. Omit `to` to reply in the current channel, thread or external conversation. Never use a bare key or a worker session name.'

const ticketCardInputSchema = {
  type: 'object',
  required: ['kind', 'ticketKey'],
  additionalProperties: false,
  properties: {
    kind: { const: 'ticket' },
    ticketKey: { type: 'string', minLength: 1, description: 'Existing ticket key; title, status, project and spec summary are hydrated by the server.' },
    summary: { type: 'string', description: 'Optional plain-language summary override.' },
  },
} as const

const evidenceCardInputSchema = {
  type: 'object',
  required: ['kind', 'ticketKey'],
  additionalProperties: false,
  properties: {
    kind: { const: 'evidence' },
    ticketKey: { type: 'string', minLength: 1, description: 'Existing ticket key; recorded acceptance evidence is hydrated when artifacts are omitted.' },
    summary: { type: 'string', description: 'Optional summary of the evidence; defaults to the ticket title.' },
    artifacts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['uri', 'mediaType'],
        additionalProperties: false,
        properties: {
          uri: { type: 'string', minLength: 1 },
          mediaType: { type: 'string', enum: ['image', 'video'] },
        },
      },
    },
  },
} as const

const diffCardInputSchema = {
  type: 'object',
  required: ['kind', 'ticketKey'],
  additionalProperties: false,
  properties: {
    kind: { const: 'diff' },
    ticketKey: { type: 'string', minLength: 1, description: 'Existing ticket key; commit count and diff stats are hydrated by the server.' },
    summary: { type: 'string', description: 'Optional diff summary; defaults to the latest commit or ticket title.' },
    commitCount: { type: 'integer', minimum: 0, description: 'Optional fallback commit count when git metadata is unavailable.' },
  },
} as const

const decisionCardInputSchema = {
  type: 'object',
  required: ['kind', 'prompt', 'options'],
  additionalProperties: false,
  properties: {
    kind: { const: 'decision' },
    ticketKey: { type: 'string', minLength: 1, description: 'Open ticket of this project that the decision is about.' },
    prompt: { type: 'string', minLength: 1, maxLength: DECISION_PROMPT_MAX_LENGTH, description: 'The question in one plain sentence that names the ticket, if any.' },
    summary: { type: 'string', maxLength: DECISION_SUMMARY_MAX_LENGTH, description: 'What the user needs to know to decide without opening the ticket. Omit when the question is enough.' },
    options: {
      type: 'array',
      minItems: DECISION_MIN_OPTIONS,
      maxItems: DECISION_MAX_OPTIONS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'label'],
        properties: {
          id: { type: 'string', minLength: 1, description: `A short unique id other than "${DECISION_STALE}".` },
          label: { type: 'string', minLength: 1, maxLength: DECISION_OPTION_LABEL_MAX_LENGTH, description: 'Button text, best kept to 2–8 characters.' },
        },
      },
    },
  },
} as const

function messageCardsProperty(includeDecision: boolean) {
  return {
    type: 'array',
    minItems: 1,
    maxItems: CHANNEL_MESSAGE_MAX_CARDS,
    items: {
      oneOf: includeDecision
        ? [ticketCardInputSchema, evidenceCardInputSchema, diffCardInputSchema, decisionCardInputSchema]
        : [ticketCardInputSchema, evidenceCardInputSchema, diffCardInputSchema],
    },
    description: includeDecision
      ? 'Optional structured rich cards (ticket, evidence, diff, decision) delivered together with text in one message. Ticket metadata, evidence and diff stats are hydrated by the server; live-run cards are managed by the system and rejected.'
      : 'Optional structured rich cards (ticket, evidence, diff) delivered together with text in one message. Ticket metadata, evidence and diff stats are hydrated by the server; live-run cards are managed by the system and rejected.',
  } as const
}

export const MESSAGE_TOOL = {
  name: 'message',
  description: `Send a message with required non-empty text, optional structured cards and optional local file attachments. ${ADDRESSING} The sender's permissions decide which targets it may use.`,
  parameters: { type: 'object', properties: {
    text: { type: 'string', minLength: 1, description: 'Required non-empty message text. Never send empty text with cards or attachments.' },
    to: { type: 'string', description: 'Optional target: "#<root>", "#<root>:<threadId>", "#<KEY>" or "@<botId>". Omit to reply in the current channel, thread or external conversation.' },
    thread: { type: 'string', description: 'Optional channel thread root message ID. Must match any threadId in to.' },
    cards: messageCardsProperty(false),
    attachments: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: MAX_TICKET_ATTACHMENTS_PER_UPLOAD,
      description: 'Local files in the workspace, this project\'s ticket evidence directory, or the temporary output directory. Relative paths start at the workspace.' },
  }, required: ['text'], additionalProperties: false },
} satisfies ToolSpec

const REVIEW_CARD_FIELDS = {
  headline: { type: 'string', description: 'Write a one-sentence decision card title in up to 60 characters. Identify the ticket and the delivery decision.' },
  question: { type: 'string', description: 'Write a one-sentence explanation in up to 40 characters. Include the context the owner needs to decide from the card.' },
} as const

const REPORT_TEXT_LIMIT = 300
const REVIEW_SUMMARY_LIMIT = 120

export const REVIEW_SUMMARY_FIELDS = {
  whatChanged: { type: 'string', description: `Say what changed for the user in one sentence (up to ${REVIEW_SUMMARY_LIMIT} characters).` },
  whatVerified: { type: 'string', description: `Say how you verified the result in one sentence (up to ${REVIEW_SUMMARY_LIMIT} characters).` },
  reason: { type: 'string', description: `Say why it is ready to deliver or what needs human judgment in one sentence (up to ${REVIEW_SUMMARY_LIMIT} characters).` },
} as const
const REVIEW_FIELDS = Object.keys(REVIEW_SUMMARY_FIELDS) as (keyof typeof REVIEW_SUMMARY_FIELDS)[]
const reviewSchema = { type: 'object', properties: { ...REVIEW_SUMMARY_FIELDS, ...REVIEW_CARD_FIELDS },
  required: REVIEW_FIELDS, additionalProperties: false } as const

export function assertReviewSummaryLength(review: Pick<MessageReview, keyof typeof REVIEW_SUMMARY_FIELDS>): void {
  for (const field of REVIEW_FIELDS) {
    assertTextLimit(field, review[field], REVIEW_SUMMARY_LIMIT, REVIEW_SUMMARY_FIELDS[field].description)
  }
}

export function projectChannelMessageTool(options?: { allowDecision?: boolean }): ToolSpec {
  const allowDecision = options?.allowDecision !== false
  return {
    ...MESSAGE_TOOL,
    description: [
      ADDRESSING,
      'Always provide non-empty text, and attach ticket, evidence, diff' + (allowDecision ? ' or decision' : '') + ' cards and/or attachments in the same message.',
      allowDecision ? 'When a user decision is required, send a decision card with 2–4 options (set ticketKey for an open ticket) and end your turn.' : '',
      'You may address only this project\'s channel, its threads and its execution tickets. Use ticket messages for discussion only. Apply delivery, rework and cancellation directly with ticket tools. Publish to the channel only when users need an update.',
    ].filter(Boolean).join(' '),
    parameters: {
      ...MESSAGE_TOOL.parameters,
      properties: {
        ...MESSAGE_TOOL.parameters.properties,
        cards: messageCardsProperty(allowDecision),
      },
    },
  }
}

/** A ticket Bot can only report privately to its root project Bot. */
export function ticketChannelMessageTool(root: string | undefined): ToolSpec {
  const target = root && `@${projectBotId(root)}`
  const escalation = target
    ? `Report privately to this ticket's project Bot with to: "${target}". Keep fixable gate failures and defects on this ticket with ticket_rework or agent_session. Message "${target}" for a project decision (including skipping ACs, bypassing checks or cancelling), a scope change, an external blocker or a human review, optionally with category (${escalationCategories.join(', ')}) and a review summary (whatChanged, whatVerified, reason), plus a one-sentence headline that names the ticket and what the owner is deciding and a one-sentence question that lets the owner decide from the card without opening the ticket.`
    : 'This ticket has no project Bot to report to. Keep the work on this ticket with agent_session and settle the matter in this discussion.'
  return { ...MESSAGE_TOOL, description: `${escalation} ${channelEscalationPolicy}`,
    parameters: { ...MESSAGE_TOOL.parameters, required: ['to', 'text'], properties: {
      to: { type: 'string', description: target ? `Only "${target}" is allowed.` : 'No available target.' },
      attachments: MESSAGE_TOOL.parameters.properties.attachments,
      text: { type: 'string', minLength: 1, description: `Write 1–3 sentences (aim for 150 characters, at most ${REPORT_TEXT_LIMIT}). Lead with the blocker or decision. Leave ticket facts to the report envelope.` },
      category: { type: 'string', enum: [...escalationCategories], description: 'What the report asks for.' }, review: reviewSchema } } }
}

/** The `attachments` argument of a `message` call: 1 to 20 non-empty local paths, or omitted. */
export function parseAttachmentPaths(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TICKET_ATTACHMENTS_PER_UPLOAD || value.some(path => typeof path !== 'string' || !path.trim())) {
    throw new Error(`Supply 1 to ${MAX_TICKET_ATTACHMENTS_PER_UPLOAD} local attachment paths.`)
  }
  return value
}

export type MessageCardInput =
  | { kind: 'ticket'; ticketKey: string; summary?: string }
  | { kind: 'evidence'; ticketKey: string; summary?: string; artifacts?: { uri: string; mediaType: EvidenceArtifactMediaType }[] }
  | { kind: 'diff'; ticketKey: string; summary?: string; commitCount?: number }
  | { kind: 'decision'; ticketKey?: string; prompt: string; summary?: string; options: DecisionOption[] }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertAllowedFields(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (key !== 'kind' && !allowed.includes(key)) {
      throw new Error(`${label} has unknown field ${key}.`)
    }
  }
}

function requireNonEmpty(value: Record<string, unknown>, key: string, label: string): string {
  const field = value[key]
  if (typeof field !== 'string' || !field.trim()) throw new Error(`${label}.${key} must be a non-empty string.`)
  return field.trim()
}

function optionalText(value: Record<string, unknown>, key: string, label: string): string | undefined {
  const field = value[key]
  if (field === undefined) return undefined
  if (typeof field !== 'string') throw new Error(`${label}.${key} must be a string.`)
  return field.trim()
}

export const MESSAGE_MAX_TICKET_CARDS = 5

/** Parse and validate structured cards passed to the `message` tool before server hydration. */
export function parseMessageCards(value: unknown): MessageCardInput[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length === 0 || value.length > CHANNEL_MESSAGE_MAX_CARDS) {
    throw new Error(`Supply 1 to ${CHANNEL_MESSAGE_MAX_CARDS} structured cards.`)
  }
  let decisionCount = 0
  let ticketCount = 0
  const parsed = value.map((item, index): MessageCardInput => {
    const label = `cards[${index}]`
    if (!isPlainObject(item)) throw new Error(`${label} must be an object.`)
    const { kind } = item
    if (kind === 'live-run') {
      throw new Error('live-run cards are managed by the system and cannot be sent manually via message.')
    }
    if (kind === 'diff-tbd') {
      throw new Error('diff-tbd is retired; use kind "diff" instead.')
    }
    switch (kind) {
      case 'ticket': {
        ticketCount += 1
        assertAllowedFields(item, ['ticketKey', 'summary', 'title', 'status', 'project', 'specSummary', 'ticketType'], label)
        const ticketKey = requireNonEmpty(item, 'ticketKey', label).toUpperCase()
        const summary = optionalText(item, 'summary', label)
        return { kind: 'ticket', ticketKey, ...(summary ? { summary } : {}) }
      }
      case 'evidence': {
        assertAllowedFields(item, ['ticketKey', 'summary', 'artifacts'], label)
        const ticketKey = requireNonEmpty(item, 'ticketKey', label).toUpperCase()
        const summary = optionalText(item, 'summary', label)
        let artifacts: { uri: string; mediaType: EvidenceArtifactMediaType }[] | undefined
        if (item.artifacts !== undefined) {
          if (!Array.isArray(item.artifacts)) throw new Error(`${label}.artifacts must be an array.`)
          artifacts = item.artifacts.map((artifact, artifactIndex) => {
            const artifactLabel = `${label}.artifacts[${artifactIndex}]`
            if (!isPlainObject(artifact) || Object.keys(artifact).some(key => key !== 'uri' && key !== 'mediaType')) {
              throw new Error(`${artifactLabel} must be { uri, mediaType }.`)
            }
            const uri = requireNonEmpty(artifact, 'uri', artifactLabel)
            if (artifact.mediaType !== 'image' && artifact.mediaType !== 'video') {
              throw new Error(`${artifactLabel}.mediaType must be 'image' or 'video'.`)
            }
            return { uri, mediaType: artifact.mediaType }
          })
        }
        return { kind: 'evidence', ticketKey, ...(summary ? { summary } : {}), ...(artifacts !== undefined ? { artifacts } : {}) }
      }
      case 'diff': {
        assertAllowedFields(item, ['ticketKey', 'summary', 'commitCount', 'filesChanged', 'additions', 'deletions'], label)
        const ticketKey = requireNonEmpty(item, 'ticketKey', label).toUpperCase()
        const summary = optionalText(item, 'summary', label)
        let commitCount: number | undefined
        if (item.commitCount !== undefined) {
          if (typeof item.commitCount !== 'number' || !Number.isSafeInteger(item.commitCount) || item.commitCount < 0) {
            throw new Error(`${label}.commitCount must be a non-negative integer.`)
          }
          commitCount = item.commitCount
        }
        return { kind: 'diff', ticketKey, ...(summary ? { summary } : {}), ...(commitCount !== undefined ? { commitCount } : {}) }
      }
      case 'decision': {
        decisionCount += 1
        assertAllowedFields(item, ['ticketKey', 'prompt', 'summary', 'options', 'decisionId'], label)
        const prompt = requireNonEmpty(item, 'prompt', label)
        if (Array.from(prompt).length > DECISION_PROMPT_MAX_LENGTH) {
          throw new Error(`${label}.prompt must be at most ${DECISION_PROMPT_MAX_LENGTH} characters.`)
        }
        const summary = optionalText(item, 'summary', label)
        if (summary !== undefined && Array.from(summary).length > DECISION_SUMMARY_MAX_LENGTH) {
          throw new Error(`${label}.summary must be at most ${DECISION_SUMMARY_MAX_LENGTH} characters.`)
        }
        const rawOptions = item.options
        if (!Array.isArray(rawOptions) || rawOptions.length < DECISION_MIN_OPTIONS || rawOptions.length > DECISION_MAX_OPTIONS) {
          throw new Error(`Offer ${DECISION_MIN_OPTIONS} to ${DECISION_MAX_OPTIONS} options.`)
        }
        const seen = new Set<string>()
        const options: DecisionOption[] = rawOptions.map((option, optionIndex) => {
          const optionLabel = `${label}.options[${optionIndex}]`
          if (!isPlainObject(option) || Object.keys(option).some(key => key !== 'id' && key !== 'label')) {
            throw new Error(`${optionLabel} must be { id, label }.`)
          }
          const id = requireNonEmpty(option, 'id', optionLabel)
          if (id === DECISION_STALE) throw new Error(`${optionLabel}.id reserves ${DECISION_STALE}.`)
          if (seen.has(id)) throw new Error(`${optionLabel}.id ${id} is duplicated.`)
          seen.add(id)
          const text = requireNonEmpty(option, 'label', optionLabel)
          if (Array.from(text).length > DECISION_OPTION_LABEL_MAX_LENGTH) {
            throw new Error(`${optionLabel}.label must be at most ${DECISION_OPTION_LABEL_MAX_LENGTH} characters.`)
          }
          return { id, label: text }
        })
        const rawTicketKey = item.ticketKey === undefined ? undefined : requireNonEmpty(item, 'ticketKey', label).toUpperCase()
        return {
          kind: 'decision',
          prompt,
          ...(summary ? { summary } : {}),
          options,
          ...(rawTicketKey ? { ticketKey: rawTicketKey } : {}),
        }
      }
      default:
        throw new Error(`${label} has unsupported kind ${JSON.stringify(kind)}.`)
    }
  })
  if (ticketCount > MESSAGE_MAX_TICKET_CARDS) {
    throw new Error(`At most ${MESSAGE_MAX_TICKET_CARDS} ticket cards may be sent per message.`)
  }
  if (decisionCount > 1) throw new Error('At most one decision card may be sent per message.')
  return parsed
}

export type MessageAddress =
  | { kind: 'current' }
  | { kind: 'channel'; root: string; thread?: string }
  | { kind: 'ticket'; key: string }
  | { kind: 'bot'; id: string }

/** A ticket channel (with its root project, when bound to one), a root project channel or a named Bot. */
export type MessageSender = { kind: 'ticket'; key: string; root?: string } | { kind: 'project'; root: string } | { kind: 'bot'; id: string }
export interface MessageReview { whatChanged: string; whatVerified: string; reason: string; headline?: string; question?: string }
/** What a ticket Bot reports privately to its project Bot. */
export interface MessageReport { category?: EscalationCategory; review?: MessageReview }
export interface MessageTrigger {
  id: string
  address: MessageAddress
  text: string
  thread?: string
  cards?: MessageCardInput[]
  attachmentPaths?: string[]
  attachments?: string[]
  report?: MessageReport
}

export interface MessageDeliveryResult {
  id: string
  messageId?: string
  threadRootId?: string
  cards?: RichCardPayload[]
  attachments?: { name: string; bytes: number }[]
  /** Set when the delivered message carries a decision card and suspends the current turn. */
  awaitingDecision?: boolean
}

/** Who is sending and what it may address. A refused address names these targets verbatim. */
export interface MessageScope {
  sender: MessageSender
  /** The sending channel or Bot, such as `#APP-11`, `#app` or `@chief`. */
  from: string
  /** What the sender may address, most specific first. */
  allowed: readonly string[]
  /** Why nothing may be addressed, when `allowed` is empty. */
  none?: string
  /** What the sender does instead of messaging a session. */
  hint?: string
}

const BOT_ID = new RegExp(BOT_ID_PATTERN)
const listed = (items: readonly string[], fallback: string) => items.length > 0 ? items.join(', ') : fallback

/** The allowed addresses listed in permission errors. */
export function messageScope(sender: MessageSender, targets: { tickets?: readonly string[]; channels?: readonly string[]; bots?: readonly string[] } = {}): MessageScope {
  if (sender.kind === 'ticket') {
    return { sender, from: `#${sender.key}`, allowed: sender.root ? [`"@${projectBotId(sender.root)}" (project Bot)`] : [],
      ...(sender.root ? {} : { none: 'this ticket has no project Bot to report to' }), hint: 'Use agent_session to run or resume worker/reviewer sessions.' }
  }
  if (sender.kind === 'project') {
    const tickets = (targets.tickets ?? []).slice(0, 5).map(key => `"#${key}"`)
    return { sender, from: `#${sender.root}`, allowed: [`"#${sender.root}", "#${sender.root}:<threadId>"`, `${listed(tickets, '"#<KEY>"')} (ticket channels of this project)`] }
  }
  return { sender, from: `@${sender.id}`, allowed: [
    `project channels (${listed((targets.channels ?? []).map(root => `#${root}`), 'none registered')})`,
    `ticket channels ("#<KEY>")`,
    `Bots (${listed((targets.bots ?? []).map(id => `@${id}`), 'none enabled')})`,
  ] }
}

/** The error of a refused address: what went wrong, then exactly what the sender may address instead. */
export function refusedAddress(scope: MessageScope, detail = 'Invalid address.'): Error {
  const allowed = scope.allowed.length > 0 ? scope.allowed.join(', ') : `none, ${scope.none ?? 'this sender cannot send messages'}`
  return new Error([detail, `Allowed targets from ${scope.from}: ${allowed}.`, ...(scope.hint ? [scope.hint] : [])].join(' '))
}

/** Only a project channel can have an inline thread ID. */
export function parseMessageAddress(to: string): MessageAddress | undefined {
  const [name, thread, extra] = to.startsWith('#') ? to.slice(1).split(':') : ['']
  if (extra !== undefined || (thread !== undefined && (!thread || /\s/u.test(thread)))) return undefined
  // The key shape comes first: a ticket key is also a valid single project segment.
  if (KEY_PATTERN.test(name.toUpperCase())) return thread === undefined ? { kind: 'ticket', key: name.toUpperCase() } : undefined
  if (name !== '' && name !== 'root' && !/[\s#@]/u.test(name) && rootProjectOf(name) === name) return { kind: 'channel', root: name, ...(thread && { thread }) }
  const id = to.startsWith('@') ? to.slice(1).trim() : ''
  return BOT_ID.test(id) ? { kind: 'bot', id } : undefined
}

/** The optional category and review of a report; an invalid one is refused. */
export function parseMessageReport(args: Record<string, unknown>): MessageReport {
  const category = escalationCategories.find(allowed => allowed === args.category)
  if (args.category !== undefined && category === undefined) {
    throw new Error(`Choose a channel escalation category: ${escalationCategories.join(', ')}. ${channelEscalationPolicy}`)
  }
  const value = args.review
  let review: MessageReview | undefined
  if (value !== undefined) {
    const record = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
    if (!record || Object.keys(record).some(key => !Object.hasOwn(REVIEW_SUMMARY_FIELDS, key) && !Object.hasOwn(REVIEW_CARD_FIELDS, key))) throw new Error('Supply the review summary as whatChanged, whatVerified and reason.')
    review = {} as MessageReview
    for (const field of REVIEW_FIELDS) {
      const text = record[field]
      if (typeof text !== 'string' || !text.trim()) throw new Error('Supply the review summary as whatChanged, whatVerified and reason.')
      review[field] = text.trim()
    }
    for (const field of Object.keys(REVIEW_CARD_FIELDS) as (keyof typeof REVIEW_CARD_FIELDS)[]) {
      const text = record[field]
      if (text === undefined) continue
      if (typeof text !== 'string' || !text.trim()) throw new Error('Supply headline and question as non-empty sentences.')
      review[field] = text.trim()
    }
  }
  return category !== undefined || review !== undefined ? { ...(category !== undefined && { category }), ...(review && { review }) } : {}
}

/** Validate one `message` call of `scope.sender`; a refused address reports what that sender may use. */
export function messageTrigger(args: Record<string, unknown>, scope: MessageScope, ids: { runId?: string; callId?: string }): MessageTrigger {
  const { runId, callId } = ids
  if (!runId || !callId) throw new Error('A tool call ID is required to send a message.')
  const { sender } = scope
  const ticketReport = sender.kind === 'ticket'
  let address: MessageAddress
  if (args.to === undefined) {
    if (ticketReport) throw refusedAddress(scope)
    address = { kind: 'current' }
  } else {
    const to = typeof args.to === 'string' ? args.to : ''
    const parsed = parseMessageAddress(to.includes(':') ? to : to.trim())
    if (!parsed) throw refusedAddress(scope)
    address = parsed
  }
  const text = typeof args.text === 'string' ? args.text.trim() : ''
  if (typeof args.text !== 'string' || !text || text.length > CHANNEL_MESSAGE_TEXT_MAX_LENGTH) {
    throw new Error(`Message text is required and must be a non-empty string (up to ${CHANNEL_MESSAGE_TEXT_MAX_LENGTH} characters).`)
  }
  if (ticketReport && (!sender.root || address.kind !== 'bot' || address.id !== projectBotId(sender.root))) {
    throw refusedAddress(scope, 'This sender is not allowed to message that address.')
  }
  if (ticketReport && /^(?:placeholder|tbd|todo|n\/a|待补充|占位(?:符)?|[.。…-]+)[.!。]*$/iu.test(text)) {
    throw new Error('Describe the concrete blocker and the decision needed before reporting it.')
  }
  if (ticketReport) assertTextLimit('Report text', text, REPORT_TEXT_LIMIT, 'Keep only the blocker, the suggested resolution and the decision you need.')
  const paths = parseAttachmentPaths(args.attachments)
  const cards = parseMessageCards(args.cards)
  if (cards.length > 0) {
    if (cards.some(card => card.kind === 'decision') && sender.kind !== 'project') {
      throw new Error('Only a project channel Owner Bot can send a decision card.')
    }
    if (ticketReport) throw new Error('Ticket reports do not accept cards.')
    if (address.kind === 'bot' || address.kind === 'ticket') {
      throw new Error('Structured cards can only be sent to a channel, thread or external conversation.')
    }
  }
  const inline = address.kind === 'channel' ? address.thread : undefined
  const thread = args.thread === undefined ? inline : typeof args.thread === 'string' ? args.thread.trim() : ''
  if (args.thread !== undefined && ((address.kind !== 'channel' && address.kind !== 'current') || !thread || /\s/u.test(thread))) {
    throw new Error('Supply a thread root ID only with a channel address or current channel.')
  }
  if (inline && inline !== thread) throw new Error('The thread argument conflicts with the thread ID in the address.')
  const report = parseMessageReport(args)
  if (Object.keys(report).length > 0 && !ticketReport) {
    throw new Error('category and review apply only to a private report from a ticket to its project Bot.')
  }
  if (ticketReport && report.review) assertReviewSummaryLength(report.review)
  const hash = createHash('sha256').update(JSON.stringify([runId, callId])).digest('hex')
  const id = `msg-${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
  return {
    id,
    address,
    text,
    ...(cards.length && { cards }),
    ...(paths.length && { attachmentPaths: paths }),
    ...(thread && { thread }),
    ...(Object.keys(report).length > 0 && { report }),
  }
}

export function messagePrompt(author: string, text: string, attachments?: (ChannelAttachment & { id: string })[]): string {
  return `[message from ${author}] ${text}` + (attachments?.length ? `\nAttachments: ${JSON.stringify(attachments)}` : '')
}

/** The structured envelope delivered to the project Bot. */
export interface MessageEnvelope {
  from: string
  key: string
  title: string
  status: string
  project: string | null
  gates: { passed: number; total: number }
  evidence: string[]
  category?: EscalationCategory
  review?: MessageReview
}

/** Assemble the envelope on the delivery path from the ticket as it is reported. */
export function reportEnvelope(ticket: TicketView, report?: MessageReport): MessageEnvelope {
  return {
    from: `#${ticket.key}`, key: ticket.key, title: ticket.title, status: ticket.status, project: ticket.project,
    gates: { passed: ticket.spec_summary.passed, total: ticket.spec_summary.total },
    evidence: (ticket.meta?.acceptance_evidence ?? []).map(artifact => artifact.uri),
    ...(report?.category !== undefined && { category: report.category }), ...(report?.review !== undefined && { review: report.review }),
  }
}

/** The report facts injected into the Owner Bot's turn. */
export function envelopeText(envelope: MessageEnvelope): string {
  return [
    `[report from ${envelope.from}] ${envelope.title} · ${envelope.status} · gates ${envelope.gates.passed}/${envelope.gates.total}`,
    envelope.category ? `category: ${envelope.category}` : '',
    ...(envelope.review ? [`whatChanged: ${envelope.review.whatChanged}`, `whatVerified: ${envelope.review.whatVerified}`, `reason: ${envelope.review.reason}`,
      ...(envelope.review.headline ? [`headline: ${envelope.review.headline}`] : []), ...(envelope.review.question ? [`question: ${envelope.review.question}`] : [])] : []),
    `evidence: ${envelope.evidence.length > 0 ? envelope.evidence.join(' ') : 'none'}`,
  ].filter(Boolean).join('\n')
}
