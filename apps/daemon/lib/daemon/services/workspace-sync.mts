import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { WorkspaceSyncStatus } from '@wrenyard/protocol/daemon'
import { resolveEnvName } from '../../config/env-name.mts'
import { DEFAULT_WORKSPACE_SYNC_INTERVAL_MS, type WrenyardServiceConfig } from '../../config/types.mts'
import { acquireBoardLockAsync, atomicWriteAsync } from '../../core/ticket/persistence.mts'
import { isAutoMergeableTicketPath, mergeTicketJsonFile } from '../../core/ticket/merge.mts'
import { invalidateProjectCache } from '../../core/project/loader.mts'
import { TicketError } from '../../core/ticket/types.mts'
import { TicketBoard } from '../../core/ticket/store.mts'
import { runGit } from '../../core/vcs/git.mts'
import { publishWrenyardEvent } from '../../events/event-bus.mts'
import { writeDaemonLog } from '../daemon-log.mts'

type Outcome = Required<Pick<WorkspaceSyncStatus, 'result' | 'reason'>>
export type WorkspaceSyncLog = (level: 'info' | 'warn', message: string, meta?: unknown) => void

/**
 * Official workspace content the daemon commits and pushes. Everything else in
 * the workspace stays local: it is never staged, and it is stashed around a
 * fast-forward or rebase and restored afterwards.
 */
export const WORKSPACE_SYNC_PATHS = [
  'tickets/', 'bots/', 'docs/', 'memories/', 'MEMORY.md', 'instructions/', 'projects/', 'AGENTS.md', '.gitignore',
] as const
/** New or modified files above this size are left out of the automatic commit. */
export const WORKSPACE_SYNC_MAX_FILE_BYTES = 10 * 1024 * 1024
const STASH_MESSAGE = 'wrenyard-workspace-sync'
const boardStatePaths = [':(top,exclude)tickets/.lock', ':(top,exclude)tickets/.lock-*',
  ':(top,exclude)tickets/.transaction.json', ':(top,exclude,glob)tickets/.*.tmp']
const operations = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer']
const dirtyMerge = /local changes|untracked working tree files|would be overwritten|would be removed/i
const networkTimeoutMs = 30_000

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

const literal = (path: string) => `:(top,literal)${path}`
const excluded = (path: string) => `:(top,exclude,literal)${path}`
const nulList = (text: string) => text.split('\0').filter(Boolean)
const covers = (entry: string, path: string) => entry.endsWith('/') ? path.startsWith(entry) : path === entry
const regularFileModes = new Set(['100644', '100755'])

interface UnmergedStage {
  mode: string
  oid: string
}

interface UnmergedEntry {
  base?: UnmergedStage
  ours?: UnmergedStage
  theirs?: UnmergedStage
}

function parseUnmergedFiles(raw: string): Map<string, UnmergedEntry> | undefined {
  const entries = new Map<string, UnmergedEntry>()
  for (const record of nulList(raw)) {
    const tab = record.indexOf('\t')
    if (tab < 0) return undefined
    const match = /^(\d{6}) ([0-9a-f]+) ([123])$/.exec(record.slice(0, tab))
    if (!match) return undefined
    const [, mode, oid, stage] = match
    const path = record.slice(tab + 1)
    let entry = entries.get(path)
    if (!entry) {
      entry = {}
      entries.set(path, entry)
    }
    if (stage === '1') entry.base = { mode, oid }
    else if (stage === '2') entry.ours = { mode, oid }
    else entry.theirs = { mode, oid }
  }
  return entries
}

async function syncWorkspace(workspace: string, envName: string, log: WorkspaceSyncLog): Promise<Outcome> {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_EDITOR: 'true', LC_ALL: 'C' }
  const git = (args: string[], timeout?: number) => runGit(workspace, ['-c', 'submodule.recurse=false', ...args], { env, timeout, work: 'git' })
  const checked = async (args: string[], reason: string) => {
    const result = await git(args)
    if (result.code !== 0) throw new Error(reason)
    return result.stdout
  }
  const repo = await git(['rev-parse', '--is-inside-work-tree', '--show-prefix', ...operations.flatMap(name => ['--git-path', name])])
  const [inside, prefix, ...statePaths] = repo.stdout.trimEnd().split('\n')
  if (repo.code !== 0 || inside !== 'true' || prefix !== '') return { result: 'skipped', reason: 'Workspace is not the root of a Git working tree.' }
  const stateExists = (path: string) => exists(resolve(workspace, path))
  const currentOperation = async () => operations[(await Promise.all(statePaths.map(stateExists))).findIndex(Boolean)]
  const operation = await currentOperation()
  if (operation) return { result: 'skipped', reason: `A Git operation is in progress (${operation}).` }
  const branch = await git(['symbolic-ref', '--quiet', 'HEAD'])
  const ref = branch.stdout.trim()
  if (branch.code !== 0 || !ref.startsWith('refs/heads/')) return { result: 'skipped', reason: 'Workspace HEAD is detached.' }
  if ((await git(['rev-parse', '--verify', 'HEAD'])).code !== 0) return { result: 'skipped', reason: 'Workspace branch has no commits.' }
  if ((await git(['remote', 'get-url', 'origin'])).code !== 0) return { result: 'skipped', reason: 'Workspace has no origin remote.' }

  const ticketsDir = join(workspace, 'tickets')
  const branchMatches = async () => {
    const current = await git(['symbolic-ref', '--quiet', 'HEAD'])
    return current.code === 0 && current.stdout.trim() === ref
  }
  const checkoutChanged = async (when: string): Promise<Outcome | undefined> => {
    const operation = await currentOperation()
    if (operation) return { result: 'skipped', reason: `A Git operation is in progress (${operation}).` }
    if (!await branchMatches()) return { result: 'skipped', reason: `Workspace branch changed ${when}.` }
  }
  const indexEntries = () => checked(['diff', '--cached', '--name-only', '-z', '--ignore-submodules=none'], 'Could not inspect the Git index.')

  let changed = false
  const largeFiles: string[] = []
  const staged = await indexEntries()
  if (!staged) {
    // Status includes tracked deletions even when the directory itself is gone.
    const pending = await checked(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', ...WORKSPACE_SYNC_PATHS, ...boardStatePaths],
      'Could not inspect workspace changes.')
    const paths: string[] = []
    for (const record of nulList(pending)) {
      const path = record.slice(3)
      const stats = record[1] === 'D' ? undefined : await lstat(join(workspace, path)).catch(() => undefined)
      if (stats?.isFile() && stats.size > WORKSPACE_SYNC_MAX_FILE_BYTES) {
        largeFiles.push(path)
        log('warn', 'workspace sync skipped a large file', { path, limitBytes: WORKSPACE_SYNC_MAX_FILE_BYTES })
      } else paths.push(path)
    }
    const candidates = WORKSPACE_SYNC_PATHS.filter(entry => paths.some(path => covers(entry, path)))
    if (candidates.length) {
      const exclusions = [...boardStatePaths, ...largeFiles.map(excluded)]
      const skipped = await checkoutChanged('before staging')
      if (skipped) return skipped
      const releaseCommit = await acquireBoardLockAsync(ticketsDir, false, 'workspace.commit')
      try {
        await checked(['add', '--all', '--', ...candidates, ...exclusions], 'Could not stage workspace files.')
        // Commit and unstage only entries Git now knows; others fail an --only pathspec.
        const added = nulList(await checked(['diff', '--cached', '--name-only', '-z', '--', ...candidates, ...exclusions], 'Could not inspect staged workspace files.'))
        if (added.length) {
          const syncPaths = [...candidates.filter(entry => added.some(path => covers(entry, path))), ...exclusions]
          try {
            const skipped = await checkoutChanged('before committing')
            if (skipped) return skipped
            // A path-limited commit also keeps any concurrently staged non-allowlisted files out.
            await checked(['commit', '--only', '-m', `chore(workspace): sync from ${envName}`, '--', ...syncPaths], 'Could not commit workspace files.')
            changed = true
          } finally {
            // Only clear our own staging, and only while the original checkout is still current.
            if (!changed && !await checkoutChanged('during the commit')) {
              await checked(['restore', '--staged', '--', ...syncPaths], 'Git could not unstage the workspace files.')
            }
          }
        }
      } finally { await releaseCommit() }
    }
  }
  const notes = () => [
    staged ? 'Workspace commit skipped because the index already contained staged changes.' : '',
    largeFiles.length ? `Skipped ${largeFiles.length} file(s) larger than 10 MB: ${largeFiles.slice(0, 5).join(', ')}${largeFiles.length > 5 ? ', ...' : ''}.` : '',
  ].filter(Boolean)
  const finish = (result: Outcome['result'], reason: string): Outcome => ({ result, reason: [reason, ...notes()].join(' ') })

  const fetch = await git(['fetch', '--no-recurse-submodules', '--', 'origin', ref], networkTimeoutMs)
  if (fetch.code !== 0) return finish('offline', 'Git could not fetch the workspace branch from origin.')
  const changedDuringFetch = await checkoutChanged('during fetch')
  if (changedDuringFetch) return finish(changedDuringFetch.result, changedDuringFetch.reason)
  const remote = (await checked(['rev-parse', '--verify', 'FETCH_HEAD'], 'Could not identify the fetched commit.')).trim()
  const compare = async () => {
    const counts = await checked(['rev-list', '--left-right', '--count', `${ref}...${remote}`], 'Could not compare workspace history.')
    const [ahead, behind] = counts.trim().split(/\s+/).map(Number)
    return { ahead, behind }
  }

  // Stash only the non-ignored local changes, never board lock state, and pop
  // only the exact stash commit created here so a user's own stash is untouched.
  const localPaths = ['.', ...boardStatePaths]
  const stashTop = async () => (await git(['rev-parse', '-q', '--verify', 'refs/stash'])).stdout.trim()
  const stashLocalChanges = async (): Promise<string | Outcome> => {
    const before = await stashTop()
    const push = await git(['stash', 'push', '--include-untracked', '-m', STASH_MESSAGE, '--', ...localPaths])
    const after = await stashTop()
    if (after && after !== before) return after
    return push.code === 0
      ? finish('failed', 'Git reported a stash but created none; local changes were left in place.')
      : finish('failed', 'Git could not stash local changes before integrating origin.')
  }
  const stashEntries = async () => (await git(['stash', 'list', '--format=%H'])).stdout.split('\n').map(line => line.trim())
  const restoreLocalChanges = async (stash: string): Promise<string | undefined> => {
    const position = (await stashEntries()).indexOf(stash)
    if (position < 0) return `Local changes were stashed as ${stash}, but that stash entry is gone.`
    const pop = await git(['stash', 'pop', '--quiet', `stash@{${position}}`])
    if (pop.code === 0) return undefined
    const kept = (await stashEntries()).includes(stash)
    return kept
      ? `Restoring local changes conflicted; they are kept in the Git stash (${stash}, "${STASH_MESSAGE}").`
      : `Restoring local changes failed after the stash ${stash} was dropped.`
  }
  const incomingPaths = async () =>
    nulList(await checked(['diff', '--name-only', '-z', '--no-renames', `${ref}...${remote}`], 'Could not list incoming workspace changes.'))
  // Rebase replaces files that Git ignores, so refuse when incoming commits touch any ignored local file.
  const overwritesIgnored = async (incoming: string[]) => {
    if (!incoming.length) return false
    const ignored = nulList(await checked(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], 'Could not list ignored workspace files.'))
    return incoming.some(path => ignored.some(entry => covers(entry, path)))
  }

  let integrated: 'fast-forwarded' | 'rebased' | undefined
  const counts = await compare()
  let ahead = counts.ahead
  let stash: string | undefined
  let restoreFailure: string | undefined
  const integrate = async (): Promise<Outcome | undefined> => {
    const skipped = await checkoutChanged('during fetch')
    if (skipped) return finish(skipped.result, skipped.reason)
    // Ignored files (caches, build output) never count as local changes here.
    const dirty = nulList(await checked(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none', '--', ...localPaths],
      'Could not inspect workspace changes before integrating origin.')).map(record => record.slice(3))
    const indexClean = !await indexEntries()
    const incoming = dirty.length || ahead ? await incomingPaths() : []
    const refused: Outcome['result'] = ahead ? 'diverged_dirty' : 'blocked_dirty'
    if (ahead && dirty.length && !indexClean) return finish(refused, 'Workspace history diverged and the index has staged local changes.')
    // Restoring a stash over an incoming version of the same file would conflict; leave such edits alone.
    if (indexClean && dirty.some(path => incoming.includes(path))) return finish(refused, 'Local changes touch files that incoming commits also change.')
    if (ahead && await overwritesIgnored(incoming)) return finish(refused, 'Workspace history diverged and incoming commits would replace ignored local files.')
    if (dirty.length && indexClean) {
      const stashed = await stashLocalChanges()
      if (typeof stashed !== 'string') return stashed
      stash = stashed
    }
    if (ahead) {
      const inRebase = async () => (await Promise.all(statePaths.slice(1, 3).map(stateExists))).some(Boolean)
      const abortRebase = async (conflicted: boolean): Promise<Outcome> => {
        const abort = await git(['rebase', '--abort'])
        if (abort.code !== 0) {
          // Restoring onto a half-rebased tree would mix files; keep the stash for the user.
          stash = undefined
          return finish('failed', 'Git could not abort the rebase. The rebase is still in progress and local changes stay in the Git stash.')
        }
        return conflicted
          ? finish('conflict', 'Rebase conflicted and was aborted. The original branch was restored.')
          : finish('failed', 'Git could not rebase the workspace branch.')
      }
      const resolveTicketConflicts = async (entries: Map<string, UnmergedEntry>): Promise<boolean> => {
        const resolvedContents = new Map<string, string>()
        for (const [path, entry] of entries) {
          if (!isAutoMergeableTicketPath(path)) return false
          if (!entry.ours || !entry.theirs) return false
          if (!regularFileModes.has(entry.ours.mode) || !regularFileModes.has(entry.theirs.mode)) return false
          if (entry.base && !regularFileModes.has(entry.base.mode)) return false
          const [oursBlob, theirsBlob, baseBlob] = await Promise.all([
            git(['cat-file', 'blob', entry.ours.oid]),
            git(['cat-file', 'blob', entry.theirs.oid]),
            entry.base ? git(['cat-file', 'blob', entry.base.oid]) : Promise.resolve(undefined),
          ])
          if (oursBlob.code !== 0 || theirsBlob.code !== 0 || (baseBlob && baseBlob.code !== 0)) return false
          const merged = mergeTicketJsonFile(path, {
            base: baseBlob?.stdout,
            ours: oursBlob.stdout,
            theirs: theirsBlob.stdout,
          })
          if (!merged.ok) {
            log('warn', 'workspace sync could not auto-merge conflicted ticket file', { path, reason: merged.reason })
            return false
          }
          resolvedContents.set(path, merged.content)
        }
        try {
          for (const [path, content] of resolvedContents) {
            await atomicWriteAsync(join(workspace, path), content)
          }
        } catch (error) {
          log('warn', 'workspace sync could not write auto-merged ticket file', {
            paths: [...resolvedContents.keys()],
            error: error instanceof Error ? error.message : String(error),
          })
          return false
        }
        const paths = [...resolvedContents.keys()]
        const add = await git(['add', '--', ...paths.map(literal)])
        if (add.code !== 0) return false
        log('info', 'workspace sync auto-merged conflicted ticket files', { paths })
        return true
      }

      let rebase = await git(['-c', 'rerere.enabled=false', 'rebase', '--no-autostash', '--no-update-refs', remote])
      const maxSteps = Math.max(64, ahead * 4 + 16)
      let steps = 0
      while (rebase.code !== 0) {
        if (!await inRebase()) return finish('failed', 'Git could not rebase the workspace branch.')
        const unmerged = await git(['ls-files', '--unmerged', '-z'])
        if (unmerged.code !== 0) return await abortRebase(false)
        const hasUnmerged = Boolean(unmerged.stdout)
        const entries = hasUnmerged ? parseUnmergedFiles(unmerged.stdout) : undefined
        if (!entries || entries.size === 0 || steps >= maxSteps) {
          return await abortRebase(hasUnmerged)
        }
        if (!await resolveTicketConflicts(entries)) return await abortRebase(true)
        steps++
        const stagedDiff = await git(['diff', '--cached', '--quiet'])
        if (stagedDiff.code === 0) {
          rebase = await git(['-c', 'rerere.enabled=false', 'rebase', '--skip'])
        } else if (stagedDiff.code === 1) {
          rebase = await git(['-c', 'rerere.enabled=false', '-c', 'core.editor=true', 'rebase', '--continue'])
        } else {
          return await abortRebase(false)
        }
      }
      integrated = 'rebased'
      ahead = (await compare()).ahead
      return
    }
    // Git rejects any fast-forward that would overwrite pending local edits or ignored files.
    const merge = await git(['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', remote])
    if (merge.code !== 0) return dirtyMerge.test(merge.stderr)
      ? finish('blocked_dirty', 'Git refused to fast-forward because local files would be overwritten.')
      : finish('failed', 'Git could not fast-forward the workspace branch.')
    integrated = 'fast-forwarded'
  }

  let stopped: Outcome | undefined
  if (counts.behind) {
    const releaseIntegration = await acquireBoardLockAsync(ticketsDir, true, 'workspace.integrate')
    try {
      try {
        stopped = await integrate()
      } finally {
        if (stash) restoreFailure = await restoreLocalChanges(stash)
      }
    } finally {
      try {
        if (integrated) {
          invalidateProjectCache()
          await TicketBoard.invalidateSnapshot(workspace)
        }
      } finally { await releaseIntegration() }
    }
  }
  if (integrated) {
    void publishWrenyardEvent({ id: randomUUID(), kind: 'ticket.board_changed', source: 'workspace-sync', severity: 'info',
      refs: {}, data: { workspace }, occurredAt: new Date().toISOString() })
  }
  const publish = async (): Promise<Outcome> => {
    if (integrated && !ahead) return finish('synced', `Workspace branch ${integrated} ${integrated === 'rebased' ? 'onto' : 'to'} origin.`)
    if (ahead) {
      if (!await branchMatches()) return finish('skipped', 'Workspace branch changed before push.')
      const push = await git(['-c', 'remote.origin.mirror=false', 'push', '--no-follow-tags', '--no-recurse-submodules', '--', 'origin', `${ref}:${ref}`], networkTimeoutMs)
      return push.code === 0 ? finish('synced', 'Workspace commits pushed to origin.') : finish('push_rejected', 'Git could not push workspace commits to origin.')
    }
    return changed ? finish('synced', 'Workspace files committed and already present on origin.') : finish('up_to_date', 'Workspace and origin are up to date.')
  }
  // Push even when restoring the stash failed: it only publishes commits, never the working tree.
  const outcome = stopped ?? await publish()
  if (restoreFailure) {
    log('warn', 'workspace sync could not restore stashed local changes', { stash, reason: restoreFailure })
    return { result: 'failed', reason: `${outcome.reason} ${restoreFailure}` }
  }
  return outcome
}

const failureCooldownMs = 60 * 60_000

// Only classify the operation. Details can include paths, stash hashes and changing file lists.
function failureCategory({ result, reason }: Outcome) {
  if (result === 'conflict') return 'rebase'
  if (result === 'push_rejected') return 'push'
  if (result !== 'failed') return
  if (/restoring local changes|^local changes were stashed/i.test(reason)) return 'restore'
  return reason.match(/\b(stash|rebase|fast-forward|commit|stage|unstage|inspect|compare|list)\b/i)?.[0].toLowerCase() ?? 'other'
}

export class WorkspaceSyncFailures {
  private readonly lastSent = new Map<string, number>()

  observe(outcome: Outcome, now: number): void {
    if (outcome.result === 'synced' || outcome.result === 'up_to_date') this.lastSent.clear()
    const category = failureCategory(outcome)
    if (!category) return
    const status = outcome.result === 'conflict' ? 'conflict' : 'error'
    const signature = `${status}:${category}`
    const previous = this.lastSent.get(signature)
    if (previous !== undefined && now - previous < failureCooldownMs) return
    this.lastSent.set(signature, now)
    void publishWrenyardEvent({ id: randomUUID(), kind: 'workspace_sync.failed', source: 'workspace-sync', severity: 'error',
      refs: {}, data: { status, category }, occurredAt: new Date(now).toISOString() })
  }
}

export interface WorkspaceSyncOptions {
  log?: WorkspaceSyncLog
}

export class WorkspaceSync {
  private readonly failures = new WorkspaceSyncFailures()
  private lastRun?: Outcome & { lastRunAt: string }
  private timer?: NodeJS.Timeout
  private pending?: Promise<void>
  private followUp?: Promise<void>
  private readonly log: WorkspaceSyncLog

  constructor(private readonly workspace: string, private readonly readConfig: () => WrenyardServiceConfig, options: WorkspaceSyncOptions = {}) {
    this.log = options.log ?? writeDaemonLog
  }

  get status(): WorkspaceSyncStatus {
    return { enabled: this.readConfig().workspaceSync?.enabled === true, ...this.lastRun }
  }

  get active(): boolean { return this.pending !== undefined || this.followUp !== undefined }

  start(admitted: () => boolean): void {
    const config = this.readConfig().workspaceSync
    if (this.timer || !config?.enabled) return
    this.timer = setInterval(() => { if (admitted()) void this.run() }, config.intervalMs ?? DEFAULT_WORKSPACE_SYNC_INTERVAL_MS).unref()
  }

  async stop(): Promise<void> {
    clearInterval(this.timer)
    this.timer = undefined
    await this.followUp
    await this.pending
  }

  run(): Promise<void> | undefined {
    const config = this.readConfig()
    if (!config.workspaceSync?.enabled) return
    this.pending ??= this.sync(resolveEnvName(config)).then(outcome => {
      const now = Date.now()
      this.lastRun = { ...outcome, lastRunAt: new Date(now).toISOString() }
      this.failures.observe(outcome, now)
    }).finally(() => { this.pending = undefined })
    return this.pending
  }

  /**
   * Run one round now and return its status. A round that is already running
   * may have staged before the caller's latest edits, so the caller waits for
   * it and then for one follow-up round; concurrent callers share that round.
   */
  async triggerNow(): Promise<WorkspaceSyncStatus> {
    if (!this.readConfig().workspaceSync?.enabled) {
      return { enabled: false, result: 'skipped', reason: 'Workspace sync is disabled in the daemon configuration.' }
    }
    if (this.pending) {
      this.followUp ??= this.pending.then(() => {
        this.followUp = undefined
        return this.run()
      })
      await this.followUp
    } else {
      await this.run()
    }
    return this.status
  }

  private async sync(envName: string): Promise<Outcome> {
    try {
      return await syncWorkspace(this.workspace, envName, this.log)
    } catch (error) {
      if (error instanceof TicketError && error.code === 'board_locked') return { result: 'skipped', reason: 'Ticket board is locked by another operation.' }
      return { result: 'failed', reason: error instanceof Error ? error.message : String(error) }
    }
  }
}
