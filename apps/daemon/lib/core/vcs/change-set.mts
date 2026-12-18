/**
 * Pure functions of `ticket.changes` and `ticket.diff`. They parse Git output, choose the change source of a
 * ticket, plan which patches are read and assemble a response. Nothing here runs Git or touches the file
 * system; `ticket-changes-service.mts` performs the reads these functions ask for.
 */
import { createHash } from 'node:crypto'
import { TICKET_DIFF_PATHS_LIMIT, TICKET_DIFF_SCOPES } from '@wrenyard/protocol/workspace'
import type { ChangeCommit, ChangeFile, ChangeFileStatus, TicketChangeNotice, TicketChangeSource, TicketChangesResult,
  TicketDiffOmission, TicketDiffParams, TicketDiffResult, TicketDiffScope } from '@wrenyard/protocol/workspace'
import { TicketError, type TicketView } from '../ticket/types.mts'

export const diffOptions = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--ignore-submodules=none', '-M']
export const logFormat = '--format=%H%x1f%aI%x1f%s%x1e'

/** Use the same pinned comparison for the file list and every patch batch. */
export function comparison(read: ChangeRead, scope: TicketDiffScope, commit?: string) {
  const single = commit ?? (read.notice === 'legacy_delivery' ? read.head : undefined)
  if (single) return { command: ['show', '--format=', '--diff-merges=first-parent'], refs: [single] }
  const from = scope === 'uncommitted' ? read.head! : read.base!
  return { command: ['diff'], refs: read.source === 'worktree' ? [from] : [from, read.head!] }
}

export function repositoryPath(path: string): boolean {
  return !!path && !/^(?:[a-z]:|\\)|\0/iu.test(path) && !path.split(/[/\\]/u).some(part => !part || part === '..' || part === '.' || part.toLowerCase() === '.git')
}

/** Spec 5.3: what one read may list, and what it leaves out when a change is larger. */
export const CHANGE_LIMITS = {
  fileLines: 20_000,
  fileBytes: 512 * 1024,
  patchBytes: 4 * 1024 * 1024,
  files: 1000,
  commits: 200,
  untrackedFiles: 200,
  untrackedBytes: 512 * 1024,
  /** One Git call: how long it may run and how much output it may produce. */
  gitTimeoutMs: 20_000,
  gitBufferBytes: 8 * 1024 * 1024,
} as const

/** A changed path with its line counts; a binary file has no counts. */
export interface NumStat { path: string; oldPath?: string; additions?: number; deletions?: number; binary?: boolean }
/** A changed path with its status, as `--name-status -z` or `--raw -z` reports it. */
export interface FileChange { path: string; oldPath?: string; status: ChangeFileStatus; modes?: [string, string]; ids?: [string, string] }
/** A file of a read. `bytes` is the size of an untracked file; it stays inside the daemon. */
export type ScannedFile = ChangeFile & { bytes?: number; skipped?: TicketDiffOmission }
/** The files of one diff scope and the patches the daemon made itself for its untracked files, by file index. */
export interface PatchTable { files: ScannedFile[]; untrackedPatches: Map<number, string> }
/** Everything one read of a ticket's changes found. */
export interface ChangeRead extends PatchTable {
  source: TicketChangeSource
  notice?: TicketChangeNotice
  base?: string
  head?: string
  target?: string
  branch?: string
  worktree?: { state: 'clean' | 'dirty'; uncommitted: number; untracked: number }
  commits: ChangeCommit[]
  commitsTruncated?: number
  untrackedTruncated?: number
  fingerprint: string
}

const NUM_STAT = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/u
const RAW = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z][0-9]{0,3})$/u
const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})\x1f([^\x1f]*)\x1f([\s\S]*)\x1e$/u
const STATUSES: Record<string, ChangeFileStatus | undefined> = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'type_changed' }
const bytesOf = (text: string) => Buffer.byteLength(text)

/** The `--numstat -z` record at `index`, with the index of the record that follows it. */
function numStatAt(records: string[], index: number): { entry: NumStat; next: number } | undefined {
  const match = NUM_STAT.exec(records[index]!.replace(/^\n/u, ''))
  if (!match) return undefined
  const [, added, deleted, path] = match
  const entry: NumStat = { path }
  if (added === '-') entry.binary = true
  else { entry.additions = Number(added); entry.deletions = Number(deleted) }
  // A rename or copy leaves the path empty and names the old and the new path in the next two records.
  if (path === '' && index + 2 < records.length) {
    const oldPath = records[index + 1]!
    entry.path = records[index + 2]!
    entry.oldPath = oldPath
    return { entry, next: index + 2 }
  }
  return { entry, next: index }
}

/** Parse `git diff --numstat -z`. */
export function parseNumStat(output: string): NumStat[] {
  const records = output.split('\0')
  const entries: NumStat[] = []
  for (let i = 0; i < records.length; i++) {
    const found = numStatAt(records, i)
    if (found) entries.push(found.entry)
    i = found?.next ?? i
  }
  return entries
}

/**
 * Parse `git diff --name-status -z` or `git diff --raw -z`. A raw record adds the modes and blob ids of both
 * sides; a rename or copy names the old path, then the new one.
 */
export function parseNameStatus(output: string): FileChange[] {
  const records = output.split('\0')
  const changes: FileChange[] = []
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!.replace(/^\n/u, '')
    if (!record) continue
    let state = record
    let modes: [string, string] | undefined
    let ids: [string, string] | undefined
    if (record.startsWith(':')) {
      const raw = RAW.exec(record)
      if (!raw) continue
      modes = [raw[1]!, raw[2]!]
      ids = [raw[3]!, raw[4]!]
      state = raw[5]!
    }
    const change: FileChange = { path: '', status: STATUSES[state[0]] ?? 'modified' }
    if (state[0] === 'R' || state[0] === 'C') change.oldPath = records[++i] ?? ''
    change.path = records[++i] ?? ''
    // Only a change of mode of an existing file is reported; a creation or deletion shows 000000 on one side.
    if (modes && !modes.includes('000000') && modes[0] !== modes[1]) change.modes = modes
    if (ids && modes?.includes('160000')) change.ids = ids
    changes.push(change)
  }
  return changes
}

/** Join the line counts of `--numstat` to the statuses of `--name-status`, in status order. */
export function fileTable(numstat: readonly NumStat[], changes: readonly FileChange[]): ScannedFile[] {
  const lines = new Map(numstat.map(entry => [entry.path, entry]))
  return changes.map(change => {
    const stat = lines.get(change.path)
    const file: ScannedFile = { path: change.path, status: change.status }
    if (change.oldPath !== undefined) file.oldPath = change.oldPath
    if (change.ids) file.submodule = true
    if (stat?.binary) file.binary = true
    else if (stat) { file.additions = stat.additions; file.deletions = stat.deletions }
    return file
  })
}

/** Git emits raw records before numstat. Consume whole records so a filename can never be parsed as a count. */
function rawEnd(records: string[], offset: number): number {
  while (records[offset]?.startsWith(':')) {
    const raw = RAW.exec(records[offset])
    if (!raw) throw new TicketError('vcs_error', 'Unexpected Git file metadata.')
    offset += /^[RC]/u.test(raw[5]) ? 3 : 2
  }
  return offset
}

export function parseFileTable(stats: string, names: string): ScannedFile[] {
  const changes = parseNameStatus(names)
  const records = stats.split('\0')
  const offset = rawEnd(records, 0)
  const metadata = parseNameStatus(records.slice(0, offset).join('\0'))
  const submodules = new Set(metadata.filter(change => change.ids).map(change => change.path))
  const files = fileTable(parseNumStat(records.slice(offset).join('\0')), changes)
  for (const file of files) {
    if (!repositoryPath(file.path) || file.oldPath && !repositoryPath(file.oldPath) || !file.binary && file.additions === undefined) {
      throw new TicketError('vcs_error', 'The file list changed. Try again.')
    }
    if (submodules.has(file.path)) file.submodule = true
  }
  return files
}

/** Read `git log -z --raw --numstat` in one pass, keeping the same file order as the commit diff. */
export function parseLog(output: string): ChangeCommit[] {
  const records = output.split('\0')
  const commits: ChangeCommit[] = []
  let i = 0
  while (i < records.length) {
    const header = COMMIT.exec(records[i++]!)
    if (!header) continue
    // Git separates the header from the first raw record with a newline.
    if (records[i]?.startsWith('\n')) records[i] = records[i].slice(1)
    const end = rawEnd(records, i)
    const changes = parseNameStatus(records.slice(i, end).join('\0'))
    i = end
    const stats: NumStat[] = []
    let additions = 0
    let deletions = 0
    while (i < records.length) {
      const found = numStatAt(records, i)
      if (!found) break
      stats.push(found.entry)
      additions += found.entry.additions ?? 0
      deletions += found.entry.deletions ?? 0
      i = found.next + 1
    }
    const changedFiles = fileTable(stats, changes.slice(0, CHANGE_LIMITS.files))
    commits.push({ sha: header[1]!, authoredAt: header[2]!, subject: header[3]!, files: stats.length, additions, deletions, changedFiles })
  }
  return commits
}

/** The uncommitted state of a worktree, including collapsed untracked directories. */
export interface WorktreeStatus { state: 'clean' | 'dirty'; uncommitted: number; untracked: string[] }

/** Parse `git status --porcelain=v2 -z`: tracked changes are `1`, `2` and `u` records, untracked paths `?` records. */
export function parseStatus(output: string): WorktreeStatus {
  const records = output.split('\0')
  let uncommitted = 0
  const untracked: string[] = []
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    // A renamed or copied path is followed by its original path.
    if (record[0] === '2') i++
    if (record[0] === '?' && record[1] === ' ') untracked.push(record.slice(2))
    else if (record[0] === '1' || record[0] === '2' || record[0] === 'u') uncommitted++
  }
  return { state: uncommitted || untracked.length ? 'dirty' : 'clean', uncommitted, untracked }
}

/** Split one multi-file patch at its `diff --git` headers; any text before the first header is dropped. */
export function splitPatch(patch: string): string[] {
  const sections: string[] = []
  const header = /(?:^|(?<=\n))diff --git /gu
  let start = -1
  for (let match = header.exec(patch); match; match = header.exec(patch)) {
    if (start >= 0) sections.push(patch.slice(start, match.index))
    start = match.index
  }
  if (start >= 0) sections.push(patch.slice(start))
  return sections
}

/** A short digest of the reads a fingerprint is computed from. */
export function fingerprint(...parts: (string | undefined)[]): string {
  return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16)
}

/** True when the first 8 KiB of a file hold a NUL byte (spec 5.3). */
export function binaryContent(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8192).includes(0)
}

/** The patch of an untracked text file: one hunk that adds every line. */
export function untrackedEntry(text: string, includePatch = true): { additions: number; patch?: string } {
  let additions = text && !text.endsWith('\n') ? 1 : 0
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) additions++
  if (!includePatch || additions > CHANGE_LIMITS.fileLines) return { additions }
  const body = text ? '+' + text.replaceAll(/\n(?!$)/gu, '\n+') : ''
  const end = text && !text.endsWith('\n') ? '\n\\ No newline at end of file\n' : ''
  return { additions, patch: `@@ -0,0 +1,${additions} @@\n${body}${end}` }
}

// ─── Source ─────────────────────────────────────────────────────────────

/** What the daemon knows about a ticket when it chooses the source of its changes. Undefined fields are probed on demand. */
export interface ChangeSourceFacts {
  storyKey?: string
  /** The project declares a Git repository. */
  git: boolean
  /** Repository top-level of the project checkout on this device; null when this device has no checkout. */
  checkout?: string | null
  worktreeId: string | null
  /** Repository top-level of the bound worktree; null when the worktree is gone. */
  worktree?: string | null
  branch: string | null
  /** Head of the managed branch. */
  branchHead?: string | null
  /** A delivery that fast-forwarded its target to `commit`. */
  delivery: { commit: string; base: string | null; target: string } | null
  /** A recorded delivery commit is no longer in the repository. */
  objectsMissing?: boolean
}

/** The facts known before any read: the ticket record and whether its project declares Git. */
export function sourceFacts(ticket: TicketView, git: boolean): ChangeSourceFacts {
  const meta = ticket.meta
  const merged = meta?.merged_branch && meta.commit ? { commit: meta.commit, base: meta.delivery_base ?? null, target: meta.merged_branch } : null
  return { storyKey: ticket.story_key, git, worktreeId: meta?.worktree_id ?? null, branch: meta?.branch ?? null, delivery: merged }
}

export type SourceProbe = 'checkout' | 'worktree' | 'objects' | 'branch'
/** The source of a ticket's changes, or the fact the daemon must read before it can choose. */
export type SourceChoice =
  | { source: 'follows_parent' | 'none' | 'worktree' | 'branch' }
  | { source: 'delivered'; notice?: 'legacy_delivery' }
  | { source: 'unavailable'; notice?: TicketChangeNotice }
  | { probe: SourceProbe; refs?: string[] }

/** Spec 5.1: the first source that applies to the known facts, else the next fact to read. */
export function selectSource(facts: ChangeSourceFacts): SourceChoice {
  if (facts.storyKey) return { source: 'follows_parent' }
  if (!facts.git) return { source: 'none' }
  if (facts.checkout === undefined) return { probe: 'checkout' }
  if (facts.checkout === null) return { source: 'unavailable', notice: 'not_owner' }
  if (facts.worktreeId !== null && facts.worktree === undefined) return { probe: 'worktree' }
  if (facts.worktree) return { source: 'worktree' }
  const delivery = facts.delivery
  if (delivery) {
    if (![delivery.commit, ...(delivery.base === null ? [] : [delivery.base])].every(sha => /^[a-f0-9]{7,64}$/iu.test(sha))) {
      return { source: 'unavailable', notice: 'objects_missing' }
    }
    // A delivery without a recorded base shows its last commit alone.
    if (facts.objectsMissing === undefined) return { probe: 'objects', refs: delivery.base ? [delivery.base, delivery.commit] : [delivery.commit] }
    if (facts.objectsMissing) return { source: 'unavailable', notice: 'objects_missing' }
    return { source: 'delivered', ...(delivery.base === null && { notice: 'legacy_delivery' }) }
  }
  if (facts.branch && !/^wrenyard\/[\w./-]+$/u.test(facts.branch)) return { source: 'unavailable', notice: 'branch_missing' }
  if (facts.branch && facts.branchHead === undefined) return { probe: 'branch' }
  if (facts.branchHead) return { source: 'branch' }
  return { source: 'unavailable', notice: 'branch_missing' }
}

// ─── Requests ───────────────────────────────────────────────────────────

const invalid = (message: string) => new TicketError('invalid_argument', message)

/** The scope a `ticket.diff` request reads, and the commit it names when that is the `commit` scope. */
export function resolveDiffScope(params: TicketDiffParams, read: Pick<ChangeRead, 'source' | 'commits' | 'worktree'>): { scope: TicketDiffScope; commit?: string } {
  const commit = params.commit
  const scope = params.scope ?? 'all'
  if (!TICKET_DIFF_SCOPES.includes(scope)) throw invalid('Unknown diff scope.')
  if (scope === 'commit') {
    // Only a commit of this ticket can be read, never an arbitrary revision of the repository.
    const named = commit ? read.commits.slice(0, CHANGE_LIMITS.commits).find(item => item.sha === commit) : undefined
    if (!named) throw invalid('Pass a commit listed by ticket.changes.')
    return { scope, commit: named.sha }
  }
  if (commit !== undefined) throw invalid('A commit is read with the commit scope.')
  if (scope === 'uncommitted' && (read.source !== 'worktree' || !read.worktree || read.worktree.uncommitted + read.worktree.untracked === 0)) {
    throw invalid('This ticket has no uncommitted changes.')
  }
  return { scope }
}

/** The indexes of the files a request names; every path must be a file of the scope. */
export function scopeFileIndexes(table: PatchTable, paths: string[] | undefined): number[] {
  const files = table.files.slice(0, CHANGE_LIMITS.files)
  if (!paths) return files.map((_, index) => index)
  if (paths.length > TICKET_DIFF_PATHS_LIMIT) throw invalid('Too many paths.')
  const wanted = new Set(paths)
  const indexes = files.flatMap((file, index) => wanted.has(file.path) ? [index] : [])
  if (new Set(indexes.map(index => files[index].path)).size !== wanted.size) throw invalid('Every path must be a file of this scope.')
  return indexes
}

/** The files of the `uncommitted` scope: what changed against `HEAD`, then the untracked files of the worktree read. */
export function uncommittedTable(tracked: readonly ScannedFile[], read: ChangeRead): PatchTable {
  const untracked = read.files.flatMap((file, index): [ScannedFile, number][] => file.status === 'untracked' ? [[file, index]] : [])
  const untrackedPatches = new Map<number, string>()
  untracked.forEach(([, index], at) => {
    const patch = read.untrackedPatches.get(index)
    if (patch !== undefined) untrackedPatches.set(tracked.length + at, patch)
  })
  return { files: [...tracked, ...untracked.map(([file]) => file)], untrackedPatches }
}

/** Why the patch of a file is not read, when its kind or its size already rules it out. */
export function patchOmission(file: ScannedFile): TicketDiffOmission | undefined {
  if (file.skipped) return file.skipped
  if (file.submodule) return 'submodule'
  if (file.binary) return 'binary'
  if ((file.bytes ?? 0) > CHANGE_LIMITS.untrackedBytes || (file.additions ?? 0) + (file.deletions ?? 0) > CHANGE_LIMITS.fileLines) return 'too_large'
  return undefined
}

/** Group the tracked files whose patch Git reads into batches, so one call stays small. */
export function planPatchBatches(table: PatchTable, indexes: readonly number[]): number[][] {
  const batches: number[][] = []
  let batch: number[] = []
  let lines = 0
  for (const index of indexes) {
    const file = table.files[index]!
    if (file.status === 'untracked' || patchOmission(file)) continue
    if (batch.length && (batch.length >= 8 || lines >= 4000 || file.status === 'type_changed')) {
      batches.push(batch)
      batch = []
      lines = 0
    }
    if (file.status === 'type_changed') { batches.push([index]); continue }
    batch.push(index)
    lines += (file.additions ?? 0) + (file.deletions ?? 0)
  }
  if (batch.length) batches.push(batch)
  return batches
}

/** The paths a batch passes after `--`: both paths of a rename, so Git pairs them again. */
export function batchPaths(table: PatchTable, batch: readonly number[]): string[] {
  const paths = new Set<string>()
  for (const index of batch) {
    const file = table.files[index]!
    if (file.oldPath !== undefined) paths.add(file.oldPath)
    paths.add(file.path)
  }
  return [...paths]
}

function publicFile({ bytes: _bytes, skipped: _skipped, ...file }: ScannedFile): ChangeFile { return file }

/** A type change can be represented by a deletion and an addition in the same patch. */
export function batchSections(output: string, table: PatchTable, batch: number[]): string[] {
  const sections = splitPatch(output)
  if (batch.length === 1 && table.files[batch[0]].status === 'type_changed' && sections.length === 2) return [output]
  if (sections.length !== batch.length) throw new TicketError('vcs_error', 'The file list changed. Try again.')
  return sections
}

/** Decide whether to retain a patch and whether another batch can be requested. */
export function fitPatch(patch: string, remaining: number) {
  const bytes = bytesOf(patch)
  if (bytes > CHANGE_LIMITS.fileBytes) return { remaining, omitted: 'too_large' as const }
  if (bytes > remaining) return { remaining: 0, omitted: 'budget' as const }
  return { remaining: remaining - bytes, patch }
}

/**
 * The `files` and `omittedFiles` of one `ticket.diff`, in file order, under the limits of spec 5.3. A tracked file
 * of the plan without a patch was left for a later request once the patch budget was spent.
 */
export function assembleDiff(table: PatchTable, indexes: readonly number[], gitPatches: ReadonlyMap<number, string>): Pick<TicketDiffResult, 'files' | 'omittedFiles'> {
  let remaining: number = CHANGE_LIMITS.patchBytes
  const files = indexes.map((index): TicketDiffResult['files'][number] => {
    const file = table.files[index]!
    const omission = patchOmission(file)
    if (omission) return { ...publicFile(file), omitted: omission }
    const patch = table.untrackedPatches.get(index) ?? gitPatches.get(index)
    if (patch === undefined) return { ...publicFile(file), omitted: 'budget' }
    const fit = fitPatch(patch, remaining)
    remaining = fit.remaining
    return fit.omitted ? { ...publicFile(file), omitted: fit.omitted } : { ...publicFile(file), patch }
  })
  return { files, omittedFiles: files.filter(file => file.omitted !== undefined).length }
}

/** The summary of `ticket.changes`: the whole read under the list limits of spec 5.3. */
export function summarizeChanges(read: ChangeRead, uncommitted?: ScannedFile[]): TicketChangesResult {
  const files = read.files.slice(0, CHANGE_LIMITS.files).map(publicFile)
  // A stopped directory scan only knows a lower bound for the number omitted.
  const totalFiles = read.files.length + (read.untrackedTruncated ?? 0)
  const additions = read.files.reduce((sum, file) => sum + (file.binary ? 0 : file.additions ?? 0), 0)
  const deletions = read.files.reduce((sum, file) => sum + (file.binary ? 0 : file.deletions ?? 0), 0)
  return {
    source: read.source,
    ...(read.notice && { notice: read.notice }),
    ...(read.base && { base: read.base }),
    ...(read.head && { head: read.head }),
    ...(read.target && { target: read.target }),
    ...(read.branch && { branch: read.branch }),
    ...(read.worktree && { worktree: read.worktree }),
    ...(uncommitted && { uncommittedFiles: uncommitted.slice(0, CHANGE_LIMITS.files).map(publicFile) }),
    totals: { files: totalFiles, additions, deletions },
    files,
    ...(totalFiles > files.length && { filesTruncated: totalFiles - files.length }),
    commits: read.commits.slice(0, CHANGE_LIMITS.commits),
    ...(read.commitsTruncated !== undefined && { commitsTruncated: read.commitsTruncated }),
    fingerprint: read.fingerprint,
  }
}

/** The part of a summary the change source alone decides, for a ticket whose changes are not read here. */
export function emptyChanges(source: Exclude<TicketChangeSource, 'worktree' | 'delivered' | 'branch'>, notice?: TicketChangeNotice): TicketChangesResult {
  return { source, ...(notice && { notice }), totals: { files: 0, additions: 0, deletions: 0 }, files: [], commits: [], fingerprint: fingerprint(source) }
}
