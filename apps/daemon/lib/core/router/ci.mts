import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveWrenyardEvidenceDir } from '@wrenyard/paths'
import { canPlanTicket } from '@wrenyard/protocol/common'
import type { CiLogPage } from '@wrenyard/protocol/workspace'
import { ownerAlive, processIdentity } from '../../daemon/execution/index.mts'
import { publishTicketBoardChanged } from '../../events/event-bus.mts'
import { projectCommandEnv } from '../project/env.mts'
import { discoverProjects } from '../project/loader.mts'
import type { Lease } from '../resources/budget-manager.mts'
import { atomicWriteAsync } from '../ticket/persistence.mts'
import { portableTicketText } from '../ticket/portable-text.mts'
import { TicketError, type CiItem, type TicketCiRun, type TicketCiView, type TicketView } from '../ticket/types.mts'
import { runCommand, type AcceptanceRun } from './acceptance.mts'
import { todoFileName } from './state-store.mts'
import type { CiProgress } from './types.mts'
import { ensureEvidenceDirectoryAsync } from './worker-context.mts'

const LOG_LIMIT = 2 * 1024 * 1024
const HEAD_LIMIT = 256 * 1024
const TAIL_LIMIT = 1536 * 1024
const PAGE_LIMIT = 256 * 1024 - 128 // Leave room for the response envelope.
const RETENTION_MS = 7 * 86_400_000

export type { CiLogPage } from '@wrenyard/protocol/workspace'
type CiChunk = CiLogPage['chunks'][number]

// Only the owning workspace and ticket may read output before the run is recorded.
const activeCommands = new Map<string, { progress: Omit<CiProgress, 'owner'>; log: CiLog }>()
const commandKey = (workspace: string, key: string) => `${workspace}\0${key}`

class CiLog {
  private head: Buffer[] = []
  private tail: Buffer[] = []
  private headBytes = 0
  private tailBytes = 0
  private bytes = 0
  private tailStart = 0
  private truncated = false

  append(stream: 'out' | 'err', text: string) {
    const t = Date.now()
    // Keep JSONL records small enough to page without splitting a record.
    const characters = /[\s\S]{1,4096}/gu
    for (const [d] of text.matchAll(characters)) {
      const line = Buffer.from(`${JSON.stringify({ t, s: stream, d })}\n`)
      this.bytes += line.length
      if (!this.tail.length && this.headBytes + line.length <= HEAD_LIMIT) {
        this.head.push(line)
        this.headBytes += line.length
      } else {
        this.tail.push(line)
        this.tailBytes += line.length
      }
      if (this.bytes > LOG_LIMIT) this.truncated = true
      if (this.truncated) {
        while (this.tailBytes > TAIL_LIMIT) this.tailBytes -= this.tail[this.tailStart++].length
        if (this.tailStart >= 1024) {
          this.tail.splice(0, this.tailStart)
          this.tailStart = 0
        }
      }
    }
  }

  /** A rolling snapshot fits one RPC page even after the retained log starts truncating. */
  livePage(): CiLogPage {
    const chunks: CiChunk[] = []
    let remaining = PAGE_LIMIT - 128
    for (const [lines, start] of [[this.tail, this.tailStart], [this.head, 0]] as const) {
      for (let i = lines.length - 1; i >= start; i--) {
        remaining -= lines[i].length
        if (remaining < 0) {
          chunks.push({ t: chunks.at(-1)!.t, s: 'err', d: '[CI log: latest output only]\n' })
          return { chunks: chunks.reverse(), nextCursor: null, expired: false }
        }
        chunks.push(JSON.parse(lines[i].toString()))
      }
    }
    return { chunks: chunks.reverse(), nextCursor: null, expired: false }
  }

  save(directory: string, file: string) {
    const marker = this.truncated ? [Buffer.from(`${JSON.stringify({ t: Date.now(), s: 'err', d: '[CI log truncated]' })}\n`)] : []
    return atomicWriteAsync(join(directory, file), Buffer.concat([...this.head, ...marker, ...this.tail.slice(this.tailStart)]), 0o600)
  }
}

/** A control run has no receipt of its own. Keep the candidate's failed log intact. */
export function observeBaselineCi(workspace: string, key: string, item: CiItem, index: number, target: string) {
  const activeKey = commandKey(workspace, key)
  const log = new CiLog()
  const started_at = new Date().toISOString()
  activeCommands.set(activeKey, { log, progress: { item, index, phase: 'integration', started_at, target,
    log_uri: `live://ci/${key}/baseline/${started_at}` } })
  void publishTicketBoardChanged(workspace, key)
  return {
    output: log.append.bind(log),
    [Symbol.dispose]() {
      activeCommands.delete(activeKey)
      void publishTicketBoardChanged(workspace, key)
    },
  }
}

export function deliveryChecks(workspace: string, project: string | null) {
  return project ? discoverProjects(workspace).get(project)?.config.delivery?.checks ?? [] : []
}

const summarize = (item: CiItem): CiItem => ({ source: item.source, command: portableTicketText(item.command),
  ...(item.name !== undefined && { name: portableTicketText(item.name) }) })

// Only fold argument separators in simple commands. Spaces in shell syntax can be significant.
export function ciCommandKey(command: string) {
  return /^[\w./:@=+, \t-]+$/.test(command) ? command.trim().replace(/[ \t]+/g, ' ') : command
}

export class CiExecution {
  readonly run: TicketCiRun
  // Each execution belongs to one post-rebase commit. Never match on redacted display text or earlier runs.
  private readonly passedSpecs = new Map<string, { result: TicketCiRun['items'][number]; outcome: Awaited<ReturnType<typeof runCommand>> }>()
  /** Bounded output tail captured for each executed item, keyed by its `log_uri`. */
  readonly outputs = new Map<string, string>()
  private readonly directory: string
  private owner?: ReturnType<typeof processIdentity>
  private reporting = Promise.resolve()

  constructor(private readonly ticket: TicketView, private readonly id: string, phase: TicketCiRun['phase'], commit: string,
    private readonly worktree: string, private readonly context: AcceptanceRun,
    private readonly progress: (value?: CiProgress) => void | Promise<void>, target?: string,
    private readonly logProgressFailure: (error: unknown) => void = () => {}) {
    todoFileName(id)
    this.directory = join(resolveWrenyardEvidenceDir(), ticket.key, id, 'ci')
    this.run = { seq: (ticket.meta?.ci_runs?.at(-1)?.seq ?? 0) + 1, phase, commit, target,
      started_at: new Date().toISOString(), items: [] }
  }

  /** Carry the original receipt forward in spec order, including repeated commands. */
  reuseSpec(command: string) {
    const previous = this.ticket.meta?.ci_runs?.at(-1)
    if (previous?.commit !== this.run.commit || command !== portableTicketText(command)) return
    const matches = (item: CiItem) => item.source === 'ticket' && item.command === command
    const receipt = previous.items.filter(matches)[this.run.items.filter(matches).length]
    if (receipt?.status !== 'passed') return
    this.run.items.push(receipt)
    return receipt.log_uri
  }

  async execute(input: CiItem, timeout: number, lease?: Lease, matchesCandidate?: (commit: string) => Promise<boolean>) {
    const item = summarize(input)
    const log = new CiLog()
    const key = ciCommandKey(input.command)
    const spec = input.source === 'project' ? this.passedSpecs.get(key) : undefined
    let cacheable = false
    if (matchesCandidate && (input.source === 'ticket' || spec)) {
      this.context.signal?.throwIfAborted()
      // Earlier commands can modify the checkout. Verify it both before the spec and at reuse.
      cacheable = await matchesCandidate(this.run.commit)
      if (!cacheable) this.passedSpecs.clear()
      else if (spec) {
        log.append('out', `[CI] Reused passing spec test from this run on commit ${this.run.commit} (${spec.result.log_uri}).\n`)
        await this.record(item, log, spec.result.status, 0, spec.result.exit)
        return spec.outcome
      }
    }
    const index = this.run.items.filter(entry => entry.source === item.source).length
    const { phase, started_at, target } = this.run
    const started = Date.now()
    this.owner ??= processIdentity(process.pid)
    const progress = { owner: await this.owner, phase, item, index, started_at, target, completed: this.run.items,
      command_started_at: new Date(started).toISOString(), log_uri: this.logFile().uri }
    const activeKey = commandKey(this.context.workspace, this.ticket.key)
    activeCommands.set(activeKey, { progress, log })
    try {
      await this.report(progress)
      let outcome: Awaited<ReturnType<typeof runCommand>>
      try {
        const env = await projectCommandEnv(this.context.workspace, this.ticket.project, this.worktree, this.ticket.meta?.worktree_id)
        outcome = await runCommand(this.worktree, input.command, [], env, timeout, lease, this.context,
          (stream, text) => log.append(stream, text))
      } catch (error) {
        this.context.signal?.throwIfAborted()
        if (error instanceof TicketError && error.code === 'acceptance_busy') throw error
        const output = error instanceof Error ? error.message : String(error)
        log.append('err', output)
        outcome = { passed: false, exit: 'unavailable', output, outputLength: output.length, matched: false }
      }
      await this.record(item, log, outcome.passed ? 'passed' : outcome.exit === 'timeout' ? 'timeout' : 'failed',
        Date.now() - started, /^\d+$/.test(outcome.exit) ? Number(outcome.exit) : undefined)
      const recorded = this.run.items.at(-1)
      if (recorded) {
        this.outputs.set(recorded.log_uri, outcome.output)
        if (input.source === 'ticket' && cacheable && outcome.passed) this.passedSpecs.set(key, { result: recorded, outcome })
      }
      return outcome
    } finally {
      activeCommands.delete(activeKey)
      await this.report()
    }
  }

  private logFile() {
    const file = `${this.run.seq}-${this.run.items.length}.jsonl`
    return { file, uri: `state://evidence/${this.ticket.key}/${this.id}/ci/${file}` }
  }

  /** Progress writes are serialized so a later clear never lands before the update it follows. */
  private report(value?: CiProgress): Promise<void> {
    const reporting = this.reporting.then(async () => {
      await this.progress(value)
      void publishTicketBoardChanged(this.context.workspace, this.ticket.key)
    })
    this.reporting = reporting.catch(error => { this.logProgressFailure(error) })
    return reporting
  }

  skip(input: CiItem) {
    return this.record(summarize(input), new CiLog(), 'skipped', 0)
  }

  private async record(item: CiItem, log: CiLog, status: TicketCiRun['items'][number]['status'], duration_ms: number, exit?: number) {
    const root = resolveWrenyardEvidenceDir()
    const directory = await ensureEvidenceDirectoryAsync(this.directory)
    if (directory !== join(await realpath(root), this.ticket.key, this.id, 'ci')) {
      throw new TicketError('invalid_ci_log', 'CI evidence directory must not be a symbolic link.')
    }
    const { file, uri } = this.logFile()
    await log.save(directory, file)
    this.run.items.push({ ...item, status, exit, duration_ms, log_uri: uri })
  }
}

export function hasActiveCi(workspace: string, key: string) {
  return activeCommands.has(commandKey(workspace, key))
}

export async function ticketCiView(workspace: string, ticket: TicketView, current?: CiProgress): Promise<TicketCiView> {
  if (!ticket.project || canPlanTicket(ticket.type)) return { items: [], passed: 0, total: 0 }
  const runs = ticket.meta?.ci_runs ?? []
  const running = activeCommands.get(commandKey(workspace, ticket.key))?.progress ??
    (current && await ownerAlive({ daemon: current.owner }) ? current : undefined)
  const definitions: CiItem[] = [
    ...ticket.spec_tests.filter(test => test.command?.trim()).map(test => ({ source: 'ticket' as const, command: test.command! })),
    ...deliveryChecks(workspace, ticket.project).map(({ command, name }) => ({ source: 'project' as const, command, name })),
  ]
  const seen = new Map<string, number>()
  const sourceIndex = { ticket: 0, project: 0 }
  const items = definitions.map(definition => {
    const item = summarize(definition)
    const matches = (entry: CiItem) => entry.source === item.source && entry.command === item.command && entry.name === item.name
    const key = JSON.stringify(item)
    const occurrence = seen.get(key) ?? 0
    seen.set(key, occurrence + 1)
    const indexInSource = sourceIndex[item.source]++
    if (running && running.index === indexInSource && matches(running.item)) return { ...definition, state: 'running' as const,
      phase: running.phase, started_at: running.command_started_at ?? running.started_at, log_uri: running.log_uri }
    const completed = running?.completed?.filter(matches)[occurrence]
    if (completed) return { ...definition, state: completed.status, phase: running.phase, exit: completed.exit,
      duration_ms: completed.duration_ms, log_uri: completed.log_uri }
    for (let index = runs.length - 1; index >= 0; index--) {
      const run = runs[index]
      const result = run.items.filter(matches)[occurrence]
      if (result) return { ...definition, state: result.status, phase: run.phase, exit: result.exit, duration_ms: result.duration_ms, log_uri: result.log_uri }
    }
    return { ...definition, state: 'not_run' as const }
  })
  const latest = running ?? runs.at(-1)
  const last = latest && { phase: latest.phase, target: latest.target, started_at: latest.started_at }
  return { items, last, passed: items.filter(item => item.state === 'passed').length, total: items.length }
}

export async function ciFailureTail(ticket: TicketView, uri: string): Promise<string | undefined> {
  // A later edit or expiration can remove the referenced log before a Bot reads it.
  if (!ticket.meta?.ci_runs?.some(run => run.items.some(item => item.log_uri === uri))) return undefined
  let cursor: number | null = 0
  let tail = ''
  while (cursor !== null) {
    // Only a well-formed, retained log feeds the Bot; a missing or corrupt page is not an error for it.
    const page: CiLogPage | undefined = await readCiLog(ticket, uri, cursor).catch(error => {
      if (error instanceof TicketError && ['invalid_ci_log', 'invalid_argument'].includes(error.code)) return undefined
      throw error
    })
    if (!page) return undefined
    for (const chunk of page.chunks) tail = (tail + chunk.d).slice(-64 * 1024)
    cursor = page.nextCursor
  }
  return portableTicketText(tail.replace(/\r?\n$/, '').split('\n').slice(-40).join('\n'))
}

/** Reads the recent text tail of a persisted CI log before or without recording it on the ticket. */
export async function readCiLogTail(key: string, uri: string): Promise<string | undefined> {
  const prefix = `state://evidence/${key}/`
  const relative = uri.startsWith(prefix) ? uri.slice(prefix.length) : ''
  if (!/^[0-9a-f]{8}\/ci\/\d+-\d+\.jsonl$/.test(relative)) return undefined
  try {
    const path = join(await realpath(resolveWrenyardEvidenceDir()), key, relative)
    if (await realpath(path) !== path) return undefined
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size === 0 || info.size > LOG_LIMIT) return undefined
      const length = Math.min(info.size, 64 * 1024)
      const start = info.size - length
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await file.read(buffer, 0, length, start)
      let text = buffer.toString('utf8', 0, bytesRead)
      if (start > 0) {
        const newline = text.indexOf('\n')
        text = newline >= 0 ? text.slice(newline + 1) : ''
      }
      let out = ''
      for (const line of text.split('\n')) {
        if (!line) continue
        try {
          const chunk = JSON.parse(line) as { d?: unknown }
          if (typeof chunk?.d === 'string') out = (out + chunk.d).slice(-64 * 1024)
        } catch { /* ignore partial or corrupt lines */ }
      }
      return out
    } finally { await file.close() }
  } catch { return undefined }
}

export async function readCiLog(ticket: TicketView, uri: string, cursor = 0, workspace?: string): Promise<CiLogPage> {
  const active = workspace ? activeCommands.get(commandKey(workspace, ticket.key)) : undefined
  if (active && active.progress.log_uri === uri) {
    if (cursor !== 0) throw new TicketError('invalid_argument', 'Live CI output is a single page.')
    return active.log.livePage()
  }
  const prefix = `state://evidence/${ticket.key}/`
  const relative = uri.startsWith(prefix) ? uri.slice(prefix.length) : ''
  if (!/^[0-9a-f]{8}\/ci\/\d+-\d+\.jsonl$/.test(relative) ||
      !active?.progress.completed?.some(item => item.log_uri === uri) &&
      !ticket.meta?.ci_runs?.some(run => run.items.some(item => item.log_uri === uri))) {
    throw new TicketError('invalid_ci_log', 'This CI log is not referenced by the ticket.')
  }
  const expired: CiLogPage = { chunks: [], nextCursor: null, expired: true }
  try {
    const path = join(await realpath(resolveWrenyardEvidenceDir()), ticket.key, relative)
    if (await realpath(path) !== path) throw new TicketError('invalid_ci_log', 'Invalid CI log path.')
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      const current = await stat(path)
      if (!info.isFile() || info.size > LOG_LIMIT || current.ino !== info.ino || current.dev !== info.dev || await realpath(path) !== path) {
        throw new TicketError('invalid_ci_log', 'Invalid CI log file.')
      }
      if (Date.now() - info.mtimeMs >= RETENTION_MS) return expired
      if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > info.size) throw new TicketError('invalid_argument', 'Invalid CI log cursor.')
      if (cursor === 0 && info.size === 0) return { chunks: [], nextCursor: null, expired: false }
      const start = cursor ? cursor - 1 : 0
      const buffer = Buffer.alloc(Math.min(PAGE_LIMIT + (cursor ? 1 : 0), info.size - start))
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
      if (cursor && buffer[0] !== 10) throw new TicketError('invalid_argument', 'The CI log cursor must be at a record boundary.')
      const end = buffer.lastIndexOf(10, bytesRead - 1) + 1
      if (end <= (cursor ? 1 : 0) && cursor !== info.size) throw new TicketError('invalid_ci_log', 'Incomplete CI log record.')
      const text = buffer.toString('utf8', cursor ? 1 : 0, end)
      const next = start + end
      let chunks: CiChunk[]
      try {
        chunks = text.split('\n').filter(Boolean).map(line => JSON.parse(line) as CiChunk)
        // A record that is not a chunk is as unusable as an unparsable one.
        if (chunks.some(chunk => !chunk || typeof chunk !== 'object' || !Number.isSafeInteger(chunk.t) || (chunk.s !== 'out' && chunk.s !== 'err') ||
            typeof chunk.d !== 'string')) throw new Error('Invalid CI log record.')
      } catch {
        throw new TicketError('invalid_ci_log', 'Corrupt CI log record.')
      }
      return { chunks, nextCursor: next < info.size ? next : null, expired: false }
    } finally { await file.close() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return expired
    throw error
  }
}
