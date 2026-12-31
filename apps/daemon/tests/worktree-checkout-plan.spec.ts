import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BranchBusyError,
  BranchOccupancyRegistry,
  canonicalBranchOccupancyKey,
} from '../lib/core/project/branch-occupancy.mts'
import {
  assertBranchOwnershipMatchesPlan,
  assertCheckoutPlan,
  assertExternalBranchProtected,
  canCreateBranchForPlan,
  canDeleteBranchOnRelease,
  canDeleteBranchOnRollback,
  canMutateBranchPointer,
  isBranchCompatibleWithOwnership,
  isPoolParkingBranch,
  isPoolSlotOccupied,
  normalizeWorktreeMetadataForCompare,
  parsePorcelainWorktrees,
  parseWorktreeLease,
  parseWorktreeMetadataRecord,
  parseWorktreeOwner,
  poolParkingBranch,
  resolveWorktreeOwnership,
  validateExternalBranchName,
  validateGeneratedBranchName,
  validateLocalBranchForCheckout,
  type CheckoutPlan,
  type WorktreeLease,
} from '../lib/core/project/checkout-plan.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { TicketError } from '../lib/core/ticket/types.mts'

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

describe('CheckoutPlan, BranchOwnership, and WorktreeLease model (ST-1)', () => {
  let root: string
  let workspace: string
  let stateRoot: string

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'checkout-plan-spec-')))
    workspace = join(root, 'workspace')
    stateRoot = join(root, 'state')
    mkdirSync(workspace, { recursive: true })
    vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('enforces CheckoutPlan and BranchOwnership invariants and protects external branches from mutation or deletion', () => {
    const generatedPlan: CheckoutPlan = {
      kind: 'generated',
      branch: 'wrenyard/aa000001',
      baseRef: 'main',
      baseSha: SHA_A,
    }
    const existingPlan: CheckoutPlan = {
      kind: 'existing',
      branch: 'integration',
      expectedHead: SHA_B,
    }

    expect(() => assertCheckoutPlan(generatedPlan)).not.toThrow()
    expect(() => assertCheckoutPlan(existingPlan)).not.toThrow()
    expect(() => assertBranchOwnershipMatchesPlan(generatedPlan, 'pipeline_ephemeral')).not.toThrow()
    expect(() => assertBranchOwnershipMatchesPlan(generatedPlan, 'ticket_managed')).not.toThrow()
    expect(() => assertBranchOwnershipMatchesPlan(generatedPlan, 'cli_managed')).not.toThrow()
    expect(() => assertBranchOwnershipMatchesPlan(existingPlan, 'external')).not.toThrow()

    expect(() => assertBranchOwnershipMatchesPlan(existingPlan, 'pipeline_ephemeral')).toThrow(TicketError)
    expect(() => assertBranchOwnershipMatchesPlan(generatedPlan, 'external')).toThrow(TicketError)
    expect(() => assertBranchOwnershipMatchesPlan(generatedPlan, 'pool_parking')).toThrow(TicketError)

    expect(canCreateBranchForPlan(generatedPlan)).toBe(true)
    expect(canCreateBranchForPlan(existingPlan)).toBe(false)

    expect(canMutateBranchPointer(generatedPlan, 'pipeline_ephemeral')).toBe(true)
    expect(canMutateBranchPointer(existingPlan, 'external')).toBe(false)

    expect(canDeleteBranchOnRollback(generatedPlan, 'pipeline_ephemeral', true)).toBe(true)
    expect(canDeleteBranchOnRollback(generatedPlan, 'pipeline_ephemeral', false)).toBe(false)
    expect(canDeleteBranchOnRollback(existingPlan, 'external', true)).toBe(false)

    expect(canDeleteBranchOnRelease('pipeline_ephemeral')).toBe(true)
    expect(canDeleteBranchOnRelease('pool_parking')).toBe(true)
    expect(canDeleteBranchOnRelease('external')).toBe(false)
    expect(canDeleteBranchOnRelease('ticket_managed')).toBe(false)
    expect(canDeleteBranchOnRelease('cli_managed')).toBe(false)

    expect(() => assertExternalBranchProtected('external', 'delete')).toThrow(
      expect.objectContaining({ code: 'external_branch_protected' }),
    )
    expect(() => assertExternalBranchProtected('pipeline_ephemeral', 'delete')).not.toThrow()
  })

  it('persists and reads full WorktreeOwner and WorktreeLease on both standalone and pooled metadata without truncation', async () => {
    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot, readWorktreeConfig: () => undefined })
    const since = '2026-12-31T10:00:00.000Z'
    const standaloneLease: WorktreeLease = {
      lease_id: 'lease-standalone-1',
      generation: 1,
      owner: { kind: 'pipeline', run_id: 'run-1', pipeline_id: 'ci-build' },
      branch: 'integration',
      branch_ownership: 'external',
      base_sha: SHA_A,
      phase: 'running',
      pid: 4242,
      pgid: 4242,
      managed_temp_paths: ['config/local-signing.txt'],
      since,
    }
    const standalonePath = join(stateRoot, 'worktrees', 'aa110001')
    await manager.writeWorktreeMetadata({
      id: 'aa110001',
      project: 'app',
      path: standalonePath,
      owner: standaloneLease.owner,
      lease: standaloneLease,
    })

    const loadedStandalone = await manager.readWorktreeMetadataAsync('aa110001')
    expect(loadedStandalone).toEqual({
      id: 'aa110001',
      project: 'app',
      path: standalonePath,
      owner: standaloneLease.owner,
      lease: standaloneLease,
    })
    expect(resolveWorktreeOwnership(loadedStandalone!)).toEqual({
      owner: standaloneLease.owner,
      lease: standaloneLease,
      branchOwnership: 'external',
    })

    const pooledLease: WorktreeLease = {
      lease_id: 'lease-pool-2',
      generation: 3,
      owner: { kind: 'pipeline', run_id: 'run-2', pipeline_id: 'nightly' },
      branch: 'wrenyard/bb220002',
      branch_ownership: 'pipeline_ephemeral',
      base_sha: SHA_B,
      phase: 'preparing',
      since,
    }
    const poolPath = join(stateRoot, 'worktrees', 'bb220001')
    await manager.writeWorktreeMetadata({
      id: 'bb220001',
      project: 'app',
      path: poolPath,
      pooled: true,
      created_at: since,
      occupied_by: null,
      owner: pooledLease.owner,
      lease: pooledLease,
      parking_branch: poolParkingBranch('bb220001'),
    })

    const loadedPool = await manager.readPoolSlotAsync('bb220001')
    expect(loadedPool).toMatchObject({
      id: 'bb220001',
      pooled: true,
      occupied_by: null,
      owner: pooledLease.owner,
      lease: pooledLease,
      parking_branch: 'wrenyard/pool/bb220001',
    })
    expect(isPoolSlotOccupied(loadedPool!)).toBe(true)
  })

  it('recognizes legacy { ticket, todo_id, branch, since } metadata as owner.kind = ticket', () => {
    const metadataDir = join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR)
    mkdirSync(metadataDir, { recursive: true })
    const slotPath = join(stateRoot, 'worktrees', 'cc330001')
    const legacySlot = {
      id: 'cc330001',
      project: 'app',
      path: slotPath,
      pooled: true,
      created_at: '2026-12-30T08:00:00.000Z',
      occupied_by: {
        ticket: 'APP-42',
        todo_id: '11223344',
        branch: 'wrenyard/11223344',
        since: '2026-12-30T08:01:00.000Z',
      },
    }
    writeFileSync(join(metadataDir, 'cc330001.json'), JSON.stringify(legacySlot))

    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot, readWorktreeConfig: () => undefined })
    const parsedSlot = manager.readPoolSlot('cc330001')
    expect(parsedSlot).not.toBeUndefined()
    expect(parsedSlot?.owner).toEqual({ kind: 'ticket', ticket: 'APP-42', todo_id: '11223344' })
    expect(parsedSlot?.occupied_by).toEqual(legacySlot.occupied_by)
    expect(isPoolSlotOccupied(parsedSlot!)).toBe(true)
    expect(resolveWorktreeOwnership(parsedSlot!)).toEqual({
      owner: { kind: 'ticket', ticket: 'APP-42', todo_id: '11223344' },
      lease: null,
      branchOwnership: 'ticket_managed',
    })
    // Legacy in-memory objects without derived `owner` remain equal for CAS comparisons.
    expect(JSON.stringify(normalizeWorktreeMetadataForCompare(parsedSlot))).toBe(
      JSON.stringify(normalizeWorktreeMetadataForCompare(legacySlot)),
    )

    // Legacy top-level ticket fields on non-pooled worktree metadata also resolve to owner.kind = ticket.
    const legacyStandalone = parseWorktreeMetadataRecord(
      'cc330002',
      JSON.stringify({
        id: 'cc330002',
        project: 'app',
        path: join(stateRoot, 'worktrees', 'cc330002'),
        ticket: 'APP-43',
        todo_id: '22334455',
        branch: 'wrenyard/22334455',
        since: '2026-12-30T09:00:00.000Z',
      }),
    )
    expect(legacyStandalone?.owner).toEqual({ kind: 'ticket', ticket: 'APP-43', todo_id: '22334455' })
  })

  it('rejects malformed owner, lease, or contradictory ownership metadata', () => {
    expect(parseWorktreeOwner({ kind: 'cli', extra: true })).toBeNull()
    expect(parseWorktreeOwner({ kind: 'pipeline', run_id: '', pipeline_id: 'ci' })).toBeNull()
    expect(parseWorktreeLease({
      lease_id: 'l1',
      generation: -1,
      owner: { kind: 'cli' },
      branch: 'integration',
      branch_ownership: 'external',
      base_sha: SHA_A,
      phase: 'running',
      since: '2026-12-31T10:00:00.000Z',
    })).toBeNull()
    // External ownership cannot reference the reserved wrenyard/ namespace.
    expect(parseWorktreeLease({
      lease_id: 'l2',
      generation: 1,
      owner: { kind: 'cli' },
      branch: 'wrenyard/aa000001',
      branch_ownership: 'external',
      base_sha: SHA_A,
      phase: 'running',
      since: '2026-12-31T10:00:00.000Z',
    })).toBeNull()
    // Contradictory owner and lease.owner are rejected.
    expect(parseWorktreeMetadataRecord(
      'dd440001',
      JSON.stringify({
        id: 'dd440001',
        project: 'app',
        path: join(stateRoot, 'worktrees', 'dd440001'),
        owner: { kind: 'cli' },
        lease: {
          lease_id: 'l3',
          generation: 1,
          owner: { kind: 'pipeline', run_id: 'r1', pipeline_id: 'p1' },
          branch: 'integration',
          branch_ownership: 'external',
          base_sha: SHA_A,
          phase: 'running',
          since: '2026-12-31T10:00:00.000Z',
        },
      }),
    )).toBeNull()
  })
})

describe('branch validation, porcelain parsing, and occupancy registry (ST-2 & ST-3)', () => {
  it('validates local, generated, external, and parking branch names strictly', () => {
    for (const valid of ['main', 'integration', 'release/2026.12', 'feature/sub_branch']) {
      expect(validateLocalBranchForCheckout(valid)).toBe(valid)
      expect(validateExternalBranchName(valid)).toBe(valid)
      expect(isBranchCompatibleWithOwnership(valid, 'external')).toBe(true)
    }

    for (const invalid of [
      '',
      ' main',
      'origin/main',
      'refs/heads/main',
      'refs/tags/v1.0',
      'HEAD',
      'HEAD~1',
      '@',
      '-bad',
      'a..b',
      'a@{0}',
      'bad.lock',
      'a b',
    ]) {
      expect(() => validateLocalBranchForCheckout(invalid)).toThrow(TicketError)
    }

    expect(() => validateExternalBranchName('wrenyard/abc12345')).toThrow(TicketError)
    expect(() => validateExternalBranchName('wrenyard/pool/abc12345')).toThrow(TicketError)
    expect(validateGeneratedBranchName('wrenyard/abc12345')).toBe('wrenyard/abc12345')
    expect(() => validateGeneratedBranchName('integration')).toThrow(TicketError)
    expect(() => validateGeneratedBranchName('wrenyard/pool/abc12345')).toThrow(TicketError)
    expect(isPoolParkingBranch(poolParkingBranch('slot0001'))).toBe(true)
    expect(isBranchCompatibleWithOwnership('wrenyard/pool/slot0001', 'pool_parking')).toBe(true)
    expect(isBranchCompatibleWithOwnership('wrenyard/slot0001', 'pool_parking')).toBe(false)
  })

  it('parses git worktree porcelain records including locked, detached, and prunable markers', () => {
    const output = [
      `worktree /repo/main\0HEAD ${SHA_A}\0branch refs/heads/main`,
      `worktree /repo/wt-locked\0HEAD ${SHA_B}\0branch refs/heads/integration\0locked busy`,
      `worktree /repo/wt-rebase\0HEAD ${SHA_B}\0detached`,
      `worktree /repo/wt-gone\0HEAD ${SHA_A}\0branch refs/heads/feature/old\0prunable gitdir file points to non-existent location`,
    ].join('\0\0') + '\0\0'

    expect(parsePorcelainWorktrees(output)).toEqual([
      { path: '/repo/main', head: SHA_A, branch: 'main', detached: false, locked: false, prunable: false },
      { path: '/repo/wt-locked', head: SHA_B, branch: 'integration', detached: false, locked: true, prunable: false },
      { path: '/repo/wt-rebase', head: SHA_B, detached: true, locked: false, prunable: false },
      { path: '/repo/wt-gone', head: SHA_A, branch: 'feature/old', detached: false, locked: false, prunable: true },
    ])
  })

  it('tracks branch write occupancy by canonical(git-common-dir) + refs/heads/<branch> with CAS release', () => {
    const registry = new BranchOccupancyRegistry('darwin')
    const commonDir = '/repos/sample/.git'
    expect(canonicalBranchOccupancyKey(commonDir, 'integration', 'darwin')).toBe('/repos/sample/.git\0refs/heads/integration')
    expect(canonicalBranchOccupancyKey('C:\\Repos\\Sample\\.git\\', 'integration', 'win32')).toBe('c:/repos/sample/.git\0refs/heads/integration')

    const first = registry.acquire({
      commonDir,
      branch: 'integration',
      worktreeId: 'aa000001',
      worktreePath: '/state/worktrees/aa000001',
      leaseId: 'lease-1',
      owner: { kind: 'pipeline', run_id: 'run-1', pipeline_id: 'ci' },
      branchOwnership: 'external',
    })
    expect(first.acquired).toBe(true)
    expect(registry.isOccupied(commonDir, 'integration')).toBe(true)
    expect(registry.isOccupied(commonDir, 'integration', 'lease-1')).toBe(false)
    expect(registry.isOccupied(commonDir, 'main')).toBe(false)

    // Competing lease on the same canonical repo + branch is rejected.
    const conflict = registry.acquire({
      commonDir,
      branch: 'integration',
      worktreeId: 'aa000002',
      worktreePath: '/state/worktrees/aa000002',
      leaseId: 'lease-2',
      owner: { kind: 'cli' },
      branchOwnership: 'external',
    })
    expect(conflict.acquired).toBe(false)

    // Stale lease release is a no-op; matching lease releases cleanly.
    expect(registry.release(commonDir, 'integration', 'lease-stale')).toBe(false)
    expect(registry.isOccupied(commonDir, 'integration')).toBe(true)
    expect(registry.release(commonDir, 'integration', 'lease-1')).toBe(true)
    expect(registry.isOccupied(commonDir, 'integration')).toBe(false)

    const busyError = new BranchBusyError('integration')
    expect(busyError).toBeInstanceOf(TicketError)
    expect(busyError.code).toBe('delivery_deferred')
    expect(busyError.reason).toBe('branch_busy')
    expect(busyError.branch).toBe('integration')
  })
})
