import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bootstrapWorktree } from '../lib/core/project/worktree-driver.mts'

let root: string
let checkout: string
let worktree: string
let externalDir: string
let externalTarget: string
let manifestPath: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-bootstrap-')))
  checkout = join(root, 'checkout')
  worktree = join(root, 'worktree')
  externalDir = join(root, 'external-dir')
  externalTarget = join(root, 'external-target.txt')
  manifestPath = join(root, 'state', 'bootstrap-manifest.json')

  mkdirSync(checkout, { recursive: true })
  mkdirSync(worktree, { recursive: true })
  mkdirSync(externalDir, { recursive: true })
  writeFileSync(externalTarget, 'outside-secret\n')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function writeManifest(entries: { copy?: string[]; symlink: string[] }) {
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(
    manifestPath,
    `${JSON.stringify({ version: 1, copy: entries.copy ?? [], symlink: entries.symlink }, null, 2)}\n`,
    'utf8',
  )
}

describe('BS-SAFE-1 | bootstrapWorktree old symlink cleanup boundary', () => {
  it('refuses to traverse symlink or non-directory ancestors when bootstrap config is removed (!bootstrap)', async () => {
    const externalLink = join(externalDir, 'link')
    symlinkSync(externalTarget, externalLink)

    const nestedExternalDir = join(root, 'nested-external')
    mkdirSync(nestedExternalDir, { recursive: true })
    const nestedExternalLink = join(nestedExternalDir, 'link')
    symlinkSync(externalTarget, nestedExternalLink)

    const internalRealDir = join(worktree, 'real-internal')
    mkdirSync(internalRealDir, { recursive: true })
    const internalLink = join(internalRealDir, 'link')
    symlinkSync(externalTarget, internalLink)

    // Replace parent directories with symlinks pointing outside (and inside) the worktree.
    symlinkSync(externalDir, join(worktree, 'dir'))
    mkdirSync(join(worktree, 'nested'), { recursive: true })
    symlinkSync(nestedExternalDir, join(worktree, 'nested', 'sub'))
    symlinkSync(internalRealDir, join(worktree, 'internal-alias'))

    // Non-directory ancestor (regular file).
    writeFileSync(join(worktree, 'not-a-dir'), 'regular-file\n')

    // Legitimate old symlink under a real directory should still be unlinked without touching its source.
    mkdirSync(join(checkout, 'safe'), { recursive: true })
    writeFileSync(join(checkout, 'safe', 'old.txt'), 'main-checkout-file\n')
    mkdirSync(join(worktree, 'safe'), { recursive: true })
    symlinkSync(join(checkout, 'safe', 'old.txt'), join(worktree, 'safe', 'old.txt'))

    writeManifest({
      symlink: [
        'dir/link',
        'nested/sub/link',
        'internal-alias/link',
        'not-a-dir/link',
        'missing/ancestor/link',
        'safe/old.txt',
      ],
    })

    await bootstrapWorktree(checkout, worktree, undefined, { manifestPath })

    // External and symlink-ancestor targets MUST NOT be deleted.
    expect(lstatSync(externalLink).isSymbolicLink()).toBe(true)
    expect(readFileSync(externalTarget, 'utf8')).toBe('outside-secret\n')
    expect(lstatSync(nestedExternalLink).isSymbolicLink()).toBe(true)
    expect(lstatSync(internalLink).isSymbolicLink()).toBe(true)
    expect(lstatSync(join(worktree, 'dir')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(worktree, 'not-a-dir'), 'utf8')).toBe('regular-file\n')

    // Safe old symlink inside a real directory IS unlinked while checkout source stays intact.
    expect(existsSync(join(worktree, 'safe', 'old.txt'))).toBe(false)
    expect(readFileSync(join(checkout, 'safe', 'old.txt'), 'utf8')).toBe('main-checkout-file\n')

    // Manifest is cleared after cleanup.
    expect(JSON.parse(readFileSync(manifestPath, 'utf8'))).toEqual({
      version: 1,
      copy: [],
      symlink: [],
    })
  })

  it('refuses to traverse symlink or non-directory ancestors when removing an old entry from bootstrap.symlink', async () => {
    const externalLink = join(externalDir, 'link')
    symlinkSync(externalTarget, externalLink)

    const nestedExternalDir = join(root, 'nested-external')
    mkdirSync(nestedExternalDir, { recursive: true })
    const nestedExternalLink = join(nestedExternalDir, 'link')
    symlinkSync(externalTarget, nestedExternalLink)

    const internalRealDir = join(worktree, 'real-internal')
    mkdirSync(internalRealDir, { recursive: true })
    const internalLink = join(internalRealDir, 'link')
    symlinkSync(externalTarget, internalLink)

    symlinkSync(externalDir, join(worktree, 'dir'))
    mkdirSync(join(worktree, 'nested'), { recursive: true })
    symlinkSync(nestedExternalDir, join(worktree, 'nested', 'sub'))
    symlinkSync(internalRealDir, join(worktree, 'internal-alias'))
    writeFileSync(join(worktree, 'not-a-dir'), 'regular-file\n')

    // Legitimate old symlink to be removed, plus a kept symlink in the new bootstrap config.
    mkdirSync(join(checkout, 'safe'), { recursive: true })
    writeFileSync(join(checkout, 'safe', 'old.txt'), 'main-old\n')
    writeFileSync(join(checkout, 'safe', 'keep.txt'), 'main-keep\n')
    mkdirSync(join(worktree, 'safe'), { recursive: true })
    symlinkSync(join(checkout, 'safe', 'old.txt'), join(worktree, 'safe', 'old.txt'))
    symlinkSync(join(checkout, 'safe', 'keep.txt'), join(worktree, 'safe', 'keep.txt'))

    writeManifest({
      symlink: [
        'dir/link',
        'nested/sub/link',
        'internal-alias/link',
        'not-a-dir/link',
        'missing/ancestor/link',
        'safe/old.txt',
        'safe/keep.txt',
      ],
    })

    await bootstrapWorktree(checkout, worktree, { symlink: ['safe/keep.txt'] }, { manifestPath })

    // External and symlink-ancestor targets MUST NOT be deleted.
    expect(lstatSync(externalLink).isSymbolicLink()).toBe(true)
    expect(readFileSync(externalTarget, 'utf8')).toBe('outside-secret\n')
    expect(lstatSync(nestedExternalLink).isSymbolicLink()).toBe(true)
    expect(lstatSync(internalLink).isSymbolicLink()).toBe(true)
    expect(lstatSync(join(worktree, 'dir')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(worktree, 'not-a-dir'), 'utf8')).toBe('regular-file\n')

    // Safe removed symlink is unlinked; kept symlink and main checkout sources remain intact.
    expect(existsSync(join(worktree, 'safe', 'old.txt'))).toBe(false)
    expect(readFileSync(join(checkout, 'safe', 'old.txt'), 'utf8')).toBe('main-old\n')
    expect(lstatSync(join(worktree, 'safe', 'keep.txt')).isSymbolicLink()).toBe(true)
    expect(realpathSync(join(worktree, 'safe', 'keep.txt'))).toBe(realpathSync(join(checkout, 'safe', 'keep.txt')))

    expect(JSON.parse(readFileSync(manifestPath, 'utf8'))).toEqual({
      version: 1,
      copy: [],
      symlink: ['safe/keep.txt'],
    })
  })

  it('still rejects lexically escaping or .git paths in bootstrap config and manifest', async () => {
    await expect(bootstrapWorktree(checkout, worktree, { copy: ['.git/config'] })).rejects.toMatchObject({
      code: 'invalid_bootstrap_path',
    })
    await expect(bootstrapWorktree(checkout, worktree, { symlink: ['../outside'] })).rejects.toMatchObject({
      code: 'invalid_bootstrap_path',
    })

    writeManifest({ symlink: ['../outside/link'] })
    await expect(bootstrapWorktree(checkout, worktree, undefined, { manifestPath })).rejects.toMatchObject({
      code: 'invalid_bootstrap_path',
    })
  })
})
