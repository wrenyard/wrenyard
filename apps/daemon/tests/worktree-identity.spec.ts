import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { preflightWorktree, prepareWorktree } from '../lib/core/project/worktree-driver.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd()
}

function createProject(root: string, workspace: string, name: string, identity?: { name: string; email: string }): string {
  const checkout = join(root, name)
  git(root, 'init', '-qb', 'main', checkout)
  if (identity) {
    git(checkout, 'config', '--local', 'user.name', identity.name)
    git(checkout, 'config', '--local', 'user.email', identity.email)
  }
  writeFileSync(join(checkout, 'tracked.txt'), 'initial\n')
  git(checkout, 'add', 'tracked.txt')
  git(
    checkout,
    '-c', `user.name=${identity?.name ?? 'Seed Author'}`,
    '-c', `user.email=${identity?.email ?? 'seed@example.org'}`,
    'commit', '-qm', 'chore: initial commit',
  )
  const dir = join(workspace, 'projects', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${name}.fmproj`),
    JSON.stringify({
      name,
      description: 'Identity inheritance fixture',
      hosts: { [hostname()]: checkout },
      git: { remote: checkout, default_branch: 'main' },
    }),
  )
  return checkout
}

describe('worktree Git identity inheritance', () => {
  let root: string
  let workspace: string
  let stateRoot: string

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-identity-')))
    workspace = join(root, 'workspace')
    stateRoot = join(root, 'state')
    mkdirSync(workspace, { recursive: true })
    vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
    invalidateProjectCache()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    invalidateProjectCache()
    rmSync(root, { recursive: true, force: true })
  })

  it('preserves repository user.name and non-noreply user.email when preparing a worktree', async () => {
    const checkout = createProject(root, workspace, 'app', {
      name: 'Alice Example',
      email: 'alice@example.com',
    })
    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot })
    const prepared = await prepareWorktree(manager, 'app', 'aa000001', 'wrenyard/aa000001', false)

    expect(git(prepared.path, 'config', '--get', 'user.name')).toBe('Alice Example')
    expect(git(prepared.path, 'config', '--get', 'user.email')).toBe('alice@example.com')
    expect(() => git(checkout, 'config', '--local', '--get', 'extensions.worktreeConfig')).toThrow()

    writeFileSync(join(prepared.path, 'tracked.txt'), 'updated\n')
    git(prepared.path, 'add', 'tracked.txt')
    git(prepared.path, 'commit', '-qm', 'feat: keep author identity')
    expect(git(prepared.path, 'show', '-s', '--format=%an|%ae|%cn|%ce', 'HEAD'))
      .toBe('Alice Example|alice@example.com|Alice Example|alice@example.com')
  })

  it('preserves repository identity when synchronizing a borrowed pool slot', async () => {
    createProject(root, workspace, 'pool-app', {
      name: 'Bob Example',
      email: 'bob@example.org',
    })
    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot })
    const occupant = {
      ticket: 'APP-1',
      todo_id: 'bb000001',
      branch: 'wrenyard/bb000001',
      since: new Date().toISOString(),
    }
    await manager.reservePoolSlot('pool-app', occupant.todo_id, occupant)
    await manager.createWorktree('pool-app', occupant.branch, {
      id: occupant.todo_id,
      startRef: 'refs/heads/main',
      occupant,
    })

    const prepared = await prepareWorktree(
      manager,
      'pool-app',
      occupant.todo_id,
      occupant.branch,
      false,
      false,
      occupant,
    )
    expect(prepared.created).toBe(false)
    expect(git(prepared.path, 'config', '--get', 'user.name')).toBe('Bob Example')
    expect(git(prepared.path, 'config', '--get', 'user.email')).toBe('bob@example.org')
  })

  it('preserves repository identity when preflightWorktree rebuilds a damaged worktree', async () => {
    createProject(root, workspace, 'recover-app', {
      name: 'Carol Example',
      email: 'carol@example.net',
    })
    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot })
    const prepared = await prepareWorktree(manager, 'recover-app', 'cc000001', 'wrenyard/cc000001', false)
    writeFileSync(join(prepared.path, 'tracked.txt'), 'candidate\n')
    git(prepared.path, 'add', 'tracked.txt')
    git(prepared.path, 'commit', '-qm', 'feat: candidate commit')
    const candidate = git(prepared.path, 'rev-parse', 'HEAD')

    rmSync(join(prepared.path, '.git'), { force: true })

    const now = new Date().toISOString()
    const todo: RuntimeTodoRecord = {
      id: 'cc000001',
      ticket_key: 'REC-1',
      project: 'recover-app',
      status: 'in_progress',
      attempt: 1,
      worktree_id: 'cc000001',
      worktree_path: prepared.path,
      branch: 'wrenyard/cc000001',
      base_sha: prepared.base_sha,
      candidate_commit: candidate,
      verified_commit: null,
      merged_commit: null,
      error: null,
      blocked_reason: null,
      created_at: now,
      updated_at: now,
      worker: {
        client: 'pi',
        model: 'stub/worker',
        reasoning_effort: 'medium',
        pid: null,
        started_at: now,
        finished_at: null,
        exit_code: null,
        events_log: 'events.jsonl',
        result_file: 'result.json',
      },
    }

    await preflightWorktree(manager, todo, candidate)
    expect(git(prepared.path, 'config', '--get', 'user.name')).toBe('Carol Example')
    expect(git(prepared.path, 'config', '--get', 'user.email')).toBe('carol@example.net')
  })

  it('inherits user global Git identity without rewriting to Wrenyard when repo config is unset', async () => {
    const globalConfig = join(root, 'global.gitconfig')
    writeFileSync(globalConfig, '[user]\n\tname = Global Maintainer\n\temail = maintainer@example.com\n')
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig)
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')

    createProject(root, workspace, 'global-app')
    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot })
    const prepared = await prepareWorktree(manager, 'global-app', 'dd000001', 'wrenyard/dd000001', false)

    expect(git(prepared.path, 'config', '--get', 'user.name')).toBe('Global Maintainer')
    expect(git(prepared.path, 'config', '--get', 'user.email')).toBe('maintainer@example.com')
  })
})
