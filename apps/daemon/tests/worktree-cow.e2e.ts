import * as execution from '@wrenyard/execution'
import { ChildProcess, spawnSync } from 'node:child_process'
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve, win32 } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runGit, type GitRunResult } from '../lib/core/vcs/git.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { prepareWorktree } from '../lib/core/project/worktree-driver.mts'
import { defaultCowRuntime, nativeCowPlatform, prewarmCaches, probeCow, type CowPlatform, type CowRuntime } from '../lib/core/project/worktree-cow.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { addSubmodule, commit, git, initRepo, registerProject, useLocalSubmodules } from './worktree-git-fixture.ts'

// Worktree pool and hierarchy spec, sections 5, 6 and 7 (B1-B4): native copy-on-write for LFS
// checkouts and heavy caches. Platform differences and the git-lfs commands are covered through
// the injected platform and command functions; the Git repositories and filters are real.

const EXPANDED = Buffer.from('expanded lfs content\n')
const OID = createHash('sha256').update(EXPANDED).digest('hex')
const pointer = (content: Buffer) => `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(content).digest('hex')}\nsize ${content.length}\n`
const POINTER = pointer(EXPANDED)
const GiB = 1024 * 1024 * 1024
const errno = (code: string) => Object.assign(new Error(code), { code })
const REFS_EXTENTS = 'Extent 1: VCN 0x0 LCN 0x1c3f8e Count 0x400 RefCount 0x2\n'

interface Call { cwd: string; args: string[]; env?: NodeJS.ProcessEnv; maxBuffer?: number }
type LfsHandler = (call: Call) => GitRunResult | Promise<GitRunResult>

let root: string
let workspace: string
let state: string
let checkout: string
let log: ReturnType<typeof vi.fn<(message: string, level?: 'info' | 'warn') => void>>

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-cow-')))
  workspace = join(root, 'workspace')
  state = join(root, 'state')
  checkout = initRepo(root, 'checkout')
  registerProject(workspace, 'app', checkout)
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  log = vi.fn()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

/**
 * A repository whose target commit tracks LFS pointers and whose object store exists. The
 * `filter.<driver>` configured here stands in for git-lfs's own: the clean filter turns expanded content
 * into its pointer and the smudge filter expands pointers, unless `GIT_LFS_SKIP_SMUDGE=1` or the
 * fixture-wide `LFS_FIXTURE_SKIP_SMUDGE` (a machine configured with `git lfs install --skip-smudge`)
 * says otherwise. The private driver `lfstest` keeps the machine's global git-lfs filter out of the way;
 * the real attribute name `lfs` is what Git's attribute matching of spec section 12.3 looks for, so that
 * driver hides the global configuration for the test.
 */
function useLfsFixture(paths = ['big.bin'], driver = 'lfstest') {
  const filter = join(root, 'lfs-filter.mjs')
  writeFileSync(filter, [
    "import { createHash } from 'node:crypto'",
    "const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk)",
    'const input = Buffer.concat(chunks)',
    "if (process.argv[2] === 'clean') {",
    "  const head = input.subarray(0, 8).toString()",
    "  process.stdout.write(head === 'version ' ? input : `version https://git-lfs.github.com/spec/v1\\noid sha256:${createHash('sha256').update(input).digest('hex')}\\nsize ${input.length}\\n`)",
    "} else if (process.env.GIT_LFS_SKIP_SMUDGE === '1' || process.env.LFS_FIXTURE_SKIP_SMUDGE === '1') process.stdout.write(input)",
    "else process.stdout.write(process.env.LFS_FIXTURE_CONTENT ?? 'expanded lfs content\\n')",
  ].join('\n'))
  mkdirSync(join(checkout, '.git', 'lfs', 'objects'), { recursive: true })
  if (driver === 'lfs') {
    const global = join(root, 'gitconfig-global')
    writeFileSync(global, '')
    vi.stubEnv('GIT_CONFIG_GLOBAL', global)
  }
  for (const command of ['clean', 'smudge']) git(checkout, 'config', `filter.${driver}.${command}`, `"${process.execPath}" ${filter} ${command}`)
  git(checkout, 'config', `filter.${driver}.required`, 'true')
  writeFileSync(join(checkout, '.gitattributes'), `${paths.map(path => `${path} filter=${driver} -text`).join('\n')}\n`)
  for (const path of paths) writeFileSync(join(checkout, path), POINTER)
  commit(checkout, 'feat: track large assets', '.gitattributes', ...paths)
}

/** Records every Git call; `lfs` subcommands go to the scripted git-lfs, the rest to the real Git. */
function fakeGit(lfs?: LfsHandler, override?: (call: Call) => GitRunResult | undefined) {
  const calls: Call[] = []
  const run: CowRuntime['git'] = async (cwd, args, options) => {
    const call = { cwd, args: [...args], env: options?.env, maxBuffer: options?.maxBuffer }
    calls.push(call)
    const forced = override?.(call)
    if (forced) return forced
    if (args[0] === 'lfs' && lfs) return await lfs(call)
    return runGit(cwd, args, options)
  }
  return { run, calls }
}

/** A git-lfs that tracks `paths` and reports the working tree copies it finds; like the real one it refreshes the index stat after expanding files. */
function scriptLfs(paths: string[] = ['big.bin'], options: { available?: boolean; pull?: 'expand' | 'corrupt'; checkout?: 'expand'; objects?: Record<string, Buffer> } = {}) {
  const objects = { [OID]: EXPANDED, ...options.objects }
  /** The oid of the pointer blob a path tracks at `HEAD`. */
  const trackedOid = async (cwd: string, path: string) => /oid sha256:([0-9a-f]{64})/u.exec((await runGit(cwd, ['cat-file', 'blob', `HEAD:${path}`])).stdout)?.[1]
  const expand = async (cwd: string) => {
    let written = false
    for (const path of paths) {
      const content = objects[(await trackedOid(cwd, path)) ?? '']
      if (content) { writeFileSync(join(cwd, path), content); written = true }
    }
    if (written) await runGit(cwd, ['update-index', '-q', '--refresh', '--', ...paths])
  }
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' })
  return vi.fn<LfsHandler>(async ({ cwd, args }) => {
    switch (args[1]) {
      case 'version': return options.available === false ? { code: 1, stdout: '', stderr: 'git: lfs is not a command' } : ok('git-lfs/3.7.1')
      case 'ls-files': {
        if (args.includes('--name-only')) return ok(`${paths.join('\n')}\n`)
        const lines = []
        for (const path of paths) {
          const isPointer = readFileSync(join(cwd, path), 'utf8').startsWith('version https://git-lfs')
          lines.push(`${await trackedOid(cwd, path)} ${isPointer ? '-' : '*'} ${path}`)
        }
        return ok(lines.join('\n'))
      }
      case 'checkout': if (options.checkout === 'expand') await expand(cwd)
        return ok()
      case 'pull': if (options.pull === 'expand') await expand(cwd)
        if (options.pull === 'corrupt') {
          for (const path of paths) writeFileSync(join(cwd, path), 'corrupted content\n')
          await runGit(cwd, ['update-index', '-q', '--refresh', '--', ...paths])
        }
        return ok()
      default: return ok()
    }
  })
}

/** The seed merge of spec section 12.2 step 5. */
const specMerge = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', 'read-tree', '-m', 'HEAD']
/** Git's own strict stat rules: the repair of a clone must not trust the worktree's looser comparison. */
const strictRepair = ['-c', 'core.checkStat=default', '-c', 'core.trustCtime=true', '--literal-pathspecs', 'checkout', 'HEAD', '--']
/** The main checkout's modified paths, read under Git's strict rules whatever its configuration says. */
const strictModified = ['-c', 'core.checkStat=default', '-c', 'core.trustCtime=true', 'diff-files', '--name-only', '-z']
const lfsCalls = (calls: Call[], command: string) => calls.filter(call => call.args[0] === 'lfs' && call.args[1] === command)
const worktreeAdd = (calls: Call[]) => calls.find(call => call.args[0] === 'worktree' && call.args[1] === 'add')!
const metaDir = () => join(state, 'worktrees', WORKTREE_METADATA_DIR)
const manager = (cow: Partial<CowRuntime>) => new ProjectManager({ workspaceRoot: workspace, stateRoot: state, readWorktreeConfig: () => undefined, cow })
const plainManager = () => new ProjectManager({ workspaceRoot: workspace, stateRoot: state })
const declareCaches = (...prewarm: string[]) => registerProject(workspace, 'app', checkout, { worktree: { prewarm } })
/** The `core.*` keys of a configuration level, as a sorted list. */
const coreKeys = (level: '--local' | '--global') => git(checkout, 'config', level, '--list').split('\n').filter(line => line.startsWith('core.')).sort()
/** `<mode> <object> <path>` of every entry, as `ls-files -s` and `ls-tree -r` both print it. */
const treeEntries = (cwd: string, listing: string) => listing.split('\n').filter(Boolean).map(line => line.replace(/^\d{6} (?:blob )?/, '').replace(/ \d\t/, '\t')).sort()
/**
 * Moves the main checkout's files into the past and records that in its index, like a repository
 * checked out long ago: an entry as old as the index file itself would be racily clean and read again.
 */
function ageMainFiles() {
  const past = new Date('2020-01-01T00:00:00Z')
  for (const path of git(checkout, 'ls-files', '-z').split('\0').filter(Boolean)) utimesSync(join(checkout, path), past, past)
  git(checkout, 'update-index', '-q', '--refresh')
}

const platformOverrides: Record<'apfs' | 'crossVolume' | 'hfs' | 'linux' | 'noReflink' | 'windows', CowPlatform> = {
  apfs: { ...nativeCowPlatform, platform: 'darwin', deviceId: () => 1, mountType: () => 'apfs' },
  crossVolume: { ...nativeCowPlatform, platform: 'darwin', deviceId: path => (path.includes('worktrees') ? 2 : 1), mountType: () => 'apfs' },
  hfs: { ...nativeCowPlatform, platform: 'darwin', deviceId: () => 1, mountType: () => 'hfs' },
  linux: { ...nativeCowPlatform, platform: 'linux' },
  noReflink: { ...nativeCowPlatform, platform: 'linux', cloneFile: () => { throw errno('ENOTSUP') } },
  windows: { ...nativeCowPlatform, platform: 'win32', osRelease: () => '10.0.26100', volumeRoot: () => 'V:\\', extentRefCounts: () => ({ code: 0, stdout: REFS_EXTENTS }) },
}

/**
 * A `robocopy` for the ReFS branch that honors `/XD`, `/XF` and `/E`, keeps the last write time like
 * `/COPY:DAT`, records its arguments and exits as told. A path in `rewritten` comes out with other
 * content of the same length.
 */
function fakeRobocopy(exitCode: number, copyExcludedCaches = false, rewritten: Record<string, (content: Buffer) => Buffer> = {}) {
  const calls: string[][] = []
  const run = vi.fn(async (command: string, args: readonly string[]) => {
    if (command === '/bin/cp') return spawnSync(command, args as string[], { encoding: 'utf8' }).status ?? 1
    if (command !== 'robocopy') throw new Error(`unexpected tool ${command}`)
    const [source, target, ...flags] = args as string[]
    calls.push([...args])
    const excludedDirs: string[] = []
    const excludedFiles: string[] = []
    let current = excludedDirs
    for (const flag of flags) {
      // robocopy switches look like `/XD`, `/MT:32` or `/COPY:DAT`; a POSIX path also starts with a slash, so the letters decide.
      if (!/^\/[A-Z]+(?::[A-Z0-9]+)?$/iu.test(flag)) { current.push(flag); continue }
      if (flag === '/XD') current = excludedDirs
      else if (flag === '/XF') current = excludedFiles
      else current = []
    }
    const rootDir = resolve(source!)
    let copied = false
    const copy = (dir: string, out: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (excludedFiles.includes(entry.name)) continue
        const path = join(dir, entry.name)
        const destination = join(out, entry.name)
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          if (excludedDirs.includes(entry.name) || !copyExcludedCaches && excludedDirs.includes(resolve(path))) continue
          mkdirSync(destination, { recursive: true })
          copy(path, destination)
        } else {
          const stat = statSync(path)
          const existing = statSync(destination, { throwIfNoEntry: false })
          if (existing && existing.size === stat.size && Math.abs(existing.mtimeMs - stat.mtimeMs) < 1) continue
          mkdirSync(out, { recursive: true })
          copyFileSync(path, destination)
          copied = true
          const rewrite = rewritten[relative(rootDir, path)]
          if (rewrite) writeFileSync(destination, rewrite(readFileSync(path)))
          utimesSync(destination, stat.atime, stat.mtime)
        }
      }
    }
    copy(rootDir, resolve(target!))
    return copied || exitCode >= 8 ? exitCode : 0
  })
  return { run, calls }
}

describe('CoW capability probe', async () => {
  const probe = (platform: CowPlatform, source = join(root, 'source'), target = join(root, 'worktrees')) => probeCow(source, target, platform)
  const leftovers = (source: string, target: string) => [...readdirSync(source), ...readdirSync(target)].filter(name => name.includes('probe'))

  // Spec section 6.1, macOS row (B1).
  it('supports a same-volume APFS pair and refuses a cross-volume or non-APFS pair', async () => {
    mkdirSync(join(root, 'worktrees'))
    expect(await probe(platformOverrides.apfs)).toEqual({ supported: true, method: 'apfs', sourceVolume: { dev: 1 } })
    expect(await probe(platformOverrides.crossVolume)).toEqual({ supported: false, reason: 'cross_volume' })
    expect(await probe(platformOverrides.hfs)).toEqual({ supported: false, reason: 'not_apfs(hfs)' })
  })

  // Spec section 6.1, Linux row (B1).
  it('clones a 64 KiB probe on Linux and judges ENOTSUP and EXDEV unsupported without leaving files', async () => {
    const source = join(root, 'source')
    mkdirSync(source)
    const target = join(root, 'worktrees')
    expect(await probe({ ...platformOverrides.linux, cloneFile: (from, to) => copyFileSync(from, to) }, source, target))
      .toEqual({ supported: true, method: 'reflink', sourceVolume: { dev: expect.any(Number) } })
    for (const code of ['ENOTSUP', 'EXDEV']) {
      expect(await probe({ ...platformOverrides.linux, cloneFile: () => { throw errno(code) } }, source, target))
        .toEqual({ supported: false, reason: `clone_failed(${code})` })
    }
    expect(leftovers(source, target)).toEqual([])
  })

  // Spec section 6.1, Windows row (B1).
  it('requires Windows 11 24H2 and one volume before trusting a 1 MiB probe', async () => {
    const source = join(root, 'source')
    mkdirSync(source)
    const target = join(root, 'worktrees')
    expect(await probe({ ...platformOverrides.windows, osRelease: () => '10.0.22631' }, source, target)).toEqual({ supported: false, reason: 'windows_build_below_26100' })
    expect(await probe({ ...platformOverrides.windows, volumeRoot: path => (path.includes('worktrees') ? 'W:\\' : 'V:\\') }, source, target))
      .toEqual({ supported: false, reason: 'cross_volume' })
    expect(leftovers(source, target)).toEqual([])
  })

  // Spec section 6.1: `fsutil` labels are localized; only the last `0x` number of each extent line counts (B1).
  it.each([
    ['english labels', 'Extents and RefCounts for file: V:\\wt\\probe\nVCN LCN Count RefCount\n0x0 0x1c3f8e 0x400 0x2\n', { supported: true, method: 'refs', sourceVolume: { root: 'V:\\' } }],
    ['chinese labels', '文件的范围和引用计数: V:\\wt\\probe\nVCN LCN 计数 参考\n0x0 0x1c3f8e 0x400 0x5\n', { supported: true, method: 'refs', sourceVolume: { root: 'V:\\' } }],
    ['a reference count of one', 'VCN LCN Count RefCount\n0x0 0x1c3f8e 0x400 0x1\n', { supported: false, reason: 'refcount_1' }],
    ['no extent line', 'Extents and RefCounts for file: V:\\wt\probe\n', { supported: false, reason: 'refcount_unparsed' }],
  ])('reads the reference counts from %s', async (_name, stdout, expected) => {
    const source = join(root, 'source')
    mkdirSync(source)
    expect(await probe({ ...platformOverrides.windows, extentRefCounts: () => ({ code: 0, stdout }) }, source, join(root, 'worktrees'))).toEqual(expected)
    expect(leftovers(source, join(root, 'worktrees'))).toEqual([])
  })

  // Spec section 6.1: any exception means unsupported and the probe never raises (B1).
  it('judges a failing fsutil, an unparseable release and a throwing platform unsupported instead of raising', async () => {
    const source = join(root, 'source')
    mkdirSync(source)
    const target = join(root, 'worktrees')
    expect(await probe({ ...platformOverrides.windows, extentRefCounts: () => ({ code: 1, stdout: '' }) }, source, target)).toEqual({ supported: false, reason: 'fsutil_failed(1)' })
    expect(await probe({ ...platformOverrides.windows, osRelease: () => 'unknown' }, source, target)).toEqual({ supported: false, reason: 'windows_build_below_26100' })
    const throwing = { ...nativeCowPlatform, platform: 'darwin' as const, deviceId: () => { throw errno('EACCES') }, mountType: () => { throw new Error('mount failed') } }
    expect(await probe(throwing, source, target)).toEqual({ supported: false, reason: 'probe_error(EACCES)' })
    expect(await probe({ ...nativeCowPlatform, platform: 'sunos' as never }, source, target)).toEqual({ supported: false, reason: 'unsupported_platform(sunos)' })
    expect(leftovers(source, target)).toEqual([])
  })
})

describe('LFS checkout', () => {
  // Spec sections 6.2 and 6.3.2 for APFS and reflink file systems (B2).
  it('skips the smudge only for the add of an LFS commit and expands the files with git-lfs checkout', async () => {
    useLfsFixture()
    const runner = fakeGit(scriptLfs(['big.bin'], { checkout: 'expand' }))
    const result = await manager({ platform: platformOverrides.apfs, git: runner.run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(worktreeAdd(runner.calls)).toMatchObject({ args: ['worktree', 'add', '--no-checkout', '-b', 'wrenyard/aaaaaaaa', result.path, 'refs/heads/main'], env: undefined })
    expect(lfsCalls(runner.calls, 'checkout')).toEqual([expect.objectContaining({ cwd: result.path, args: ['lfs', 'checkout'], env: undefined })])
    expect(lfsCalls(runner.calls, 'pull')).toEqual([])
    expect(result).toMatchObject({ cow: true, lfs_cow: true, prewarmed: [] })
    expect(readFileSync(join(result.path, 'big.bin'))).toEqual(EXPANDED)
    expect(git(result.path, 'status', '--porcelain', '-uall')).toBe('')
    expect(log.mock.calls.map(([message]) => message)).toContain('cow: supported(apfs)')
  })

  // Spec section 6.3.2 step 3 and B2: missing objects are pulled by path and verified.
  it('pulls a missing object by path and verifies its oid', async () => {
    useLfsFixture()
    const runner = fakeGit(scriptLfs(['big.bin'], { pull: 'expand' }))
    const result = await manager({ platform: platformOverrides.apfs, git: runner.run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(lfsCalls(runner.calls, 'checkout')).toHaveLength(1)
    expect(lfsCalls(runner.calls, 'pull')).toEqual([expect.objectContaining({ cwd: result.path, args: ['lfs', 'pull', '--include=big.bin'] })])
    expect(readFileSync(join(result.path, 'big.bin'))).toEqual(EXPANDED)
    expect(git(result.path, 'status', '--porcelain', '-uall')).toBe('')
  })

  // Spec section 6.2 and comment c1: a standard checkout that leaves pointers is verified and repaired.
  it('verifies the standard checkout when the probe is unsupported, without the smudge override or git-lfs checkout', async () => {
    useLfsFixture()
    vi.stubEnv('LFS_FIXTURE_SKIP_SMUDGE', '1')
    const runner = fakeGit(scriptLfs(['big.bin'], { pull: 'expand' }))
    const result = await manager({ platform: platformOverrides.noReflink, git: runner.run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(worktreeAdd(runner.calls).env).toBeUndefined()
    expect(lfsCalls(runner.calls, 'checkout')).toEqual([])
    expect(lfsCalls(runner.calls, 'pull')).toEqual([expect.objectContaining({ args: ['lfs', 'pull', '--include=big.bin'] })])
    expect(result).toMatchObject({ cow: false, lfs_cow: false })
    expect(readFileSync(join(result.path, 'big.bin'))).toEqual(EXPANDED)
    expect(git(result.path, 'status', '--porcelain', '-uall')).toBe('')
    expect(log.mock.calls.map(([message]) => message)).toContain('cow: unsupported(clone_failed(ENOTSUP))')
  })

  // Spec section 6.2 condition 2 (B2): a commit without LFS gets neither the override nor a git-lfs call.
  it('adds a commit without LFS through the standard checkout without calling git-lfs', async () => {
    const runner = fakeGit(scriptLfs([]))
    const result = await manager({ platform: platformOverrides.apfs, git: runner.run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(worktreeAdd(runner.calls).env).toBeUndefined()
    expect(runner.calls.filter(call => call.args[0] === 'lfs')).toEqual([])
    expect(result).toMatchObject({ cow: true, lfs_cow: false, prewarmed: [] })
  })

  // Spec section 6.2 condition 3 (B2): git-lfs is required for the smudge override.
  it('adds an LFS commit through the standard checkout where git-lfs is missing', async () => {
    useLfsFixture()
    const runner = fakeGit(scriptLfs(['big.bin'], { available: false }))
    const result = await manager({ platform: platformOverrides.apfs, git: runner.run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(worktreeAdd(runner.calls).env).toBeUndefined()
    expect(runner.calls.filter(call => call.args[0] === 'lfs').map(call => call.args[1])).toEqual(['version'])
    expect(result).toMatchObject({ lfs_cow: false })
    expect(readFileSync(join(result.path, 'big.bin'))).toEqual(EXPANDED)
  })

  // Spec B2: a pointer that survives the pull, or content that does not match the oid, fails with a rollback.
  it.each(['pointer', 'corrupt'] as const)('rolls back with lfs_checkout_incomplete when the pull leaves a %s', async outcome => {
    useLfsFixture()
    const id = 'abcdef10'
    const runner = fakeGit(scriptLfs(['big.bin'], { pull: outcome === 'corrupt' ? 'corrupt' : undefined }))
    const error = await manager({ platform: platformOverrides.apfs, git: runner.run, log }).createWorktree('app', `wrenyard/${id}`, { id, startRef: 'refs/heads/main' }).catch(error => error)
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ code: 'lfs_checkout_incomplete' })
    expect(error.message).not.toContain(root)
    expect(existsSync(join(state, 'worktrees', id))).toBe(false)
    expect(existsSync(join(metaDir(), `${id}.json`))).toBe(false)
    expect(git(checkout, 'branch', '--list', `wrenyard/${id}`)).toBe('')
    expect(await plainManager().registeredWorktrees(checkout)).toEqual([{ path: checkout, branch: 'main' }])
  })

  // Spec sections 6.2 and 8 (B2): no configuration key is added anywhere.
  it('adds no LFS or filter key to the repository or global Git configuration', async () => {
    useLfsFixture()
    const snapshot = () => [git(checkout, 'config', '--local', '--list'), git(checkout, 'config', '--global', '--list')]
    const before = snapshot()
    await manager({ platform: platformOverrides.apfs, git: fakeGit(scriptLfs(['big.bin'], { checkout: 'expand' })).run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(snapshot()).toEqual(before)
  })

  it('expands changed LFS files in a borrowed slot and preserves caches missing from the main checkout', async () => {
    declareCaches('cache')
    useLfsFixture()
    const occupant = { ticket: 'APP-1', todo_id: 'a1b2c3d4', branch: 'wrenyard/a1b2c3d4', since: new Date().toISOString() }
    const copyTree = vi.fn()
    const apfs: CowPlatform = { ...platformOverrides.apfs, copyTree }
    const first = manager({ platform: apfs, git: fakeGit(scriptLfs(['big.bin'], { checkout: 'expand' })).run, log })
    await first.createWorktree('app', occupant.branch, { id: occupant.todo_id, startRef: 'refs/heads/main', occupant })
    const slotPath = first.worktreePath(occupant.todo_id)
    mkdirSync(join(slotPath, 'cache'))
    writeFileSync(join(slotPath, 'cache', 'keep.txt'), 'compiled\n')
    const replacement = Buffer.from('replacement asset\n')
    writeFileSync(join(checkout, 'big.bin'), pointer(replacement))
    const target = commit(checkout, 'feat: replace the large asset', 'big.bin')
    const objects = { [createHash('sha256').update(replacement).digest('hex')]: replacement }
    const runner = fakeGit(scriptLfs(['big.bin'], { pull: 'expand', objects }))
    const prepared = await prepareWorktree(manager({ platform: apfs, git: runner.run, log }), 'app', occupant.todo_id, occupant.branch, false, false, occupant)
    expect(prepared).toMatchObject({ path: slotPath, branch: occupant.branch, base_sha: target })
    expect(runner.calls.find(call => call.args[0] === 'checkout')).toMatchObject({ args: ['checkout', '--force', occupant.branch], env: { GIT_LFS_SKIP_SMUDGE: '1' } })
    expect(lfsCalls(runner.calls, 'checkout')).toHaveLength(1)
    expect(lfsCalls(runner.calls, 'pull')).toEqual([expect.objectContaining({ cwd: slotPath, args: ['lfs', 'pull', '--include=big.bin'] })])
    expect(readFileSync(join(slotPath, 'big.bin'))).toEqual(replacement)
    expect(readFileSync(join(slotPath, 'cache', 'keep.txt'), 'utf8')).toBe('compiled\n')
    expect(copyTree).not.toHaveBeenCalled()
    expect(runner.calls.some(call => call.args.includes('ls-tree') || call.args.includes('check-ignore'))).toBe(false)
    expect(git(slotPath, 'status', '--porcelain', '-uall')).toBe('')
  })
})

describe('Windows ReFS clone', () => {
  /** Leaves the main checkout behind the target with a dirty file, an untracked file and an ignored cache. */
  function staleMain() {
    declareCaches('node_modules')
    writeFileSync(join(checkout, '.gitignore'), 'node_modules/\n')
    writeFileSync(join(checkout, 'package.json'), '{"name":"pkg"}\n')
    writeFileSync(join(checkout, 'doomed.txt'), 'removed by the target\n')
    commit(checkout, 'chore: prepare the manifest', '.gitignore', 'package.json', 'doomed.txt')
    const base = git(checkout, 'rev-parse', 'HEAD')
    writeFileSync(join(checkout, 'new.txt'), 'added by the target\n')
    git(checkout, 'rm', '-q', 'doomed.txt')
    writeFileSync(join(checkout, 'tracked.txt'), 'v2\n')
    commit(checkout, 'feat: advance the target', 'new.txt', 'tracked.txt')
    const target = git(checkout, 'rev-parse', 'HEAD')
    git(checkout, 'checkout', '-q', '--detach', base)
    writeFileSync(join(checkout, 'tracked.txt'), 'dirty edit\n')
    writeFileSync(join(checkout, 'scratch.txt'), 'untracked scratch\n')
    mkdirSync(join(checkout, 'node_modules'))
    writeFileSync(join(checkout, 'node_modules', 'package.json'), '{"name":"pkg"}\n')
    return target
  }

  // Robocopy reserves exit 1 for successful copies. Launch errors and signals have no exit code.
  it('rejects a failed launch and a signal instead of reporting a successful copy', async () => {
    const failed = new ChildProcess()
    const killed = new ChildProcess()
    vi.spyOn(execution, 'spawnBatch').mockReturnValueOnce(failed).mockReturnValueOnce(killed)
    const { run } = defaultCowRuntime('git')
    const launch = run('robocopy', [])
    const error = errno('ENOENT')
    failed.emit('error', error)
    failed.emit('close', -2, null)
    await expect(launch).rejects.toBe(error)
    const copy = run('robocopy', [])
    killed.emit('close', null, 'SIGTERM')
    await expect(copy).rejects.toThrow('SIGTERM')
  })

  // Spec sections 6.3.1 and 12.2-12.5 (B2, B4, B5, B7, B9): shell, robocopy clone, seeded index, exact repair and clean.
  it.each([1, 7])('builds the shell without checkout, clones the main tree and realigns it with the target (robocopy exit %i)', async exitCode => {
    useLocalSubmodules()
    const leaf = initRepo(root, 'leaf')
    addSubmodule(checkout, leaf, 'vendor')
    // The real attribute name: the ReFS branch asks Git which paths are LFS instead of scanning `git lfs ls-files`.
    useLfsFixture(['big.bin', 'other.bin'], 'lfs')
    const target = staleMain()
    // The main tree holds one expanded asset and one it never expanded itself.
    writeFileSync(join(checkout, 'big.bin'), EXPANDED)
    const robocopy = fakeRobocopy(exitCode)
    const runner = fakeGit(scriptLfs(['big.bin', 'other.bin'], { pull: 'expand' }), call => call.args.includes('--refresh') ? { code: 1, stdout: '', stderr: '' } : undefined)
    const result = await manager({ platform: platformOverrides.windows, git: runner.run, run: robocopy.run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(worktreeAdd(runner.calls)).toMatchObject({ args: ['worktree', 'add', '--no-checkout', '-b', 'wrenyard/aaaaaaaa', result.path, 'refs/heads/main'], env: undefined })
    const main = realpathSync.native(checkout)
    expect(robocopy.calls).toEqual([
      [checkout, result.path, '/E', '/XJ', '/COPY:DAT', '/MT:32', '/R:0', '/W:0', '/XD', '.git', 'Saved', '.vs', '.idea', join(main, 'node_modules'), join(main, 'vendor'), '/XF', '.git', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'],
      // The ignored cache follows through the guarded clone of section 7.
      [join(main, 'node_modules'), join(result.path, 'node_modules'), '/E', '/XJ', '/COPY:DAT', '/MT:32', '/R:0', '/W:0', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'],
    ])
    expect(robocopy.calls.flat()).not.toContain('/Z')
    expect(robocopy.calls.flat()).not.toContain('/NOCLONE')
    expect(robocopy.calls.flat()).not.toContain('/FFT')
    const inWorktree = runner.calls.filter(call => call.cwd === result.path)
    // The index is seeded from the main checkout and merged into the target tree (spec section 12.2). The
    // main tree's unstaged edit of a file the target changed makes Git refuse the first merge; the retry
    // lifts only that check, and the plain rebuild of the fallback never runs.
    const merges = inWorktree.filter(call => call.args.includes('read-tree')).map(call => call.args)
    expect(merges[0]).toEqual(['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', 'read-tree', '-m', 'HEAD'])
    expect(merges.every(args => args.includes('-m'))).toBe(true)
    expect(log.mock.calls.map(([message]) => message)).toContain('index_seed: main')
    expect(inWorktree.map(call => call.args)).toContainEqual(['-c', 'core.fsmonitor=false', 'update-index', '-q', '--refresh'])
    expect(inWorktree.map(call => call.args)).toContainEqual(['diff', '--name-only', '-z', 'HEAD'])
    const repair = inWorktree.find(call => call.args.includes('checkout'))!
    expect(repair.args.slice(0, strictRepair.length)).toEqual(strictRepair)
    // Only the stale, missing and submodule paths are rewritten; the expanded asset stays a clone and
    // merely has its index entry registered again, because its seeded size is the pointer's (spec section 12.2).
    expect([...repair.args.slice(strictRepair.length)].sort()).toEqual(['new.txt', 'tracked.txt', 'vendor'])
    expect(inWorktree.map(call => call.args)).toContainEqual(['--literal-pathspecs', 'update-index', '--', 'big.bin'])
    expect(inWorktree.map(call => call.args)).toContainEqual(['clean', '-ffd'])
    expect(inWorktree.filter(call => call.args.includes('status')).map(call => call.args)).toEqual([['--no-optional-locks', 'status', '--porcelain', '-unormal']])
    // Windows never asks git-lfs for the manifest; the one `pull` follows Git's own attribute listing (spec section 12.3).
    expect(runner.calls.filter(call => call.args[0] === 'lfs').map(call => call.args.slice(0, 2))).toEqual([['lfs', 'version'], ['lfs', 'pull']])
    expect(inWorktree.map(call => call.args)).toContainEqual(['ls-files', '-z', '--', ':(attr:filter=lfs)'])
    expect(git(result.path, 'rev-parse', 'HEAD')).toBe(target)
    expect(existsSync(join(result.path, '.git'))).toBe(true)
    expect(readFileSync(join(result.path, 'tracked.txt'), 'utf8')).toBe('v2\n')
    expect(readFileSync(join(result.path, 'new.txt'), 'utf8')).toBe('added by the target\n')
    for (const path of ['doomed.txt', 'scratch.txt']) expect(existsSync(join(result.path, path))).toBe(false)
    expect(readFileSync(join(result.path, 'big.bin'))).toEqual(EXPANDED)
    expect(readFileSync(join(result.path, 'other.bin'))).toEqual(EXPANDED)
    expect(lfsCalls(runner.calls, 'pull')).toEqual([expect.objectContaining({ args: ['lfs', 'pull', '--include=other.bin'] })])
    expect(git(result.path, 'submodule', 'status', '--recursive').split('\n').every(line => line.startsWith(' '))).toBe(true)
    expect(git(result.path, 'status', '--porcelain', '-uall')).toBe('')
    expect(result).toMatchObject({ cow: true, lfs_cow: true, prewarmed: ['node_modules'] })
    expect(readFileSync(join(result.path, 'node_modules', 'package.json'), 'utf8')).toBe('{"name":"pkg"}\n')
    expect(log.mock.calls.map(([message]) => message)).toContain('cow: supported(refs)')
    expect(log.mock.calls.flat().join('\n')).not.toContain(root)
  })

  it('keeps the registered commit when the start ref advances before checkout expansion', async () => {
    const base = git(checkout, 'rev-parse', 'HEAD')
    const runner = fakeGit()
    const advancingGit: CowRuntime['git'] = async (cwd, args, options) => {
      const result = await runner.run(cwd, args, options)
      if (args[0] === 'worktree' && args[1] === 'add') {
        writeFileSync(join(checkout, 'tracked.txt'), 'advanced after registration\n')
        git(checkout, 'add', 'tracked.txt')
        commit(checkout, 'feat: advance the start ref', 'tracked.txt')
      }
      return result
    }
    const result = await manager({ platform: platformOverrides.windows, git: advancingGit, run: fakeRobocopy(1).run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    const lsTree = runner.calls.find(call => call.args[0] === 'ls-tree')
    expect(lsTree?.args).toEqual(['ls-tree', '-r', '-z', base])
    expect(git(result.path, 'rev-parse', 'HEAD')).toBe(base)
    expect(git(checkout, 'rev-parse', 'refs/heads/wrenyard/aaaaaaaa')).toBe(base)
    expect(readFileSync(join(result.path, 'tracked.txt'), 'utf8')).not.toBe('advanced after registration\n')
    expect(git(result.path, 'status', '--porcelain', '-uall')).toBe('')
  })
  // Git reports the common directory with forward slashes even when the configured worktree root uses backslashes.
  it('clones and prewarms on the same Windows drive with mixed path separators', async () => {
    staleMain()
    const platform: CowPlatform = {
      ...platformOverrides.windows,
      volumeRoot: path => win32.parse(path.endsWith('.git') ? 'W:/Projects/repo/.git' : 'w:\\Worktrees').root,
    }
    const result = await manager({ platform, run: fakeRobocopy(1).run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(result).toMatchObject({ cow: true, prewarmed: ['node_modules'] })
    expect(readFileSync(join(result.path, 'node_modules', 'package.json'), 'utf8')).toBe('{"name":"pkg"}\n')
  })

  // Spec section 6.3.1 step 2: exit code 8 and above is a failure with a rollback.
  it('rolls the worktree, branch and metadata back when robocopy fails', async () => {
    staleMain()
    const id = 'abcdef11'
    const robocopy = fakeRobocopy(8)
    const error = await manager({ platform: platformOverrides.windows, git: fakeGit().run, run: robocopy.run, log }).createWorktree('app', `wrenyard/${id}`, { id, startRef: 'refs/heads/main' }).catch(error => error)
    expect(error).toMatchObject({ code: 'worktree_clone_failed' })
    expect(existsSync(join(state, 'worktrees', id))).toBe(false)
    expect(existsSync(join(metaDir(), `${id}.json`))).toBe(false)
    expect(git(checkout, 'branch', '--list', `wrenyard/${id}`)).toBe('')
    expect(await plainManager().registeredWorktrees(checkout)).toEqual([{ path: checkout, branch: undefined }])
  })

  it('does not recopy up-to-date files the clone already produced', async () => {
    staleMain()
    const result = await manager({ platform: platformOverrides.windows, git: fakeGit(scriptLfs()).run, run: fakeRobocopy(1, true).run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(existsSync(join(result.path, 'node_modules', 'package.json'))).toBe(true)
    expect(result.prewarmed).toEqual([])
    expect(log).toHaveBeenCalledWith('cache_prewarm_up_to_date(node_modules)')
  })

  // Spec section 12.3 (B7): without the LFS attribute the ReFS branch never starts git-lfs at all.
  it('never calls git-lfs for a repository without the LFS attribute', async () => {
    staleMain()
    const runner = fakeGit(scriptLfs(['tracked.txt']))
    const result = await manager({ platform: platformOverrides.windows, git: runner.run, run: fakeRobocopy(1).run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(runner.calls.filter(call => call.args[0] === 'lfs')).toEqual([])
    expect(result).toMatchObject({ cow: true, lfs_cow: true })
    expect(git(result.path, 'status', '--porcelain', '-uall')).toBe('')
  })

  // Spec section 12.3 (B7): the pull follows the attribute listing alone; content that does not hash to the oid rolls back.
  it('rolls back with lfs_checkout_incomplete when the attribute-matched pull corrupts the object', async () => {
    useLfsFixture(['big.bin'], 'lfs')
    const id = 'abcdef12'
    const runner = fakeGit(scriptLfs(['big.bin'], { pull: 'corrupt' }))
    const error = await manager({ platform: platformOverrides.windows, git: runner.run, run: fakeRobocopy(1).run, log }).createWorktree('app', `wrenyard/${id}`, { id, startRef: 'refs/heads/main' }).catch(error => error)
    expect(error).toMatchObject({ code: 'lfs_checkout_incomplete' })
    expect(error.message).not.toContain(root)
    expect(lfsCalls(runner.calls, 'ls-files')).toEqual([])
    expect(lfsCalls(runner.calls, 'pull')).toEqual([expect.objectContaining({ args: ['lfs', 'pull', '--include=big.bin'] })])
    expect(existsSync(join(state, 'worktrees', id))).toBe(false)
    expect(existsSync(join(metaDir(), `${id}.json`))).toBe(false)
    expect(git(checkout, 'branch', '--list', `wrenyard/${id}`)).toBe('')
  })

  // Spec section 12.3 (B7): the Windows pool slot sync checks out normally and verifies by attribute.
  it('verifies the LFS files of a borrowed pool slot by attribute on Windows without scanning the manifest', async () => {
    useLfsFixture(['big.bin'], 'lfs')
    const occupant = { ticket: 'APP-1', todo_id: 'a1b2c3d4', branch: 'wrenyard/a1b2c3d4', since: new Date().toISOString() }
    const platform = platformOverrides.windows
    const first = manager({ platform, git: fakeGit(scriptLfs(['big.bin'], { pull: 'expand' })).run, run: fakeRobocopy(1).run, log })
    await first.createWorktree('app', occupant.branch, { id: occupant.todo_id, startRef: 'refs/heads/main', occupant })
    const slotPath = first.worktreePath(occupant.todo_id)
    writeFileSync(join(checkout, 'later.txt'), 'a later change\n')
    const target = commit(checkout, 'feat: advance the target', 'later.txt')
    const runner = fakeGit(scriptLfs(['big.bin'], { pull: 'expand' }))
    const prepared = await prepareWorktree(manager({ platform, git: runner.run, log }), 'app', occupant.todo_id, occupant.branch, false, false, occupant)
    expect(prepared).toMatchObject({ path: slotPath, branch: occupant.branch, base_sha: target })
    expect(runner.calls.find(call => call.args[0] === 'checkout')).toMatchObject({ args: ['checkout', '--force', occupant.branch], env: undefined })
    // The normal checkout expanded the asset, so no pointer remains and git-lfs is not even asked for its version.
    expect(runner.calls.filter(call => call.args[0] === 'lfs')).toEqual([])
    expect(readFileSync(join(slotPath, 'big.bin'))).toEqual(EXPANDED)
    expect(git(slotPath, 'status', '--porcelain', '-uall')).toBe('')
  })

  // Spec section 6.3.1 step 3 (B7): a pointer that stays because git-lfs is missing is a failure, not a warning.
  it('rolls back with lfs_checkout_incomplete when git-lfs is unavailable and a tracked LFS file is still a pointer', async () => {
    useLfsFixture(['big.bin'], 'lfs')
    const id = 'abcdef13'
    const runner = fakeGit(scriptLfs(['big.bin'], { available: false }))
    const error = await manager({ platform: platformOverrides.windows, git: runner.run, run: fakeRobocopy(1).run, log }).createWorktree('app', `wrenyard/${id}`, { id, startRef: 'refs/heads/main' }).catch(error => error)
    expect(error).toMatchObject({ code: 'lfs_checkout_incomplete' })
    expect(error.message).not.toContain(root)
    expect(lfsCalls(runner.calls, 'pull')).toEqual([])
    expect(log.mock.calls).toContainEqual(['lfs: git-lfs is unavailable and 1 tracked LFS file(s) are still pointers', 'warn'])
    expect(existsSync(join(state, 'worktrees', id))).toBe(false)
    expect(existsSync(join(metaDir(), `${id}.json`))).toBe(false)
    expect(git(checkout, 'branch', '--list', `wrenyard/${id}`)).toBe('')
  })

  // Spec section 6.3.1 step 3 (B7): nothing to pull when every tracked LFS file is expanded, git-lfs or not.
  it('succeeds without git-lfs when every tracked LFS file of the clone is already expanded', async () => {
    useLfsFixture(['big.bin'], 'lfs')
    writeFileSync(join(checkout, 'big.bin'), EXPANDED)
    const runner = fakeGit(scriptLfs(['big.bin'], { available: false }))
    const result = await manager({ platform: platformOverrides.windows, git: runner.run, run: fakeRobocopy(1).run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(runner.calls.filter(call => call.args[0] === 'lfs')).toEqual([])
    expect(readFileSync(join(result.path, 'big.bin'))).toEqual(EXPANDED)
    expect(git(result.path, 'status', '--porcelain', '-uall')).toBe('')
  })

  it('excludes only declared untracked directories and warms them after a clean ReFS checkout', async () => {
    declareCaches('build/target', 'mixed', 'scratch')
    writeFileSync(join(checkout, '.gitignore'), 'target/\nmixed/cache/\nnode_modules/\n')
    writeFileSync(join(checkout, 'package.json'), '{}')
    mkdirSync(join(checkout, 'mixed'))
    writeFileSync(join(checkout, 'mixed/shipped.txt'), 'shipped\n')
    commit(checkout, 'feat: track shipped files', '.gitignore', 'package.json', 'mixed/shipped.txt')
    for (const dir of ['build/target', 'mixed/cache', 'scratch', 'node_modules']) {
      mkdirSync(join(checkout, dir), { recursive: true })
      writeFileSync(join(checkout, dir, 'objects.bin'), `cache of ${dir}\n`)
    }
    const robocopy = fakeRobocopy(1)
    const runner = fakeGit()
    const result = await manager({ platform: platformOverrides.windows, git: runner.run, run: robocopy.run, log }).createWorktree('app', 'wrenyard/aaaaaaaa')
    const main = realpathSync.native(checkout)
    const clone = robocopy.calls[0]!
    const excluded = clone.slice(clone.indexOf('/XD') + 1, clone.indexOf('/XF')).filter(path => path.startsWith(main))
    expect(excluded).toEqual([join(main, 'build/target'), join(main, 'scratch')])
    const commands = runner.calls.map(call => call.args[0] === '--no-optional-locks' ? call.args[1] : call.args[0])
    expect(commands.indexOf('status')).toBeGreaterThan(-1)
    expect(commands.indexOf('check-ignore')).toBeGreaterThan(commands.indexOf('status'))
    expect(result.prewarmed).toEqual(['build/target'])
    expect(readFileSync(join(result.path, 'build/target/objects.bin'), 'utf8')).toBe('cache of build/target\n')
    expect(readFileSync(join(result.path, 'mixed/shipped.txt'), 'utf8')).toBe('shipped\n')
    expect(existsSync(join(result.path, 'scratch'))).toBe(false)
    expect(robocopy.calls).toHaveLength(2)
    expect(git(result.path, 'status', '--porcelain', '-uall')).toBe('')
  })

  // Spec section 12.5 (B9): the default tool runner is an asynchronous child, so the daemon keeps its timers.
  it('keeps the event loop responsive while the default runner waits for a tool', async () => {
    let ticks = 0
    const timer = setInterval(() => { ticks++ }, 20)
    try {
      const code = await defaultCowRuntime('git').run(process.execPath, ['-e', 'setTimeout(() => {}, 400)'])
      expect(code).toBe(0)
      expect(ticks).toBeGreaterThan(5)
    } finally { clearInterval(timer) }
  })

  // Spec section 12.5 (B9): the listings of a large repository get a buffer far above the runner's default.
  it('reads the tracked manifest, the index flags and the LFS attributes with a buffer of at least 256 MiB', async () => {
    const target = staleMain()
    const runner = fakeGit()
    await manager({ platform: platformOverrides.windows, git: runner.run, run: fakeRobocopy(1).run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    const buffer = (args: string[]) => runner.calls.find(call => call.args.join(' ') === args.join(' '))!.maxBuffer
    expect(buffer(['ls-tree', '-r', '-z', target])).toBeGreaterThanOrEqual(256 * 1024 * 1024)
    expect(buffer(['ls-files', '-v', '-z'])).toBeGreaterThanOrEqual(256 * 1024 * 1024)
    expect(buffer(['ls-files', '-z', '--', ':(attr:filter=lfs)'])).toBeGreaterThanOrEqual(256 * 1024 * 1024)
  })
})

describe('ReFS index seed', () => {
  /** The seed succeeded and the fallback never ran. */
  const seededWith = (runner: ReturnType<typeof fakeGit>, path: string) => {
    const merges = runner.calls.filter(call => call.cwd === path && call.args.includes('read-tree')).map(call => call.args)
    expect(merges[0]).toEqual(specMerge)
    expect(merges.every(args => args.includes('-m'))).toBe(true)
    expect(log.mock.calls.map(([message]) => message)).toContain('index_seed: main')
    expect(log.mock.calls.flat().join('\n')).not.toContain(root)
  }
  /** A tracked file of the main checkout whose index entry records the known whole-second mtime `M`. */
  function recordedFile() {
    const M = new Date(Math.floor(Date.now() / 1000) * 1000 - 2000)
    writeFileSync(join(checkout, 'stable.txt'), 'AAAA\n')
    utimesSync(join(checkout, 'stable.txt'), M, M)
    commit(checkout, 'feat: add a stable file', 'stable.txt')
    return M
  }
  /** The worktree holds exactly the target commit: the index equals the tree and every file hashes to its blob. */
  const matchesTarget = (path: string, target: string) => {
    expect(git(path, 'rev-parse', 'HEAD')).toBe(target)
    expect(git(path, 'status', '--porcelain', '-uall')).toBe('')
    expect(treeEntries(path, git(path, 'ls-files', '-s'))).toEqual(treeEntries(path, git(path, 'ls-tree', '-r', 'HEAD')))
    for (const file of git(path, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')) expect(git(path, 'hash-object', '--', file)).toBe(git(path, 'rev-parse', `HEAD:${file}`))
  }
  /** Leaves the main checkout behind the target with an unstaged edit of a file the target changes, a staged edit of another, an untracked file and an ignored cache. */
  function dirtyMain() {
    writeFileSync(join(checkout, '.gitignore'), 'node_modules/\n')
    writeFileSync(join(checkout, 'package.json'), '{"name":"pkg"}\n')
    writeFileSync(join(checkout, 'doomed.txt'), 'removed by the target\n')
    commit(checkout, 'chore: prepare the manifest', '.gitignore', 'package.json', 'doomed.txt')
    const base = git(checkout, 'rev-parse', 'HEAD')
    writeFileSync(join(checkout, 'new.txt'), 'added by the target\n')
    git(checkout, 'rm', '-q', 'doomed.txt')
    writeFileSync(join(checkout, 'tracked.txt'), 'v2\n')
    commit(checkout, 'feat: advance the target', 'new.txt', 'tracked.txt')
    const target = git(checkout, 'rev-parse', 'HEAD')
    git(checkout, 'checkout', '-q', '--detach', base)
    writeFileSync(join(checkout, 'tracked.txt'), 'unstaged edit\n')
    writeFileSync(join(checkout, 'package.json'), '{"name":"pkg","staged":true}\n')
    git(checkout, 'add', 'package.json')
    writeFileSync(join(checkout, 'scratch.txt'), 'untracked scratch\n')
    mkdirSync(join(checkout, 'node_modules'))
    writeFileSync(join(checkout, 'node_modules', 'package.json'), '{"name":"pkg"}\n')
    return target
  }

  // Spec section 12.2 (B5), evidence of the fast path: the seeded index keeps the stat of every unchanged clone, so
  // Git does not read its content again, and the comparison rules live in the new worktree's own configuration alone.
  it('seeds the index from the main checkout and trusts the stat of the unchanged clones', async () => {
    writeFileSync(join(checkout, 'stable.txt'), 'stable content\n')
    commit(checkout, 'feat: add a stable file', 'stable.txt')
    ageMainFiles()
    const target = git(checkout, 'rev-parse', 'HEAD')
    // The clone copy differs in content but not in size or mtime, which is all the seeded comparison looks at.
    const robocopy = fakeRobocopy(1, false, { 'stable.txt': content => Buffer.from(content.toString().toUpperCase()) })
    const runner = fakeGit()
    const local = coreKeys('--local')
    const globalConfig = git(checkout, 'config', '--global', '--list')
    const result = await manager({ platform: platformOverrides.windows, git: runner.run, run: robocopy.run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    seededWith(runner, result.path)
    const inWorktree = runner.calls.filter(call => call.cwd === result.path)
    expect(inWorktree.filter(call => call.args.includes('read-tree'))).toHaveLength(1)
    expect(inWorktree.some(call => call.args.includes('--literal-pathspecs'))).toBe(false)
    // The main checkout's own file matches its index, so its stricter comparison names nothing to read.
    expect(runner.calls.filter(call => call.cwd === checkout).map(call => call.args)).toContainEqual(strictModified)
    // Nothing was rewritten or reported: Git compared the stat only. The default rules read the file and find it changed.
    expect(readFileSync(join(result.path, 'stable.txt'), 'utf8')).toBe('STABLE CONTENT\n')
    expect(git(result.path, 'status', '--porcelain', '-uall')).toBe('')
    expect(git(result.path, '-c', 'core.checkStat=default', '-c', 'core.trustCtime=true', 'status', '--porcelain', '-uall')).toBe(' M stable.txt')
    expect(git(result.path, 'rev-parse', 'HEAD')).toBe(target)
    expect(git(result.path, 'config', '--worktree', '--get', 'core.checkStat')).toBe('minimal')
    expect(git(result.path, 'config', '--worktree', '--get', 'core.trustCtime')).toBe('false')
    const worktreeDir = join(git(result.path, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'worktrees', basename(result.path))
    expect(readFileSync(join(worktreeDir, 'config.worktree'), 'utf8')).toMatch(/checkStat = minimal\n\s*trustCtime = false/u)
    // The main checkout gains the extension the worktree configuration needs and no `core.*` key anywhere.
    expect(git(checkout, 'config', '--local', '--get', 'extensions.worktreeConfig')).toBe('true')
    expect(coreKeys('--local')).toEqual(local)
    expect(git(checkout, 'config', '--global', '--list')).toEqual(globalConfig)
  })

  // Spec section 12.2 (B5): the main checkout behind the target with unstaged and staged changes still
  // yields a worktree that equals the target commit file by file, through the seeded merge alone.
  it('keeps the worktree equal to the target commit while the main checkout is behind with unstaged and staged changes', async () => {
    const target = dirtyMain()
    const runner = fakeGit()
    const result = await manager({ platform: platformOverrides.windows, git: runner.run, run: fakeRobocopy(1).run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    seededWith(runner, result.path)
    // Git refuses to merge over the unstaged edit of a file the target changed; the retry lifts that one check.
    expect(runner.calls.filter(call => call.cwd === result.path && call.args.includes('read-tree')).map(call => call.args))
      .toEqual([specMerge, [...specMerge.slice(0, -1), '-i', 'HEAD']])
    matchesTarget(result.path, target)
    expect(readFileSync(join(result.path, 'tracked.txt'), 'utf8')).toBe('v2\n')
    expect(readFileSync(join(result.path, 'package.json'), 'utf8')).toBe('{"name":"pkg"}\n')
    expect(readFileSync(join(result.path, 'new.txt'), 'utf8')).toBe('added by the target\n')
    for (const path of ['doomed.txt', 'scratch.txt']) expect(existsSync(join(result.path, path))).toBe(false)
  })

  // Spec section 12.2, scenario 8 of the review: the new worktree compares whole-second mtimes and sizes, so a
  // rewrite that keeps both would slip past a seeded entry. The main checkout's stricter comparison names such a path
  // and it is read again and restored. The rewrite happens more than a second after the entry was recorded (the only
  // case Git itself can see, through the ctime) and keeps the recorded mtime second.
  it.each([
    ['within the recorded second', (M: Date) => new Date(M.getTime() + 500)],
    ['at the exact recorded mtime', (M: Date) => M],
  ] as const)('restores the target content of a file the main checkout rewrote %s', async (_name, rewritten) => {
    const M = recordedFile()
    await new Promise(done => setTimeout(done, 1100))
    writeFileSync(join(checkout, 'stable.txt'), 'ZZZZ\n')
    utimesSync(join(checkout, 'stable.txt'), M, rewritten(M))
    expect(git(checkout, 'status', '--porcelain')).toBe(' M stable.txt')
    const runner = fakeGit()
    const result = await manager({ platform: platformOverrides.windows, git: runner.run, run: fakeRobocopy(1).run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    seededWith(runner, result.path)
    // The main checkout read that one file; the worktree repaired exactly it from the target.
    expect(runner.calls.filter(call => call.cwd === checkout && call.args.includes('diff-files')).map(call => call.args)).toEqual([strictModified])
    const repair = runner.calls.find(call => call.cwd === result.path && call.args.includes('checkout'))!
    expect(repair.args).toEqual([...strictRepair, 'stable.txt'])
    // Content, not status, is the evidence.
    expect(readFileSync(join(result.path, 'stable.txt'), 'utf8')).toBe('AAAA\n')
    expect(git(result.path, 'hash-object', '--', 'stable.txt')).toBe(git(result.path, 'rev-parse', 'HEAD:stable.txt'))
    expect(git(result.path, 'status', '--porcelain', '-uall')).toBe('')
  })

  // Spec section 12.2, scenario 8 of the review: a rewrite the main checkout committed is the recorded content itself,
  // so the seeded entry and the target agree on it and nothing is read.
  it('keeps the committed content of a same-second rewrite of the main checkout without reading it', async () => {
    const M = recordedFile()
    await new Promise(done => setTimeout(done, 1100))
    writeFileSync(join(checkout, 'stable.txt'), 'ZZZZ\n')
    utimesSync(join(checkout, 'stable.txt'), M, new Date(M.getTime() + 500))
    commit(checkout, 'feat: rewrite within the recorded second', 'stable.txt')
    expect(git(checkout, 'status', '--porcelain', '-uall')).toBe('')
    const runner = fakeGit()
    const result = await manager({ platform: platformOverrides.windows, git: runner.run, run: fakeRobocopy(1).run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    seededWith(runner, result.path)
    expect(runner.calls.some(call => call.cwd === result.path && call.args.includes('--literal-pathspecs'))).toBe(false)
    expect(readFileSync(join(result.path, 'stable.txt'), 'utf8')).toBe('ZZZZ\n')
    expect(git(result.path, 'hash-object', '--', 'stable.txt')).toBe(git(result.path, 'rev-parse', 'HEAD:stable.txt'))
  })

  /** A merge left unresolved in the main checkout. */
  function conflictMain() {
    writeFileSync(join(checkout, 'tracked.txt'), 'v2\n')
    commit(checkout, 'feat: advance the target', 'tracked.txt')
    const target = git(checkout, 'rev-parse', 'HEAD')
    git(checkout, 'checkout', '-qb', 'side', 'HEAD~1')
    writeFileSync(join(checkout, 'tracked.txt'), 'side\n')
    git(checkout, 'commit', '-qam', 'feat: a diverging side')
    git(checkout, 'checkout', '-q', 'main')
    try { git(checkout, 'merge', 'side') } catch { /* The conflict is the point. */ }
    return target
  }

  // Spec section 12.2 (B6): each condition the seed cannot handle is named in the log, the plain rebuild
  // runs instead, and the result still equals the target commit.
  it.each([
    ['split index', 'split_index', () => git(checkout, 'update-index', '--split-index')],
    ['sparse checkout', 'sparse_checkout', () => git(checkout, 'config', 'core.sparseCheckout', 'true')],
    ['assume-unchanged entry', 'flagged_entries', () => git(checkout, 'update-index', '--assume-unchanged', 'tracked.txt')],
    ['skip-worktree entry', 'flagged_entries', () => git(checkout, 'update-index', '--skip-worktree', 'tracked.txt')],
  ] as const)('falls back to the plain rebuild for a %s in the main checkout and still matches the target', async (_name, reason, condition) => {
    const target = dirtyMain()
    condition()
    const runner = fakeGit()
    const result = await manager({ platform: platformOverrides.windows, git: runner.run, run: fakeRobocopy(1).run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(log.mock.calls).toContainEqual([`index_seed: fallback(${reason})`, 'warn'])
    expect(runner.calls.filter(call => call.cwd === result.path && call.args.includes('read-tree')).map(call => call.args)).toEqual([['read-tree', 'HEAD']])
    matchesTarget(result.path, target)
  })

  // Spec section 12.2 (B6): an unmerged index is no eligibility reason, so the seed is copied and both
  // merges refuse it; the plain rebuild then replaces the copied index.
  it('falls back to the plain rebuild for an unresolved conflict in the main checkout', async () => {
    const target = conflictMain()
    expect(git(checkout, 'status', '--porcelain')).toBe('UU tracked.txt')
    const runner = fakeGit()
    const result = await manager({ platform: platformOverrides.windows, git: runner.run, run: fakeRobocopy(1).run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(log.mock.calls).toContainEqual(['index_seed: fallback(read_tree_merge_failed)', 'warn'])
    expect(runner.calls.filter(call => call.cwd === result.path && call.args.includes('read-tree')).map(call => call.args))
      .toEqual([specMerge, [...specMerge.slice(0, -1), '-i', 'HEAD'], ['read-tree', 'HEAD']])
    matchesTarget(result.path, target)
    expect(readFileSync(join(result.path, 'tracked.txt'), 'utf8')).toBe('v2\n')
  })
})

describe('cache prewarm', () => {
  /** A UE game repository with an ignored cache in every candidate shape, one partially tracked and one linked. */
  function gameFixture() {
    writeFileSync(join(checkout, '.gitignore'), 'node_modules/\nIntermediate/\nBinaries/\nDerivedDataCache/\nPlugins/*/Intermediate/\nSaved/\n')
    writeFileSync(join(checkout, 'package.json'), '{"name":"game"}\n')
    writeFileSync(join(checkout, 'Game.uproject'), '{}\n')
    mkdirSync(join(checkout, 'Plugins', 'UI', 'Source'), { recursive: true })
    writeFileSync(join(checkout, 'Plugins', 'UI', 'Source', 'UI.uiconfig'), '{}')
    commit(checkout, 'feat: describe the game', '.gitignore', 'package.json', 'Game.uproject', 'Plugins/UI/Source/UI.uiconfig')
    for (const dir of ['node_modules', 'Intermediate', 'Binaries/Win64', 'Plugins/UI/Intermediate', 'Saved/Logs']) {
      mkdirSync(join(checkout, dir), { recursive: true })
      writeFileSync(join(checkout, dir, 'objects.bin'), `cache of ${dir}\n`)
    }
    // A tracked file inside Binaries makes the whole directory partially tracked.
    writeFileSync(join(checkout, 'Binaries', 'Win64', 'tracked.txt'), 'shipped\n')
    git(checkout, 'add', '-f', 'Binaries/Win64/tracked.txt')
    git(checkout, 'commit', '-qm', 'feat: track a binary')
    mkdirSync(join(root, 'elsewhere'))
    symlinkSync(join(root, 'elsewhere'), join(checkout, 'DerivedDataCache'))
  }

  it.each(['absent', 'empty'])('does not infer caches from manifests when prewarm is %s', async mode => {
    gameFixture()
    if (mode === 'empty') declareCaches()
    const runner = fakeGit()
    const result = await manager({ platform: platformOverrides.apfs, git: runner.run, log }).createWorktree('app')
    expect(result.prewarmed).toEqual([])
    expect(runner.calls.some(call => call.args.includes('ls-tree') || call.args.includes('check-ignore'))).toBe(false)
    expect(existsSync(join(result.path, 'node_modules'))).toBe(false)
    expect(existsSync(join(result.path, 'Intermediate'))).toBe(false)
  })

  it('clones declared ignored files on the same volume and leaves tracked files alone', async () => {
    gameFixture()
    declareCaches('node_modules', 'Binaries', 'DerivedDataCache', 'Plugins/UI/Intermediate', 'scratch', 'Intermediate')
    mkdirSync(join(checkout, 'scratch'))
    const platform: CowPlatform = { ...platformOverrides.apfs, deviceId: path => (path.endsWith('Plugins/UI/Intermediate') ? 2 : 1) }
    const runner = fakeGit()
    const result = await manager({ platform, git: runner.run, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(result).toMatchObject({ cow: true, lfs_cow: false, prewarmed: ['node_modules', 'Binaries', 'Intermediate'] })
    expect(runner.calls.filter(({ args }) => args.includes('--others')).map(({ args }) => args.at(-1))).toEqual(['Binaries', 'scratch'])
    expect(runner.calls.some(({ args }) => args.includes('--stdin'))).toBe(false)
    expect(readFileSync(join(result.path, 'node_modules', 'objects.bin'), 'utf8')).toBe('cache of node_modules\n')
    expect(readFileSync(join(result.path, 'Intermediate', 'objects.bin'), 'utf8')).toBe('cache of Intermediate\n')
    for (const dir of ['DerivedDataCache', 'Plugins/UI/Intermediate', 'Saved']) expect(existsSync(join(result.path, dir))).toBe(false)
    expect(existsSync(join(result.path, 'Binaries', 'Win64', 'tracked.txt'))).toBe(true)
    expect(readFileSync(join(result.path, 'Binaries', 'Win64', 'objects.bin'), 'utf8')).toBe('cache of Binaries/Win64\n')
    expect(log).toHaveBeenCalledWith('cache_prewarmed(Binaries, files=1)')
    expect(git(result.path, 'status', '--porcelain', '-uall')).toBe('')
    expect(log.mock.calls.map(([message]) => message)).toContain('cache_prewarmed(node_modules, Intermediate)')
    for (const reason of ['DerivedDataCache, not_directory', 'Plugins/UI/Intermediate, cross_volume', 'scratch, not_ignored']) {
      expect(log).toHaveBeenCalledWith(`cache_prewarm_skipped(${reason})`, 'warn')
    }
  })

  // Incremental prewarm must be idempotent even when the clone sets a new modification time.
  it.each(['linux', 'apfs'] as const)('repairs only missing or stale ignored files on %s without listing them in Git', async kind => {
    const worktreePath = join(root, 'slot')
    git(checkout, 'worktree', 'add', '--detach', worktreePath)
    const source = join(checkout, 'cache')
    const destination = join(worktreePath, 'cache')
    mkdirSync(join(source, 'nested'), { recursive: true })
    mkdirSync(destination)
    writeFileSync(join(source, 'nested/helper.exe'), 'new')
    for (const name of ['resized', 'updated', 'current']) {
      writeFileSync(join(source, name), 'new')
      writeFileSync(join(destination, name), name === 'current' ? 'new' : name === 'updated' ? 'old' : 'shorter')
      utimesSync(join(source, name), 100, 100)
      utimesSync(join(destination, name), 100, name === 'updated' ? 99 : 100)
    }
    const cloneFile = vi.fn((from: string, to: string) => copyFileSync(from, to))
    const runner = fakeGit()
    const platform = { ...platformOverrides[kind], deviceId: () => 1, cloneFile }
    const runtime = { ...defaultCowRuntime('git'), platform, git: runner.run, log }
    const fingerprintPath = join(root, 'cache-fingerprints.json')
    const warm = () => prewarmCaches(runtime, { supported: true, sourceVolume: { dev: 1 } }, { checkout, worktreePath, prewarm: ['cache'], reused: true, fingerprintPath })
    expect(await warm()).toEqual(['cache'])
    expect(log).toHaveBeenCalledWith('cache_prewarmed(cache, files=3)')
    for (const name of ['nested/helper.exe', 'resized', 'updated']) expect(readFileSync(join(destination, name), 'utf8')).toBe('new')
    expect(await warm()).toEqual([])
    expect(log).toHaveBeenCalledWith('cache_prewarm_up_to_date(cache, fast_path)')
    expect(cloneFile).toHaveBeenCalledTimes(3)
    expect(runner.calls.filter(({ args }) => args.includes('--others') || args.includes('--stdin'))).toEqual([])
  })

  it('uses incremental robocopy for an existing ignored tree and preserves it on failure', async () => {
    const worktreePath = join(root, 'slot')
    git(checkout, 'worktree', 'add', '--detach', worktreePath)
    const source = join(checkout, 'cache')
    const destination = join(worktreePath, 'cache')
    mkdirSync(join(source, 'nested'), { recursive: true })
    mkdirSync(destination)
    writeFileSync(join(source, 'nested/helper.exe'), 'missing')
    writeFileSync(join(source, 'updated'), 'new')
    writeFileSync(join(destination, 'updated'), 'old')
    utimesSync(join(destination, 'updated'), 99, 99)
    writeFileSync(join(destination, 'local'), 'keep')
    const runner = fakeGit()
    const { run, calls } = fakeRobocopy(1)
    const runtime = { platform: platformOverrides.windows, git: runner.run, run, log }
    const fingerprintPath = join(root, 'cache-fingerprints.json')
    const warm = () => prewarmCaches(runtime, { supported: true, sourceVolume: { root: 'v:/' } }, { checkout, worktreePath, prewarm: ['cache'], reused: true, fingerprintPath })
    expect(await warm()).toEqual(['cache'])
    expect(readFileSync(join(destination, 'nested/helper.exe'), 'utf8')).toBe('missing')
    expect(readFileSync(join(destination, 'updated'), 'utf8')).toBe('new')
    expect(await warm()).toEqual([])
    expect(log).toHaveBeenCalledWith('cache_prewarm_up_to_date(cache, fast_path)')
    writeFileSync(join(source, 'updated'), 'changed')
    utimesSync(join(source, 'updated'), 200, 200)
    expect(await warm()).toEqual(['cache'])
    expect(readFileSync(join(destination, 'updated'), 'utf8')).toBe('changed')
    rmSync(destination, { recursive: true, force: true })
    expect(await warm()).toEqual(['cache'])
    expect(readFileSync(join(destination, 'nested/helper.exe'), 'utf8')).toBe('missing')
    mkdirSync(destination, { recursive: true })
    writeFileSync(join(destination, 'local'), 'keep')
    expect(calls).toHaveLength(3)
    expect(calls[0]).toEqual([source, destination, '/E', '/XJ', '/COPY:DAT', '/MT:32', '/R:0', '/W:0', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'])
    run.mockResolvedValueOnce(8)
    writeFileSync(join(source, 'updated'), 'failure')
    utimesSync(join(source, 'updated'), 300, 300)
    expect(await warm()).toEqual([])
    expect(log).toHaveBeenCalledWith('cache_prewarm_skipped(cache, copy_failed(robocopy exited with code 8))', 'warn')
    expect(readFileSync(join(destination, 'local'), 'utf8')).toBe('keep')
    expect(runner.calls.filter(({ args }) => args.includes('--others') || args.includes('--stdin'))).toEqual([])
  })

  it('fills a missing cache file when resuming a retained worktree with local edits', async () => {
    declareCaches('cache')
    const projects = manager({ platform: platformOverrides.apfs, log })
    const { path, branch, worktree_id } = await projects.createWorktree('app')
    mkdirSync(join(path, 'cache'))
    mkdirSync(join(checkout, 'cache'))
    writeFileSync(join(checkout, 'cache/helper.exe'), 'new')
    writeFileSync(join(path, 'tracked.txt'), 'in progress')
    await prepareWorktree(projects, 'app', worktree_id, branch, true)
    expect(readFileSync(join(path, 'cache/helper.exe'), 'utf8')).toBe('new')
    expect(readFileSync(join(path, 'tracked.txt'), 'utf8')).toBe('in progress')
  })

  it('copies only files ignored on both branches and untracked in both indexes', async () => {
    const worktreePath = join(root, 'slot')
    mkdirSync(join(checkout, 'bin'))
    writeFileSync(join(checkout, '.gitignore'), '*.exe\n')
    writeFileSync(join(checkout, 'bin/shipped.exe'), 'target')
    git(checkout, 'add', '-f', 'bin/shipped.exe')
    commit(checkout, 'feat: ship a binary', '.gitignore')
    git(checkout, 'worktree', 'add', '--detach', worktreePath)
    git(checkout, 'rm', '--cached', 'bin/shipped.exe')
    writeFileSync(join(checkout, '.gitignore'), '*.exe\n*.ini\n')
    writeFileSync(join(checkout, 'bin/shipped.exe'), 'main version')
    writeFileSync(join(checkout, 'bin/tracked.exe'), 'main only')
    git(checkout, 'add', '-f', 'bin/tracked.exe')
    commit(checkout, 'feat: change shipped binary', '.gitignore')
    writeFileSync(join(checkout, 'bin/helper tool.exe'), 'ignored')
    writeFileSync(join(checkout, 'bin/local.ini'), 'visible on target')
    writeFileSync(join(checkout, 'bin/notes.txt'), 'untracked')
    const runtime = { ...defaultCowRuntime('git'), platform: platformOverrides.apfs, log }
    expect(await prewarmCaches(runtime, { supported: true, sourceVolume: { dev: 1 } }, { checkout, worktreePath, prewarm: ['bin'] })).toEqual(['bin'])
    expect(readdirSync(join(worktreePath, 'bin')).sort()).toEqual(['helper tool.exe', 'shipped.exe'])
    expect(readFileSync(join(worktreePath, 'bin/shipped.exe'), 'utf8')).toBe('target')
    expect(readFileSync(join(worktreePath, 'bin/helper tool.exe'), 'utf8')).toBe('ignored')
    expect(git(worktreePath, 'status', '--porcelain', '-uall')).toBe('')
  })

  it('respects exceptions to a contents-only ignore rule on both first use and reuse', async () => {
    const worktreePath = join(root, 'slot')
    writeFileSync(join(checkout, '.gitignore'), 'cache/*\n!cache/keep.txt\n')
    commit(checkout, 'feat: keep a visible file', '.gitignore')
    git(checkout, 'worktree', 'add', '--detach', worktreePath)
    writeFileSync(join(checkout, '.gitignore'), 'cache/\n')
    mkdirSync(join(checkout, 'cache'))
    writeFileSync(join(checkout, 'cache/keep.txt'), 'visible on target')
    const runtime = { ...defaultCowRuntime('git'), platform: platformOverrides.apfs, log }
    for (const name of ['first', 'second']) {
      writeFileSync(join(checkout, 'cache', name), 'ignored')
      expect(await prewarmCaches(runtime, { supported: true, sourceVolume: { dev: 1 } }, { checkout, worktreePath, prewarm: ['cache'] })).toEqual(['cache'])
      expect(readFileSync(join(worktreePath, 'cache', name), 'utf8')).toBe('ignored')
    }
    expect(git(worktreePath, 'status', '--porcelain', '-uall')).toBe('')
  })

  it('blocks nested links, links back to the checkout and foreign volumes during repair', async () => {
    const worktreePath = join(root, 'slot')
    git(checkout, 'worktree', 'add', '--detach', worktreePath)
    for (const dir of ['unsafe', 'linked', 'foreign']) {
      mkdirSync(join(checkout, dir, 'cache/nested'), { recursive: true })
      mkdirSync(join(worktreePath, dir, 'cache'), { recursive: true })
      writeFileSync(join(checkout, dir, 'cache/nested/file'), 'cache')
    }
    symlinkSync(root, join(worktreePath, 'unsafe/cache/nested'))
    symlinkSync(join(checkout, 'tracked.txt'), join(checkout, 'linked/cache/back'))
    const platform = { ...platformOverrides.apfs, deviceId: (path: string) => path.includes('foreign') ? 2 : 1, cloneFile: vi.fn() }
    const runtime = { ...defaultCowRuntime('git'), platform, log }
    const prewarm = ['unsafe/cache', 'linked/cache', 'foreign/cache']
    expect(await prewarmCaches(runtime, { supported: true, sourceVolume: { dev: 1 } }, { checkout, worktreePath, prewarm, reused: true })).toEqual([])
    expect(platform.cloneFile).not.toHaveBeenCalled()
    for (const reason of ['unsafe/cache, unsafe_parent', 'linked/cache, links_back', 'foreign/cache, cross_volume']) {
      expect(log).toHaveBeenCalledWith(`cache_prewarm_skipped(${reason})`, 'warn')
    }
  })

  // Spec section 7.1 (B3): without a supported probe nothing is ever copied.
  it('never copies a cache when the probe is unsupported', async () => {
    gameFixture()
    declareCaches('Intermediate')
    const copyTree = vi.fn()
    const result = await manager({ platform: { ...platformOverrides.noReflink, copyTree }, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(copyTree).not.toHaveBeenCalled()
    expect(result).toMatchObject({ cow: false, prewarmed: [] })
    expect(readdirSync(result.path)).not.toContain('node_modules')
  })

  it('keeps large caches and continues without consulting volume free space', async () => {
    declareCaches('node_modules', 'Intermediate')
    writeFileSync(join(checkout, '.gitignore'), 'node_modules/\nIntermediate/\n')
    writeFileSync(join(checkout, 'package.json'), '{}')
    writeFileSync(join(checkout, 'Game.uproject'), '{}')
    commit(checkout, 'feat: add package manifest', '.gitignore', 'package.json', 'Game.uproject')
    mkdirSync(join(checkout, 'node_modules'))
    closeSync(openSync(join(checkout, 'node_modules', 'large.bin'), 'w'))
    truncateSync(join(checkout, 'node_modules', 'large.bin'), 2 * GiB)
    mkdirSync(join(checkout, 'Intermediate'))
    writeFileSync(join(checkout, 'Intermediate', 'small.bin'), 'x')
    const cow = { platform: platformOverrides.apfs, log, availableBytes: vi.fn().mockReturnValueOnce(100 * GiB).mockReturnValue(40 * GiB) }
    const result = await manager(cow).createWorktree('app')
    expect(cow.availableBytes).not.toHaveBeenCalled()
    expect(result.prewarmed).toEqual(['node_modules', 'Intermediate'])
    expect(statSync(join(result.path, 'node_modules/large.bin')).size).toBe(2 * GiB)
    expect(readFileSync(join(result.path, 'Intermediate/small.bin'), 'utf8')).toBe('x')
  })

  // Spec section 7.3: a failing directory is removed and logged; the rest continues.
  it('removes the partial copy of a failing directory and continues with the next one', async () => {
    declareCaches('node_modules', 'Intermediate')
    writeFileSync(join(checkout, '.gitignore'), 'node_modules/\nIntermediate/\n')
    commit(checkout, 'feat: ignore caches', '.gitignore')
    for (const dir of ['node_modules', 'Intermediate']) {
      mkdirSync(join(checkout, dir))
      writeFileSync(join(checkout, dir, 'objects.bin'), 'cache\n')
    }
    const copyTree = vi.fn(async (source: string, target: string) => {
      mkdirSync(target, { recursive: true })
      copyFileSync(join(source, 'objects.bin'), join(target, 'objects.bin'))
      if (source.endsWith('node_modules')) throw errno('EIO')
    })
    const result = await manager({ platform: { ...platformOverrides.apfs, copyTree }, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(result.prewarmed).toEqual(['Intermediate'])
    expect(existsSync(join(result.path, 'node_modules'))).toBe(false)
    expect(readFileSync(join(result.path, 'Intermediate/objects.bin'), 'utf8')).toBe('cache\n')
    expect(log).toHaveBeenCalledWith('cache_prewarm_skipped(node_modules, copy_failed(EIO))', 'warn')
  })

  // Spec section 7.2 condition 5.
  it('skips a directory that links back into the main checkout', async () => {
    declareCaches('node_modules')
    writeFileSync(join(checkout, '.gitignore'), 'node_modules/\n')
    writeFileSync(join(checkout, 'package.json'), '{}')
    commit(checkout, 'feat: add package manifest', '.gitignore', 'package.json')
    mkdirSync(join(checkout, 'node_modules'))
    symlinkSync(join(checkout, 'tracked.txt'), join(checkout, 'node_modules', 'back.txt'))
    const copyTree = vi.fn()
    const result = await manager({ platform: { ...platformOverrides.apfs, copyTree }, log }).createWorktree('app', 'wrenyard/aaaaaaaa', { startRef: 'refs/heads/main' })
    expect(copyTree).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('cache_prewarm_skipped(node_modules, links_back)', 'warn')
    expect(result.prewarmed).toEqual([])
  })
})
