import { createHash } from 'node:crypto'
import type { ToolSpec } from '@wrenyard/ai/transport'
import { MAX_TICKET_ATTACHMENTS_PER_UPLOAD } from '@wrenyard/protocol/common'
import { BOT_ID_PATTERN } from '@wrenyard/protocol/agent'
import { rootProjectOf, type ChannelAttachment } from '@wrenyard/protocol/channel'
import { channelEscalationPolicy, escalationCategories, type EscalationCategory } from '../../../core/ticket/rework-policy.mts'
import type { TicketView } from '../../../core/ticket/types.mts'
import { KEY_PATTERN } from '../../../core/ticket/persistence.mts'
import { CHANNEL_MESSAGE_TEXT_MAX_LENGTH } from '../channel-store.mts'
import { assertTextLimit } from './human-replies.mts'

/** How an address is written. The literal "#root" is a placeholder, never an address. */
const ADDRESSING = 'Address a root project channel as "#<root>", a ticket channel as "#<KEY>" (the key is matched case-insensitively) or a named Bot as "@<botId>". Project and ticket channels have no named Bot: never address "<root>-bot", "ticket-bot", "worker" or a bare key.'

export const MESSAGE_TOOL = {
  name: 'message',
  description: `Send a message to a channel or a named Bot. ${ADDRESSING} The sender's permissions decide which of these it may use.`,
  parameters: { type: 'object', properties: {
    to: { type: 'string', description: '"#<root>", "#<KEY>" or "@<botId>".' },
    text: { type: 'string', description: 'The message to deliver. Optional with attachments.' },
    attachments: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: MAX_TICKET_ATTACHMENTS_PER_UPLOAD,
      description: 'Local files in the workspace, this project\'s ticket evidence directory, or the temporary output directory. Relative paths start at the workspace.' },
    thread: { type: 'string', description: 'Optional thread root message ID within the destination project channel.' },
  }, required: ['to'], additionalProperties: false },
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

/** The `message` tool of a root project channel: it addresses the ticket channels of its own project. */
export function projectChannelMessageTool(): ToolSpec {
  return { ...MESSAGE_TOOL, description: `Send a message to a ticket channel of this project. ${ADDRESSING} Answer a ticket channel's report with a clear ruling, or with the outcome of a decision the user made.` }
}

/** The `message` tool of a ticket channel: it reports to its own root project channel, named exactly. */
export function ticketChannelMessageTool(root: string | undefined): ToolSpec {
  const escalation = root
    ? `Escalate to this ticket's project channel with to: "#${root}". ${ADDRESSING} Keep gate failures and defects on this ticket with pi_session; message "#${root}" only for a product or requirements decision, a scope change, an external blocker or a human review, optionally with category (${escalationCategories.join(', ')}) and a review summary (whatChanged, whatVerified, reason), plus a one-sentence headline that names the ticket and what the owner is deciding and a one-sentence question that lets the owner decide from the card without opening the ticket.`
    : `This ticket has no project channel, so there is nobody to report to. ${ADDRESSING} Keep the work on this ticket with pi_session and settle the matter in this channel.`
  return { ...MESSAGE_TOOL, description: `Send a message to this ticket's project channel. ${escalation} ${channelEscalationPolicy}`,
    parameters: { ...MESSAGE_TOOL.parameters, properties: { ...MESSAGE_TOOL.parameters.properties,
      text: { type: 'string', description: `Write 1–3 sentences (aim for 150 characters, at most ${REPORT_TEXT_LIMIT}). Lead with the blocker or decision. Leave ticket facts to the cards.` },
      category: { type: 'string', enum: [...escalationCategories], description: 'What the report asks for.' }, review: reviewSchema } } }
}

/** The `attachments` argument of a `message` or `reply_files` call: up to 20 non-empty local paths, or nothing. */
export function parseAttachmentPaths(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_TICKET_ATTACHMENTS_PER_UPLOAD || value.some(path => typeof path !== 'string' || !path.trim())) {
    throw new Error(`Supply up to ${MAX_TICKET_ATTACHMENTS_PER_UPLOAD} local attachment paths.`)
  }
  return value
}

export type MessageAddress = { kind: 'channel'; root: string } | { kind: 'ticket'; key: string } | { kind: 'bot'; id: string }
/** A ticket channel (with its root project, when bound to one), a root project channel or a named Bot. */
export type MessageSender = { kind: 'ticket'; key: string; root?: string } | { kind: 'project'; root: string } | { kind: 'bot'; id: string }
export interface MessageReview { whatChanged: string; whatVerified: string; reason: string; headline?: string; question?: string }
/** What a ticket channel reports to its project channel. */
export interface MessageReport { category?: EscalationCategory; review?: MessageReview }
export interface MessageTrigger {
  id: string
  address: MessageAddress
  text: string
  thread?: string
  attachmentPaths?: string[]
  attachments?: string[]
  report?: MessageReport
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

/**
 * What one sender may address. A ticket channel reports to its own root project
 * channel only; a project channel addresses the ticket channels of its project;
 * named Bots address in-scope channels and other named Bots.
 */
export function messageScope(sender: MessageSender, targets: { tickets?: readonly string[]; channels?: readonly string[]; bots?: readonly string[] } = {}): MessageScope {
  if (sender.kind === 'ticket') {
    return { sender, from: `#${sender.key}`, allowed: sender.root ? [`"#${sender.root}" (project channel)`] : [],
      ...(sender.root ? {} : { none: 'this ticket has no project channel to report to' }), hint: 'Use pi_session to run or resume worker/reviewer sessions.' }
  }
  if (sender.kind === 'project') {
    const tickets = (targets.tickets ?? []).slice(0, 5).map(key => `"#${key}"`)
    return { sender, from: `#${sender.root}`, allowed: [`${listed(tickets, '"#<KEY>"')} (ticket channels of this project)`] }
  }
  return { sender, from: `@${sender.id}`, allowed: [
    `project channels (${listed((targets.channels ?? []).map(root => `#${root}`), 'none registered')})`,
    `ticket channels ("#<KEY>")`,
    `named Bots (${listed((targets.bots ?? []).map(id => `@${id}`), 'none enabled')})`,
  ] }
}

/** The error of a refused address: what went wrong, then exactly what the sender may address instead. */
export function refusedAddress(scope: MessageScope, detail = 'Invalid address.'): Error {
  const allowed = scope.allowed.length > 0 ? scope.allowed.join(', ') : `none, ${scope.none ?? 'this sender cannot send messages'}`
  return new Error([detail, `Allowed targets from ${scope.from}: ${allowed}.`, ...(scope.hint ? [scope.hint] : [])].join(' '))
}

/** `#<KEY>` is a ticket channel, `#<root>` a project channel and `@<id>` a named Bot; anything else is no address. */
export function parseMessageAddress(to: string): MessageAddress | undefined {
  const name = to.startsWith('#') ? to.slice(1).trim() : ''
  // The key shape comes first: a ticket key is also a valid single project segment.
  if (KEY_PATTERN.test(name.toUpperCase())) return { kind: 'ticket', key: name.toUpperCase() }
  if (name !== '' && name !== 'root' && !/[\s#@]/u.test(name) && rootProjectOf(name) === name) return { kind: 'channel', root: name }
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
  const to = typeof args.to === 'string' ? args.to.trim() : ''
  const address = parseMessageAddress(to)
  if (!address) throw refusedAddress(scope)
  const text = typeof args.text === 'string' ? args.text.trim() : ''
  const ticketReport = scope.sender.kind === 'ticket' && address.kind === 'channel' && scope.sender.root === address.root
  if (ticketReport && /^(?:placeholder|tbd|todo|n\/a|待补充|占位(?:符)?|[.。…-]+)[.!。]*$/iu.test(text)) {
    throw new Error('Describe the concrete blocker and the decision needed before reporting it.')
  }
  if (ticketReport) assertTextLimit('Report text', text, REPORT_TEXT_LIMIT, 'Keep only the blocker, the suggested resolution and the decision you need.')
  const paths = parseAttachmentPaths(args.attachments)
  if ((!text && !paths.length) || (args.text !== undefined && typeof args.text !== 'string') || text.length > CHANNEL_MESSAGE_TEXT_MAX_LENGTH) {
    throw new Error(`Supply message text (up to ${CHANNEL_MESSAGE_TEXT_MAX_LENGTH} characters) or attachments.`)
  }
  if (args.thread !== undefined && (address.kind !== 'channel' || typeof args.thread !== 'string' || !args.thread.trim())) {
    throw new Error('Supply a thread root ID only with a project channel address.')
  }
  const report = parseMessageReport(args)
  if (Object.keys(report).length > 0 && !(scope.sender.kind === 'ticket' && address.kind === 'channel')) {
    throw new Error('category and review apply only when a ticket channel reports to its project channel.')
  }
  if (ticketReport && report.review) assertReviewSummaryLength(report.review)
  const hash = createHash('sha256').update(JSON.stringify([runId, callId])).digest('hex')
  const id = `msg-${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
  return { id, address, text, ...(paths.length && { attachmentPaths: paths }), ...(typeof args.thread === 'string' && { thread: args.thread.trim() }), ...(Object.keys(report).length > 0 && { report }) }
}

export function messagePrompt(author: string, text: string, attachments?: (ChannelAttachment & { id: string })[]): string {
  return `[message from ${author}] ${text}` + (attachments?.length ? `\nAttachments: ${JSON.stringify(attachments)}` : '')
}

/** The structured envelope a ticket channel's report carries to its project channel. */
export interface MessageEnvelope {
  from: string
  key: string
  title: string
  status: string
  project: string | null
  candidate: string | null
  gates: { passed: number; total: number }
  evidence: string[]
  category?: EscalationCategory
  review?: MessageReview
}

/** Assemble the envelope on the delivery path from the ticket as it is reported. */
export function reportEnvelope(ticket: TicketView, report?: MessageReport): MessageEnvelope {
  return {
    from: `#${ticket.key}`, key: ticket.key, title: ticket.title, status: ticket.status, project: ticket.project,
    candidate: ticket.meta?.candidate_commit ?? null, gates: { passed: ticket.spec_summary.passed, total: ticket.spec_summary.total },
    evidence: (ticket.meta?.acceptance_evidence ?? []).map(artifact => artifact.uri),
    ...(report?.category !== undefined && { category: report.category }), ...(report?.review !== undefined && { review: report.review }),
  }
}

/** The report facts injected into the Owner Bot's turn. */
export function envelopeText(envelope: MessageEnvelope): string {
  return [
    `[report from ${envelope.from}] ${envelope.title} · ${envelope.status} · candidate ${envelope.candidate ?? 'none'} · gates ${envelope.gates.passed}/${envelope.gates.total}`,
    envelope.category ? `category: ${envelope.category}` : '',
    ...(envelope.review ? [`whatChanged: ${envelope.review.whatChanged}`, `whatVerified: ${envelope.review.whatVerified}`, `reason: ${envelope.review.reason}`,
      ...(envelope.review.headline ? [`headline: ${envelope.review.headline}`] : []), ...(envelope.review.question ? [`question: ${envelope.review.question}`] : [])] : []),
    `evidence: ${envelope.evidence.length > 0 ? envelope.evidence.join(' ') : 'none'}`,
  ].filter(Boolean).join('\n')
}
