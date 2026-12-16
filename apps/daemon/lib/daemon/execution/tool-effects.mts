import { appendSessionRecord, readSessionJournal, serializeSessionWrite } from './session-io.mts'
import { join } from 'node:path'
import { runDirectory, runFileName } from './run-registry.mts'

export const INTERRUPTED_TOOL_RESULT = 'Wrenyard stopped while this tool was executing. It may have left partial effects. Inspect the current state before running it again.'

type Effect = { key: string; tool: string; at: string } & (
  { state: 'started' } | { state: 'finished'; result: unknown }
)

/** Callers supply the same bounded result they would send back to pi. */
export class ToolEffects {
  private readonly file: string

  constructor(workspace: string, readonly runId: string, env?: NodeJS.ProcessEnv) {
    this.file = join(runDirectory(workspace, env), `${runFileName(runId)}.effects.jsonl`)
  }

  private async journal() {
    const { records, partialAt } = await readSessionJournal<Effect>(this.file)
    const effects = new Map<string, Effect>()
    for (const record of records) {
      if (effects.get(record.key)?.state !== 'finished') effects.set(record.key, record)
    }
    return { effects, partialAt }
  }

  async read(): Promise<ReadonlyMap<string, Effect>> { return (await this.journal()).effects }

  key(callId: string): string { return `${this.runId}:${callId}` }

  /** Returns the existing effect for a repeated call. The caller executes only after a new start. */
  start(callId: string, tool: string, signal?: AbortSignal): Promise<Effect | undefined> {
    return serializeSessionWrite(this.file, async () => {
      const key = this.key(callId)
      const { effects, partialAt } = await this.journal()
      const previous = effects.get(key)
      if (previous) return previous
      signal?.throwIfAborted()
      await appendSessionRecord(this.file, { key, tool, state: 'started', at: new Date().toISOString() }, partialAt)
    })
  }

  finish(callId: string, tool: string, result: unknown): Promise<void> {
    return serializeSessionWrite(this.file, async () => {
      const key = this.key(callId)
      const { effects, partialAt } = await this.journal()
      if (effects.get(key)?.state === 'started') {
        await appendSessionRecord(this.file, { key, tool, state: 'finished', result, at: new Date().toISOString() }, partialAt)
      }
    })
  }
}
