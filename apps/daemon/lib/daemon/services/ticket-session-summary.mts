import { createReadStream } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { todoFileName, workerFiles } from '../../core/router/state-store.mts'
import { readJsonIfPresent } from '../../core/ticket/persistence.mts'
import { logicalSessionId, routerSessionAttempt, type TicketSessionRef } from '../../core/ticket/types.mts'
import { parsePiEntry } from '../execution/pi-session-transcript.mts'
import { runFileName, type RunRecord } from '../execution/run-registry.mts'

export function endedSessionElapsedMs(session: TicketSessionRef): number | undefined {
  if (session.status === 'running' || session.status === 'queued') return undefined
  const elapsedMs = Date.parse(session.updatedAt) - Date.parse(session.createdAt)
  return Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : undefined
}

export function toolCallsInLine(line: string): number {
  const entry = parsePiEntry(line)
  if (typeof entry?.type !== 'string') throw new Error('Invalid pi session entry')
  if (entry.type !== 'message') return 0
  const message = entry.message as { role?: string; content?: unknown } | undefined
  if (!message?.role) throw new Error('Invalid pi session message')
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return 0
  return message.content.filter(block => block?.type === 'toolCall').length
}

async function countFile(path: string): Promise<number> {
  const input = createReadStream(path, { encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Infinity })
  let calls = 0
  try {
    for await (const line of lines) if (line.trim()) calls += toolCallsInLine(line)
    return calls
  } finally {
    lines.close()
    input.destroy()
  }
}

async function piFiles(dir: string, id?: string): Promise<string[]> {
  const suffix = id ? `_${id}.jsonl` : '.jsonl'
  try {
    return (await readdir(dir)).filter(name => name.endsWith(suffix) && !name.endsWith('.pre-repair.jsonl')).sort().map(name => join(dir, name))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** Active runs and older results identify their file by session ID in pi's working directory. */
async function findSession(cwd: string, id: string): Promise<string | undefined> {
  const root = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')
  for (const path of new Set([cwd, await realpath(cwd).catch(() => cwd)])) {
    const dir = join(root, 'sessions', `--${path.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-')}--`)
    const file = (await piFiles(dir, id)).at(-1)
    if (file) return file
  }
}

interface WorkerResult {
  attempts?: { pi_session_file?: string | null }[]
  pi_session_file?: string | null
  pi_session_id?: string
}

interface FileCount { size: number; mtimeMs: number; at: number; calls: Promise<number> }

export class SessionToolCalls {
  private readonly counts = new Map<string, FileCount>()

  constructor(private readonly stateRoot: string, private readonly workspaceId: string) {}

  /** Follow the same native run chain as the transcript, including resumes that share a file. */
  private async workerPaths(key: string, sessionId: string): Promise<string[]> {
    const worker = routerSessionAttempt(sessionId)
    if (!worker) return []
    const { todoId, attempt } = worker
    const paths: string[] = []
    for (let resume = 0; ; resume++) {
      const result = await readJsonIfPresent(workerFiles(key, todoId, attempt, resume).result_file) as WorkerResult | undefined
      const files = result?.attempts?.flatMap(item => item.pi_session_file || []) ?? []
      if (result?.pi_session_file) files.push(result.pi_session_file)
      if (files.length) {
        paths.push(...files)
        continue
      }
      const runId = resume ? `${sessionId}-r${resume}` : sessionId
      const run = await readJsonIfPresent(join(this.stateRoot, 'runs', this.workspaceId, `${runFileName(runId)}.json`)) as RunRecord | undefined
      if (!result && !run) break
      const id = result?.pi_session_id ?? run?.session.id
      let file: string | undefined
      if (run?.session.dir) file = (await piFiles(run.session.dir, id)).at(-1)
      else if (id) {
        const todoPath = join(this.stateRoot, 'todos', this.workspaceId, todoFileName(todoId))
        const cwd = run?.cwd ?? (await readJsonIfPresent(todoPath) as { worktree_path?: string } | undefined)?.worktree_path
        if (cwd) file = await findSession(cwd, id)
      }
      if (!file) throw new Error('Missing pi session for worker run')
      paths.push(file)
    }
    return paths
  }

  /** Store the pending read too, so concurrent polls share a single scan. */
  private async countPath(path: string, running: boolean): Promise<number> {
    const { size, mtimeMs } = await stat(path)
    const previous = this.counts.get(path)
    const now = Date.now()
    if (previous) {
      if (previous.size === size && previous.mtimeMs === mtimeMs) return previous.calls
      if (running && now - previous.at < 5_000) return previous.calls
    }
    const calls = countFile(path)
    this.counts.set(path, { size, mtimeMs, at: now, calls })
    try { return await calls } catch (error) {
      if (this.counts.get(path)?.calls === calls) this.counts.delete(path)
      throw error
    }
  }

  async count(key: string, session: TicketSessionRef, piDir: string): Promise<number | undefined> {
    const paths = await piFiles(piDir)
    if (session.kind === 'router-worker' || session.kind === 'story-bot') {
      paths.push(...await this.workerPaths(key, logicalSessionId(session.sessionId)))
    }
    if (!paths.length) return undefined
    let calls = 0
    for (const path of new Set(paths)) calls += await this.countPath(path, session.status === 'running')
    return calls
  }
}
