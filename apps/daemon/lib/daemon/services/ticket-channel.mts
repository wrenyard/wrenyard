import type { UpstreamPause } from '@wrenyard/protocol/workspace'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { appendSessionRecord, readSessionJournal, serializeSessionWrite } from '../execution/session-io.mts'

export { readSessionJournal as readChannelJournal } from '../execution/session-io.mts'
import { join } from 'node:path'
import { persistAsync, readJson, readJsonIfPresent } from '../../core/ticket/persistence.mts'
import { FileMutationQueue } from '../../core/workspace/file-io.mts'
import type { SectionHashes } from '../../core/router/ticket-fact-pack.mts'
import type { IntegrationFailure, TicketFailure, TicketInstruction } from '../../core/ticket/types.mts'
import type { TicketChatMessage } from '../../protocol/methods/ticket-session.mts'
import type { MessageTrigger } from './bot-agents/message-trigger.mts'
import type { ReviewerReport } from '../execution/ticket-reviewer.mts'
import type { VerifiedTicketCandidate as Candidate } from '../../core/router/engine.mts'

export type TicketTrigger = { id: string } & (
  | { kind: 'gate.failed'; failureId: string; failure: TicketFailure; factPack?: number; integration_failure?: IntegrationFailure }
  | { kind: 'worker.finished'; candidate: Candidate }
  | { kind: 'session.finished'; sessionId: string; status: 'completed' | 'failed' | 'interrupted' }
  | { kind: 'reviewer.reported'; sessionId?: string; candidate?: Candidate; report: ReviewerReport }
  | { kind: 'human.message'; message: TicketChatMessage; instruction?: TicketInstruction }
  | { kind: 'ticket.message'; message: TicketChatMessage; failureId?: string }
  | { kind: 'story.task_done'; taskKey: string; text: string }
  | { kind: 'ticket.reopened' | 'ticket.updated'; changes: Record<string, unknown> }
)

export interface TicketBotTurn {
  id: string
  triggers: string[]
  factPack: number
  candidate?: Candidate
  failureId?: string
  report?: MessageTrigger
  committed?: true
  paused?: UpstreamPause
  /** The turn closed its journal and run. It stays bound until the next scan decides whether another turn is due. */
  finished?: true
  instruction?: { id: string; answer: string }
}

/** The ledger of a verified candidate the ticket Bot has not advanced. Runtime state of this device: it never reaches the ticket or Git. */
export interface StalledCandidate {
  /** The candidate the count belongs to. Another candidate starts the count over. */
  candidate: Pick<Candidate, 'todoId' | 'attempt' | 'verificationRound' | 'commit'>
  /** Epoch ms since which the candidate waits with nobody at work. Absent while the ticket Bot or a reviewer is busy. */
  stalledSince?: number
  /** Re-wakes sent for this candidate. The cooling doubles with each and three is the limit. */
  rewakes: number
  /** Number of the latest re-wake trigger of this ticket. It is never reset, so a trigger id is never reused. */
  seq: number
  /** Set once the Router commented that it stopped waking the ticket Bot for this candidate. */
  stopped?: true
}

export interface TicketBotBinding {
  key: string
  generation: number
  sessionDir: string
  piSessionId?: string
  seededFactPack?: number
  sectionHashes: SectionHashes
  rounds: { worker: number; reviewer: number }
  turn?: TicketBotTurn
  /** Delegated sessions still owed a result turn, including across a daemon restart. */
  waiting?: { sessionId: string; turn: string; instruction?: string }[]
  stalled?: StalledCandidate
  unresolved?: { id: string; checkAt: number; wakes: number }
}

type TriggerEntry = { trigger: TicketTrigger; resetWorkerBudget?: true }
type TriggerRecord = TriggerEntry | { injected: string[] }

const bindingWrites = new FileMutationQueue()
const pendingBindings = new Map<string, TicketBotBinding>()
let bindingSaves = 0

export class TicketChannel {
  private readonly journal: string

  constructor(readonly dir: string, readonly key: string) {
    this.journal = join(dir, 'triggers.jsonl')
  }

  binding(): TicketBotBinding {
    const pending = pendingBindings.get(this.dir)
    if (pending) return structuredClone(pending)
    const file = join(this.dir, 'bot.json')
    return existsSync(file) ? readJson(file) as TicketBotBinding : this.emptyBinding()
  }

  /** The binding for the poll, which visits every ticket channel and must not wait for the disk. */
  async readBinding(): Promise<TicketBotBinding> {
    for (;;) {
      const saves = bindingSaves
      const saved = await readJsonIfPresent(join(this.dir, 'bot.json')) as TicketBotBinding | undefined
      const pending = pendingBindings.get(this.dir)
      if (pending) return structuredClone(pending)
      // A save that started and ended during the read makes the result stale.
      if (saves === bindingSaves) return saved ?? this.emptyBinding()
    }
  }

  private emptyBinding(): TicketBotBinding {
    return { key: this.key, generation: 0, sessionDir: 'pi', sectionHashes: {}, rounds: { worker: 0, reviewer: 0 } }
  }

  /** The saved binding is current for every reader at once; its ordered write follows. */
  save(binding: TicketBotBinding): Promise<void> {
    const snapshot = structuredClone(binding)
    pendingBindings.set(this.dir, snapshot)
    bindingSaves++
    return bindingWrites.run(this.dir, async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      await persistAsync(this.dir, { 'bot.json': snapshot })
    }).finally(() => { if (pendingBindings.get(this.dir) === snapshot) pendingBindings.delete(this.dir) })
  }

  private async pendingEntries(): Promise<TriggerEntry[]> {
    const pending = new Map<string, TriggerEntry>()
    for (const record of (await readSessionJournal<TriggerRecord>(this.journal)).records) {
      if ('trigger' in record) pending.set(record.trigger.id, record)
      else for (const id of record.injected) pending.delete(id)
    }
    return [...pending.values()]
  }

  async pending(): Promise<TicketTrigger[]> { return (await this.pendingEntries()).map(entry => entry.trigger) }

  /** Whether a trigger with this id was ever queued. Ids are never reused. */
  async enqueued(id: string): Promise<boolean> {
    return (await readSessionJournal<TriggerRecord>(this.journal)).records.some(record => 'trigger' in record && record.trigger.id === id)
  }

  async pendingWorkerBudget(): Promise<string | undefined> {
    return (await this.pendingEntries()).findLast(entry => entry.resetWorkerBudget)?.trigger.id
  }

  enqueue(trigger: TicketTrigger): Promise<boolean> {
    return serializeSessionWrite(this.journal, async () => {
      const { records, partialAt } = await readSessionJournal<TriggerRecord>(this.journal)
      if (records.some(record => 'trigger' in record && record.trigger.id === trigger.id)) return false
      const reset = trigger.kind === 'human.message' && !trigger.instruction
      // Older journal entries were written after updating the budget and need no replay.
      await appendSessionRecord(this.journal, { trigger, ...(reset && { resetWorkerBudget: true }) }, partialAt)
      return true
    })
  }

  complete(ids: string[]): Promise<void> {
    return serializeSessionWrite(this.journal, async () => {
      const { records, partialAt } = await readSessionJournal<TriggerRecord>(this.journal)
      const remaining = new Set(ids)
      for (const record of records) {
        if ('injected' in record) for (const id of record.injected) remaining.delete(id)
      }
      if (remaining.size) await appendSessionRecord(this.journal, { injected: [...remaining] }, partialAt)
    })
  }
}
