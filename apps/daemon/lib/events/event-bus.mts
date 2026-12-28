import type { WrenyardEvent, WrenyardEventSink } from './event-types.mts'
import { randomUUID } from 'node:crypto'

export class WrenyardEventBus {
  private readonly sinks = new Set<WrenyardEventSink>()

  subscribe(sink: WrenyardEventSink): () => void {
    this.sinks.add(sink)
    return () => {
      this.sinks.delete(sink)
    }
  }

  async publish(event: WrenyardEvent): Promise<void> {
    const settled = await Promise.allSettled(
      [...this.sinks].map((sink) => Promise.resolve().then(() => sink.handle(event))),
    )

    for (const result of settled) {
      if (result.status === 'rejected') {
        const message = result.reason instanceof Error ? result.reason.message : String(result.reason)
        process.stderr.write(`[wrenyard-events] sink failed: ${message}\n`)
      }
    }
  }

  clear(): void {
    this.sinks.clear()
  }
}

const defaultWrenyardEventBus = new WrenyardEventBus()
const ticketReadRevisions = new Map<string, number>()
const readInvalidatingEvents = new Set(['ticket.board_changed', 'ticket.decision_changed', 'bot.alert', 'ticket.activity_read'])

export function ticketReadRevision(workspace: string): number {
  return ticketReadRevisions.get(workspace) ?? 0
}

function recordTicketReadRevision(event: WrenyardEvent): void {
  const workspace = event.data?.workspace
  if (typeof workspace === 'string' && readInvalidatingEvents.has(event.kind)) {
    ticketReadRevisions.set(workspace, ticketReadRevision(workspace) + 1)
  }
}

export function getWrenyardEventBus(): WrenyardEventBus {
  return defaultWrenyardEventBus
}

export async function publishWrenyardEvent(event: WrenyardEvent): Promise<void> {
  recordTicketReadRevision(event)
  await defaultWrenyardEventBus.publish(event)
}

export function resetWrenyardEventBusForTest(): void {
  defaultWrenyardEventBus.clear()
  ticketReadRevisions.clear()
}

/** Tells the Web App to read a workspace's tickets again; with a key, only the reads of that ticket. */
export function publishTicketBoardChanged(workspace: string, key?: string): Promise<void> {
  return publishWrenyardEvent({ id: randomUUID(), kind: 'ticket.board_changed', source: 'ticket-board', severity: 'info', refs: {},
    data: { workspace, key }, occurredAt: new Date().toISOString() })
}

export interface GitBranchUpdatedEventData {
  workspace?: string
  project: string
  branch: string
  beforeSha?: string
  afterSha?: string
  ticketKey?: string
}

/** Direct 0ms notification after a local branch advances (e.g. Router ff-merge). */
export function publishGitBranchUpdated(
  data: GitBranchUpdatedEventData,
  source = 'router',
): Promise<void> {
  return publishWrenyardEvent({
    id: randomUUID(),
    kind: 'git.branch.updated',
    source,
    severity: 'info',
    refs: { project: data.project },
    data: { ...data },
    occurredAt: new Date().toISOString(),
  })
}
