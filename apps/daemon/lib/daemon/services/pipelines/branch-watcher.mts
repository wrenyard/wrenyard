import { watch, type FSWatcher, type WatchListener, type WatchOptionsWithStringEncoding } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type {
  PipelineBranchChangeKind,
  PipelineBranchChangeTrigger,
  PipelineConfig,
} from '@wrenyard/protocol/pipeline'
import { runGit, type GitRunResult } from '../../../core/vcs/git.mts'
import { getWrenyardEventBus, type WrenyardEventBus } from '../../../events/event-bus.mts'

export const BRANCH_WATCH_DEBOUNCE_MS = 5_000

export type BranchWatchTriggerSource = 'router' | 'watch' | 'startup' | 'coalesce'

export type BranchGitRunner = (
  cwd: string,
  args: readonly string[],
) => Promise<Pick<GitRunResult, 'code' | 'stdout' | 'stderr'>>

export type BranchWatchFn = (
  filename: string,
  options: WatchOptionsWithStringEncoding,
  listener: WatchListener<string>,
) => FSWatcher

export type BranchPipelineConfig = PipelineConfig & {
  trigger: PipelineBranchChangeTrigger
}

export interface WatchedBranchPipeline {
  project: string
  checkoutPath: string
  /** Optional explicit `.git` common dir; resolved asynchronously from `checkoutPath` when omitted. */
  gitDir?: string
  pipeline: BranchPipelineConfig
  /** Optional persisted last observed commit SHA prior to daemon startup. */
  lastSha?: string
}

export interface BranchPipelineTriggerEvent {
  project: string
  pipelineId: string
  pipelineName: string
  branch: string
  fromSha: string
  toSha: string
  changeKind: PipelineBranchChangeKind
  triggerSource: BranchWatchTriggerSource
  triggerReason: string
}

export interface BranchPipelineSkipEvent {
  project: string
  pipelineId: string
  pipelineName: string
  branch: string
  fromSha: string
  toSha: string
  changeKind: 'rewrite'
  triggerSource: BranchWatchTriggerSource
  triggerReason: string
  reason: 'rewrite_ignored'
}

export interface BranchPipelineLastShaUpdate {
  project: string
  pipelineId: string
  branch: string
  lastSha: string
}

export interface BranchPipelineRuntimeSnapshot {
  project: string
  pipelineId: string
  branch: string
  lastSha?: string
  running: boolean
  pendingCoalesce: boolean
}

export interface PipelineBranchWatcherOptions {
  workspace?: string
  eventBus?: WrenyardEventBus
  gitRunner?: BranchGitRunner
  watchFn?: BranchWatchFn
  debounceMs?: number
  onTrigger: (event: BranchPipelineTriggerEvent) => void | Promise<void>
  onSkip?: (event: BranchPipelineSkipEvent) => void | Promise<void>
  onLastShaChanged?: (update: BranchPipelineLastShaUpdate) => void | Promise<void>
  onError?: (error: unknown) => void
}

interface PipelineState {
  key: string
  project: string
  checkoutPath: string
  gitDir?: string
  config: BranchPipelineConfig
  lastSha?: string
  running: boolean
  pendingCoalesce: boolean
  checking: boolean
  recheckSource?: BranchWatchTriggerSource
  checkPromise?: Promise<void>
  activeRun?: Promise<void>
}

interface ProjectWatchState {
  project: string
  checkoutPath: string
  gitDir: string
  headsWatcher?: FSWatcher
  packedRefsWatcher?: FSWatcher
  packedRefsNeedsReattach: boolean
  debounceTimer?: ReturnType<typeof setTimeout>
}

function shortSha(sha: string): string {
  return sha.slice(0, 7)
}

export function formatBranchChangeReason(
  changeKind: PipelineBranchChangeKind,
  fromSha: string,
  toSha: string,
): string {
  const prefix = changeKind === 'fast_forward' ? '前进' : '改写'
  return `${prefix} (${shortSha(fromSha)} → ${shortSha(toSha)})`
}

function pipelineKey(project: string, pipelineId: string): string {
  return `${project}\0${pipelineId}`
}

/**
 * Resolve the common `.git` directory asynchronously without spawning Git.
 * Supports both regular checkouts (`.git/` directory) and linked worktrees
 * (`.git` gitfile + optional `commondir`).
 */
export async function resolveGitCommonDirAsync(checkoutPath: string): Promise<string> {
  const dotGit = join(checkoutPath, '.git')
  try {
    const content = await readFile(dotGit, 'utf8')
    const match = /^gitdir:\s*(.+)$/im.exec(content.trim())
    if (!match) return dotGit
    const gitDir = resolve(checkoutPath, match[1].trim())
    try {
      const common = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim()
      if (common) return resolve(gitDir, common)
    } catch {
      // Standard worktree/submodule without commondir.
    }
    return gitDir
  } catch {
    // EISDIR (normal `.git/` directory) or ENOENT (uninitialized/mocked path).
    return dotGit
  }
}

/**
 * Zero-polling local branch change watcher for `automation.pipelines`.
 *
 * - Watches only `<gitDir>/refs/heads/` (recursive) and `<gitDir>/packed-refs`
 *   (never `.git/HEAD` or the working tree).
 * - `fs.watch` callbacks perform zero I/O and only reset a 5s debounce timer.
 * - Subscribes to `git.branch.updated` on `WrenyardEventBus` for 0ms internal
 *   push right after Router ff-merge.
 * - Runs one async startup self-check of `lastSha` per enabled pipeline.
 * - Classifies fast-forward vs rewrite asynchronously via `git rev-parse` and
 *   `git merge-base --is-ancestor`, and coalesces changes arriving mid-run.
 */
export class PipelineBranchWatcher {
  private readonly workspace?: string
  private readonly eventBus: WrenyardEventBus
  private readonly gitRunner: BranchGitRunner
  private readonly watchFn: BranchWatchFn
  private readonly debounceMs: number
  private readonly onTrigger: (event: BranchPipelineTriggerEvent) => void | Promise<void>
  private readonly onSkip?: (event: BranchPipelineSkipEvent) => void | Promise<void>
  private readonly onLastShaChanged?: (update: BranchPipelineLastShaUpdate) => void | Promise<void>
  private readonly onError: (error: unknown) => void

  private readonly pipelines = new Map<string, PipelineState>()
  private readonly projects = new Map<string, ProjectWatchState>()
  private unsubscribeEventBus?: () => void
  private started = false
  private stopped = false

  constructor(
    targets: readonly WatchedBranchPipeline[],
    options: PipelineBranchWatcherOptions,
  ) {
    this.workspace = options.workspace
    this.eventBus = options.eventBus ?? getWrenyardEventBus()
    this.gitRunner = options.gitRunner ?? ((cwd, args) => runGit(cwd, args))
    this.watchFn = options.watchFn ?? ((filename, opts, listener) => watch(filename, opts, listener))
    this.debounceMs = options.debounceMs ?? BRANCH_WATCH_DEBOUNCE_MS
    this.onTrigger = options.onTrigger
    this.onSkip = options.onSkip
    this.onLastShaChanged = options.onLastShaChanged
    this.onError = options.onError ?? (() => {})

    for (const target of targets) {
      this.registerPipelineState(target)
    }
  }

  private registerPipelineState(target: WatchedBranchPipeline): PipelineState {
    const key = pipelineKey(target.project, target.pipeline.id)
    const state: PipelineState = {
      key,
      project: target.project,
      checkoutPath: target.checkoutPath,
      gitDir: target.gitDir,
      config: target.pipeline,
      lastSha: target.lastSha,
      running: false,
      pendingCoalesce: false,
      checking: false,
    }
    this.pipelines.set(key, state)
    return state
  }

  /** Start EventBus subscription, attach fs.watch listeners, and run one async startup self-check. */
  async start(): Promise<void> {
    if (this.started || this.stopped) return
    this.started = true

    this.unsubscribeEventBus = this.eventBus.subscribe({
      handle: (event) => {
        if (this.stopped || event.kind !== 'git.branch.updated') return
        const eventWorkspace = event.data?.workspace
        if (this.workspace && typeof eventWorkspace === 'string' && eventWorkspace !== this.workspace) return
        const project = typeof event.data?.project === 'string'
          ? event.data.project
          : event.refs.project
        const branch = typeof event.data?.branch === 'string' ? event.data.branch : undefined
        if (!project || !branch) return

        for (const state of this.pipelines.values()) {
          if (!state.config.enabled) continue
          if (state.project === project && state.config.trigger.branch === branch) {
            void this.checkPipeline(state, 'router').catch(error => this.onError(error))
          }
        }
      },
    })

    await this.syncProjectWatchers()
    await Promise.all(
      [...this.pipelines.values()]
        .filter(state => state.config.enabled)
        .map(state => this.checkPipeline(state, 'startup')),
    )
  }

  /** Reconcile watched pipelines after `.wyproj` reload while preserving runtime state for kept pipelines. */
  async reload(targets: readonly WatchedBranchPipeline[]): Promise<void> {
    if (this.stopped) return
    const nextKeys = new Set<string>()
    const newlyEnabled: PipelineState[] = []

    for (const target of targets) {
      const key = pipelineKey(target.project, target.pipeline.id)
      nextKeys.add(key)
      const existing = this.pipelines.get(key)
      if (existing) {
        const wasEnabled = existing.config.enabled
        const branchChanged = existing.config.trigger.branch !== target.pipeline.trigger.branch
        existing.checkoutPath = target.checkoutPath
        existing.gitDir = target.gitDir
        existing.config = target.pipeline
        if (branchChanged) {
          existing.lastSha = target.lastSha
        } else if (existing.lastSha === undefined && target.lastSha !== undefined) {
          existing.lastSha = target.lastSha
        }
        if (this.started && target.pipeline.enabled && (!wasEnabled || branchChanged)) {
          newlyEnabled.push(existing)
        }
      } else {
        const created = this.registerPipelineState(target)
        if (this.started && created.config.enabled) {
          newlyEnabled.push(created)
        }
      }
    }

    for (const key of [...this.pipelines.keys()]) {
      if (!nextKeys.has(key)) {
        this.pipelines.delete(key)
      }
    }

    if (this.started) {
      await this.syncProjectWatchers()
      await Promise.all(newlyEnabled.map(state => this.checkPipeline(state, 'startup')))
    }
  }

  /** Stop all timers, close all fs.watch handles, and unsubscribe from the EventBus. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.unsubscribeEventBus?.()
    this.unsubscribeEventBus = undefined
    for (const projectState of this.projects.values()) {
      this.teardownProjectWatch(projectState)
    }
    this.projects.clear()
  }

  /** Snapshot of one pipeline's runtime tracking state (`lastSha`, `running`, `pendingCoalesce`). */
  getPipelineState(project: string, pipelineId: string): BranchPipelineRuntimeSnapshot | undefined {
    const state = this.pipelines.get(pipelineKey(project, pipelineId))
    if (!state) return undefined
    return {
      project: state.project,
      pipelineId: state.config.id,
      branch: state.config.trigger.branch,
      lastSha: state.lastSha,
      running: state.running,
      pendingCoalesce: state.pendingCoalesce,
    }
  }

  /** Await all currently in-flight git checks (useful for deterministic shutdown/tests). */
  async flushChecks(): Promise<void> {
    const pending = [...this.pipelines.values()]
      .map(state => state.checkPromise)
      .filter((promise): promise is Promise<void> => promise !== undefined)
    if (pending.length > 0) {
      await Promise.allSettled(pending)
    }
  }

  private async syncProjectWatchers(): Promise<void> {
    const desired = new Map<string, { checkoutPath: string; gitDir?: string }>()
    for (const state of this.pipelines.values()) {
      if (!state.config.enabled) continue
      if (!desired.has(state.project)) {
        desired.set(state.project, { checkoutPath: state.checkoutPath, gitDir: state.gitDir })
      }
    }

    for (const [project, existing] of [...this.projects.entries()]) {
      const next = desired.get(project)
      if (!next || next.checkoutPath !== existing.checkoutPath || (next.gitDir && next.gitDir !== existing.gitDir)) {
        this.teardownProjectWatch(existing)
        this.projects.delete(project)
      }
    }

    for (const [project, spec] of desired) {
      if (this.projects.has(project)) continue
      const gitDir = spec.gitDir ?? await resolveGitCommonDirAsync(spec.checkoutPath)
      if (this.stopped) return
      const projectState: ProjectWatchState = {
        project,
        checkoutPath: spec.checkoutPath,
        gitDir,
        packedRefsNeedsReattach: false,
      }
      this.attachProjectWatchers(projectState)
      this.projects.set(project, projectState)
    }
  }

  private attachProjectWatchers(projectState: ProjectWatchState): void {
    const headsDir = join(projectState.gitDir, 'refs', 'heads')
    try {
      const watcher = this.watchFn(headsDir, { recursive: true, persistent: false }, () => {
        // Zero I/O inside fs.watch callback: strictly reset the 5s debounce timer.
        this.scheduleProjectDebounce(projectState)
      })
      watcher.on?.('error', (error) => this.onError(error))
      projectState.headsWatcher = watcher
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.onError(error)
      }
    }

    this.attachPackedRefsWatcher(projectState)
  }

  private attachPackedRefsWatcher(projectState: ProjectWatchState): void {
    projectState.packedRefsWatcher?.close()
    projectState.packedRefsWatcher = undefined
    const packedRefsPath = join(projectState.gitDir, 'packed-refs')
    try {
      const watcher = this.watchFn(packedRefsPath, { persistent: false }, (eventType) => {
        // Zero I/O inside fs.watch callback: mark reattach if renamed and reset the 5s timer.
        if (eventType === 'rename') {
          projectState.packedRefsNeedsReattach = true
        }
        this.scheduleProjectDebounce(projectState)
      })
      watcher.on?.('error', (error) => this.onError(error))
      projectState.packedRefsWatcher = watcher
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.onError(error)
      }
    }
  }

  private scheduleProjectDebounce(projectState: ProjectWatchState): void {
    if (this.stopped) return
    if (projectState.debounceTimer !== undefined) {
      clearTimeout(projectState.debounceTimer)
    }
    projectState.debounceTimer = setTimeout(() => {
      projectState.debounceTimer = undefined
      if (this.stopped) return
      if (projectState.packedRefsNeedsReattach || !projectState.packedRefsWatcher) {
        projectState.packedRefsNeedsReattach = false
        this.attachPackedRefsWatcher(projectState)
      }
      for (const state of this.pipelines.values()) {
        if (!state.config.enabled || state.project !== projectState.project) continue
        void this.checkPipeline(state, 'watch').catch(error => this.onError(error))
      }
    }, this.debounceMs)
  }

  private teardownProjectWatch(projectState: ProjectWatchState): void {
    if (projectState.debounceTimer !== undefined) {
      clearTimeout(projectState.debounceTimer)
      projectState.debounceTimer = undefined
    }
    projectState.headsWatcher?.close()
    projectState.headsWatcher = undefined
    projectState.packedRefsWatcher?.close()
    projectState.packedRefsWatcher = undefined
  }

  private checkPipeline(state: PipelineState, source: BranchWatchTriggerSource): Promise<void> {
    if (this.stopped || !state.config.enabled) return Promise.resolve()
    if (state.checking) {
      state.recheckSource = state.recheckSource ?? source
      return state.checkPromise ?? Promise.resolve()
    }
    state.checking = true
    const run = (async () => {
      try {
        let currentSource: BranchWatchTriggerSource | undefined = source
        while (currentSource && !this.stopped && state.config.enabled) {
          const activeSource = currentSource
          currentSource = undefined
          const currentSha = await this.revParseBranch(state.checkoutPath, state.config.trigger.branch)
          if (this.stopped) return
          if (currentSha) {
            await this.handleObservedSha(state, currentSha, activeSource)
          }
          if (state.recheckSource) {
            currentSource = state.recheckSource
            state.recheckSource = undefined
          }
        }
      } finally {
        state.checking = false
        state.checkPromise = undefined
      }
    })()
    state.checkPromise = run
    return run
  }

  private async revParseBranch(checkoutPath: string, branch: string): Promise<string | undefined> {
    const result = await this.gitRunner(checkoutPath, ['rev-parse', `refs/heads/${branch}`])
    if (result.code !== 0) return undefined
    const sha = result.stdout.trim()
    return sha || undefined
  }

  private async classifyChange(
    checkoutPath: string,
    lastSha: string,
    newSha: string,
  ): Promise<PipelineBranchChangeKind | undefined> {
    const result = await this.gitRunner(checkoutPath, ['merge-base', '--is-ancestor', lastSha, newSha])
    if (result.code === 0) return 'fast_forward'
    if (result.code === 1) return 'rewrite'
    // Exit code > 1 can happen when an old rewritten commit has been GC'd.
    if (/bad object|not a valid/iu.test(result.stderr)) {
      return 'rewrite'
    }
    this.onError(new Error(`git merge-base --is-ancestor failed (code ${result.code}): ${result.stderr.trim()}`))
    return undefined
  }

  private async handleObservedSha(
    state: PipelineState,
    newSha: string,
    source: BranchWatchTriggerSource,
  ): Promise<void> {
    const branch = state.config.trigger.branch
    if (state.lastSha === undefined) {
      state.lastSha = newSha
      await this.onLastShaChanged?.({
        project: state.project,
        pipelineId: state.config.id,
        branch,
        lastSha: newSha,
      })
      return
    }

    if (newSha === state.lastSha) {
      return
    }

    if (state.running) {
      state.pendingCoalesce = true
      return
    }

    const fromSha = state.lastSha
    const changeKind = await this.classifyChange(state.checkoutPath, fromSha, newSha)
    if (!changeKind || this.stopped) return

    const triggerReason = formatBranchChangeReason(changeKind, fromSha, newSha)
    state.lastSha = newSha
    await this.onLastShaChanged?.({
      project: state.project,
      pipelineId: state.config.id,
      branch,
      lastSha: newSha,
    })

    if (changeKind === 'rewrite' && state.config.trigger.on_rewrite === 'ignore') {
      await this.onSkip?.({
        project: state.project,
        pipelineId: state.config.id,
        pipelineName: state.config.name,
        branch,
        fromSha,
        toSha: newSha,
        changeKind: 'rewrite',
        triggerSource: source,
        triggerReason,
        reason: 'rewrite_ignored',
      })
      return
    }

    this.launchRun(state, {
      project: state.project,
      pipelineId: state.config.id,
      pipelineName: state.config.name,
      branch,
      fromSha,
      toSha: newSha,
      changeKind,
      triggerSource: source,
      triggerReason,
    })
  }

  private launchRun(state: PipelineState, event: BranchPipelineTriggerEvent): void {
    state.running = true
    const runPromise = (async () => {
      try {
        await this.onTrigger(event)
      } catch (error) {
        this.onError(error)
      } finally {
        state.running = false
        state.activeRun = undefined
        if (!this.stopped && state.pendingCoalesce && this.pipelines.get(state.key) === state) {
          state.pendingCoalesce = false
          void this.checkPipeline(state, 'coalesce').catch(error => this.onError(error))
        }
      }
    })()
    state.activeRun = runPromise
  }
}
