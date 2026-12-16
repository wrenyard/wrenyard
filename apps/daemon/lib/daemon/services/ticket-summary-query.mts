import { randomUUID } from 'node:crypto'
import { matchesTicketSearch, needsTicketAttention, ticketQueueRow, type TicketParams, type TicketSummary, type TicketSummaryResult } from '@wrenyard/protocol/workspace'

const HISTORY_LIMIT = 32

interface Snapshot {
  query: string
  revision: string
  rows: Map<string, string>
}

type Filter = Omit<TicketParams['ticket.summaries'], 'revision' | 'workspace'>

/** Each revision is bound to a query on this workspace binding. Older retained versions can jump straight to the latest. */
export class TicketSummaryQuery {
  private readonly instance = randomUUID()
  private sequence = 0
  private readonly history = new Map<string, Snapshot>()
  private pending: Promise<unknown> = Promise.resolve()

  constructor(private readonly read: (filter: Filter) => Promise<TicketSummary[]>) {}

  run({ revision, workspace: _workspace, ...filter }: TicketParams['ticket.summaries']): Promise<TicketSummaryResult> {
    const result = this.pending.then(() => this.compare(filter, revision))
    this.pending = result.catch(() => undefined)
    return result
  }

  private async compare(filter: Filter, revision?: string): Promise<TicketSummaryResult> {
    const query = JSON.stringify(Object.entries(filter).sort(([a], [b]) => a.localeCompare(b)))
    const tokens = filter.quickSearch?.trim().toLowerCase().split(/\s+/) ?? []
    const rows = (await this.read(filter)).map(ticketQueueRow).filter(row =>
      (!filter.attentionOnly || needsTicketAttention(row)) && matchesTicketSearch(row, tokens))
    const values = new Map(rows.map(row => [row.key, JSON.stringify(row)]))
    const latest = [...this.history.values()].findLast(snapshot => snapshot.query === query)
    const unchanged = latest && values.size === latest.rows.size && rows.every(row => values.get(row.key) === latest.rows.get(row.key))
    const next = unchanged ? latest : { query, revision: `${this.instance}:${++this.sequence}`, rows: values }
    const previous = revision ? this.history.get(revision) : undefined
    // Touch the current revision so repeated reads keep it available alongside recent edits and searches.
    this.history.delete(next.revision)
    this.history.set(next.revision, next)
    if (this.history.size > HISTORY_LIMIT) this.history.delete(this.history.keys().next().value!)
    if (previous?.query !== query) return { revision: next.revision, rows }
    if (previous === next) return { revision: next.revision }
    return { revision: next.revision, rows: rows.filter(row => values.get(row.key) !== previous.rows.get(row.key)),
      removed: [...previous.rows.keys()].filter(key => !values.has(key)) }
  }
}
