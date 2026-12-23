import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { TicketCardPayload } from '@wrenyard/protocol/channel'
import { stat } from 'node:fs/promises'
import { CHANNEL_EVENTS_FILE, channelEventsPath, persistAsync, readJson, readJsonIfPresent, underLockAsync } from './persistence.mts'
import type { AcceptanceArtifactMeta, EscalationInput, TicketView } from './types.mts'

/** A snapshot committed in the same board journal as the ticket mutation. */
export interface ChannelTicketEvent {
  id: string
  channelId?: string
  /** Queued by older versions for retired Story proposals. They are acknowledged without a post. */
  proposalCard?: unknown
  proposalResult?: unknown
  escalation?: EscalationInput
  threadRootId?: string
  ticket: TicketCardPayload
  reason?: string
  evidence?: AcceptanceArtifactMeta[]
}

/** The transcript receipt older versions posted under a Story proposal card. */
export function proposalResultMessageId(decisionId: string): string {
  return `${decisionId}-result`
}

export function ticketCard(ticket: TicketView): TicketCardPayload {
  const { passed, total } = ticket.spec_summary
  return { kind: 'ticket', ticketKey: ticket.key, title: ticket.title, project: ticket.project, status: ticket.status, specSummary: { passed, total } }
}

/** Read under the board lock after journal recovery. Write the queue to local state when it changes. */
export function readChannelEvents(dir: string): ChannelTicketEvent[] {
  const path = channelEventsPath(dir)
  if (existsSync(path)) return readJson(path) as ChannelTicketEvent[]
  const legacy = join(dir, CHANNEL_EVENTS_FILE)
  return existsSync(legacy) ? readJson(legacy) as ChannelTicketEvent[] : []
}

export async function readChannelEventsAsync(dir: string): Promise<ChannelTicketEvent[]> {
  const events = await readJsonIfPresent(channelEventsPath(dir)) ?? await readJsonIfPresent(join(dir, CHANNEL_EVENTS_FILE))
  return (events ?? []) as ChannelTicketEvent[]
}

export async function pendingChannelEvents(workspace: string): Promise<ChannelTicketEvent[]> {
  const dir = join(workspace, 'tickets')
  try { await stat(dir) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return underLockAsync(dir, async () => {
    const current = await readJsonIfPresent(channelEventsPath(dir))
    if (current !== undefined) return current as ChannelTicketEvent[]
    const legacy = await readJsonIfPresent(join(dir, CHANNEL_EVENTS_FILE)) as ChannelTicketEvent[] | undefined
    if (legacy?.length) await persistAsync(dir, { [CHANNEL_EVENTS_FILE]: legacy })
    return legacy ?? []
  }, true)
}

export async function acknowledgeChannelEvents(workspace: string, posted: Set<string>): Promise<void> {
  const dir = join(workspace, 'tickets')
  await underLockAsync(dir, async () => {
    const events = await readChannelEventsAsync(dir)
    await persistAsync(dir, { [CHANNEL_EVENTS_FILE]: events.filter(event => !posted.has(event.id)) })
  }, true)
}
