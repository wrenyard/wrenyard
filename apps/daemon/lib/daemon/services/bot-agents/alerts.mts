import type { ToolSpec } from '@wrenyard/ai/transport'
import type { BotAlertActivity } from '@wrenyard/protocol/daemon'
import type { BotAlertsConfig } from '../../../config/types.mts'
import { KEY_PATTERN } from '../../../core/ticket/persistence.mts'
import { publishWrenyardEvent } from '../../../events/event-bus.mts'
import { redactDiagnosticText } from '../../execution/redaction.mts'

export type UserAlert = Pick<BotAlertActivity, 'title' | 'severity' | 'ticketKey'> & { text: string }

export const NOTIFY_USER_TOOL: ToolSpec = {
  name: 'notify_user',
  description: 'Queue one final alert to the user after this turn succeeds. Supply the outcome and suggested action only. Omit progress, code, paths and secrets. A later call replaces the earlier alert.',
  parameters: { type: 'object', additionalProperties: false, required: ['title', 'text'], properties: {
    title: { type: 'string', minLength: 1, maxLength: 60 },
    text: { type: 'string', minLength: 1, maxLength: 500 },
    severity: { type: 'string', enum: ['info', 'warning', 'critical'], default: 'warning' },
    ticketKey: { type: 'string', pattern: KEY_PATTERN.source },
  } },
}

export function readAlert(input: unknown): UserAlert | undefined {
  if (!input || typeof input !== 'object') return
  const { title, text, severity = 'warning', ticketKey } = input as Record<string, unknown>
  if (typeof title !== 'string' || !title.trim() || /[\r\n]/u.test(title) || [...title.trim()].length > 60 ||
      typeof text !== 'string' || !text.trim() || text.trim() === 'NO_REPLY' || [...text.trim()].length > 500 ||
      (severity !== 'info' && severity !== 'warning' && severity !== 'critical') ||
      (ticketKey !== undefined && (typeof ticketKey !== 'string' || !KEY_PATTERN.test(ticketKey)))) return
  return { title: title.trim(), text: text.trim(), severity, ...(ticketKey && { ticketKey }) }
}

export function alertText(alert: UserAlert): string {
  return `${[alert.title, alert.ticketKey].filter(Boolean).join(' · ')}\n${alert.text}`
}

const rank = { info: 0, warning: 1, critical: 2 }

/** Keep only a short plain-language first line on the lock screen or push transport. */
export function alertPreview(value: string, limit: number, fallback: string) {
  const line = value.split(/[\r\n]/u, 1)[0].trim()
  if (redactDiagnosticText(line) !== line || /[\\/`{}<>;=]|\w+\([^)]*\)|\b[\w-]{32,}\b/u.test(line)) return fallback
  return [...line].slice(0, limit).join('') || fallback
}

/** Redacted short summary for external messaging connectors; full details stay in local DM. */
export function externalAlertText(alert: UserAlert): string {
  const title = alertPreview(alert.title, 40, '工坊巡检提醒')
  const body = alertPreview(alert.text, 120, '请打开工坊私聊查看详情。')
  return `${[title, alert.ticketKey].filter(Boolean).join(' · ')}\n${body}`
}

export async function sendBark(alert: UserAlert, bark: BotAlertsConfig['bark']): Promise<void> {
  if (!bark?.enabled || !bark.url || rank[alert.severity] < rank[bark.minSeverity ?? 'warning']) return
  await postBark(bark.url, alertPreview(alert.title, 24, '工坊巡检提醒'), alertPreview(alert.text, 48, '请打开工坊私聊查看详情。'))
}

export async function testBark(address: string): Promise<void> {
  const response = await postBark(address, 'Wrenyard 测试通知', 'Bark 推送已连通。')
  const result = await response.json().catch(() => null)
  if (result?.code !== 200) throw new Error('Bark did not confirm delivery')
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

export function parseBarkUrl(address: string | undefined): URL {
  const trimmed = address?.trim()
  const url = trimmed ? URL.parse(trimmed) : null
  if (!url || url.username || url.password) throw new Error('Invalid Bark URL')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw new Error('Bark URL must use HTTPS')
  }
  return url
}

async function postBark(address: string, title: string, body: string) {
  const url = parseBarkUrl(address)
  const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, body }),
  })
  if (!response.ok) throw new Error('Bark delivery failed')
  return response
}

export function publishAlert(workspace: string, item: BotAlertActivity, app = true) {
  return publishWrenyardEvent({ id: item.id, kind: item.kind, source: 'bot', occurredAt: item.at,
    severity: item.severity === 'critical' ? 'error' : item.severity, refs: {}, data: { ...item, workspace, app } })
}
