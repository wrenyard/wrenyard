import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  isPoolSlotQuarantined,
  parseWorktreeMetadataRecord,
  type PersistedPoolSlot,
  type WorktreeLease,
} from '../lib/core/project/checkout-plan.mts'
import { GitCommandError } from '../lib/core/project/git-failure.mts'
import { discoverProjects, invalidateProjectCache } from '../lib/core/project/loader.mts'
import { ProjectConfigError } from '../lib/core/project/manager.mts'
import { classifyWorktreeError } from '../lib/core/project/worktree-errors.mts'
import { cleanupManagedTempPaths } from '../lib/core/project/worktree-lazy-reset.mts'
import { TicketError } from '../lib/core/ticket/types.mts'
import { PipelineStateStore } from '../lib/daemon/services/pipelines/store.mts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wt-lease-spec-'))
})

afterEach(() => {
  invalidateProjectCache()
  rmSync(root, { recursive: true, force: true })
})

describe('ST-1 / ST-2 / ST-3 unit contracts (L1/L2)', () => {
  it('parses generation and quarantined fields on worktree metadata while preserving legacy compatibility', () => {
    const lease: WorktreeLease = {
      lease_id: 'lease-1',
      generation: 4,
      owner: { kind: 'pipeline', run_id: 'run-1', pipeline_id: 'ci' },
      branch: 'wrenyard/abcd1234',
      branch_ownership: 'pipeline_ephemeral',
      base_sha: 'a'.repeat(40),
      phase: 'quarantined',
      managed_temp_paths: ['tmp/secret.key'],
      since: '2026-12-31T10:00:00.000Z',
    }
    const raw: PersistedPoolSlot = {
      id: 'abcd1234',
      project: 'app',
      path: join(root, 'abcd1234'),
      pooled: true,
      created_at: '2026-12-31T09:00:00.000Z',
      occupied_by: null,
      generation: 4,
      owner: lease.owner,
      lease,
      quarantined: {
        reason: 'temp_cleanup_failed',
        since: '2026-12-31T10:05:00.000Z',
        detail: 'symlink_parent_traversal',
      },
      parking_branch: 'wrenyard/pool/abcd1234',
    }
    const parsed = parseWorktreeMetadataRecord('abcd1234', JSON.stringify(raw))
    expect(parsed).not.toBeNull()
    expect(parsed?.generation).toBe(4)
    expect(parsed?.quarantined).toEqual(raw.quarantined)
    expect(isPoolSlotQuarantined(parsed!)).toBe(true)

    const idleSlot = parseWorktreeMetadataRecord('abcd1235', JSON.stringify({
      id: 'abcd1235',
      project: 'app',
      path: join(root, 'abcd1235'),
      pooled: true,
      created_at: '2026-12-31T09:00:00.000Z',
      occupied_by: null,
    }))
    expect(idleSlot).not.toBeNull()
    expect(isPoolSlotQuarantined(idleSlot!)).toBe(false)
  })

  it('classifies worktree failures strictly per error-handling matrix without blindly destroying healthy slots', () => {
    const nonDestructive = [
      new ProjectConfigError('invalid_worktree_pool', 'Invalid pool'),
      new TicketError('branch_not_found', 'Missing branch'),
      new TicketError('branch_in_use', 'Branch busy'),
      new TicketError('disk_space', 'Not enough disk'),
      new TicketError('worktree_wait_timeout', 'Timed out'),
      new TicketError('cancelled', 'Cancelled'),
      Object.assign(new Error('Aborted'), { name: 'AbortError' }),
      new GitCommandError('checkout', 'fatal: No space left on device'),
    ]
    for (const error of nonDestructive) {
      const classified = classifyWorktreeError(error)
      expect(classified.category).toBe('non_destructive_fail')
      expect(classified.shouldDestroySlot).toBe(false)
      expect(classified.shouldQuarantine).toBe(false)
    }

    const transientLocks = [
      new TicketError('worktree_busy', 'Busy'),
      new GitCommandError('checkout', "fatal: Unable to create '/repo/.git/index.lock': File exists."),
    ]
    for (const error of transientLocks) {
      const classified = classifyWorktreeError(error)
      expect(classified.category).toBe('transient_lock_retry')
      expect(classified.shouldDestroySlot).toBe(false)
      expect(classified.retryable).toBe(true)
    }

    const quarantined = [
      new TicketError('temp_cleanup_failed', 'Temp cleanup failed'),
      new TicketError('process_exit_unconfirmed', 'Process alive'),
      new TicketError('worktree_sequencer_unrecoverable', 'Sequencer stuck'),
      new TicketError('branch_recovery_required', 'Cannot detach'),
      new TicketError('ownership_unverifiable', 'Unknown owner'),
    ]
    for (const error of quarantined) {
      const classified = classifyWorktreeError(error)
      expect(classified.category).toBe('quarantine')
      expect(classified.shouldDestroySlot).toBe(false)
      expect(classified.shouldQuarantine).toBe(true)
    }

    const preserved = [
      new TicketError('bootstrap_failed', 'Bootstrap failed'),
      new TicketError('invalid_bootstrap_path', 'Invalid path'),
      new TicketError('prewarm_failed', 'Prewarm failed'),
      new TicketError('submodule_init_failed', 'Submodule failed'),
    ]
    for (const error of preserved) {
      const classified = classifyWorktreeError(error)
      expect(classified.category).toBe('preserve_slot_fail')
      expect(classified.shouldDestroySlot).toBe(false)
      expect(classified.shouldQuarantine).toBe(false)
    }

    const corrupt = [
      new GitCommandError('status', 'error: bad index file sha1 signature\nfatal: index file corrupt'),
      new TicketError('worktree_corrupt', 'Verified corrupt index'),
    ]
    for (const error of corrupt) {
      const classified = classifyWorktreeError(error)
      expect(classified.category).toBe('corrupt_rebuild')
      expect(classified.shouldDestroySlot).toBe(true)
    }
  })

  it('deterministically deletes sensitive managed temp paths without following symlinks or escaping worktree', async () => {
    const mainRepo = join(root, 'main-repo')
    const worktree = join(root, 'worktree')
    mkdirSync(join(mainRepo, 'secrets'), { recursive: true })
    writeFileSync(join(mainRepo, 'secrets', 'keep.txt'), 'precious main file\n')

    mkdirSync(join(worktree, 'local-tmp', 'nested'), { recursive: true })
    writeFileSync(join(worktree, 'local-tmp', 'nested', 'token.txt'), 'ephemeral\n')
    // A symlink directly listed as a managed temp path must unlink ONLY the link, never the main repo file.
    symlinkSync(join(mainRepo, 'secrets', 'keep.txt'), join(worktree, 'linked-file.txt'))
    // A directory containing a symlink to main repo must unlink the link without touching main repo.
    symlinkSync(join(mainRepo, 'secrets'), join(worktree, 'local-tmp', 'link-to-main'))

    const okResult = await cleanupManagedTempPaths(worktree, [
      'local-tmp',
      'linked-file.txt',
      'already-absent.txt',
    ])
    expect(okResult.ok).toBe(true)
    expect(existsSync(join(worktree, 'local-tmp'))).toBe(false)
    expect(existsSync(join(worktree, 'linked-file.txt'))).toBe(false)
    // Main repo data is completely untouched!
    expect(readFileSync(join(mainRepo, 'secrets', 'keep.txt'), 'utf8')).toBe('precious main file\n')

    // Traversal through a parent symlink, escaping via `..`, or touching `.git` MUST fail cleanly (triggering quarantine).
    symlinkSync(join(mainRepo, 'secrets'), join(worktree, 'symlink-dir'))
    const failResult = await cleanupManagedTempPaths(worktree, [
      'symlink-dir/keep.txt',
      '../main-repo/secrets/keep.txt',
      '.git/config',
    ])
    expect(failResult.ok).toBe(false)
    expect(failResult.failed.map(item => item.reason)).toEqual([
      'symlink_parent_traversal',
      'unsafe_or_escaping_path',
      'unsafe_or_escaping_path',
    ])
    expect(readFileSync(join(mainRepo, 'secrets', 'keep.txt'), 'utf8')).toBe('precious main file\n')
  })

  it('flags invalid worktree.pool without silently dropping the project and rejects .git in bootstrap', () => {
    const ws = join(root, 'ws')
    mkdirSync(join(ws, 'projects', 'badpool'), { recursive: true })
    writeFileSync(join(ws, 'projects', 'badpool', 'badpool.wyproj'), [
      'name: badpool',
      'description: invalid pool test',
      'git:',
      '  default_branch: main',
      'worktree:',
      '  pool: 0',
    ].join('\n'))

    mkdirSync(join(ws, 'projects', 'badboot'), { recursive: true })
    writeFileSync(join(ws, 'projects', 'badboot', 'badboot.wyproj'), [
      'name: badboot',
      'description: invalid bootstrap .git test',
      'git:',
      '  default_branch: main',
      'worktree:',
      '  bootstrap:',
      '    copy:',
      '      - .git/config',
    ].join('\n'))

    const projects = discoverProjects(ws)
    expect(projects.get('badpool')?.config.worktree?.pool).toBeUndefined()
    expect(projects.get('badpool')?.config.worktree?.poolInvalid).toBe(true)
    // Invalid .git bootstrap path fails project worktree validation cleanly.
    expect(projects.has('badboot')).toBe(false)
  })

  it('protects pipeline runs referenced by unrecovered worktree leases from 7-day retention cleanup', async () => {
    const stateDir = join(root, 'pipeline-state')
    const store = new PipelineStateStore(stateDir)
    const oldTime = '2026-12-01T00:00:00.000Z'
    const nowMs = Date.parse('2026-12-31T00:00:00.000Z')

    for (const runId of ['run-expired-free', 'run-expired-leased']) {
      store.upsertRun({
        runId,
        project: 'app',
        pipelineId: 'ci',
        pipelineName: 'CI',
        env: 'dev',
        status: 'failed',
        triggerType: 'manual',
        triggerSource: 'manual',
        triggerReason: 'test',
        detached: false,
        createdAt: oldTime,
        finishedAt: oldTime,
        durationMs: 100,
      })
      mkdirSync(store.runsDir, { recursive: true })
      writeFileSync(store.logPath(runId), 'log line\n')
    }
    await store.flush()

    const cleanup = await store.cleanupExpired(nowMs, 7 * 24 * 60 * 60 * 1000, {
      protectedRunIds: new Set(['run-expired-leased']),
    })
    expect(cleanup.removedRunIds).toEqual(['run-expired-free'])
    expect(store.getRun('run-expired-free')).toBeUndefined()
    expect(store.getRun('run-expired-leased')).toBeDefined()
    expect(existsSync(store.logPath('run-expired-free'))).toBe(false)
    expect(existsSync(store.logPath('run-expired-leased'))).toBe(true)
  })
})
