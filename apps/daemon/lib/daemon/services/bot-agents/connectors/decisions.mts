/**
 * Decision cards offered to the private chat of each listed member of a connection bound to a project Bot:
 * the text of the push, the reference its buttons carry and the record kept for each; an empty allowlist has
 * no member to address, so it offers no decision.
 *
 * Pure functions only; the connector manager owns sending, answering presses and persisting the records.
 */

import { randomInt } from 'node:crypto'
import type { ChannelRecord, DecisionCardPayload, RichCardPayload } from '@wrenyard/protocol/channel'
import { richCardText, ticketDetailUrl } from '../ticket-cards.mts'
import type { DecisionPushRecord, ExternalButton } from './types.mts'

const REF_LENGTH = 10
const REF_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'
/** `d:<ref>:<option index>`: a reference of 8 to 12 base36 characters and an index, far below the 64 bytes of a callback_data. */
const CALLBACK_DATA = /^d:([a-z0-9]{8,12}):(\d{1,3})$/u
/** Reserve room for HTML escaping and the in-place settled suffix within Telegram's 4096-char limit. */
const DECISION_BODY_MAX_CHARS = 1800
const DECISION_COMPANION_MAX_CHARS = 800

function clipChars(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

export interface DecisionPushTextOptions {
  /** Accompanying message body context (e.g. from the unified `message` tool). */
  bodyText?: string
  /** Optional companion summary cards (`ticket`/`evidence`/`diff`) from the same message; `live-run` is ignored. */
  companionCards?: readonly RichCardPayload[]
  /** Optional external Web App base URL for detail links; omitted when unconfigured. */
  webBaseUrl?: string
}

export const DECISION_PUSH_HEADING = '待拍板'
export const DECISION_NO_PERMISSION = '你没有权限处理该决策'
export const DECISION_GONE = '已由后续消息取代'
export const DECISION_DONE = '该决策已处理'
export const DECISION_SUBMITTED = '已提交'
export const DECISION_PROPOSAL_STALE = '已由后续消息取代'
export const DECISION_SUBMIT_FAILED = '⚠️ 未能提交，请到工坊处理'

export function decisionChosenText(label: string): string {
  return `✅ 已选择：${label}`
}

export function decisionHandledText(result: string): string {
  return `已处理：${result}`
}

/** A random reference that names one push and carries no readable information. */
export function newDecisionRef(): string {
  let ref = ''
  for (let index = 0; index < REF_LENGTH; index++) ref += REF_ALPHABET[randomInt(REF_ALPHABET.length)]
  return ref
}

/**
 * The text a member reads: the heading with the channel and the ticket, optional body context and companion
 * summary cards from the same message, then the decision prompt and summary (plus an optional Web detail link).
 */
export function decisionPushText(
  channel: ChannelRecord,
  card: DecisionCardPayload,
  options?: DecisionPushTextOptions,
): string {
  const heading = [DECISION_PUSH_HEADING, `#${channel.name}`, card.ticketKey].filter(Boolean).join(' · ')
  const prompt = card.prompt.trim()
  const summary = card.summary?.trim()
  const body = options?.bodyText?.trim()
  const includeBody = body && body !== prompt ? clipChars(body, DECISION_BODY_MAX_CHARS) : undefined
  const companions = (options?.companionCards ?? [])
    .filter(item => item.kind === 'ticket' || item.kind === 'evidence' || item.kind === 'diff')
    .map(item => clipChars(richCardText(item, false, { webBaseUrl: options?.webBaseUrl }), DECISION_COMPANION_MAX_CHARS))
    .filter(Boolean)
  const detailUrl = card.ticketKey && companions.length === 0 ? ticketDetailUrl(card.ticketKey, options?.webBaseUrl) : undefined

  const questionBlock = [prompt, summary, detailUrl ? `查看详情: ${detailUrl}` : undefined].filter(Boolean).join('\n')
  if (!includeBody && companions.length === 0) {
    return [heading, questionBlock].filter(Boolean).join('\n')
  }
  return [
    [heading, includeBody].filter(Boolean).join('\n'),
    ...companions,
    questionBlock,
  ].filter(Boolean).join('\n\n')
}

/** One button per option, in order; each carries the reference and the index of its option. */
export function decisionButtons(record: Pick<DecisionPushRecord, 'ref' | 'options'>): ExternalButton[] {
  return record.options.map((label, index) => ({ label, data: `d:${record.ref}:${index}` }))
}

/** The reference and the option index behind the data of a pressed button; nothing for data of another shape. */
export function parseDecisionCallback(data: string): { ref: string; optionIndex: number } | undefined {
  const match = CALLBACK_DATA.exec(data)
  return match ? { ref: match[1]!, optionIndex: Number(match[2]) } : undefined
}

/** What a resolved card settled on, in words: the chosen option, or that the proposal expired. */
export function decisionResult(card: DecisionCardPayload): string {
  if (card.resolvedOptionId === 'stale') return DECISION_PROPOSAL_STALE
  return card.options.find(option => option.id === card.resolvedOptionId)?.label ?? card.resolvedOptionId ?? ''
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read back one persisted push; anything malformed is dropped. */
export function readDecisionPushRecord(value: unknown): DecisionPushRecord | undefined {
  if (!isPlainObject(value)) return undefined
  const { ref, connectorId, channelId, messageId, cardIndex, chatId, text, options, platformMessageId, status, createdAt, sentAt } = value
  if (typeof ref !== 'string' || !/^[a-z0-9]{8,12}$/u.test(ref) || typeof connectorId !== 'string' || !connectorId ||
      typeof channelId !== 'string' || !channelId || typeof messageId !== 'string' || !messageId ||
      typeof cardIndex !== 'number' || !Number.isSafeInteger(cardIndex) || cardIndex < 0 ||
      typeof chatId !== 'string' || !chatId || typeof text !== 'string' ||
      !Array.isArray(options) || !options.every(label => typeof label === 'string') || typeof createdAt !== 'string' ||
      (status !== 'pending' && status !== 'delivered' && status !== 'collapsed' && status !== 'failed')) {
    return undefined
  }
  return {
    ref,
    connectorId,
    channelId,
    messageId,
    cardIndex,
    chatId,
    text,
    options: options as string[],
    ...(typeof platformMessageId === 'string' && platformMessageId ? { platformMessageId } : {}),
    status,
    createdAt,
    ...(typeof sentAt === 'string' ? { sentAt } : {}),
  }
}
