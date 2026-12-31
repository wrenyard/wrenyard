import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BranchBusyError, branchOccupancyRegistry } from '../lib/core/project/branch-occupancy.mts'
import {
  isPoolSlotOccupied,
  poolParkingBranch,
  type WorktreeLease,
} from '../lib/core/project/checkout-plan.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import {
  assertExternalBranchAvailable,
  deleteEphemeralBranch,
  parkPoolSlot,
  planWorktreeCheckout,
  prepareCheckoutWorktree,
  releaseCheckoutWorktree,
} from '../lib/core/project/worktree-checkout.mts'
import { openIntegration, prepareWorktree, probeCheckoutReady } from '../lib/core/project/worktree-driver.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { RouterStateStore } from '../lib/core/router/state-store.mts'
import { TicketDelivery } from '../lib/core/ticket/delivery.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import * as gitModule from '../lib/core/vcs/git.mts'
import { commit, git, initRepo, registerProject } from './worktree-git-fixture.ts'

let root: string
let workspace: string
let stateRoot: string
let checkout: string
let manager: ProjectManager

function makeLease(overrides: Partial<WorktreeLease> & Pick<WorktreeLease, 'lease_id' | 'owner' | 'branch' | 'branch_ownership' | 'base_sha'>): WorktreeLease {
  return {
    generation: 1,
    phase: 'running',
    since: new Date().toISOString(),
    ...overrides,
  }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'checkout-plan-e2e-')))
  workspace = join(root, 'workspace')
  stateRoot = join(root, 'state')
  mkdirSync(workspace, { recursive: true })
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  branchOccupancyRegistry.clear()
  invalidateProjectCache()

  checkout = initRepo(root, 'local-repo')
  git(checkout, 'config', '--local', 'user.name', 'Repo Maintainer')
  git(checkout, 'config', '--local', 'user.email', 'maintainer@example.com')
  git(checkout, 'branch', 'integration')
  // Register as a local-only Git project without any remote.
  registerProject(workspace, 'app', checkout, {
    git: { default_branch: 'main' },
    worktree: { pool: 2 },
  })
  invalidateProjectCache()
  manager = new ProjectManager({ workspaceRoot: workspace, stateRoot, readWorktreeConfig: () => undefined })
})

afterEach(() => {
  branchOccupancyRegistry.clear()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  invalidateProjectCache()
  rmSync(root, { recursive: true, force: true })
})

describe('local-only checkout planning, git identity, and metadata persistence (ST-1 & ST-2)', () => {
  it('plans and prepares generated and existing checkouts on a local-only repository while preserving Git identity and rejecting non-local refs', async () => {
    const mainHead = git(checkout, 'rev-parse', 'refs/heads/main')
    const integrationHead = git(checkout, 'rev-parse', 'refs/heads/integration')
    git(checkout, 'tag', 'v1.0.0', mainHead)

    // Tags, bare SHAs, revision expressions, remote refs, and reserved prefixes are rejected.
    await expect(planWorktreeCheckout(manager, 'app', { mode: 'ref', branch: 'wrenyard/aa000001', ref: 'v1.0.0' }))
      .rejects.toMatchObject({ code: 'branch_not_found' })
    await expect(planWorktreeCheckout(manager, 'app', { mode: 'ref', branch: 'wrenyard/aa000001', ref: mainHead }))
      .rejects.toMatchObject({ code: 'branch_not_found' })
    await expect(planWorktreeCheckout(manager, 'app', { mode: 'ref', branch: 'wrenyard/aa000001', ref: 'HEAD~1' }))
      .rejects.toMatchObject({ code: 'invalid_branch' })
    await expect(planWorktreeCheckout(manager, 'app', { mode: 'branch', branch: 'origin/integration' }))
      .rejects.toMatchObject({ code: 'invalid_branch' })
    await expect(planWorktreeCheckout(manager, 'app', { mode: 'branch', branch: 'wrenyard/aa000001' }))
      .rejects.toMatchObject({ code: 'invalid_branch' })

    // Pure non-Git group and subdirectory checkouts are rejected.
    registerProject(workspace, 'group', checkout, { git: undefined })
    const subdir = join(checkout, 'nested')
    mkdirSync(subdir)
    registerProject(workspace, 'group/sub', subdir, { git: { default_branch: 'main' } })
    invalidateProjectCache()
    await expect(planWorktreeCheckout(manager, 'group', { mode: 'default', branch: 'wrenyard/aa000001' }))
      .rejects.toMatchObject({ code: 'worktree_unsupported_group' })
    await expect(planWorktreeCheckout(manager, 'group/sub', { mode: 'default', branch: 'wrenyard/aa000001' }))
      .rejects.toMatchObject({ code: 'worktree_not_git_root' })

    // Valid local-only repo plans resolve exact SHAs without any remote.
    const refPlan = await planWorktreeCheckout(manager, 'app', {
      mode: 'ref',
      branch: 'wrenyard/aa000001',
      ref: 'integration',
    })
    expect(refPlan).toEqual({
      kind: 'generated',
      branch: 'wrenyard/aa000001',
      baseRef: 'integration',
      baseSha: integrationHead,
    })

    const lease = makeLease({
      lease_id: 'lease-ref-1',
      owner: { kind: 'pipeline', run_id: 'run-ref-1', pipeline_id: 'build' },
      branch: 'wrenyard/aa000001',
      branch_ownership: 'pipeline_ephemeral',
      base_sha: integrationHead,
    })
    const prepared = await prepareCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'aa000001',
      plan: refPlan,
      lease,
      pooled: false,
    })

    expect(prepared.branch).toBe('wrenyard/aa000001')
    expect(prepared.head).toBe(integrationHead)
    // Repository Git identity is preserved intact.
    expect(git(prepared.path, 'config', '--get', 'user.name')).toBe('Repo Maintainer')
    expect(git(prepared.path, 'config', '--get', 'user.email')).toBe('maintainer@example.com')

    // Standalone metadata preserves full owner and lease fields on disk.
    const persisted = await manager.readWorktreeMetadataAsync('aa000001')
    expect(persisted).toMatchObject({
      id: 'aa000001',
      project: 'app',
      owner: lease.owner,
      lease,
    })

    // Releasing standalone pipeline_ephemeral worktree removes directory and deletes temporary branch.
    const released = await releaseCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'aa000001',
      lease,
    })
    expect(released).toMatchObject({ pooled: false, destroyed: true, branchDeleted: true, retainedBranch: null })
    expect(existsSync(prepared.path)).toBe(false)
    expect(git(checkout, 'branch', '--list', 'wrenyard/aa000001')).toBe('')
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(integrationHead)
  })

  it('protects external standalone worktrees from mergeWorktree and rebaseWorktree', async () => {
    const plan = await planWorktreeCheckout(manager, 'app', { mode: 'branch', branch: 'integration' })
    const lease = makeLease({
      lease_id: 'lease-cli-ext',
      owner: { kind: 'cli' },
      branch: 'integration',
      branch_ownership: 'external',
      base_sha: plan.kind === 'existing' ? plan.expectedHead : '',
    })
    const prepared = await prepareCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'ee000001',
      plan,
      lease,
      pooled: false,
    })

    await expect(manager.mergeWorktree('app', 'ee000001')).resolves.toMatchObject({
      merged: false,
      reason: 'external_branch_protected',
    })
    await expect(manager.rebaseWorktree('app', 'ee000001')).resolves.toMatchObject({
      rebased: false,
      reason: 'external_branch_protected',
    })

    await releaseCheckoutWorktree(manager, { project: 'app', worktreeId: 'ee000001', lease })
    expect(existsSync(prepared.path)).toBe(false)
    expect(git(checkout, 'branch', '--list', 'integration').trim()).toBe('integration')
  })
})

describe('external branch occupancy rejection and Router delivery mutex (ST-3)', () => {
  it('enforces branch_not_found, branch_in_use, and branch_recovery_required without --ignore-other-worktrees or -B', async () => {
    const gitCalls: (readonly string[])[] = []
    const realRunGit = gitModule.runGit
    vi.spyOn(gitModule, 'runGit').mockImplementation((cwd, args, opts) => {
      gitCalls.push([...args])
      return realRunGit(cwd, args, opts)
    })

    // 1. Missing branch -> branch_not_found
    await expect(planWorktreeCheckout(manager, 'app', { mode: 'branch', branch: 'nonexistent' }))
      .rejects.toMatchObject({ code: 'branch_not_found' })
    await expect(assertExternalBranchAvailable(manager, 'app', checkout, 'nonexistent'))
      .rejects.toMatchObject({ code: 'branch_not_found' })

    // 2. Main checkout holds `main` -> branch_in_use
    const mainPlan = await planWorktreeCheckout(manager, 'app', { mode: 'branch', branch: 'main' })
    await expect(prepareCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'bb000001',
      plan: mainPlan,
      lease: makeLease({
        lease_id: 'lease-main',
        owner: { kind: 'pipeline', run_id: 'r1', pipeline_id: 'p1' },
        branch: 'main',
        branch_ownership: 'external',
        base_sha: mainPlan.kind === 'existing' ? mainPlan.expectedHead : '',
      }),
    })).rejects.toMatchObject({ code: 'branch_in_use' })

    // 3. Manual worktree holds `integration` (normal, locked, and mid-rebase) -> branch_in_use
    const manualPath = join(root, 'manual-wt')
    git(checkout, 'worktree', 'add', '-q', manualPath, 'integration')
    await expect(assertExternalBranchAvailable(manager, 'app', checkout, 'integration'))
      .rejects.toMatchObject({ code: 'branch_in_use' })

    git(checkout, 'worktree', 'lock', manualPath)
    await expect(assertExternalBranchAvailable(manager, 'app', checkout, 'integration'))
      .rejects.toMatchObject({ code: 'branch_in_use' })
    git(checkout, 'worktree', 'unlock', manualPath)

    // Simulate a mid-rebase worktree (detached HEAD + rebase-merge/head-name).
    const integrationHead = git(checkout, 'rev-parse', 'refs/heads/integration')
    git(manualPath, 'checkout', '--detach', integrationHead)
    const manualGitDir = git(manualPath, 'rev-parse', '--absolute-git-dir')
    mkdirSync(join(manualGitDir, 'rebase-merge'), { recursive: true })
    writeFileSync(join(manualGitDir, 'rebase-merge', 'head-name'), 'refs/heads/integration\n')
    writeFileSync(join(manualGitDir, 'rebase-merge', 'orig-head'), `${integrationHead}\n`)
    await expect(assertExternalBranchAvailable(manager, 'app', checkout, 'integration'))
      .rejects.toMatchObject({ code: 'branch_in_use' })
    rmSync(join(manualGitDir, 'rebase-merge'), { recursive: true, force: true })
    git(checkout, 'worktree', 'remove', '--force', manualPath)

    // 4. Interrupted pool slot still attached to `integration`:
    //    - dirty -> branch_recovery_required
    //    - clean -> safely parked to wrenyard/pool/<slotId> and recovered
    const intPlan = await planWorktreeCheckout(manager, 'app', { mode: 'branch', branch: 'integration' })
    const crashedLease = makeLease({
      lease_id: 'lease-crashed',
      owner: { kind: 'pipeline', run_id: 'run-crashed', pipeline_id: 'ci' },
      branch: 'integration',
      branch_ownership: 'external',
      base_sha: integrationHead,
      pid: 999_999,
    })
    const slotPrepared = await prepareCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'cc000001',
      plan: intPlan,
      lease: crashedLease,
      pooled: true,
    })
    // Simulate daemon crash (in-memory registry cleared, process dead, slot left dirty on disk).
    branchOccupancyRegistry.clear()
    writeFileSync(join(slotPrepared.path, 'dirty.txt'), 'interrupted output\n')

    await expect(assertExternalBranchAvailable(manager, 'app', checkout, 'integration', {
      leaseId: 'lease-next',
      isProcessAlive: () => false,
    })).rejects.toMatchObject({ code: 'branch_recovery_required' })
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(integrationHead)

    // Clean the interrupted slot so safe recovery detaches it onto wrenyard/pool/cc000001.
    rmSync(join(slotPrepared.path, 'dirty.txt'))
    const recovered = await assertExternalBranchAvailable(manager, 'app', checkout, 'integration', {
      leaseId: 'lease-next',
      isProcessAlive: () => false,
    })
    expect(recovered.recoveredSlots).toEqual(['cc000001'])
    expect(git(slotPrepared.path, 'branch', '--show-current')).toBe('wrenyard/pool/cc000001')
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(integrationHead)

    // 5. Never passed --ignore-other-worktrees or -B in any Git call.
    expect(gitCalls.some(args => args.includes('--ignore-other-worktrees'))).toBe(false)
    expect(gitCalls.some(args => args.includes('-B'))).toBe(false)
  })

  it('defers Router probeCheckoutReady, openIntegration.apply, and TicketDelivery while external branch is occupied, then delivers after release', async () => {
    const integrationHead = git(checkout, 'rev-parse', 'refs/heads/integration')

    // Prepare a Ticket candidate targeting `integration`.
    const ticketWorktreeId = 'dd110001'
    const ticketBranch = `wrenyard/${ticketWorktreeId}`
    const ticketPrepared = await prepareWorktree(manager, 'app', ticketWorktreeId, ticketBranch, false, false, undefined, 'integration')
    writeFileSync(join(ticketPrepared.path, 'delivered.txt'), 'ticket work\n')
    const candidateSha = commit(ticketPrepared.path, 'feat: deliver to integration', 'delivered.txt')

    // Pipeline checks out `integration` directly (external ownership) in a pool slot.
    const extPlan = await planWorktreeCheckout(manager, 'app', { mode: 'branch', branch: 'integration' })
    const extLease = makeLease({
      lease_id: 'lease-ext-ci',
      owner: { kind: 'pipeline', run_id: 'run-ext-1', pipeline_id: 'deploy-check' },
      branch: 'integration',
      branch_ownership: 'external',
      base_sha: integrationHead,
    })
    const ciWorktree = await prepareCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'cc110001',
      plan: extPlan,
      lease: extLease,
      pooled: true,
    })

    // While occupied: probeCheckoutReady returns { ready: false, reason: 'branch_busy' }.
    expect(await probeCheckoutReady(workspace, 'app', 'integration', ['delivered.txt'])).toEqual({
      ready: false,
      reason: 'branch_busy',
    })

    // While occupied: openIntegration.apply throws BranchBusyError (delivery_deferred / branch_busy)
    // and NEVER executes `git merge --ff-only` into the running CI worktree.
    const mergeCalls: (readonly string[])[] = []
    const realRunGit = gitModule.runGit
    const spy = vi.spyOn(gitModule, 'runGit').mockImplementation((cwd, args, opts) => {
      if (args.includes('merge') && args.includes('--ff-only')) mergeCalls.push([...args])
      return realRunGit(cwd, args, opts)
    })

    const integration = await openIntegration(workspace, 'app', ticketPrepared.path, () => {}, undefined, 'integration')
    await expect(integration.apply(candidateSha, integrationHead, ticketBranch)).rejects.toSatisfy((error: unknown) =>
      error instanceof BranchBusyError && error.code === 'delivery_deferred' && error.reason === 'branch_busy')
    expect(mergeCalls).toEqual([])
    expect(git(ciWorktree.path, 'rev-parse', 'HEAD')).toBe(integrationHead)
    expect(existsSync(join(ciWorktree.path, 'delivered.txt'))).toBe(false)

    // Even if in-memory occupancy is cleared (simulated restart), persisted WorktreeLease still defers delivery.
    branchOccupancyRegistry.clear()
    expect(await probeCheckoutReady(workspace, 'app', 'integration', ['delivered.txt'])).toEqual({
      ready: false,
      reason: 'branch_busy',
    })
    await expect(integration.apply(candidateSha, integrationHead, ticketBranch)).rejects.toMatchObject({
      code: 'delivery_deferred',
      reason: 'branch_busy',
    })
    expect(mergeCalls).toEqual([])

    // Full TicketDelivery also defers cleanly without failing the ticket or mutating `integration`.
    const createdTicket = await TicketBoard.mutateAsync(workspace, board => {
      const created = board.create({
        title: 'Deliver to integration branch',
        project: 'app',
        status: 'todo',
        deliver_to: 'integration',
      })
      board.claim(created.key, { todo_id: ticketWorktreeId, worktree_id: ticketWorktreeId, branch: ticketBranch })
      return board.view(created.key)
    })
    const delivery = new TicketDelivery(workspace, manager, new RouterStateStore(workspace))
    await expect(delivery.deliver(createdTicket.key, { actor: 'local' })).rejects.toMatchObject({
      code: 'delivery_deferred',
      reason: 'branch_busy',
    })
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(integrationHead)
    spy.mockRestore()

    // Release the external checkout -> pool slot parks on wrenyard/pool/cc110001 and `integration` is preserved.
    const released = await releaseCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'cc110001',
      lease: extLease,
    })
    expect(released).toMatchObject({
      pooled: true,
      destroyed: false,
      parkingBranch: 'wrenyard/pool/cc110001',
      branchDeleted: false,
      retainedBranch: 'integration',
    })
    expect(git(ciWorktree.path, 'branch', '--show-current')).toBe('wrenyard/pool/cc110001')
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(integrationHead)

    // After release: probeCheckoutReady succeeds and TicketDelivery completes fast-forward delivery.
    expect(await probeCheckoutReady(workspace, 'app', 'integration', ['delivered.txt'])).toEqual({ ready: true })
    const delivered = await delivery.deliver(createdTicket.key, { actor: 'local' })
    expect(delivered.status).toBe('done')
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(candidateSha)
  })

  it('never deletes an external branch if checkout preparation fails midway and rolls back', async () => {
    const integrationHead = git(checkout, 'rev-parse', 'refs/heads/integration')
    const extPlan = await planWorktreeCheckout(manager, 'app', { mode: 'branch', branch: 'integration' })
    const extLease = makeLease({
      lease_id: 'lease-rollback-ext',
      owner: { kind: 'pipeline', run_id: 'run-fail', pipeline_id: 'ci' },
      branch: 'integration',
      branch_ownership: 'external',
      base_sha: integrationHead,
    })

    vi.spyOn(manager, 'updateWorktreeSubmodules').mockRejectedValueOnce(new Error('simulated failure after worktree add'))
    await expect(prepareCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'ff000001',
      plan: extPlan,
      lease: extLease,
      pooled: false,
    })).rejects.toThrow('simulated failure after worktree add')

    // External branch still exists at its original SHA, and occupancy was released.
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(integrationHead)
    expect(branchOccupancyRegistry.list()).toEqual([])
    expect(existsSync(manager.worktreePath('ff000001', 'app'))).toBe(false)
    expect(existsSync(join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR, 'ff000001.json'))).toBe(false)
  })

  it('allows Router delivery to ref base branch while ref-mode checkout runs on its immutable baseSha snapshot', async () => {
    const integrationHead = git(checkout, 'rev-parse', 'refs/heads/integration')
    const refPlan = await planWorktreeCheckout(manager, 'app', {
      mode: 'ref',
      branch: 'wrenyard/aa220001',
      ref: 'integration',
    })
    const refLease = makeLease({
      lease_id: 'lease-ref-concurrent',
      owner: { kind: 'pipeline', run_id: 'run-ref', pipeline_id: 'ci' },
      branch: 'wrenyard/aa220001',
      branch_ownership: 'pipeline_ephemeral',
      base_sha: integrationHead,
    })
    const refCheckout = await prepareCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'cc220001',
      plan: refPlan,
      lease: refLease,
      pooled: true,
    })

    // `ref` mode does not occupy `integration`: Router probe and fast-forward delivery proceed cleanly.
    expect(await probeCheckoutReady(workspace, 'app', 'integration', ['concurrent.txt'])).toEqual({ ready: true })

    const ticketId = 'dd220001'
    const ticketBranch = `wrenyard/${ticketId}`
    const ticketTree = await prepareWorktree(manager, 'app', ticketId, ticketBranch, false, false, undefined, 'integration')
    writeFileSync(join(ticketTree.path, 'concurrent.txt'), 'delivered concurrently\n')
    const candidateSha = commit(ticketTree.path, 'feat: concurrent delivery', 'concurrent.txt')

    const integration = await openIntegration(workspace, 'app', ticketTree.path, () => {}, undefined, 'integration')
    await integration.apply(candidateSha, integrationHead, ticketBranch)
    expect(git(checkout, 'rev-parse', 'refs/heads/integration')).toBe(candidateSha)
    // The ref-mode checkout stays untouched on its original snapshot SHA.
    expect(git(refCheckout.path, 'rev-parse', 'HEAD')).toBe(integrationHead)
  })
})

describe('pool parking branch wrenyard/pool/<slotId> and safe release cleanup (ST-4)', () => {
  it('parks pool slot on wrenyard/pool/<slotId>, atomically deletes pipeline_ephemeral branches, retains unmerged ticket_managed branches, and removes parking branch on slot destroy', async () => {
    const mainHead = git(checkout, 'rev-parse', 'refs/heads/main')

    // 1. Pipeline ephemeral run on pool slot -> releases to wrenyard/pool/<slotId> and deletes ephemeral branch.
    const ephPlan = await planWorktreeCheckout(manager, 'app', { mode: 'default', branch: 'wrenyard/ep000001' })
    const ephLease = makeLease({
      lease_id: 'lease-eph-1',
      owner: { kind: 'pipeline', run_id: 'run-eph-1', pipeline_id: 'lint' },
      branch: 'wrenyard/ep000001',
      branch_ownership: 'pipeline_ephemeral',
      base_sha: mainHead,
    })
    const slotWorktree = await prepareCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'aa990001',
      plan: ephPlan,
      lease: ephLease,
      pooled: true,
    })
    // Simulate script producing an extra temporary commit during the ephemeral run.
    writeFileSync(join(slotWorktree.path, 'ephemeral-artifact.txt'), 'temp\n')
    commit(slotWorktree.path, 'chore: temporary build output', 'ephemeral-artifact.txt')

    const ephRelease = await releaseCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'aa990001',
      lease: ephLease,
    })
    expect(ephRelease).toMatchObject({
      pooled: true,
      destroyed: false,
      parkingBranch: poolParkingBranch('aa990001'),
      branchDeleted: true,
      retainedBranch: null,
    })
    expect(ephRelease.warning).toMatch(/additional commits/u)
    expect(git(slotWorktree.path, 'branch', '--show-current')).toBe('wrenyard/pool/aa990001')
    expect(git(checkout, 'branch', '--list', 'wrenyard/ep000001')).toBe('')
    const idleSlot = await manager.readPoolSlotAsync('aa990001')
    expect(idleSlot && isPoolSlotOccupied(idleSlot)).toBe(false)
    expect(idleSlot?.parking_branch).toBe('wrenyard/pool/aa990001')

    // 2. Atomic expected-SHA guard prevents blind deletion when an ephemeral branch moved unexpectedly.
    git(checkout, 'branch', 'wrenyard/ep000002', mainHead)
    const mismatched = await deleteEphemeralBranch(checkout, 'wrenyard/ep000002', 'pipeline_ephemeral', {
      expectedSha: '1'.repeat(40),
    })
    expect(mismatched).toMatchObject({ deleted: false, reason: 'sha_mismatch' })
    expect(git(checkout, 'branch', '--list', 'wrenyard/ep000002').trim()).toBe('wrenyard/ep000002')
    const matched = await deleteEphemeralBranch(checkout, 'wrenyard/ep000002', 'pipeline_ephemeral', {
      expectedSha: mainHead,
    })
    expect(matched).toMatchObject({ deleted: true })
    expect(git(checkout, 'branch', '--list', 'wrenyard/ep000002')).toBe('')

    // 3. Reusing the parked pool slot for a ticket_managed branch preserves retainWorktreeBranch protection.
    const ticketPlan = await planWorktreeCheckout(manager, 'app', { mode: 'default', branch: 'wrenyard/tk000001' })
    const ticketLease = makeLease({
      lease_id: 'lease-ticket-1',
      owner: { kind: 'ticket', ticket: 'APP-7', todo_id: '11223344' },
      branch: 'wrenyard/tk000001',
      branch_ownership: 'ticket_managed',
      base_sha: mainHead,
    })
    const reused = await prepareCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'aa990001',
      plan: ticketPlan,
      lease: ticketLease,
      pooled: true,
    })
    expect(reused.created).toBe(false)
    expect(git(reused.path, 'branch', '--show-current')).toBe('wrenyard/tk000001')
    writeFileSync(join(reused.path, 'unmerged-work.txt'), 'keep my commits\n')
    const unmergedSha = commit(reused.path, 'feat: unmerged ticket work', 'unmerged-work.txt')

    const ticketRelease = await releaseCheckoutWorktree(manager, {
      project: 'app',
      worktreeId: 'aa990001',
      lease: ticketLease,
      mergedBranch: 'main',
    })
    expect(ticketRelease).toMatchObject({
      pooled: true,
      destroyed: false,
      parkingBranch: 'wrenyard/pool/aa990001',
      branchDeleted: false,
      retainedBranch: 'wrenyard/tk000001',
    })
    // Unmerged ticket branch is strictly preserved by retainWorktreeBranch.
    expect(git(checkout, 'rev-parse', 'refs/heads/wrenyard/tk000001')).toBe(unmergedSha)
    expect(git(reused.path, 'branch', '--show-current')).toBe('wrenyard/pool/aa990001')

    // 4. Parking is idempotent and destroying the pool slot removes its parking branch too.
    const slotAfterRelease = (await manager.readPoolSlotAsync('aa990001'))!
    const reparked = await parkPoolSlot(manager, slotAfterRelease, { checkout })
    expect(reparked.parkingBranch).toBe('wrenyard/pool/aa990001')

    await manager.destroyPoolSlot(slotAfterRelease)
    expect(existsSync(reused.path)).toBe(false)
    expect(git(checkout, 'branch', '--list', 'wrenyard/pool/aa990001')).toBe('')
    // Unmerged ticket branch is still untouched after slot destruction.
    expect(git(checkout, 'rev-parse', 'refs/heads/wrenyard/tk000001')).toBe(unmergedSha)
  })
})
