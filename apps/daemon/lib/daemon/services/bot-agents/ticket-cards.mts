import { formatModelDisplayName } from '@wrenyard/protocol'
import { currentTicketStatus, TICKET_STATUS_LABELS } from '@wrenyard/protocol/common'
import type { DiffCardPayload, RichCardPayload, TicketCardPayload } from '@wrenyard/protocol/channel'
import type { TicketView } from '../../../core/ticket/types.mts'
import { ticketCard } from '../../../core/ticket/channel-events.mts'

const STATUS_ICONS: Readonly<Record<string, string>> = {
  backlog: '📋', todo: '🕐', in_progress: '🔄', blocked: '⛔', done: '✅', cancelled: '↩️',
}

export interface RichCardFormatOptions {
  /** Optional external Web App base URL (e.g. `https://wrenyard.example.com`). Omitted when unconfigured. */
  webBaseUrl?: string
}

function clip(text: string, max: number): string {
  const characters = Array.from(text)
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join('')}…`
}

/** Validate and strip trailing slashes from an optional external Web base URL. */
export function normalizeWebBaseUrl(raw?: string): string | undefined {
  const trimmed = raw?.trim().replace(/\/+$/u, '') ?? ''
  if (!trimmed || !URL.canParse(trimmed)) return undefined
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined
  return trimmed
}

/** Canonical Web App detail link for a ticket key when an external Web base URL is configured. */
export function ticketDetailUrl(ticketKey: string, webBaseUrl?: string): string | undefined {
  const base = normalizeWebBaseUrl(webBaseUrl)
  const key = ticketKey.trim()
  if (!base || !key) return undefined
  return `${base}/ticket/${encodeURIComponent(key)}`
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

function formatLinkLine(label: string, url: string | undefined, html: boolean): string | undefined {
  if (!url) return undefined
  return html ? `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>` : `${label}: ${url}`
}

function diffStats(card: DiffCardPayload): string {
  return [
    `${card.commitCount} 次提交`,
    card.filesChanged !== undefined ? `${card.filesChanged} 个文件` : undefined,
    card.additions !== undefined || card.deletions !== undefined ? `+${card.additions ?? 0}/-${card.deletions ?? 0}` : undefined,
  ].filter(Boolean).join(' · ')
}

/** Format plain lines for WeCom and Telegram's fallback, or escape each line before adding Telegram markup. */
export function ticketCardText(card: TicketCardPayload, html = false, options?: RichCardFormatOptions): string {
  const current = currentTicketStatus(card.status)
  const icon = STATUS_ICONS[current] ?? '📄'
  const status = TICKET_STATUS_LABELS[current as keyof typeof TICKET_STATUS_LABELS] ?? current
  const heading = `${card.ticketKey} ${card.title}`.replace(/\s+/gu, ' ')
  const detail = `${card.project ?? '无项目'} · ${status} · 测试 ${card.specSummary.passed}/${card.specSummary.total}`
  const lines = [detail, card.summary ?? ''].filter(Boolean)
  const link = formatLinkLine('查看详情', ticketDetailUrl(card.ticketKey, options?.webBaseUrl), html)
  return html
    ? [`${icon} <b>${escapeHtml(heading)}</b>`, ...lines.map(escapeHtml), ...(link ? [link] : [])].join('\n')
    : [`${icon} ${heading}`, ...lines, ...(link ? [link] : [])].join('\n')
}

/** Format any rich card for external platforms (plain text or Telegram HTML). */
export function richCardText(card: RichCardPayload, html = false, options?: RichCardFormatOptions): string {
  switch (card.kind) {
    case 'ticket':
      return ticketCardText(card, html, options)
    case 'evidence': {
      const heading = `交付证据 ${card.ticketKey}`.replace(/\s+/gu, ' ')
      const lines = [card.summary, `${card.artifacts.length} 个附件`].filter(Boolean)
      const link = formatLinkLine('查看证据', ticketDetailUrl(card.ticketKey, options?.webBaseUrl), html)
      return html
        ? [`📎 <b>${escapeHtml(heading)}</b>`, ...lines.map(escapeHtml), ...(link ? [link] : [])].join('\n')
        : [`📎 ${heading}`, ...lines, ...(link ? [link] : [])].join('\n')
    }
    case 'diff': {
      const heading = `Diff ${card.ticketKey}`.replace(/\s+/gu, ' ')
      const lines = [card.summary, diffStats(card)].filter(Boolean)
      const link = formatLinkLine('查看 Diff', ticketDetailUrl(card.ticketKey, options?.webBaseUrl), html)
      return html
        ? [`🔀 <b>${escapeHtml(heading)}</b>`, ...lines.map(escapeHtml), ...(link ? [link] : [])].join('\n')
        : [`🔀 ${heading}`, ...lines, ...(link ? [link] : [])].join('\n')
    }
    case 'decision': {
      const heading = [card.ticketKey, card.prompt].filter(Boolean).join(' ')
      const lines = [card.summary ?? ''].filter(Boolean)
      const link = card.ticketKey ? formatLinkLine('查看详情', ticketDetailUrl(card.ticketKey, options?.webBaseUrl), html) : undefined
      return html
        ? [`❓ <b>${escapeHtml(heading)}</b>`, ...lines.map(escapeHtml), ...(link ? [link] : [])].join('\n')
        : [`❓ ${heading}`, ...lines, ...(link ? [link] : [])].join('\n')
    }
    case 'live-run': {
      const heading = `${card.actor} · ${formatModelDisplayName(card.model)} (${card.status})`
      const lines = [card.summary].filter(Boolean)
      return html
        ? [`⚙️ <b>${escapeHtml(heading)}</b>`, ...lines.map(escapeHtml)].join('\n')
        : [`⚙️ ${heading}`, ...lines].join('\n')
    }
  }
}

/** Shorten before escaping so the fallback has the same content and no HTML entity or tag can be split. */
export function telegramTicketCard(card: TicketCardPayload, limit: number, options?: RichCardFormatOptions) {
  let effectiveOptions = options
  let html = ticketCardText(card, true, effectiveOptions)
  if (html.length > limit) {
    card = { ...card, ticketKey: clip(card.ticketKey, 32), title: clip(card.title, 384), status: clip(card.status, 32),
      project: card.project === null ? null : clip(card.project, 64), summary: clip(card.summary ?? '', 120) }
    html = ticketCardText(card, true, effectiveOptions)
  }
  if (html.length > limit && effectiveOptions?.webBaseUrl) {
    effectiveOptions = undefined
    html = ticketCardText(card, true)
  }
  return { html, plain: ticketCardText(card, false, effectiveOptions) }
}

/**
 * Format a rich card for Telegram within the platform message length limit.
 * `live-run` cards are never broadcast to Telegram and return `undefined`.
 */
export function telegramRichCard(card: RichCardPayload, limit: number, options?: RichCardFormatOptions) {
  if (card.kind === 'live-run') return undefined
  if (card.kind === 'ticket') return telegramTicketCard(card, limit, options)
  let effectiveOptions = options
  let html = richCardText(card, true, effectiveOptions)
  if (html.length > limit) {
    if (card.kind === 'evidence') card = { ...card, ticketKey: clip(card.ticketKey, 32), summary: clip(card.summary, 384) }
    else if (card.kind === 'diff') card = { ...card, ticketKey: clip(card.ticketKey, 32), summary: clip(card.summary, 384) }
    else card = { ...card, prompt: clip(card.prompt, 120), summary: card.summary ? clip(card.summary, 200) : undefined }
    html = richCardText(card, true, effectiveOptions)
  }
  if (html.length > limit && effectiveOptions?.webBaseUrl) {
    effectiveOptions = undefined
    html = richCardText(card, true)
  }
  return { html, plain: richCardText(card, false, effectiveOptions) }
}
