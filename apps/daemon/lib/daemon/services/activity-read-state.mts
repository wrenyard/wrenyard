/**
 * The activity read cursor of one workspace, kept in this device's own runtime state:
 * `<stateRoot>/activity/<wsHash>/read-state.json`. It never enters the workspace directory, so
 * marking activity read leaves no workspace file behind and produces no workspace commit.
 *
 * The cursor is `{ lastReadAt, readIds }`. A merge is monotonic and idempotent: the later
 * `lastReadAt` wins and the read ids are united, so the same cursor written twice changes nothing.
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { workspaceHash } from '@wrenyard/paths'
import { ACTIVITY_READ_IDS_LIMIT, type ActivityReadState } from '@wrenyard/protocol/daemon'

/** A cursor that was never written: nothing is read. */
export const NOTHING_READ: ActivityReadState = { lastReadAt: new Date(0).toISOString(), readIds: [] }

/** The later `lastReadAt` and the union of the read ids, keeping the newest `ACTIVITY_READ_IDS_LIMIT` ids. */
export function mergeActivityReadState(current: ActivityReadState, incoming: Readonly<ActivityReadState>): ActivityReadState {
  const lastReadAt = Date.parse(incoming.lastReadAt) > Date.parse(current.lastReadAt) ? incoming.lastReadAt : current.lastReadAt
  const readIds = [...current.readIds]
  for (const id of incoming.readIds) if (!readIds.includes(id)) readIds.push(id)
  return { lastReadAt, readIds: readIds.slice(-ACTIVITY_READ_IDS_LIMIT) }
}

export class ActivityReadStateStore {
  /** `<stateRoot>/activity/<wsHash>` */
  readonly dir: string
  readonly file: string
  #state: ActivityReadState | undefined
  #queue: Promise<unknown> = Promise.resolve()

  constructor(options: { stateRoot: string; workspaceRoot: string }) {
    this.dir = join(options.stateRoot, 'activity', workspaceHash(options.workspaceRoot))
    this.file = join(this.dir, 'read-state.json')
  }

  /** The stored cursor. Reading creates no file: a cursor that was never written reads as "nothing read". */
  read(): Promise<ActivityReadState> {
    return this.#exclusive(() => this.#load())
  }

  /** Merges `incoming` into the stored cursor; a merge that adds nothing leaves the file as it is. */
  merge(incoming: { lastReadAt?: string; readIds?: string[] }): Promise<{ state: ActivityReadState; changed: boolean }> {
    return this.#exclusive(async () => {
      const current = await this.#load()
      const state = mergeActivityReadState(current, { lastReadAt: incoming.lastReadAt ?? NOTHING_READ.lastReadAt, readIds: incoming.readIds ?? [] })
      const changed = JSON.stringify(state) !== JSON.stringify(current)
      if (changed) await this.#write(state)
      return { state, changed }
    })
  }

  async #load(): Promise<ActivityReadState> {
    if (this.#state) return this.#state
    let raw: string | undefined
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // A file that cannot be read as a cursor reads as "nothing read" and is replaced by the next merge.
    this.#state = raw === undefined ? NOTHING_READ : restoreActivityReadState(raw) ?? NOTHING_READ
    return this.#state
  }

  async #write(state: ActivityReadState): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    const temp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(temp, `${JSON.stringify({ version: 1, ...state }, null, 2)}\n`, 'utf8')
      await rename(temp, this.file)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
    this.#state = state
  }

  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(operation, operation)
    this.#queue = run.catch(() => undefined)
    return run
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function restoreActivityReadState(raw: string): ActivityReadState | undefined {
  let file: unknown
  try { file = JSON.parse(raw) } catch { return undefined }
  if (!isRecord(file) || file.version !== 1) return undefined
  const { lastReadAt, readIds } = file
  if (typeof lastReadAt !== 'string' || !Number.isFinite(Date.parse(lastReadAt))) return undefined
  if (!Array.isArray(readIds) || !readIds.every(id => typeof id === 'string' && id.trim() !== '')) return undefined
  return { lastReadAt, readIds: readIds.slice(-ACTIVITY_READ_IDS_LIMIT) }
}
