import { EventEmitter } from 'node:events'
import type { FSWatcher, WatchListener, WatchOptionsWithStringEncoding } from 'node:fs'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BRANCH_WATCH_DEBOUNCE_MS,
  PipelineBranchWatcher,
  formatBranchChangeReason,
  type BranchGitRunner,
  type BranchPipelineConfig,
  type BranchPipelineSkipEvent,
  type BranchPipelineTriggerEvent,
  type BranchWatchFn,
  type WatchedBranchPipeline,
} from '../lib/daemon/services/pipelines/branch-watcher.mts'
import { WrenyardEventBus } from '../lib/events/event-bus.mts'

const SHA_1 = '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const SHA_2 = '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const SHA_3 = '3333333ccccccccccccccccccccccccccccccccc'
const SHA_4 = '4444444ddddddddddddddddddddddddddddddddd'

interface FakeWatchEntry {
  path: string
  options: WatchOptionsWithStringEncoding
  listener: WatchListener<string>
  closed: boolean
}

function createFakeWatch() {
  const entries = new Map<string, FakeWatchEntry>()
  const calls: Array<{ path: string; options: WatchOptionsWithStringEncoding }> = []
  const missingPaths = new Set<string>()

  const watchFn: BranchWatchFn = (path, options, listener) => {
    calls.push({ path, options })
    if (missingPaths.has(path)) {
      const error = Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      throw error
    }
    const entry: FakeWatchEntry = { path, options, listener, closed: false }
    entries.set(path, entry)
    const emitter = new EventEmitter()
    return Object.assign(emitter, {
      close() {
        entry.closed = true
        if (entries.get(path) === entry) entries.delete(path)
      },
      ref() { return this },
      unref() { return this },
    }) as unknown as FSWatcher
  }

  return {
    watchFn,
    entries,
    calls,
    missingPaths,
    emit(path: string, eventType: 'change' | 'rename' = 'change', filename = 'main') {
      const entry = entries.get(path)
      if (!entry) throw new Error(`No active watcher registered for ${path}`)
      entry.listener(eventType, filename)
    },
  }
}

function createFakeGit(initialBranches: Record<string, string>, ancestors: Array<[string, string]> = []) {
  const branches = new Map<string, string>(Object.entries(initialBranches))
  const ancestorPairs = new Set<string>(ancestors.map(([a, b]) => `${a}->${b}`))
  const calls: Array<{ cwd: string; args: readonly string[] }> = []

  const runner: BranchGitRunner = async (cwd, args) => {
    calls.push({ cwd, args })
    if (args[0] === 'rev-parse' && args[1]?.startsWith('refs/heads/')) {
      const branch = args[1].slice('refs/heads/'.length)
      const sha = branches.get(branch)
      return sha
        ? { code: 0, stdout: `${sha}\n`, stderr: '' }
        : { code: 128, stdout: '', stderr: `fatal: Needed a single revision` }
    }
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
      const [, , oldSha, newSha] = args
      const ok = oldSha === newSha || ancestorPairs.has(`${oldSha}->${newSha}`)
      return { code: ok ? 0 : 1, stdout: '', stderr: '' }
    }
    return { code: 1, stdout: '', stderr: `unexpected git args: ${args.join(' ')}` }
  }

  return {
    runner,
    calls,
    setBranch(branch: string, sha: string, isFastForwardFrom?: string) {
      if (isFastForwardFrom) {
        ancestorPairs.add(`${isFastForwardFrom}->${sha}`)
      }
      branches.set(branch, sha)
    },
    addAncestor(ancestor: string, descendant: string) {
      ancestorPairs.add(`${ancestor}->${descendant}`)
    },
  }
}

function makePipeline(
  id: string,
  branch = 'main',
  onRewrite: 'run' | 'ignore' = 'run',
  overrides: Partial<BranchPipelineConfig> = {},
): BranchPipelineConfig {
  return {
    id,
    name: `Pipeline ${id}`,
    env: 'mac-studio',
    enabled: true,
    trigger: { kind: 'branch_change', branch, on_rewrite: onRewrite },
    review: [],
    command: 'pnpm test',
    detached: false,
    notify: 'failure',
    ...overrides,
  }
}

function makeTarget(
  pipeline: BranchPipelineConfig,
  overrides: Partial<WatchedBranchPipeline> = {},
): WatchedBranchPipeline {
  return {
    project: 'demo',
    checkoutPath: '/fake/repo',
    gitDir: '/fake/repo/.git',
    pipeline,
    ...overrides,
  }
}

function deferred<T = void>() {
  let resolveFn!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolveFn = res
  })
  return { promise, resolve: resolveFn }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ST-2: Zero-polling local branch watcher', () => {
  it('watches only .git/refs/heads and .git/packed-refs (never HEAD or working tree) with 5s zero-IO debounce', async () => {
    const fakeWatch = createFakeWatch()
    const fakeGit = createFakeGit({ main: SHA_1 })
    const eventBus = new WrenyardEventBus()
    const triggers: BranchPipelineTriggerEvent[] = []
    const lastShaUpdates: string[] = []
    const onError = vi.fn()

    const watcher = new PipelineBranchWatcher(
      [makeTarget(makePipeline('deploy'))],
      {
        workspace: '/ws',
        eventBus,
        gitRunner: fakeGit.runner,
        watchFn: fakeWatch.watchFn,
        onTrigger: (event) => { triggers.push(event) },
        onLastShaChanged: ({ lastSha }) => { lastShaUpdates.push(lastSha) },
        onError,
      },
    )

    await watcher.start()

    // Only `.git/refs/heads` (recursive) and `.git/packed-refs` are watched.
    expect(fakeWatch.calls).toEqual([
      { path: join('/fake/repo/.git', 'refs', 'heads'), options: { recursive: true, persistent: false } },
      { path: join('/fake/repo/.git', 'packed-refs'), options: { persistent: false } },
    ])
    expect(fakeWatch.calls.some(c => c.path.endsWith('HEAD') || c.path === '/fake/repo')).toBe(false)

    // Startup self-check records baseline SHA_1 without triggering a spurious run.
    expect(lastShaUpdates).toEqual([SHA_1])
    expect(triggers).toEqual([])
    expect(watcher.getPipelineState('demo', 'deploy')?.lastSha).toBe(SHA_1)

    // Advance branch and fire burst of fs.watch events.
    const callsBeforeWatch = fakeGit.calls.length
    fakeGit.setBranch('main', SHA_2, SHA_1)
    fakeWatch.emit(join('/fake/repo/.git', 'refs', 'heads'), 'rename', 'main.lock')
    // Zero I/O inside fs.watch callback.
    expect(fakeGit.calls.length).toBe(callsBeforeWatch)

    await vi.advanceTimersByTimeAsync(3_000)
    expect(fakeGit.calls.length).toBe(callsBeforeWatch)

    // Reset 5s timer on subsequent fs.watch event.
    fakeWatch.emit(join('/fake/repo/.git', 'packed-refs'), 'change', 'packed-refs')
    await vi.advanceTimersByTimeAsync(BRANCH_WATCH_DEBOUNCE_MS - 1)
    expect(triggers).toEqual([])
    expect(fakeGit.calls.length).toBe(callsBeforeWatch)

    // Fires exactly at the 5s debounce boundary.
    await vi.advanceTimersByTimeAsync(1)
    await watcher.flushChecks()
    expect(triggers).toEqual([
      {
        project: 'demo',
        pipelineId: 'deploy',
        pipelineName: 'Pipeline deploy',
        branch: 'main',
        fromSha: SHA_1,
        toSha: SHA_2,
        changeKind: 'fast_forward',
        triggerSource: 'watch',
        triggerReason: formatBranchChangeReason('fast_forward', SHA_1, SHA_2),
      },
    ])
    expect(triggers[0].triggerReason).toBe('前进 (1111111 → 2222222)')
    expect(onError).not.toHaveBeenCalled()

    watcher.stop()
    expect(fakeWatch.entries.size).toBe(0)
  })

  it('triggers at 0ms on Router git.branch.updated push and deduplicates the 5s fs.watch echo', async () => {
    const fakeWatch = createFakeWatch()
    const fakeGit = createFakeGit({ main: SHA_1 })
    const eventBus = new WrenyardEventBus()
    const triggers: BranchPipelineTriggerEvent[] = []
    const run1 = deferred()

    const watcher = new PipelineBranchWatcher(
      [makeTarget(makePipeline('deploy'))],
      {
        workspace: '/ws',
        eventBus,
        gitRunner: fakeGit.runner,
        watchFn: fakeWatch.watchFn,
        onTrigger: async (event) => {
          triggers.push(event)
          await run1.promise
        },
      },
    )

    await watcher.start()
    expect(triggers).toHaveLength(0)

    // Router ff-merge updates main to SHA_2 and pushes directly on EventBus (0ms).
    fakeGit.setBranch('main', SHA_2, SHA_1)
    await eventBus.publish({
      id: 'evt-1',
      kind: 'git.branch.updated',
      source: 'router',
      severity: 'info',
      refs: { project: 'demo' },
      data: { workspace: '/ws', project: 'demo', branch: 'main', beforeSha: SHA_1, afterSha: SHA_2 },
      occurredAt: new Date().toISOString(),
    })
    await watcher.flushChecks()

    // Fired immediately without advancing any timer.
    expect(triggers).toHaveLength(1)
    expect(triggers[0]).toMatchObject({
      triggerSource: 'router',
      changeKind: 'fast_forward',
      triggerReason: '前进 (1111111 → 2222222)',
    })
    expect(watcher.getPipelineState('demo', 'deploy')?.running).toBe(true)

    // OS fs.watch fires for the exact same merge; 5s later while Run #1 is still running,
    // HEAD is still SHA_2 -> must deduplicate and NOT set pendingCoalesce!
    fakeWatch.emit(join('/fake/repo/.git', 'refs', 'heads'), 'rename', 'main')
    await vi.advanceTimersByTimeAsync(BRANCH_WATCH_DEBOUNCE_MS)
    await watcher.flushChecks()

    expect(watcher.getPipelineState('demo', 'deploy')?.pendingCoalesce).toBe(false)
    expect(triggers).toHaveLength(1)

    // Even after Run #1 finishes, no duplicate run fires.
    run1.resolve()
    await vi.advanceTimersByTimeAsync(0)
    await watcher.flushChecks()
    expect(triggers).toHaveLength(1)
    expect(watcher.getPipelineState('demo', 'deploy')?.running).toBe(false)

    // A second fs.watch echo after completion is also deduplicated.
    fakeWatch.emit(join('/fake/repo/.git', 'refs', 'heads'), 'change', 'main')
    await vi.advanceTimersByTimeAsync(BRANCH_WATCH_DEBOUNCE_MS)
    await watcher.flushChecks()
    expect(triggers).toHaveLength(1)

    watcher.stop()
  })

  it('distinguishes fast-forward vs non-fast-forward rewrite and honors on_rewrite run vs ignore', async () => {
    const fakeWatch = createFakeWatch()
    const fakeGit = createFakeGit({ main: SHA_1 })
    const eventBus = new WrenyardEventBus()
    const triggers: BranchPipelineTriggerEvent[] = []
    const skips: BranchPipelineSkipEvent[] = []

    const watcher = new PipelineBranchWatcher(
      [
        makeTarget(makePipeline('on-rewrite-run', 'main', 'run')),
        makeTarget(makePipeline('on-rewrite-ignore', 'main', 'ignore')),
      ],
      {
        workspace: '/ws',
        eventBus,
        gitRunner: fakeGit.runner,
        watchFn: fakeWatch.watchFn,
        onTrigger: (event) => { triggers.push(event) },
        onSkip: (event) => { skips.push(event) },
      },
    )

    await watcher.start()

    // Non-fast-forward rewrite (SHA_1 is NOT an ancestor of SHA_3).
    fakeGit.setBranch('main', SHA_3)
    fakeWatch.emit(join('/fake/repo/.git', 'refs', 'heads'), 'change', 'main')
    await vi.advanceTimersByTimeAsync(BRANCH_WATCH_DEBOUNCE_MS)
    await watcher.flushChecks()

    // `on_rewrite: 'run'` triggers with `改写 (old → new)`.
    expect(triggers).toEqual([
      {
        project: 'demo',
        pipelineId: 'on-rewrite-run',
        pipelineName: 'Pipeline on-rewrite-run',
        branch: 'main',
        fromSha: SHA_1,
        toSha: SHA_3,
        changeKind: 'rewrite',
        triggerSource: 'watch',
        triggerReason: '改写 (1111111 → 3333333)',
      },
    ])

    // `on_rewrite: 'ignore'` does NOT trigger and records a skip.
    expect(skips).toEqual([
      {
        project: 'demo',
        pipelineId: 'on-rewrite-ignore',
        pipelineName: 'Pipeline on-rewrite-ignore',
        branch: 'main',
        fromSha: SHA_1,
        toSha: SHA_3,
        changeKind: 'rewrite',
        triggerSource: 'watch',
        triggerReason: '改写 (1111111 → 3333333)',
        reason: 'rewrite_ignored',
      },
    ])

    // Both pipelines advanced lastSha to SHA_3; a subsequent fast-forward SHA_3 -> SHA_4 triggers both.
    expect(watcher.getPipelineState('demo', 'on-rewrite-ignore')?.lastSha).toBe(SHA_3)
    fakeGit.setBranch('main', SHA_4, SHA_3)
    fakeWatch.emit(join('/fake/repo/.git', 'refs', 'heads'), 'change', 'main')
    await vi.advanceTimersByTimeAsync(BRANCH_WATCH_DEBOUNCE_MS)
    await watcher.flushChecks()

    expect(triggers).toHaveLength(3)
    expect(triggers.slice(1).map(t => ({ id: t.pipelineId, kind: t.changeKind, reason: t.triggerReason }))).toEqual([
      { id: 'on-rewrite-run', kind: 'fast_forward', reason: '前进 (3333333 → 4444444)' },
      { id: 'on-rewrite-ignore', kind: 'fast_forward', reason: '前进 (3333333 → 4444444)' },
    ])

    watcher.stop()
  })

  it('sets pendingCoalesce while running and executes exactly one follow-up run for the latest HEAD', async () => {
    const fakeWatch = createFakeWatch()
    const fakeGit = createFakeGit({ main: SHA_1 })
    const eventBus = new WrenyardEventBus()
    const triggers: BranchPipelineTriggerEvent[] = []
    const run1 = deferred()
    const run2 = deferred()

    const watcher = new PipelineBranchWatcher(
      [makeTarget(makePipeline('deploy'))],
      {
        workspace: '/ws',
        eventBus,
        gitRunner: fakeGit.runner,
        watchFn: fakeWatch.watchFn,
        onTrigger: async (event) => {
          triggers.push(event)
          if (triggers.length === 1) await run1.promise
          else await run2.promise
        },
      },
    )

    await watcher.start()

    // Start Run #1 for SHA_1 -> SHA_2.
    fakeGit.setBranch('main', SHA_2, SHA_1)
    await eventBus.publish({
      id: 'evt-1',
      kind: 'git.branch.updated',
      source: 'router',
      severity: 'info',
      refs: { project: 'demo' },
      data: { workspace: '/ws', project: 'demo', branch: 'main' },
      occurredAt: new Date().toISOString(),
    })
    await watcher.flushChecks()
    expect(triggers).toHaveLength(1)
    expect(watcher.getPipelineState('demo', 'deploy')).toMatchObject({
      lastSha: SHA_2,
      running: true,
      pendingCoalesce: false,
    })

    // While Run #1 is active, SHA_3 arrives via Router push -> only sets pendingCoalesce.
    fakeGit.setBranch('main', SHA_3, SHA_2)
    await eventBus.publish({
      id: 'evt-2',
      kind: 'git.branch.updated',
      source: 'router',
      severity: 'info',
      refs: { project: 'demo' },
      data: { workspace: '/ws', project: 'demo', branch: 'main' },
      occurredAt: new Date().toISOString(),
    })
    await watcher.flushChecks()
    expect(triggers).toHaveLength(1)
    expect(watcher.getPipelineState('demo', 'deploy')).toMatchObject({
      lastSha: SHA_2,
      running: true,
      pendingCoalesce: true,
    })

    // While Run #1 is STILL active, SHA_4 arrives via fs.watch -> stays coalesced (no concurrent run).
    fakeGit.setBranch('main', SHA_4, SHA_3)
    fakeGit.addAncestor(SHA_2, SHA_4)
    fakeWatch.emit(join('/fake/repo/.git', 'refs', 'heads'), 'change', 'main')
    await vi.advanceTimersByTimeAsync(BRANCH_WATCH_DEBOUNCE_MS)
    await watcher.flushChecks()
    expect(triggers).toHaveLength(1)
    expect(watcher.getPipelineState('demo', 'deploy')?.pendingCoalesce).toBe(true)

    // Run #1 finishes -> coalesces into ONE run against latest HEAD (SHA_4, from SHA_2).
    run1.resolve()
    await vi.advanceTimersByTimeAsync(0)
    await watcher.flushChecks()

    expect(triggers).toHaveLength(2)
    expect(triggers[1]).toEqual({
      project: 'demo',
      pipelineId: 'deploy',
      pipelineName: 'Pipeline deploy',
      branch: 'main',
      fromSha: SHA_2,
      toSha: SHA_4,
      changeKind: 'fast_forward',
      triggerSource: 'coalesce',
      triggerReason: '前进 (2222222 → 4444444)',
    })
    expect(watcher.getPipelineState('demo', 'deploy')).toMatchObject({
      lastSha: SHA_4,
      running: true,
      pendingCoalesce: false,
    })

    run2.resolve()
    await vi.advanceTimersByTimeAsync(0)
    await watcher.flushChecks()
    expect(watcher.getPipelineState('demo', 'deploy')?.running).toBe(false)

    watcher.stop()
  })

  it('detects offline commits during startup self-check when persisted lastSha is stale and tolerates missing packed-refs', async () => {
    const fakeWatch = createFakeWatch()
    fakeWatch.missingPaths.add(join('/fake/repo/.git', 'packed-refs'))
    const fakeGit = createFakeGit({ main: SHA_2 }, [[SHA_1, SHA_2]])
    const eventBus = new WrenyardEventBus()
    const triggers: BranchPipelineTriggerEvent[] = []
    const onError = vi.fn()

    const watcher = new PipelineBranchWatcher(
      [makeTarget(makePipeline('deploy'), { lastSha: SHA_1 })],
      {
        workspace: '/ws',
        eventBus,
        gitRunner: fakeGit.runner,
        watchFn: fakeWatch.watchFn,
        onTrigger: (event) => { triggers.push(event) },
        onError,
      },
    )

    await watcher.start()
    expect(onError).not.toHaveBeenCalled()
    expect(triggers).toEqual([
      {
        project: 'demo',
        pipelineId: 'deploy',
        pipelineName: 'Pipeline deploy',
        branch: 'main',
        fromSha: SHA_1,
        toSha: SHA_2,
        changeKind: 'fast_forward',
        triggerSource: 'startup',
        triggerReason: '前进 (1111111 → 2222222)',
      },
    ])

    watcher.stop()
  })
})

describe('ST-3: daemon-runtime-blocking static guard on pipeline modules', () => {
  it('contains zero synchronous process or blocking calls in pipeline config and branch watcher modules', async () => {
    const blockingModulePath = '../../../tools/daemon-runtime-blocking.mjs'
    const { findDaemonBlockingCalls } = await import(blockingModulePath) as {
      findDaemonBlockingCalls: (
        sourceFiles: Map<string, ts.SourceFile>,
        resolveImport: (from: string, spec: string) => string | undefined,
      ) => Array<{ file: string; line: number; owner: string; api: string }>
    }
    const repoRoot = resolve(import.meta.dirname, '../../..')
    const files = [
      'apps/daemon/lib/daemon/services/pipelines/branch-watcher.mts',
      'apps/daemon/lib/core/project/loader.mts',
      'apps/daemon/lib/core/project/types.mts',
      'apps/daemon/lib/events/event-bus.mts',
      'apps/daemon/lib/events/event-types.mts',
      'apps/daemon/lib/core/vcs/git.mts',
      'apps/daemon/lib/daemon/services/bot-agents/routine-schedule.mts',
      'packages/paths/src/paths.ts',
      'packages/protocol/src/pipeline/types.ts',
      'packages/protocol/src/pipeline/methods.ts',
    ]
    const sourceFiles = new Map<string, ts.SourceFile>()
    for (const rel of files) {
      const content = readFileSync(join(repoRoot, rel), 'utf8')
      sourceFiles.set(rel, ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true))
    }

    const calls = findDaemonBlockingCalls(sourceFiles, (from: string, spec: string) => {
      if (spec === '@wrenyard/paths') return 'packages/paths/src/paths.ts'
      if (spec === '@wrenyard/protocol/pipeline') return 'packages/protocol/src/pipeline/types.ts'
      if (!spec.startsWith('.')) return undefined
      const resolved = resolve('/', from, '..', spec).slice(1)
      return sourceFiles.has(resolved) ? resolved : undefined
    })

    expect(calls).toEqual([])
  })
})
