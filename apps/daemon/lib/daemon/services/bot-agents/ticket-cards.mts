import { currentTicketStatus, TICKET_STATUS_LABELS } from '@wrenyard/protocol/common'
import type { TicketCardPayload } from '@wrenyard/protocol/channel'
import type { TicketView } from '../../../core/ticket/types.mts'
import { ticketCard } from '../../../core/ticket/channel-events.mts'

const STATUS_ICONS: Readonly<Record<string, string>> = {
  backlog: '📋', todo: '🕐', in_progress: '🔄', blocked: '⛔', done: '✅', cancelled: '↩️',
}

function clip(text: string, max: number): string {
  const characters = Array.from(text)
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join('')}…`
}

/** Skip section headings and keep the first paragraph's text, including link labels. */
export function externalReplyTicketCard(ticket: TicketView): TicketCardPayload {
  const paragraph = ticket.description.replace(/^ {0,3}#{1,6}[ \t]+.*$/gmu, '').trim().split(/\n\s*\n/u, 1)[0] ?? ''
  const summary = paragraph
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/^ {0,3}(?:>\s?|[-+*]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/gmu, '')
    .replace(/`([^`]+)`|\*\*([^*]+)\*\*|~~([^~]+)~~|\*([^*]+)\*|\b_+([^_]+)_+\b/gu, '$1$2$3$4$5')
    .replace(/\s+/gu, ' ').trim()
  return { ...ticketCard(ticket), ...(summary && { summary: clip(summary, 120) }) }
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

/** Format plain lines for WeCom and Telegram's fallback, or escape each line before adding Telegram markup. */
export function ticketCardText(card: TicketCardPayload, html = false): string {
  const current = currentTicketStatus(card.status)
  const icon = STATUS_ICONS[current] ?? '📄'
  const status = TICKET_STATUS_LABELS[current as keyof typeof TICKET_STATUS_LABELS] ?? current
  const heading = `${card.ticketKey} ${card.title}`.replace(/\s+/gu, ' ')
  const detail = `${card.project ?? '无项目'} · ${status} · 测试 ${card.specSummary.passed}/${card.specSummary.total}`
  const lines = [detail, card.summary ?? ''].filter(Boolean)
  return html ? [`${icon} <b>${escapeHtml(heading)}</b>`, ...lines.map(escapeHtml)].join('\n')
    : [`${icon} ${heading}`, ...lines].join('\n')
}

/** Shorten before escaping so the fallback has the same content and no HTML entity or tag can be split. */
export function telegramTicketCard(card: TicketCardPayload, limit: number) {
  let html = ticketCardText(card, true)
  if (html.length > limit) {
    card = { ...card, ticketKey: clip(card.ticketKey, 32), title: clip(card.title, 384), status: clip(card.status, 32),
      project: card.project === null ? null : clip(card.project, 64), summary: clip(card.summary ?? '', 120) }
    html = ticketCardText(card, true)
  }
  return { html, plain: ticketCardText(card) }
}
