import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { managedBranch, openIntegration } from '../lib/core/project/worktree-driver.mts'

// Branch delivery automation spec, section B. A failed integration gate must leave the managed
// worktree exactly at the reviewed candidate, whatever the failed command or rebase left behind.
const git = (path: string, ...args: string[]) => execFileSync('git', args, { cwd: path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const status = (path: string) => git(path, 'status', '--porcelain', '-uall').split('\n').filter(Boolean).map(line => line.trim()).sort()

let root: string
let workspace: string
let checkout: string
let worktree: string
let branch: string
let candidate: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'worktree-restore-'))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  mkdirSync(join(workspace, 'projects', 'gol'), { recursive: true })
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  writeFileSync(join(workspace, 'projects', 'gol', 'gol.fmproj'), JSON.stringify({ name: 'gol', description: 'Restore fixture',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'trunk' } }))
  invalidateProjectCache()
  git(root, 'init', '-q', '-b', 'trunk', checkout)
  git(checkout, 'config', 'user.name', 'Fixture')
  git(checkout, 'config', 'user.email', 'noreply@github.com')
  for (const [file, text] of [['a.txt', 'a1\n'], ['b.txt', 'b1\n'], ['c.txt', 'c1\n']]) writeFileSync(join(checkout, file), text)
  git(checkout, 'add', '.')
  git(checkout, 'commit', '-qm', 'chore: initialize fixture')
  branch = 'wrenyard/restore'
  git(checkout, 'worktree', 'add', '-q', '-b', branch, join(root, 'worktree'), 'trunk')
  worktree = join(root, 'worktree')
  writeFileSync(join(worktree, 'a.txt'), 'a2\n')
  git(worktree, 'add', 'a.txt')
  git(worktree, 'commit', '-qm', 'feat: candidate')
  candidate = git(worktree, 'rev-parse', 'HEAD')
})

afterEach(() => {
  vi.unstubAllEnvs()
  invalidateProjectCache()
  rmSync(root, { recursive: true, force: true })
})

function integration() {
  return openIntegration(workspace, 'gol', worktree, () => {})
}

/** Advance trunk without touching a.txt so the candidate rebases cleanly onto a new HEAD. */
function advanceTarget() {
  writeFileSync(join(checkout, 'c.txt'), 'c-up\n')
  git(checkout, 'add', 'c.txt')
  git(checkout, 'commit', '-qm', 'test: advance target branch')
}

async function expectRestored() {
  expect(git(worktree, 'branch', '--show-current')).toBe(branch)
  expect(await managedBranch(worktree)).toBe(branch)
  expect(git(worktree, 'rev-parse', 'HEAD')).toBe(candidate)
  expect(status(worktree)).toEqual([])
  expect(existsSync(join(worktree, 'a.txt')) && git(worktree, 'show', 'HEAD:a.txt')).toBe('a2')
}

describe('Integration restore after a failed gate', () => {
  it('cleans a dirty worktree even when HEAD already equals the candidate', async () => {
    // HEAD === candidate: the previous implementation skipped the reset entirely.
    writeFileSync(join(worktree, 'a.txt'), 'a-ci\n')
    writeFileSync(join(worktree, 'b.txt'), 'b-ci\n')
    git(worktree, 'add', 'b.txt')
    writeFileSync(join(worktree, 'generated.txt'), 'untracked output\n')
    expect(status(worktree)).not.toEqual([])
    expect(await (await integration()).restore(candidate, branch, true)).toBe(true)
    await expectRestored()
    expect(existsSync(join(worktree, 'generated.txt'))).toBe(false)
  })

  it('discards a successful rebase and files the failed command wrote over it', async () => {
    advanceTarget()
    git(worktree, 'rebase', '-q', 'trunk')
    expect(git(worktree, 'rev-parse', 'HEAD')).not.toBe(candidate)
    // The failed command modified a file the rebase rewrote, another tracked file and left output.
    writeFileSync(join(worktree, 'a.txt'), 'a-ci\n')
    writeFileSync(join(worktree, 'b.txt'), 'b-ci\n')
    writeFileSync(join(worktree, 'generated.txt'), 'untracked output\n')
    expect(status(worktree)).toEqual(['M a.txt', 'M b.txt', '?? generated.txt'].sort())
    expect(await (await integration()).restore(candidate, branch, true)).toBe(true)
    await expectRestored()
    expect(existsSync(join(worktree, 'generated.txt'))).toBe(false)
    expect(git(worktree, 'show', 'HEAD:c.txt')).toBe('c1')
  })

  it('restores a worktree with distinct index and working copies', async () => {
    advanceTarget()
    git(worktree, 'rebase', '-q', 'trunk')
    // Stage, then modify again: index, worktree and HEAD all differ on a path the rebase rewrote,
    // which is the one state `git reset --merge` refuses.
    writeFileSync(join(worktree, 'a.txt'), 'a-staged\n')
    git(worktree, 'add', 'a.txt')
    writeFileSync(join(worktree, 'a.txt'), 'a-worktree\n')
    writeFileSync(join(worktree, 'b.txt'), 'b-ci\n')
    writeFileSync(join(worktree, 'generated.txt'), 'untracked output\n')
    expect(status(worktree)).toEqual(['MM a.txt', 'M b.txt', '?? generated.txt'].sort())
    expect(() => git(worktree, 'reset', '--merge', candidate)).toThrow()
    expect(await (await integration()).restore(candidate, branch, true)).toBe(true)
    await expectRestored()
    expect(existsSync(join(worktree, 'generated.txt'))).toBe(false)
  })

  it('aborts an in-progress rebase and keeps ignored dependency data', async () => {
    writeFileSync(join(checkout, '.gitignore'), 'node_modules/\n')
    git(checkout, 'add', '.gitignore')
    git(checkout, 'commit', '-qm', 'chore: ignore dependencies')
    git(worktree, 'rebase', '-q', 'trunk')
    candidate = git(worktree, 'rev-parse', 'HEAD')
    mkdirSync(join(worktree, 'node_modules'), { recursive: true })
    writeFileSync(join(worktree, 'node_modules', 'dep.txt'), 'ignored\n')
    // Advance trunk with a conflicting a.txt so the next rebase stops on a conflict.
    writeFileSync(join(checkout, 'a.txt'), 'a-upstream\n')
    git(checkout, 'add', 'a.txt')
    git(checkout, 'commit', '-qm', 'test: conflicting upstream')
    expect(() => git(worktree, 'rebase', 'trunk')).toThrow()
    expect(existsSync(resolve(worktree, git(worktree, 'rev-parse', '--git-path', 'rebase-merge')))).toBe(true)
    writeFileSync(join(worktree, 'generated.txt'), 'untracked output\n')
    expect(await (await integration()).restore(candidate, branch, true)).toBe(true)
    await expectRestored()
    expect(existsSync(join(worktree, 'generated.txt'))).toBe(false)
    expect(readIgnored()).toBe('ignored\n')
  })

  it('removes untracked nested Git repositories while retaining ignored dependencies', async () => {
    // Integration CI may clone or initialize repositories as part of a gate (BDC_3a deferred restore).
    writeFileSync(join(worktree, '.gitignore'), 'node_modules/\n')
    git(worktree, 'add', '.gitignore')
    git(worktree, 'commit', '-qm', 'chore: ignore dependencies')
    candidate = git(worktree, 'rev-parse', 'HEAD')
    writeFileSync(join(worktree, 'generated.txt'), 'untracked output\n')
    git(worktree, 'init', '-q', 'nested-init')
    writeFileSync(join(worktree, 'nested-init', 'output.txt'), 'initialized by CI\n')
    git(worktree, 'clone', '-q', checkout, 'nested-clone')
    mkdirSync(join(worktree, 'node_modules'), { recursive: true })
    writeFileSync(join(worktree, 'node_modules', 'dep.txt'), 'ignored\n')
    expect(status(worktree)).toEqual(['?? generated.txt', '?? nested-clone/', '?? nested-init/'])
    expect(await (await integration()).restore(candidate, branch, true)).toBe(true)
    await expectRestored()
    expect(existsSync(join(worktree, 'generated.txt'))).toBe(false)
    expect(existsSync(join(worktree, 'nested-init'))).toBe(false)
    expect(existsSync(join(worktree, 'nested-clone'))).toBe(false)
    expect(readIgnored()).toBe('ignored\n')
  })

  it('refuses a worktree on another branch and, without a gate failure, a dirty one', async () => {
    writeFileSync(join(worktree, 'a.txt'), 'a-ci\n')
    expect(await (await integration()).restore(candidate, branch)).toBe(false)
    expect(await (await integration()).restore(candidate, branch, true)).toBe(true)
    await expectRestored()
    git(worktree, 'checkout', '-q', '--detach', 'HEAD')
    expect(await (await integration()).restore(candidate, branch, true)).toBe(false)
  })
})

function readIgnored() {
  return execFileSync('cat', [join(worktree, 'node_modules', 'dep.txt')], { encoding: 'utf8' })
}
