import { opendir, readFile } from 'node:fs/promises'
import { sessionFileExists } from './session-io.mts'
import { join } from 'node:path'
import type { RunRecord } from './run-registry.mts'
import { findPiSession } from './session-repair.mts'

type Event = Record<string, unknown>

function fields(value: unknown): Event | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Event : undefined
}

/** A stored result file, when it exists and parses. */
export async function readResult(path: string): Promise<Event | undefined> {
  try { return fields(JSON.parse(await readFile(path, 'utf8'))) } catch { return undefined }
}

/** Where a run kept the result of its pi process. */
export interface RunFiles {
  readonly resultFile: string
}

/**
 * The session files pi wrote for one run of a Worker, in the order of its attempts. A finished run names them in
 * its result; a running one is found through the run registry; an older run by the session id its result remembers,
 * in the directory pi keeps for its worktree. Undefined when pi stored no session for the run.
 */
export async function workerRunSessionFiles(run: RunFiles, record: RunRecord | undefined, worktree: string | undefined, live = false): Promise<string[] | undefined> {
  // A session directory that cannot be read holds nothing.
  const find = (cwd: string, session: { id?: string; dir?: string }) => findPiSession(cwd, session).catch(() => undefined)
  const result = await readResult(run.resultFile)
  const named: string[] = []
  for (const attempt of Array.isArray(result?.attempts) ? result.attempts : []) {
    const path = fields(attempt)?.pi_session_file
    if (typeof path === 'string' && await sessionFileExists(path)) named.push(path)
  }
  if (named.length) return named
  if (live || record?.state === 'starting' || record?.state === 'running') {
    // Pi names a new session file only once it stores a message, so a run of this process whose session is still
    // unknown has none yet.
    const known = record && (record.session.id || record.session.dir) ? await find(record.cwd, record.session) : undefined
    return known ? [known] : live ? [] : undefined
  }
  const id = result?.pi_session_id ?? record?.session.id
  const cwd = record?.cwd ?? worktree
  const stored = typeof id === 'string' && id && cwd ? await find(cwd, { id, dir: record?.session.dir }) : undefined
  return stored ? [stored] : undefined
}

/** One line of a session file pi wrote; undefined for a blank or damaged line. */
export function parsePiEntry(line: string): Event | undefined {
  try { return fields(JSON.parse(line)) } catch { return undefined }
}

/** What a stored message carries for its provider and for the next request, never for the reader of a transcript. */
const privateFields = new Set(['usage', 'api', 'responseId', 'thinkingSignature', 'textSignature'])

function publicFields(value: Event): Event {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !privateFields.has(key)))
}

/**
 * The event stream record a stored pi message reads as. Pi stores a message once it is complete, so a user prompt,
 * an assistant reply and a tool result each are the `message_end` the event stream carries for it. The system prompt
 * and the bookkeeping entries around a conversation (model changes, compaction, usage, …) are no part of a transcript.
 */
export function piEntryEvent(entry: Event): Event | undefined {
  if (entry.type !== 'message') return undefined
  const message = fields(entry.message)
  if (message?.role !== 'user' && message?.role !== 'assistant' && message?.role !== 'toolResult') return undefined
  const content = Array.isArray(message.content) ? { content: message.content.map(block => { const data = fields(block); return data ? publicFields(data) : block }) } : {}
  return { type: 'message_end', message: { ...publicFields(message), ...content } }
}

/**
 * The session files pi keeps directly in a session directory, oldest first: pi names each file by the time it was
 * created, and keeps the copy it makes before repairing a session in a `.wrenyard` subdirectory of its own.
 */
export async function piSessionFiles(dir: string): Promise<string[]> {
  const names: string[] = []
  try {
    for await (const { name } of await opendir(dir)) if (name.endsWith('.jsonl')) names.push(name)
  } catch { return [] }
  return names.sort().map(name => join(dir, name))
}
