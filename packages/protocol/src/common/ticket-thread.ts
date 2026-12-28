import { TICKET_STATUS_LABELS, type TicketStatus } from './ticket-status.ts'
import { ticketAcStatusText, type TicketAcStatus } from './ticket-ac.ts'
import type { TicketSessionLink } from './ticket-session.ts'

/**
 * System events of a ticket thread. Each one renders as a single centered
 * capsule on the timeline; logs, command output and repair prose never enter the feed.
 */
export type TicketThreadEvent =
  | { kind: 'status'; from: TicketStatus; to: TicketStatus; reason?: string }
  /** `target` is `<branch>@<sha>`. */
  | { kind: 'rebase'; target: string }
  | {
    kind: 'ci'
    phase: 'handoff' | 'integration'
    passed: number
    total: number
    duration_ms: number
    /** The first command that did not pass, addressed like the CI view items. */
    failed?: { command: string; source: 'ticket' | 'project'; index: number; exit?: number | 'timeout' }
  }
  | { kind: 'integration_failed'; code: string; summary: string; command?: string }
  | { kind: 'merged'; target: string }
  | { kind: 'commit'; sha: string; subject: string }
  | { kind: 'worktree'; action: 'created' | 'removed'; branch: string; kept?: boolean }
  | { kind: 'proposal'; decision: 'submitted' | 'accept' | 'reject' | 'stale'; summary: string }
  | { kind: 'ac'; title: string; status: TicketAcStatus; story?: true }
  /** Legacy event kind emitted by older daemons; rendered identically to `ac`. */
  | { kind: 'e2e'; title: string; status: TicketAcStatus; story?: true }
  /** A retired repair round. The original text stays on the message for the record view. */
  | { kind: 'archived'; summary: string }
  | { kind: 'notice'; summary: string }
  | { kind: 'round'; round: number; session: TicketSessionLink; absorbed: string[] }
  | { kind: 'session'; session: TicketSessionLink }

export const TICKET_REVIEW_FOCUS_LABELS = {
  code: '代码',
  alignment: '对齐',
  evidence: '证据',
  security: '安全',
  privacy: '隐私',
} as const
export const TICKET_REVIEW_FOCUSES = Object.keys(TICKET_REVIEW_FOCUS_LABELS) as (keyof typeof TICKET_REVIEW_FOCUS_LABELS)[]
/** One dimension a read-only reviewer session checks. */
export type TicketReviewFocus = keyof typeof TICKET_REVIEW_FOCUS_LABELS
/** Single or combined review focus passed to and persisted on a reviewer session or report. */
export type TicketReviewFocusSelection = TicketReviewFocus | readonly TicketReviewFocus[]

export function isSingleTicketReviewFocus(value: unknown): value is TicketReviewFocus {
  return typeof value === 'string' && (TICKET_REVIEW_FOCUSES as readonly string[]).includes(value)
}

export function normalizeTicketReviewFocus(value: unknown): TicketReviewFocus | TicketReviewFocus[] | undefined {
  if (isSingleTicketReviewFocus(value)) return value
  if (!Array.isArray(value) || value.length === 0) return undefined
  const seen = new Set<TicketReviewFocus>()
  const list: TicketReviewFocus[] = []
  for (const item of value) {
    if (!isSingleTicketReviewFocus(item)) return undefined
    if (!seen.has(item)) {
      seen.add(item)
      list.push(item)
    }
  }
  return list.length === 1 ? list[0] : list
}

export function isTicketReviewFocusSelection(value: unknown): value is TicketReviewFocusSelection {
  return normalizeTicketReviewFocus(value) !== undefined
}

export function ticketReviewFocusList(focus: TicketReviewFocusSelection): TicketReviewFocus[] {
  return typeof focus === 'string' ? [focus] : [...focus]
}

export function ticketReviewFocusLabel(focus: TicketReviewFocusSelection): string {
  return ticketReviewFocusList(focus).map(item => TICKET_REVIEW_FOCUS_LABELS[item]).join('、')
}

/** Short elapsed time for one-line summaries: `12 秒`, `4 分 12 秒`, `1 小时 3 分`. */
export function ticketElapsedLabel(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

const proposalDecisions: Record<Extract<TicketThreadEvent, { kind: 'proposal' }>['decision'], string> = {
  submitted: '提案已提交', accept: '提案已同意', reject: '提案已驳回', stale: '提案已过期',
}

function ciLabel(phase: 'handoff' | 'integration') {
  return phase === 'integration' ? '合入前' : '交单'
}

/** The single line a system event shows. The same text is the capsule's full title. */
export function ticketEventText(event: TicketThreadEvent): string {
  switch (event.kind) {
    case 'status': return `状态：${TICKET_STATUS_LABELS[event.from]} → ${TICKET_STATUS_LABELS[event.to]}${event.reason ? ` · ${event.reason}` : ''}`
    case 'rebase': return `已变基到 ${event.target}`
    case 'ci': {
      const label = ciLabel(event.phase)
      if (!event.failed) return `${label} CI 通过 ${event.passed}/${event.total} · ${ticketElapsedLabel(event.duration_ms)}`
      const outcome = event.failed.exit === 'timeout' || event.failed.exit === undefined ? '超时' : `退出 ${event.failed.exit}`
      return `${label} CI 未通过：\`${event.failed.command}\` ${outcome}`
    }
    case 'integration_failed': return event.summary
    case 'merged': return `已合入 ${event.target}`
    case 'commit': return `提交 ${event.sha.slice(0, 7)}${event.subject ? ` ${event.subject}` : ''}`
    case 'worktree':
      if (event.action === 'created') return event.branch ? `工作树已创建 \`${event.branch}\`` : '工作树已创建'
      return event.kept ? `工作树已回收，未合入的分支 \`${event.branch}\` 保留` : '工作树已回收'
    case 'proposal': return `${proposalDecisions[event.decision]}：${event.summary}`
    case 'ac':
    case 'e2e': return `AC「${event.title}」${ticketAcStatusText[event.status]}`
    case 'archived': return '历史自动修复记录（已折叠）'
    case 'notice': return event.summary
    case 'round': return event.round === 1 ? '系统开工' : `系统开工 · 第 ${event.round} 轮`
    case 'session': return '开启工作会话'
  }
}
