import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { join, resolve } from 'node:path'
import type { TicketChangesParams, TicketChangesResult, TicketDiffParams, TicketDiffResult } from '@wrenyard/protocol/workspace'
import { resolveHostPath } from '../../core/project/loader.mts'
import type { ProjectManager } from '../../core/project/manager.mts'
import { TicketBoard } from '../../core/ticket/store.mts'
import { TicketError, type TicketView } from '../../core/ticket/types.mts'
import { worktreeRevision } from '../../core/router/state-store.mts'
import { SingleFlight } from '../../core/vcs/single-flight.mts'
import { runGit } from '../../core/vcs/git.mts'
import { CHANGE_LIMITS, assembleDiff, batchPaths, batchSections, binaryContent, comparison, diffOptions, emptyChanges, fingerprint, fitPatch, logFormat,
  parseFileTable, parseLog, parseStatus, planPatchBatches, repositoryPath, resolveDiffScope, scopeFileIndexes,
  selectSource, sourceFacts, summarizeChanges, uncommittedTable, untrackedEntry, type ChangeRead,
  type ChangeSourceFacts, type PatchTable, type ScannedFile } from '../../core/vcs/change-set.mts'

const failed = () => new TicketError('vcs_error', 'The changes could not be read. Try again.')
const empty = (source: Parameters<typeof emptyChanges>[0], notice?: TicketChangesResult['notice']): ChangeRead =>
  ({ ...emptyChanges(source, notice), untrackedPatches: new Map() })

const WORKTREE_SUMMARY_TTL_MS = 5_000
type CachedRead = ChangeRead | TicketDiffResult | TicketChangesResult

/** Immutable comparisons and short-lived worktree summaries share one byte limit. */
class ReadCache {
  private readonly entries = new Map<string, { value: CachedRead; bytes: number; expires: number }>()
  private bytes = 0

  async read<T extends CachedRead>(key: string | undefined, load: () => Promise<T>, ttlMs = Infinity): Promise<T> {
    if (!key) return load()
    const hit = this.entries.get(key)
    if (hit) {
      this.entries.delete(key)
      if (hit.expires > Date.now()) {
        this.entries.set(key, hit)
        return hit.value as T
      }
      this.bytes -= hit.bytes
    }
    const value = await load()
    if ('totals' in value && value.source !== 'worktree') return value
    const bytes = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(value))
    if (bytes > 16 * 1024 * 1024 || this.entries.has(key)) return value
    this.entries.set(key, { value, bytes, expires: Date.now() + ttlMs })
    this.bytes += bytes
    while (this.entries.size > 32 || this.bytes > 16 * 1024 * 1024) {
      const oldest = this.entries.keys().next().value!
      this.bytes -= this.entries.get(oldest)!.bytes
      this.entries.delete(oldest)
    }
    return value
  }
}

const active = new Map<string, Set<Promise<void>>>()

/** Each reader executes one Git or filesystem operation at a time. Worktrees share their repository's two slots. */
async function limited<T>(repo: string, signal: AbortSignal, task: () => Promise<T>) {
  while ((active.get(repo)?.size ?? 0) >= 2) {
    signal.throwIfAborted()
    await Promise.race(active.get(repo)!)
  }
  signal.throwIfAborted()
  const pending = active.get(repo) ?? new Set<Promise<void>>()
  active.set(repo, pending)
  const result = task()
  const done = result.then(() => {}, () => {})
  pending.add(done)
  try { return await result } finally {
    pending.delete(done)
    if (!pending.size) active.delete(repo)
  }
}

async function git(cwd: string, args: string[], signal: AbortSignal, probe = false, input?: string): Promise<string> {
  signal.throwIfAborted()
  const result = await runGit(cwd, args, { work: 'git', signal, input, timeout: CHANGE_LIMITS.gitTimeoutMs,
    maxBuffer: CHANGE_LIMITS.gitBufferBytes, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' } })
  signal.throwIfAborted()
  if (result.failure === 'timeout') throw new TicketError('vcs_error', 'Reading the changes timed out. Try again.')
  if (args[0] === 'check-ignore' && result.code === 1 && !result.failure && !result.stderr) return ''
  if (result.failure || !probe && result.code !== 0) throw failed()
  return result.code === 0 ? result.stdout : ''
}

/** Only the repository paths and selected Git fields are public. Keep device details out of free-form text too. */
function redact(text: string, roots: string[]) {
  for (const root of roots) if (root.length > 1) text = text.replaceAll(root, '[local]')
  return text
}

function keepPatch(table: PatchTable, index: number, patches: Map<number, string>, patch: string, remaining: number) {
  const fit = fitPatch(patch, remaining)
  if (fit.omitted) table.files[index] = { ...table.files[index], skipped: fit.omitted }
  else patches.set(index, patch)
  return fit.remaining
}

export class TicketChangesService {
  private readonly cache = new ReadCache()
  private readonly inflight = new SingleFlight()

  constructor(private readonly workspace: string, private readonly projects: ProjectManager, private readonly localEnv: () => string) {}

  changes({ key }: TicketChangesParams, signal?: AbortSignal): Promise<TicketChangesResult> {
    return this.single([key.trim().toUpperCase()], signal, run => this.read('changes', key, run, async (read, cwd, roots) => {
      if (!read.worktree) return summarizeChanges(read)
      await readUntracked(cwd, read, scopeFileIndexes(read, undefined), roots, run)
      if (read.base === read.head) return summarizeChanges(read, read.files)
      const tracked = read.worktree.uncommitted ? await readFiles(cwd, comparison(read, 'uncommitted'), run) : []
      return summarizeChanges(read, uncommittedTable(tracked, read).files)
    }))
  }

  diff(params: TicketDiffParams, signal?: AbortSignal): Promise<TicketDiffResult> {
    const { key, scope = 'all', commit, paths } = params
    return this.single([key, scope, commit, paths], signal, run => this.read('diff', key, run, async (read, cwd, roots, repo) => {
      const selection = resolveDiffScope(params, read)
      const ref = comparison(read, selection.scope, selection.commit)
      const cacheKey = selection.commit || read.source !== 'worktree' && read.head
        ? JSON.stringify(['diff', repo, ref, paths]) : undefined
      const result = await this.cache.read(cacheKey, async () => {
        let table: PatchTable = read
        if (scope !== 'all') {
          const files = await readFiles(cwd, ref, run)
          table = scope === 'commit' ? { files, untrackedPatches: new Map() } : uncommittedTable(files, read)
        }
        const indexes = scopeFileIndexes(table, paths)
        const patches = new Map<number, string>()
        let remaining: number = CHANGE_LIMITS.patchBytes
        for (const batch of planPatchBatches(table, indexes)) {
          if (!remaining) break
          const output = await git(cwd, ['--literal-pathspecs', ...ref.command, ...diffOptions, '--patch', '--src-prefix=a/', '--dst-prefix=b/',
            '--unified=3', ...ref.refs, '--', ...batchPaths(table, batch)], run)
          const sections = batchSections(output, table, batch)
          for (const [i, index] of batch.entries()) {
            if (!remaining) break
            const section = sections[i]
            const patch = Buffer.byteLength(section) > CHANGE_LIMITS.fileBytes ? section : redact(section, roots)
            remaining = keepPatch(table, index, patches, patch, remaining)
          }
        }
        if (read.worktree && scope !== 'commit') await readUntracked(cwd, table, indexes, roots, run, remaining)
        return { fingerprint: read.fingerprint, ...assembleDiff(table, indexes, patches) }
      })
      return { ...result, fingerprint: read.fingerprint }
    }))
  }

  /** The last caller to cancel stops Git. A single caller can leave without cancelling its peers. */
  private async single<T>(id: unknown[], signal: AbortSignal | undefined, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    try {
      return await this.inflight.run(JSON.stringify(id), signal, start)
    } catch (error) {
      if (signal?.aborted) throw new TicketError('vcs_error', 'The read was cancelled.')
      if (error instanceof TicketError) {
        if (error.code === 'invalid_key') throw new TicketError('invalid_argument', 'Invalid ticket key.')
        if (['invalid_argument', 'ticket_not_found', 'vcs_error'].includes(error.code)) throw error
      }
      throw failed()
    }
  }

  private async read<T extends TicketChangesResult | TicketDiffResult>(kind: 'changes' | 'diff', key: string, signal: AbortSignal,
    consume: (read: ChangeRead, cwd: string, roots: string[], repo: string) => Promise<T>) {
    const local = this.localEnv()
    const { ticket, definition, owner } = await TicketBoard.read(this.workspace, board => {
      const ticket = board.view(key)
      return { ticket, definition: ticket.project && board.projectDefinition(ticket.project), owner: board.assignedTo(ticket, local) }
    })
    const facts = sourceFacts(ticket, !!ticket.delivery_target && (!definition || !!definition.git))
    const path = owner && definition && resolveHostPath(definition.hosts, hostname())
    const checkout = path && facts.git && !facts.storyKey ? await realpath(path).catch(() => null) : null
    if (!checkout) {
      const choice = selectSource({ ...facts, checkout: null })
      if ('probe' in choice || choice.source === 'worktree' || choice.source === 'branch' || choice.source === 'delivered') throw failed()
      return consume(empty(choice.source, 'notice' in choice ? choice.notice : undefined), '', [], '')
    }
    // Recheck ticket ownership and binding before reusing a poll. Branch and delivery
    // reads still probe their refs so a removed branch or object is visible immediately.
    const summaryKey = kind === 'changes' && facts.worktreeId
      ? JSON.stringify(['changes', ticket.key, ticket.project, checkout, facts, ticket.delivery_target, local, worktreeRevision(this.workspace, ticket.project!)]) : undefined
    return this.cache.read(summaryKey, () => limited(checkout, signal, async () => {
      const root = await repository(checkout, signal)
      if (!root || root.top !== checkout) return consume(empty('unavailable', 'not_owner'), '', [], '')
      facts.checkout = root.top
      const read = await this.locate(ticket, facts, root.common, signal)
      const cwd = facts.worktree || checkout
      const roots = [cwd, checkout, this.workspace, homedir(), hostname(), local, process.env.USER ?? process.env.USERNAME ?? '']
      const commits = read.commits.map(item => ({ ...item, subject: redact(item.subject, roots) }))
      return consume({ ...read, commits, files: [...read.files] }, cwd, roots, root.common)
    }), WORKTREE_SUMMARY_TTL_MS)
  }

  private async locate(ticket: TicketView, facts: ChangeSourceFacts, repo: string, signal: AbortSignal): Promise<ChangeRead> {
    const checkout = facts.checkout!
    const resolveCommit = async (ref: string) => (await git(checkout, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], signal, true)).trim()
    let choice = selectSource(facts)
    while ('probe' in choice) {
      switch (choice.probe) {
        case 'worktree': {
          const path = await this.projects.resolveWorktreePath(facts.worktreeId!, ticket.project!, { ticket: ticket.key, checkoutRoot: checkout }).catch(() => null)
          const tree = path && await repository(path, signal)
          facts.worktree = tree && tree.top === path && tree.common === repo && tree.top !== checkout ? path : null
          break
        }
        case 'branch': facts.branchHead = await resolveCommit(`refs/heads/${facts.branch}`) || null; break
        case 'objects': {
          const delivery = facts.delivery!
          const commit = await resolveCommit(delivery.commit)
          const base = delivery.base && await resolveCommit(delivery.base)
          facts.objectsMissing = !commit || base === ''
          if (!facts.objectsMissing) facts.delivery = { ...delivery, base, commit }
          break
        }
        default: throw failed()
      }
      choice = selectSource(facts)
    }
    const { source } = choice
    if (source === 'none' || source === 'unavailable' || source === 'follows_parent') return empty(source, 'notice' in choice ? choice.notice : undefined)
    const cwd = facts.worktree ?? checkout
    const delivery = source === 'delivered' ? facts.delivery : null
    const target = delivery?.target ?? ticket.delivery_target!.branch
    let branch = facts.branch ?? undefined
    if (source === 'worktree') {
      const current = (await git(cwd, ['branch', '--show-current'], signal)).trim()
      if (!current.startsWith('wrenyard/') || branch && current !== branch) return empty('unavailable', 'branch_missing')
      branch = current
    }
    const head = delivery?.commit ?? facts.branchHead ?? (await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], signal, true)).trim()
    if (!head) return empty('unavailable', 'objects_missing')
    const base = delivery ? delivery.base ?? undefined : (await git(cwd, ['merge-base', head, `refs/heads/${target}`], signal, true)).trim()
    if (!delivery && !base) return empty('unavailable', 'branch_missing')
    const cacheKey = source === 'worktree' ? undefined : JSON.stringify(['read', repo, source, base, head, target, branch])
    return this.cache.read(cacheKey, async () => {
      const range = base ? `${base}..${head}` : head
      const log = await git(cwd, ['log', '-z', `--max-count=${base ? CHANGE_LIMITS.commits + 1 : 1}`, logFormat,
        '--raw', '--abbrev=7', '--numstat', ...diffOptions, '--diff-merges=first-parent', range, '--'], signal)
      const commits = parseLog(log)
      const status = source === 'worktree' ? await git(cwd, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '-unormal', '--ignore-submodules=none'], signal) : ''
      const read: ChangeRead = { source, head, base, target, branch: delivery ? undefined : branch,
        notice: 'notice' in choice ? choice.notice : undefined, fingerprint: fingerprint(base, head, status),
        commits: commits.slice(0, CHANGE_LIMITS.commits), files: [], untrackedPatches: new Map() }
      if (commits.length > CHANGE_LIMITS.commits) {
        read.commitsTruncated = Number(await git(cwd, ['rev-list', '--count', range, '--'], signal)) - CHANGE_LIMITS.commits
      }
      read.files = await readFiles(cwd, comparison(read, 'all'), signal)
      if (source === 'worktree') {
        const state = parseStatus(status)
        const { files, omitted } = await expandUntracked(cwd, state.untracked, Math.max(0, CHANGE_LIMITS.files - read.files.length), signal)
        read.worktree = { state: state.state, uncommitted: state.uncommitted, untracked: files.length + omitted }
        read.untrackedTruncated = omitted
        if (files.length) read.fingerprint = fingerprint(read.fingerprint, files.join('\0'))
        for (const path of files) read.files.push({ path, status: 'untracked' })
      }
      return read
    })
  }
}

/** Stream collapsed directories one level at a time. Batch Git's ignore rules before descending. */
async function expandUntracked(cwd: string, paths: string[], limit: number, signal: AbortSignal) {
  const files = paths.filter(repositoryPath)
  let directories = paths.filter(path => path.endsWith('/') && repositoryPath(path.slice(0, -1)))
  if (files.length >= limit) return { files: files.slice(0, limit), omitted: files.length - limit + directories.length }
  if (!directories.length) return { files, omitted: 0 }

  // Charge ignored entries too, so a directory full of build output cannot exhaust the scan.
  let remaining = limit - files.length
  let omitted = Math.max(0, directories.length - CHANGE_LIMITS.files)
  directories = directories.slice(0, CHANGE_LIMITS.files)
  let directoryBudget = CHANGE_LIMITS.files - directories.length
  while (directories.length) {
    if (!remaining) { omitted += directories.length; break }
    const candidates: string[] = []
    scan: for (const directory of directories) {
      signal.throwIfAborted()
      if (!remaining) { omitted++; break }
      const root = join(cwd, directory.slice(0, -1))
      if (await realpath(root) !== root) continue
      // A nested repository owns its own ignore rules and files.
      if (await lstat(join(root, '.git')).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })) continue
      for await (const entry of await opendir(root)) {
        signal.throwIfAborted()
        if (!remaining || entry.isDirectory() && !directoryBudget) { omitted++; break scan }
        const path = directory + entry.name
        if (entry.isDirectory()) directoryBudget--
        else remaining--
        if (!repositoryPath(path)) continue
        if (entry.isDirectory()) candidates.push(`${path}/`)
        else if (entry.isFile() || entry.isSymbolicLink()) candidates.push(path)
      }
    }
    if (!candidates.length) break
    // Prefix literal names so a leading colon cannot introduce Git pathspec magic.
    const input = candidates.map(path => `./${path}\0`).join('')
    const ignored = new Set((await git(cwd, ['check-ignore', '--no-index', '-z', '--stdin'], signal, false, input)).split('\0'))
    directories = []
    for (const path of candidates) {
      if (ignored.has(`./${path}`)) continue
      if (path.endsWith('/')) directories.push(path)
      else files.push(path)
    }
  }
  return { files: files.sort(), omitted }
}

async function repository(cwd: string, signal: AbortSignal) {
  const info = await git(cwd, ['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir'], signal, true)
  const [top, common] = info.trimEnd().split('\n')
  return top && common ? { top: resolve(top), common: resolve(common) } : null
}

async function readFiles(cwd: string, { command, refs }: ReturnType<typeof comparison>, signal: AbortSignal) {
  const args = [...command, ...diffOptions, '-z']
  const stats = await git(cwd, [...args, '--numstat', '--raw', '--abbrev=7', ...refs, '--'], signal)
  const names = await git(cwd, [...args, '--name-status', ...refs, '--'], signal)
  return parseFileTable(stats, names)
}

async function readUntracked(cwd: string, table: PatchTable, indexes: number[], roots: string[], signal: AbortSignal, remaining?: number) {
  let count = 0
  for (const index of indexes) {
    const file = table.files[index]
    if (file.status !== 'untracked' || count++ >= CHANGE_LIMITS.untrackedFiles || remaining === 0) continue
    signal.throwIfAborted()
    const text = await untrackedText(cwd, file, signal)
    if (text === undefined) continue
    const entry = untrackedEntry(text, remaining !== undefined)
    file.additions = entry.additions
    if (entry.patch && remaining !== undefined) {
      remaining = keepPatch(table, index, table.untrackedPatches, redact(entry.patch, roots), remaining)
    }
  }
}

/** Reject links and special files. Verify the open descriptor and bound reads even if the file grows. */
async function untrackedText(cwd: string, file: ScannedFile, signal: AbortSignal) {
  const path = resolve(cwd, file.path)
  if (path !== join(cwd, file.path) || await realpath(path) !== path) { file.binary = true; return }
  const before = await lstat(path)
  if (!before.isFile() || before.nlink !== 1) { file.binary = true; return }
  file.bytes = before.size
  if (before.size > CHANGE_LIMITS.untrackedBytes) return
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size || !info.isFile()) throw failed()
    const bytes = Buffer.alloc(info.size)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const end = offset < 8192 ? Math.min(bytes.length, 8192) : bytes.length
      const { bytesRead } = await handle.read(bytes, offset, end - offset, offset)
      if (!bytesRead) throw failed()
      offset += bytesRead
      if (binaryContent(bytes.subarray(0, offset))) { file.binary = true; return }
    }
    return bytes.toString('utf8')
  } finally { await handle.close() }
}
