import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INVALID_PARAMS } from '@wrenyard/protocol/common'
import { BranchOccupancyRegistry } from '../lib/core/project/branch-occupancy.mts'
import { WorktreeLeaseCoordinator } from '../lib/core/project/lease-coordinator.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { nativeCowPlatform } from '../lib/core/project/worktree-cow.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { runGit } from '../lib/core/vcs/git.mts'
import { parseMethodParams, parseMethodResult } from '../lib/protocol/validate.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { registerProject } from './worktree-git-fixture.ts'

const cleanupWorktreeProcesses = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../lib/core/resources/worktree-processes.mts', () => ({ cleanupWorktreeProcesses }))
vi.mock('../lib/core/vcs/git.mts', () => ({
  runGit: vi.fn(),
}))

let root: string
let workspace: string
let checkout: string
let state: string
let occupancy: BranchOccupancyRegistry
let rpc: RpcRouter
let manager: ProjectManager
let coordinator: WorktreeLeaseCoordinator

const success = (stdout = '') => ({ code: 0, stdout, stderr: '' })
const failure = (stderr = 'git error') => ({ code: 1, stdout: '', stderr })
const mainSha = '1'.repeat(40)
const integrationSha = '2'.repeat(40)

function metadataPath(id: string): string {
  return join(state, 'worktrees', WORKTREE_METADATA_DIR, `${id}.json`)
}

function worktreePath(id: string): string {
  return join(state, 'worktrees', id)
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'rpc-schema-guards-')))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  state = join(root, 'state')
  await mkdir(join(checkout, '.git'), { recursive: true })
  await mkdir(join(state, 'worktrees', WORKTREE_METADATA_DIR), { recursive: true })
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  invalidateProjectCache()
  registerProject(workspace, 'app', checkout, { git: { default_branch: 'main' } })
  registerProject(workspace, 'other', checkout, { git: { default_branch: 'main' } })
  invalidateProjectCache()

  occupancy = new BranchOccupancyRegistry()
  manager = new ProjectManager({
    workspaceRoot: workspace,
    stateRoot: state,
    readWorktreeConfig: () => undefined,
    cow: {
      platform: { ...nativeCowPlatform, platform: 'darwin', deviceId: () => 1, mountType: () => undefined },
      run: async () => { throw new Error('Unexpected native copy command') },
      log: () => {},
    },
  })
  coordinator = new WorktreeLeaseCoordinator({
    manager,
    occupancy,
    log: () => {},
  })
  rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot: workspace, leaseCoordinator: coordinator }, manager)
  vi.mocked(runGit).mockReset()
})

afterEach(async () => {
  occupancy.clear()
  invalidateProjectCache()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

describe('ST-3: RPC runtime JSON Schema strictness for project.worktree.*', () => {
  it('accepts valid project.worktree.create params and rejects unknown fields or mutually exclusive ref+branch', () => {
    expect(parseMethodParams('project.worktree.create', { project: 'app' })).toEqual({ project: 'app' })
    expect(parseMethodParams('project.worktree.create', { project: 'app', worktree_id: 'aa000001' })).toEqual({
      project: 'app',
      worktree_id: 'aa000001',
    })
    expect(parseMethodParams('project.worktree.create', { project: 'app', ref: 'integration' })).toEqual({
      project: 'app',
      ref: 'integration',
    })
    expect(parseMethodParams('project.worktree.create', { project: 'app', branch: 'integration' })).toEqual({
      project: 'app',
      branch: 'integration',
    })
    expect(parseMethodParams('project.worktree.create', { project: 'app', branch: 'wrenyard/legacy-review' })).toEqual({
      project: 'app',
      branch: 'wrenyard/legacy-review',
    })

    // Mutual exclusion: ref + branch must fail at runtime schema validation.
    expect(() => parseMethodParams('project.worktree.create', {
      project: 'app',
      ref: 'main',
      branch: 'integration',
    })).toThrow(/Invalid params/u)

    // Unknown fields must be strictly rejected (no additionalProperties: true).
    for (const invalid of [
      { project: 'app', pool: 1 },
      { project: 'app', detached_head: true },
      { project: 'app', unknownField: 'ignored-no-more' },
      { project: 'app', ref: '' },
      { project: 'app', branch: '' },
      { project: '' },
    ]) {
      expect(() => parseMethodParams('project.worktree.create', invalid)).toThrow()
    }
  })

  it('strictly rejects unknown fields on remove, merge, rebase, and create result schema', async () => {
    await expect(rpc.invoke('project.worktree.create', { project: 'app', ref: 'main', branch: 'integration' } as never))
      .rejects.toMatchObject({ code: INVALID_PARAMS.code })
    await expect(rpc.invoke('project.worktree.create', { project: 'app', extra: true } as never))
      .rejects.toMatchObject({ code: INVALID_PARAMS.code })
    await expect(rpc.invoke('project.worktree.remove', { worktree_id: 'aa000001', force: true } as never))
      .rejects.toMatchObject({ code: INVALID_PARAMS.code })
    await expect(rpc.invoke('project.worktree.merge', { project: 'app', worktree_id: 'aa000001', force: true } as never))
      .rejects.toMatchObject({ code: INVALID_PARAMS.code })
    await expect(rpc.invoke('project.worktree.rebase', { project: 'app', worktree_id: 'aa000001', extra: 1 } as never))
      .rejects.toMatchObject({ code: INVALID_PARAMS.code })

    expect(parseMethodResult('project.worktree.create', {
      project: 'app',
      worktree_id: 'aa000001',
      path: '/tmp/wt',
      branch: 'wrenyard/aa000001',
      ref: 'main',
      branch_ownership: 'cli_managed',
      cow: false,
      lfs_cow: false,
      prewarmed: [],
    })).toMatchObject({ branch_ownership: 'cli_managed', ref: 'main' })

    expect(() => parseMethodResult('project.worktree.create', {
      project: 'app',
      worktree_id: 'aa000001',
      path: '/tmp/wt',
      branch: 'integration',
      branch_ownership: 'pipeline_ephemeral',
      cow: false,
      lfs_cow: false,
      prewarmed: [],
    })).toThrow()

    expect(() => parseMethodResult('project.worktree.create', {
      project: 'app',
      worktree_id: 'aa000001',
      path: '/tmp/wt',
      branch: 'integration',
      extra: 'disallowed',
      cow: false,
      lfs_cow: false,
      prewarmed: [],
    })).toThrow()
  })
})

describe('ST-3: default branch resolution, ID collision avoidance, and external branch guards (L1/L2)', () => {
  it('fails default create with branch_not_found when default_branch/main is missing instead of falling back to HEAD', async () => {
    vi.mocked(runGit).mockImplementation(async (_cwd, args) => {
      if (args.join(' ') === 'rev-parse --show-toplevel') return success(`${checkout}\n`)
      if (args[0] === 'for-each-ref') return success('')
      throw new Error(`Unexpected Git call: ${args.join(' ')}`)
    })

    await expect(rpc.invoke('project.worktree.create', { project: 'app', worktree_id: 'aa000010' }))
      .rejects.toMatchObject({ data: { code: 'branch_not_found' } })
  })

  it('skips random worktree IDs that collide with existing refs/heads/wrenyard/<id>', async () => {
    const generatedIds = ['deadbeef', 'cafebabe']
    let nextIdx = 0
    const customManager = new ProjectManager({
      workspaceRoot: workspace,
      stateRoot: state,
      readWorktreeConfig: () => undefined,
      idGenerator: () => generatedIds[nextIdx++] ?? 'ffffffff',
    })
    vi.mocked(runGit).mockImplementation(async (_cwd, args) => {
      if (args[0] === 'for-each-ref' && args.at(-1) === 'refs/heads/wrenyard/deadbeef') {
        return success(`refs/heads/wrenyard/deadbeef\0${mainSha}\0\0`)
      }
      if (args[0] === 'for-each-ref' && args.at(-1) === 'refs/heads/wrenyard/cafebabe') {
        return success('')
      }
      throw new Error(`Unexpected Git call: ${args.join(' ')}`)
    })

    await expect(customManager.allocateUniqueWorktreeId('app', checkout)).resolves.toBe('cafebabe')
  })

  it('rejects external branch worktrees in merge, rebase, and TicketBoard binding', async () => {
    const id = 'ee000001'
    const wtDir = worktreePath(id)
    await mkdir(wtDir, { recursive: true })
    await writeFile(join(wtDir, '.git'), 'gitdir: fixture\n')
    await writeFile(metadataPath(id), JSON.stringify({
      id,
      project: 'app',
      path: wtDir,
      generation: 1,
      owner: { kind: 'cli' },
      lease: {
        lease_id: 'lease-cli-ext-1',
        generation: 1,
        owner: { kind: 'cli' },
        branch: 'integration',
        branch_ownership: 'external',
        base_sha: integrationSha,
        phase: 'running',
        since: '2026-12-31T00:00:00.000Z',
      },
    }))

    await expect(rpc.invoke('project.worktree.merge', { project: 'app', worktree_id: id }))
      .resolves.toMatchObject({ merged: false, removed: false, reason: 'external_branch_protected' })
    await expect(rpc.invoke('project.worktree.rebase', { project: 'app', worktree_id: id }))
      .resolves.toMatchObject({ rebased: false, reason: 'external_branch_protected' })
    expect(vi.mocked(runGit)).not.toHaveBeenCalled()

    const ticketKey = TicketBoard.run(workspace, false, board => board.create({ title: 'Guard external', project: 'app' }).key)
    expect(() => TicketBoard.run(workspace, false, board => board.update(ticketKey, { worktree_id: id }, 'local')))
      .toThrow(/external branch/u)
    expect(() => TicketBoard.run(workspace, false, board => board.claim(ticketKey, {
      todo_id: '10000001',
      worktree_id: id,
      branch: 'integration',
    }))).toThrow(/external branch/u)
  })

  it('enforces project.worktree.remove guards: project mismatch, active pipeline/ticket, no --force hint, and branch-preserving cli+external removal', async () => {
    // 1. project mismatch refused
    const extId = 'ee000002'
    const extDir = worktreePath(extId)
    await mkdir(extDir, { recursive: true })
    await writeFile(join(extDir, '.git'), 'gitdir: fixture\n')
    const commonDir = await realpath(join(checkout, '.git'))
    occupancy.acquire({
      commonDir,
      branch: 'integration',
      worktreeId: extId,
      worktreePath: extDir,
      leaseId: 'lease-cli-ext-2',
      owner: { kind: 'cli' },
      branchOwnership: 'external',
      since: '2026-12-31T00:00:00.000Z',
    })
    await writeFile(metadataPath(extId), JSON.stringify({
      id: extId,
      project: 'app',
      path: extDir,
      generation: 1,
      owner: { kind: 'cli' },
      lease: {
        lease_id: 'lease-cli-ext-2',
        generation: 1,
        owner: { kind: 'cli' },
        branch: 'integration',
        branch_ownership: 'external',
        base_sha: integrationSha,
        phase: 'running',
        since: '2026-12-31T00:00:00.000Z',
      },
    }))

    await expect(rpc.invoke('project.worktree.remove', { worktree_id: extId, project: 'other' }))
      .rejects.toMatchObject({ data: { code: 'project_mismatch' } })

    // 2. active non-pooled pipeline lease refused
    const pipeId = 'pp000001'
    const pipeDir = worktreePath(pipeId)
    await mkdir(pipeDir, { recursive: true })
    await writeFile(join(pipeDir, '.git'), 'gitdir: fixture\n')
    await writeFile(metadataPath(pipeId), JSON.stringify({
      id: pipeId,
      project: 'app',
      path: pipeDir,
      generation: 1,
      owner: { kind: 'pipeline', run_id: 'run-active-1', pipeline_id: 'ci' },
      lease: {
        lease_id: 'lease-pipe-1',
        generation: 1,
        owner: { kind: 'pipeline', run_id: 'run-active-1', pipeline_id: 'ci' },
        branch: `wrenyard/${pipeId}`,
        branch_ownership: 'pipeline_ephemeral',
        base_sha: mainSha,
        phase: 'running',
        since: '2026-12-31T00:00:00.000Z',
      },
    }))
    await expect(rpc.invoke('project.worktree.remove', { worktree_id: pipeId, project: 'app' }))
      .rejects.toMatchObject({ data: { code: 'worktree_in_use' } })

    // 3. active non-pooled ticket binding refused
    const ticketWtId = 'tt000001'
    const ticketWtDir = worktreePath(ticketWtId)
    await mkdir(ticketWtDir, { recursive: true })
    await writeFile(join(ticketWtDir, '.git'), 'gitdir: fixture\n')
    await writeFile(metadataPath(ticketWtId), JSON.stringify({
      id: ticketWtId,
      project: 'app',
      path: ticketWtDir,
      generation: 1,
      owner: { kind: 'cli' },
    }))
    const ticketKey = TicketBoard.run(workspace, false, board => {
      const created = board.create({ title: 'Active bound ticket', project: 'app', status: 'todo' })
      board.move(created.key, 'in_progress', 'local')
      board.update(created.key, { worktree_id: ticketWtId }, 'local')
      return created.key
    })
    expect(ticketKey).toBeTruthy()
    await expect(rpc.invoke('project.worktree.remove', { worktree_id: ticketWtId, project: 'app' }))
      .rejects.toMatchObject({ data: { code: 'worktree_in_use' } })

    // 4. dirty worktree error message never mentions non-existent --force flag
    vi.mocked(runGit).mockImplementation(async (_cwd, args) => {
      if (args.includes('status')) return success(' M file.txt\n')
      return failure()
    })
    const dirtyRes = await rpc.invoke('project.worktree.remove', { worktree_id: extId, project: 'app' }) as {
      removed: boolean
      error?: string
    }
    expect(dirtyRes.removed).toBe(false)
    expect(dirtyRes.error).toBeTruthy()
    expect(dirtyRes.error).not.toContain('--force')

    // 5. clean cli+external removal deletes ONLY worktree directory & metadata, releases occupancy, NEVER deletes branch
    vi.mocked(runGit).mockReset()
    const gitCalls: (readonly string[])[] = []
    vi.mocked(runGit).mockImplementation(async (_cwd, args) => {
      gitCalls.push(args)
      if (args.includes('status')) return success('')
      if (args.join(' ') === `worktree remove --force ${extDir}`) {
        await rm(extDir, { recursive: true, force: true })
        return success('')
      }
      throw new Error(`Unexpected Git call: ${args.join(' ')}`)
    })

    const removed = await rpc.invoke('project.worktree.remove', { worktree_id: extId, project: 'app' }) as {
      removed: boolean
      project?: string
    }
    expect(removed).toMatchObject({ removed: true, project: 'app' })
    expect(occupancy.isOccupied(commonDir, 'integration')).toBe(false)
    expect(gitCalls.some(args => args[0] === 'branch' || args[0] === 'update-ref')).toBe(false)
    await expect(readFile(metadataPath(extId), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
