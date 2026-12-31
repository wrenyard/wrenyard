import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  handleProjectWorktreeCreate,
  handleProjectWorktreeList,
  handleProjectWorktreeRemove,
} from '../src/commands/project.mts'
import { runWrenyardCli } from '../src/index.mts'

const connect = vi.hoisted(() => vi.fn())
vi.mock('@wrenyard/daemon/control/ipc-client', () => ({ connectIpcWrenyardClient: connect }))

afterEach(() => {
  vi.restoreAllMocks()
  connect.mockReset()
})

function mockWorktreeClient(overrides: Partial<{
  list: ReturnType<typeof vi.fn>
  create: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
  merge: ReturnType<typeof vi.fn>
  rebase: ReturnType<typeof vi.fn>
}> = {}) {
  const worktree = {
    list: overrides.list ?? vi.fn(),
    create: overrides.create ?? vi.fn(),
    remove: overrides.remove ?? vi.fn(),
    merge: overrides.merge ?? vi.fn(),
    rebase: overrides.rebase ?? vi.fn(),
  }
  const close = vi.fn()
  connect.mockResolvedValue({ project: { worktree }, close })
  return { worktree, close }
}

describe('ST-1: wrenyard project worktree CLI flags and contracts', () => {
  it('omits the pool countdown even when an older daemon reports remaining days', async () => {
    const list = vi.fn(async () => [{ id: '00000001', pooled: true, state: 'occupied', ticket: 'APP-1', expires_in_days: 6 }])
    mockWorktreeClient({ list })
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await handleProjectWorktreeList(['app', '--config', 'test-config.json'])).toBe(0)
    expect(output).toHaveBeenCalledExactlyOnceWith('00000001  pooled  occupied  APP-1')
  })

  it('prints updated create and remove usage in --help without connecting to IPC', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await runWrenyardCli(['--help'])).toBe(0)
    expect(await runWrenyardCli(['project', 'worktree', 'create', '--help'])).toBe(0)
    expect(await runWrenyardCli(['project', 'worktree', 'remove', '--help'])).toBe(0)
    const rendered = out.mock.calls.flat().join('\n')
    expect(rendered).toContain('wrenyard project worktree create <project> [worktree_id] [--ref <localBranch> | --branch <localBranch>]')
    expect(rendered).toContain('wrenyard project worktree remove <worktree_id> [--project <project>]')
    expect(connect).not.toHaveBeenCalled()
  })

  it('forwards default, --ref, and --branch create modes with optional worktree_id to project.worktree.create', async () => {
    const create = vi.fn().mockImplementation(async (params: Record<string, unknown>) => ({
      project: params.project,
      worktree_id: params.worktree_id ?? 'a1b2c3d4',
      path: '/worktrees/a1b2c3d4',
      branch: params.branch ?? `wrenyard/${String(params.worktree_id ?? 'a1b2c3d4')}`,
      ...(params.ref ? { ref: params.ref } : {}),
      branch_ownership: params.branch ? 'external' : 'cli_managed',
      cow: false,
      lfs_cow: false,
      prewarmed: [],
    }))
    const { close } = mockWorktreeClient({ create })
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})

    // Default mode (no --ref / --branch)
    expect(await runWrenyardCli(['project', 'worktree', 'create', 'app', '--config', 'test.json', '--json'])).toBe(0)
    expect(create).toHaveBeenLastCalledWith({ project: 'app' })

    // Fixed id + --ref mode
    expect(await handleProjectWorktreeCreate(['app', 'aa001122', '--ref', 'release/v2', '--config', 'test.json'])).toBe(0)
    expect(create).toHaveBeenLastCalledWith({
      project: 'app',
      worktree_id: 'aa001122',
      ref: 'release/v2',
    })

    // External --branch mode without explicit worktree_id
    expect(await handleProjectWorktreeCreate(['app', '--branch', 'integration', '--config', 'test.json'])).toBe(0)
    expect(create).toHaveBeenLastCalledWith({
      project: 'app',
      branch: 'integration',
    })

    // External --branch mode with explicit worktree_id
    expect(await runWrenyardCli(['project', 'worktree', 'create', 'app', 'bb001122', '--branch', 'feature/demo', '--config', 'test.json'])).toBe(0)
    expect(create).toHaveBeenLastCalledWith({
      project: 'app',
      worktree_id: 'bb001122',
      branch: 'feature/demo',
    })

    expect(out).toHaveBeenCalledTimes(4)
    expect(close).toHaveBeenCalledTimes(4)
  })

  it.each([
    [['project', 'worktree', 'create']],
    [['project', 'worktree', 'create', 'app', 'id1', 'extra']],
    [['project', 'worktree', 'create', 'app', '--ref', 'main', '--branch', 'integration']],
    [['project', 'worktree', 'create', 'app', '--branch', 'wrenyard/custom']],
    [['project', 'worktree', 'create', 'app', '--branch', 'wrenyard/pool/00000001']],
    [['project', 'worktree', 'create', 'app', '--ref', 'origin/main']],
    [['project', 'worktree', 'create', 'app', '--ref', 'refs/heads/main']],
    [['project', 'worktree', 'create', 'app', '--ref', 'HEAD']],
    [['project', 'worktree', 'create', 'app', '--ref', 'HEAD~1']],
    [['project', 'worktree', 'create', 'app', '--ref', '']],
    [['project', 'worktree', 'create', 'app', '--ref', ' main ']],
    [['project', 'worktree', 'create', 'app', '--branch', 'origin/integration']],
    [['project', 'worktree', 'create', 'app', '--branch', 'refs/heads/integration']],
    [['project', 'worktree', 'create', 'app', '--branch', 'HEAD']],
    [['project', 'worktree', 'create', 'app', '--branch', 'HEAD~1']],
    [['project', 'worktree', 'create', 'app', '--branch', '']],
    [['project', 'worktree', 'create', 'app', '--branch', ' integration ']],
    [['project', 'worktree', 'create', 'app', '--pool', '1']],
    [['project', 'worktree', 'remove', 'a1b2c3d4', '--force']],
    [['project', 'worktree', 'remove', 'a1b2c3d4', '--project', '   ']],
  ])('rejects invalid CLI worktree args %j before connecting to IPC', async (argv) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await runWrenyardCli(argv)).toBe(1)
    expect(err).toHaveBeenCalled()
    expect(connect).not.toHaveBeenCalled()
  })

  it('forwards project.worktree.remove with optional --project and returns non-zero when removed is false', async () => {
    const remove = vi.fn()
      .mockResolvedValueOnce({ worktree_id: 'aa001122', removed: true, project: 'app', path: '/worktrees/aa001122' })
      .mockResolvedValueOnce({ worktree_id: 'aa001122', removed: false, project: 'app', error: 'Worktree contains modified files' })
    const { close } = mockWorktreeClient({ remove })
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})

    expect(await handleProjectWorktreeRemove(['aa001122', '--project', 'app', '--config', 'test.json'])).toBe(0)
    expect(remove).toHaveBeenNthCalledWith(1, { worktree_id: 'aa001122', project: 'app' })

    expect(await handleProjectWorktreeRemove(['aa001122', '--config', 'test.json'])).toBe(1)
    expect(remove).toHaveBeenNthCalledWith(2, { worktree_id: 'aa001122' })

    expect(out).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('forwards project.worktree.merge and rebase and returns non-zero when external branch protection refuses', async () => {
    const merge = vi.fn().mockResolvedValue({
      project: 'app',
      worktree_id: 'aa001122',
      merged: false,
      removed: false,
      reason: 'external_branch_protected',
      error: 'External branch cannot be merged automatically',
    })
    const rebase = vi.fn().mockResolvedValue({
      project: 'app',
      worktree_id: 'aa001122',
      rebased: false,
      reason: 'external_branch_protected',
      error: 'External branch cannot be rebased automatically',
    })
    mockWorktreeClient({ merge, rebase })
    vi.spyOn(console, 'log').mockImplementation(() => {})

    expect(await runWrenyardCli(['project', 'worktree', 'merge', 'app', 'aa001122', '--config', 'test.json'])).toBe(1)
    expect(merge).toHaveBeenCalledWith({ project: 'app', worktree_id: 'aa001122' })

    expect(await runWrenyardCli(['project', 'worktree', 'rebase', 'app', 'aa001122', '--config', 'test.json'])).toBe(1)
    expect(rebase).toHaveBeenCalledWith({ project: 'app', worktree_id: 'aa001122' })
  })
})
