import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, opendir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import type { RunRecord } from '../../run-registry.mts'
import { ifSessionFile, replaceSessionFile, serializeSessionWrite, sessionLines } from '../../session-io.mts'
import { INTERRUPTED_TOOL_RESULT, type ToolEffects } from '../../tool-effects.mts'

/**
 * Derive Pi's private session storage directory from an opaque caller storage dir.
 * In `'nested'` mode (default), Pi keeps its files inside `<storageDir>/pi`.
 * In `'direct'` mode, `<storageDir>` itself holds Pi's session files.
 */
export function resolvePiSessionDir(storageDir?: string, storageMode: 'nested' | 'direct' = 'nested'): string | undefined {
  if (!storageDir) return undefined
  return storageMode === 'direct' ? storageDir : join(storageDir, 'pi')
}

export function sessionRefused(error: unknown): boolean {
  return typeof error === 'string' && /^(?:error:\s*)?(?:invalid pi session\b|corrupt(?:ed)? session\b|no session found matching\b|session file is not a valid pi session\b|session (?:file )?(?:not found|could not be loaded)\b|cannot (?:open (?:resumed )?|append to repaired )session\b)/i.test(error)
}

interface Entry {
  type: string
  id?: string
  parentId?: string | null
  wrenyardRepair?: string
  message?: { role: string; content?: unknown; toolCallId?: string; stopReason?: string; timestamp?: number }
}

const BUILTIN_TOOLS = new Set(['read', 'edit', 'write', 'grep', 'find', 'ls', 'bash'])

export async function findPiSession(cwd: string, session: RunRecord['session'], env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  let real = cwd
  if (!session.dir) {
    try { real = await realpath(cwd) } catch { /* The recorded cwd may have been removed. */ }
  }
  const root = join(env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'sessions')
  const dirs = session.dir ? [session.dir] : [...new Set([cwd, real])].map(dir =>
    join(root, `--${dir.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-')}--`))
  for (const dir of dirs) {
    const entries = await ifSessionFile(() => opendir(dir))
    if (!entries) continue
    const suffix = session.id ? `_${session.id}.jsonl` : '.jsonl'
    let newest: string | undefined
    for await (const { name } of entries) {
      if (name.endsWith(suffix) && !name.endsWith('.pre-repair.jsonl') && (newest === undefined || name > newest)) newest = name
    }
    if (newest) return join(dir, newest)
  }
}

async function* readEntries(path: string) {
  let first = true
  let invalid: unknown
  for await (const line of sessionLines(path)) {
    if (invalid && line.data.length) throw invalid
    let entry: Entry
    try { entry = JSON.parse(line.data.toString('utf8')) as Entry } catch (error) {
      invalid ??= error
      continue
    }
    if (first && entry?.type !== 'session') throw new Error('Invalid pi session header')
    first = false
    yield { entry, offset: line.offset, end: line.end, terminated: line.terminated }
  }
  if (first) throw new Error('Invalid pi session header')
}

export async function piSessionContainsUserPrompt(path: string, marker: string): Promise<boolean> {
  let found = false
  for await (const { entry } of readEntries(path)) {
    if (entry.type === 'message' && entry.message?.role === 'user' && JSON.stringify(entry.message.content)?.includes(marker)) found = true
  }
  return found
}

export async function completedWorkerTurn(path: string, id: string, startedAt: string): Promise<boolean> {
  const entries: Entry[] = []
  for await (const { entry } of readEntries(path)) entries.push(entry)
  const last = entries.findLast(entry => entry.type === 'message')?.message
  return entries[0].id === id && last?.role === 'assistant' && last.stopReason === 'stop' &&
    typeof last.timestamp === 'number' && last.timestamp >= Date.parse(startedAt) && Array.isArray(last.content) &&
    last.content.some(block => block?.type === 'text' && block.text?.trim()) && !last.content.some(block => block?.type === 'toolCall')
}

async function pendingCalls(entries: Entry[], byId: Map<string, number>) {
  const seen = new Set<string>()
  const answered = new Set<string>()
  let leaf = entries.at(-1)?.type === 'session' ? undefined : entries.at(-1)?.id
  while (leaf && !seen.has(leaf)) {
    seen.add(leaf)
    if (seen.size % 4096 === 0) await yieldToLoop()
    const index = byId.get(leaf)
    if (index === undefined) break
    const entry = entries[index]
    const message = entry.type === 'message' ? entry.message : undefined
    if (message?.role === 'toolResult' && message.toolCallId) answered.add(message.toolCallId)
    if (message?.role === 'assistant') {
      const calls = Array.isArray(message.content) ? message.content.flatMap(block =>
        block?.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string' && !answered.has(block.id)
          ? [{ id: block.id as string, tool: block.name as string }] : []) : []
      return { calls, index }
    }
    leaf = entry.parentId ?? undefined
  }
  return { calls: [], index: -1 }
}

const textContent = (text: string) => [{ type: 'text', text }]

/** Repair the active session branch. The truncated mode discards the rejected assistant message. */
export function repairSessionTail(path: string, effects: ToolEffects, mode: 'append' | 'truncate' = 'append', managedBash = false) {
  return serializeSessionWrite(path, () => repair(path, effects, mode, managedBash))
}

async function repair(path: string, effects: ToolEffects, mode: 'append' | 'truncate', managedBash: boolean) {
  // Pi discovers sessions by reading every .jsonl header in this directory.
  // Keep the raw backup out of that search so both --session and --continue open the repaired file.
  const backup = join(dirname(path), '.wrenyard', `${basename(path, '.jsonl')}.pre-repair.jsonl`)
  const source = mode === 'append' ? path : backup
  const entries: Entry[] = []
  const offsets: number[] = []
  const byId = new Map<string, number>()
  let end = 0
  let terminated = false
  for await (const line of readEntries(source)) {
    const { entry } = line
    if (entry.type !== 'session' && entry.id) byId.set(entry.id, entries.length)
    entries.push(entry)
    offsets.push(line.offset)
    end = line.end
    terminated = line.terminated
  }
  const { calls, index } = await pendingCalls(entries, byId)
  const journal = calls.length ? await effects.read() : undefined
  let parentId = entries.at(-1)?.id ?? null
  const messages = calls.map(({ id, tool }) => {
    const effect = journal?.get(effects.key(id))
    const result = effect?.state === 'finished' ? effect.result : undefined
    const response = result && typeof result === 'object' ? result as { content?: unknown[]; isError?: boolean; details?: unknown; result?: unknown } : undefined
    const managedBashCall = managedBash && tool === 'bash'
    const detail = effect?.state === 'finished' ? 'Completed before the stop. Recorded result: ' + (typeof result === 'string' ? result : JSON.stringify(result))
      : effect?.state === 'started' ? (managedBashCall
        ? 'Wrenyard interrupted this tool while it was executing. It may have left partial effects. Inspect the current state before running it again.'
        : INTERRUPTED_TOOL_RESULT)
        : BUILTIN_TOOLS.has(tool) && !managedBashCall ? 'Wrenyard stopped during this tool. Its outcome is unknown. Check the files and git status.'
          : 'This tool did not execute before Wrenyard stopped. Call it again if it is still needed.'
    const timestamp = Date.now()
    const entryId = randomBytes(4).toString('hex')
    const entry = { type: 'message', id: entryId, parentId, timestamp: new Date(timestamp).toISOString(), wrenyardRepair: effects.runId, message: {
      role: 'toolResult', toolCallId: id, toolName: tool, timestamp,
      isError: effect?.state !== 'finished' || response?.isError === true,
      content: Array.isArray(response?.content) ? response.content : textContent(typeof response?.result === 'string' ? response.result : detail),
      ...(response?.details !== undefined && { details: response.details }),
    } }
    parentId = entryId
    return { entry, note: `${tool} (${id}): ${detail}` }
  })
  if (mode === 'truncate' && index < 0) throw new Error('The backup has no interrupted assistant message')
  if (mode === 'truncate' || messages.length || !terminated || (await stat(path)).size !== end) {
    if (mode === 'append' && (messages.length || entries.at(-1)?.wrenyardRepair !== effects.runId)) {
      await mkdir(dirname(backup), { recursive: true, mode: 0o700 })
      await replaceSessionFile(backup, createReadStream(path), 0o600)
    }
    const copyThrough = mode === 'truncate' ? offsets[index] : end
    async function* repaired() {
      if (copyThrough) yield* createReadStream(source, { end: copyThrough - 1 })
      if (mode === 'truncate') return
      if (!terminated) yield '\n'
      for (const { entry } of messages) yield JSON.stringify(entry) + '\n'
    }
    await replaceSessionFile(path, repaired(), 0o600)
  }
  return { sessionId: entries[0].id, canTruncate: messages.length > 0 || entries.at(-1)?.wrenyardRepair === effects.runId, notes: messages.map(message => message.note) }
}
