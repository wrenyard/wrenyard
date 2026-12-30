import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { defaultCowRuntime, type CowRuntime } from '../lib/core/project/worktree-cow.mts'
import { cleanupWorktree, prepareWorktree, runLockedGit } from '../lib/core/project/worktree-driver.mts'
import { RouterStateStore } from '../lib/core/router/state-store.mts'
import { TicketDelivery } from '../lib/core/ticket/delivery.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import * as gitModule from '../lib/core/vcs/git.mts'
import { withCheckoutWorkersLimit } from '../lib/core/vcs/git-args.mts'
import { commit, git, initRepo, registerProject } from './worktree-git-fixture.ts'

let root: string
let workspace: string
let state: string
let checkout: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'git-workers-prepare-')))
  workspace = join(root, 'workspace')
  state = join(root, 'state')
  checkout = initRepo(root, 'checkout')
  mkdirSync(workspace, { recursive: true })
  vi.stubEnv('WRENYARD_STATE_HOME', state)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  invalidateProjectCache()
  rmSync(root, { recursive: true, force: true })
})

describe('managed Git checkout.workers cap', () => {
  it('injects -c checkout.workers=1 only when checkout.workers is not explicitly specified', () => {
    expect(withCheckoutWorkersLimit(['checkout', '--force', 'main'])).toEqual([
      '-c', 'checkout.workers=1', 'checkout', '--force', 'main',
    ])
    expect(withCheckoutWorkersLimit(['-c', 'core.fsmonitor=false', 'read-tree', '-m', 'HEAD'])).toEqual([
      '-c', 'checkout.workers=1', '-c', 'core.fsmonitor=false', 'read-tree', '-m', 'HEAD',
    ])
    expect(withCheckoutWorkersLimit(['commit', '-m', '-c checkout.workers=4'])).toEqual([
      '-c', 'checkout.workers=1', 'commit', '-m', '-c checkout.workers=4',
    ])

    // Explicit caller overrides in any supported Git CLI form are preserved without duplication.
    const explicitCases: readonly (readonly string[])[] = [
      ['-c', 'checkout.workers=4', 'checkout', 'main'],
      ['-c', 'Checkout.Workers=0', 'reset', '--hard'],
      ['-ccheckout.workers=2', 'checkout', 'main'],
      ['--config-env=checkout.workers=MY_WORKERS', 'checkout', 'main'],
      ['--config-env', 'checkout.workers=MY_WORKERS', 'checkout', 'main'],
      ['-C', '/repo', '-c', 'checkout.workers=3', 'rebase', 'main'],
    ]
    for (const args of explicitCases) {
      expect(withCheckoutWorkersLimit(args)).toBe(args)
    }
  })

  it('temporarily overrides checkout.workers=1 in runGit and runLockedGit without altering global .gitconfig', async () => {
    const globalConfig = join(root, 'gitconfig-global')
    writeFileSync(globalConfig, '[checkout]\n\tworkers = 8\n')
    const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig }

    // Outside managed Git calls, the isolated global config reports 8.
    expect(git(checkout, 'config', '--file', globalConfig, '--get', 'checkout.workers')).toBe('8')

    // Both default and batch-work runGit paths see checkout.workers=1.
    const plain = await gitModule.runGit(checkout, ['config', '--get', 'checkout.workers'], { env })
    expect(plain.code).toBe(0)
    expect(plain.stdout.trim()).toBe('1')

    const batch = await gitModule.runGit(checkout, ['config', '--get', 'checkout.workers'], { env, work: 'git' })
    expect(batch.code).toBe(0)
    expect(batch.stdout.trim()).toBe('1')

    // Explicit caller override still takes precedence.
    const overridden = await gitModule.runGit(checkout, ['-c', 'checkout.workers=4', 'config', '--get', 'checkout.workers'], { env, work: 'git' })
    expect(overridden.code).toBe(0)
    expect(overridden.stdout.trim()).toBe('4')

    // runLockedGit also injects -c checkout.workers=1 on its real execution path.
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig)
    const verifyScript = join(root, 'verify-locked-workers.txt')
    await runLockedGit(checkout, ['-c', `alias.check-workers=!git config --get checkout.workers > "${verifyScript}"`, 'check-workers'], () => {})
    expect(readFileSync(verifyScript, 'utf8').trim()).toBe('1')

    // The global config file remains completely untouched.
    expect(readFileSync(globalConfig, 'utf8')).toBe('[checkout]\n\tworkers = 8\n')
  })
})

describe('pool slot checkout and per-project prepareWorktree serialization', () => {
  it('switches a borrowed pool slot in one checkout pass without a preceding git reset --hard', async () => {
    registerProject(workspace, 'app', checkout, { worktree: { pool: 1 } })
    invalidateProjectCache()

    const id = 'aa112233'
    const firstOccupant = { ticket: 'APP-1', todo_id: '1111aaaa', branch: 'wrenyard/1111aaaa', since: new Date().toISOString() }
    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot: state, readWorktreeConfig: () => undefined })
    await manager.createWorktree('app', firstOccupant.branch, { id, startRef: 'refs/heads/main', occupant: firstOccupant })
    const slotPath = manager.worktreePath(id)

    // Leave tracked edits, untracked files, and leftover wrenyard metadata in the slot.
    writeFileSync(join(slotPath, 'tracked.txt'), 'dirty edit from previous occupant\n')
    writeFileSync(join(slotPath, 'scratch.txt'), 'untracked scratch\n')
    const gitDir = git(slotPath, 'rev-parse', '--absolute-git-dir')
    mkdirSync(join(gitDir, 'wrenyard'), { recursive: true })
    writeFileSync(join(gitDir, 'wrenyard', 'state.json'), '{}')

    // Advance the target branch so the next borrow moves HEAD to a new commit.
    writeFileSync(join(checkout, 'tracked.txt'), 'new target version\n')
    const nextTarget = commit(checkout, 'feat: advance target', 'tracked.txt')

    // Reassign the slot to the next occupant and observe every Git call made during prepareWorktree.
    const slot = manager.readPoolSlot(id)!
    const secondOccupant = { ticket: 'APP-2', todo_id: '2222bbbb', branch: 'wrenyard/2222bbbb', since: new Date().toISOString() }
    await manager.reservePoolSlot('app', id, secondOccupant, slot)

    const recordedArgs: (readonly string[])[] = []
    const actualRunGit = gitModule.runGit
    vi.spyOn(gitModule, 'runGit').mockImplementation((cwd, args, opts) => {
      recordedArgs.push([...args])
      return actualRunGit(cwd, args, opts)
    })

    const prepared = await prepareWorktree(manager, 'app', id, secondOccupant.branch, false, false, secondOccupant)
    expect(prepared).toMatchObject({ path: slotPath, branch: secondOccupant.branch, base_sha: nextTarget, created: false })
    expect(readFileSync(join(slotPath, 'tracked.txt'), 'utf8')).toBe('new target version\n')
    expect(existsSync(join(slotPath, 'scratch.txt'))).toBe(false)
    expect(existsSync(join(gitDir, 'wrenyard'))).toBe(false)
    expect(git(slotPath, 'status', '--porcelain', '-uall')).toBe('')

    // Exactly one checkout --force switches the slot; no redundant reset --hard runs before it.
    expect(recordedArgs.filter(args => args[0] === 'reset')).toEqual([])
    expect(recordedArgs.filter(args => args[0] === 'checkout')).toEqual([
      ['checkout', '--force', secondOccupant.branch],
    ])

    // Cleanup on a dirty canceled slot still detaches cleanly in a single checkout --force --detach without reset --hard.
    recordedArgs.length = 0
    writeFileSync(join(slotPath, 'tracked.txt'), 'dirty before cancel\n')
    const retainedDir = join(root, 'retained')
    await cleanupWorktree(manager, 'app', id, { branch: secondOccupant.branch, retainChangesAt: retainedDir })
    expect(recordedArgs.filter(args => args[0] === 'reset')).toEqual([])
    expect(recordedArgs.filter(args => args[0] === 'checkout')).toEqual([
      ['checkout', '--force', '--detach'],
    ])
    expect(git(slotPath, 'branch', '--show-current')).toBe('')
  })

  it('serializes same-project prepareWorktree calls independently without blocking deliveryLock, while keeping other projects parallel', async () => {
    const otherCheckout = initRepo(root, 'other-checkout')
    registerProject(workspace, 'app', checkout)
    registerProject(workspace, 'other', otherCheckout)
    invalidateProjectCache()

    const timeline: string[] = []
    let releaseFirstCheckout!: () => void
    let cow: Partial<CowRuntime> | undefined
    const firstCheckoutEntered = new Promise<void>(resolve => {
      let resolved = false
      const baseCow = defaultCowRuntime('git')
      const delayedGit: CowRuntime['git'] = async (cwd, args, opts) => {
        if (args[0] === 'checkout' && cwd.endsWith('aa000001')) {
          timeline.push('app-1:checkout-start')
          if (!resolved) {
            resolved = true
            resolve()
          }
          await new Promise<void>(done => { releaseFirstCheckout = done })
          timeline.push('app-1:checkout-end')
        } else if (args[0] === 'checkout' && cwd.endsWith('aa000002')) {
          timeline.push('app-2:checkout')
        } else if (args[0] === 'checkout' && cwd.endsWith('bb000001')) {
          timeline.push('other-1:checkout')
        }
        return baseCow.git(cwd, args, opts)
      }
      cow = { git: delayedGit }
    })

    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot: state, readWorktreeConfig: () => undefined, cow })
    const stateStore = new RouterStateStore(workspace)

    const first = prepareWorktree(manager, 'app', 'aa000001', 'wrenyard/aa000001', false)
    const second = prepareWorktree(manager, 'app', 'aa000002', 'wrenyard/aa000002', false)
    const other = prepareWorktree(manager, 'other', 'bb000001', 'wrenyard/bb000001', false)

    // Wait until the first same-project prepareWorktree is paused mid-checkout.
    await firstCheckoutEntered

    // Another project's prepareWorktree completes without waiting for `app`'s serial gate.
    const otherResult = await other
    expect(otherResult.branch).toBe('wrenyard/bb000001')

    // The project deliveryLock is NOT held by the serial prepareWorktree gate while checkout is running.
    const deliveryLock = await stateStore.tryDeliveryLock('app')
    expect(deliveryLock).not.toBeNull()
    await deliveryLock!.release()

    // The second same-project prepareWorktree has NOT started its checkout yet.
    expect(timeline).not.toContain('app-2:checkout')

    releaseFirstCheckout()
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult.branch).toBe('wrenyard/aa000001')
    expect(secondResult.branch).toBe('wrenyard/aa000002')
    expect(timeline.indexOf('app-1:checkout-end')).toBeLessThan(timeline.indexOf('app-2:checkout'))
  })

  it('releases the per-project prepareWorktree queue when an earlier call fails', async () => {
    registerProject(workspace, 'app', checkout)
    invalidateProjectCache()
    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot: state, readWorktreeConfig: () => undefined })

    const failing = prepareWorktree(manager, 'app', 'cc000001', 'wrenyard/cc000001', false, false, undefined, 'nonexistent-branch')
    const following = prepareWorktree(manager, 'app', 'cc000002', 'wrenyard/cc000002', false)

    await expect(failing).rejects.toThrow()
    const prepared = await following
    expect(prepared.branch).toBe('wrenyard/cc000002')
  })
})

describe('retired baseline CI control on integration CI failure', () => {
  it('fails delivery directly without creating a ci-control temp worktree or baseline metadata', async () => {
    registerProject(workspace, 'app', checkout, {
      delivery: { checks: [{ name: 'project-ci', command: 'echo "Error: deterministic failure" >&2; exit 1' }] },
    })
    invalidateProjectCache()

    const manager = new ProjectManager({ workspaceRoot: workspace, stateRoot: state, readWorktreeConfig: () => undefined })
    const stateStore = new RouterStateStore(workspace)
    const delivery = new TicketDelivery(workspace, manager, stateStore)

    const id = 'dd112233'
    const branch = `wrenyard/${id}`
    const prepared = await prepareWorktree(manager, 'app', id, branch, false)
    writeFileSync(join(prepared.path, 'change.txt'), 'candidate change\n')
    commit(prepared.path, 'feat: add change', 'change.txt')

    const ticket = TicketBoard.run(workspace, false, board => {
      const created = board.create({ title: 'Verify no baseline probe', project: 'app', status: 'todo' })
      board.claim(created.key, { todo_id: id, worktree_id: id, branch })
      return board.view(created.key)
    })

    const tmpBefore = new Set(readdirSync(tmpdir()).filter(name => name.startsWith('ci-control-')))
    const runGitSpy = vi.spyOn(gitModule, 'runGit')

    await expect(delivery.deliver(ticket.key, { actor: 'local' })).rejects.toMatchObject({ code: 'integration_ci_failed' })

    const updated = TicketBoard.run(workspace, true, board => board.view(ticket.key))
    expect(updated.meta?.integration_failure).toMatchObject({
      code: 'integration_ci_failed',
      exit: 1,
    })
    expect(updated.meta?.integration_failure?.baseline).toBeUndefined()

    // No detached control worktree was created in tmpdir().
    expect(runGitSpy.mock.calls.some(([, args]) => args[0] === 'worktree' && args.includes('--detach'))).toBe(false)
    const tmpAfter = readdirSync(tmpdir()).filter(name => name.startsWith('ci-control-') && !tmpBefore.has(name))
    expect(tmpAfter).toEqual([])
  })
})
