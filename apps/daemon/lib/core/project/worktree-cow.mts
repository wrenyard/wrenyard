import { execBatchFile, spawnBatch } from '@wrenyard/execution'
import { createHash, randomBytes } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { access, copyFile, cp, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises'
import { release } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { runGit, type GitRunResult } from '../vcs/git.mts'
import { TicketError } from '../ticket/types.mts'
import { privateHomePath } from './commit-hygiene.mts'

/**
 * Native copy-on-write support for new worktrees: whether the main checkout's
 * volume can clone blocks into the worktree root, how the checkout then runs,
 * and which ignored cache directories are cloned into the new worktree.
 * Every platform question and every command is injectable (spec sections 6 and 7).
 */

/** The platform facts and means the probe and the copies rely on. */
export interface CowPlatform {
  readonly platform: NodeJS.Platform
  /** `stat.dev` of an existing path. */
  deviceId(path: string): number | Promise<number>
  /** macOS: file system type name of the mount holding the path, e.g. `apfs`. */
  mountType(path: string): string | undefined | Promise<string | undefined>
  /** Windows: the operating system release, e.g. `10.0.26100`. */
  osRelease(): string
  /** Windows: the volume root of a path, e.g. `V:\`. */
  volumeRoot(path: string): string
  /** Clones one file using the platform's native copy-on-write support. */
  cloneFile(source: string, target: string): void | Promise<void>
  /** Windows: `fsutil file queryExtentsAndRefCounts <path>`. */
  extentRefCounts(path: string): { code: number; stdout: string } | Promise<{ code: number; stdout: string }>
  /** Copies a directory. Robocopy also reports when an existing tree needed no updates. */
  copyTree(source: string, target: string, run: CowToolRunner): Promise<void | 'current'>
}

export type CowGitRunner = (cwd: string, args: readonly string[], options?: { env?: NodeJS.ProcessEnv; maxBuffer?: number; input?: string }) => Promise<GitRunResult>
/** Runs a native tool and returns its exit code. */
export type CowToolRunner = (command: string, args: readonly string[]) => Promise<number>

export interface CowRuntime {
  readonly platform: CowPlatform
  readonly git: CowGitRunner
  readonly run: CowToolRunner
  log(message: string, level?: 'info' | 'warn'): void
}

/** Buffer for the Git listings of a whole repository: a 400k file checkout prints tens of megabytes (spec section 12.5). */
const MANIFEST_MAX_BUFFER = 256 * 1024 * 1024

export function defaultCowRuntime(gitBin: string): CowRuntime {
  return {
    platform: nativeCowPlatform,
    git: (cwd, args, options) => runGit(cwd, args, { gitBin, ...options, work: 'git' }),
    // An asynchronous child: a clone of tens of gigabytes must not hold the daemon's event loop (spec section 12.5).
    run: (command, args) => new Promise<number>((done, reject) => {
      const child = spawnBatch(command, args, { stdio: 'ignore', windowsHide: true, env: { ...process.env, LC_ALL: 'C' } }, 'copy')
      child.once('error', reject)
      child.once('close', (code, signal) => {
        if (code === null) reject(new Error(`${command} terminated by signal ${signal}`))
        else done(code)
      })
    }),
    log: (message, level = 'info') => console[level](message),
  }
}

const CLONE_FORCE = constants.COPYFILE_FICLONE_FORCE
/** robocopy exit codes below this are success; 8 and above report failures. */
const ROBOCOPY_FAILURE = 8
const PATHSPEC_CHUNK = 100

/** Windows 11 24H2 is the first release whose ReFS copies clone blocks by default. */
const WINDOWS_CLONE_BUILD = 26100

async function run(command: string, args: string[]): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await execBatchFile(command, args, { maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } }, 'copy')
    return { code: 0, stdout }
  } catch (error) {
    const { code, stdout } = error as Partial<GitRunResult>
    return { code: typeof code === 'number' ? code : 1, stdout: stdout ?? '' }
  }
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}

/** The file system type of the longest mount point that holds the path, as `/sbin/mount` prints it. */
async function mountTableType(path: string): Promise<string | undefined> {
  const listing = await run('/sbin/mount', [])
  if (listing.code !== 0) return undefined
  const canonical = await realpath(path).catch(() => path)
  let best: { mount: string; type: string } | undefined
  for (const line of listing.stdout.split('\n')) {
    const match = /^(\S+) on (\S+) \(([^)]+)\)$/u.exec(line.trim())
    if (!match) continue
    const mount = match[2] as string
    const base = mount.endsWith('/') ? mount : `${mount}/`
    if (canonical !== mount && !canonical.startsWith(base)) continue
    if (!best || mount.length > best.mount.length) best = { mount, type: (match[3] as string).split(',')[0]!.trim().toLowerCase() }
  }
  return best?.type
}

export const nativeCowPlatform: CowPlatform = {
  platform: process.platform,
  deviceId: async path => (await stat(path)).dev,
  mountType: mountTableType,
  osRelease: () => release(),
  volumeRoot: path => parse(resolve(path)).root,
  // `copyFile` reaches `copyfile` on Linux (FICLONE with the force flag) and `CopyFileW` on Windows.
  async cloneFile(source, target) {
    if (this.platform === 'darwin') {
      const { code } = await run('/bin/cp', ['-c', source, target])
      if (code !== 0) throw new Error(`cp exited with code ${code}`)
      return
    }
    await copyFile(source, target, this.platform === 'win32' ? 0 : CLONE_FORCE)
  },
  extentRefCounts: path => run('fsutil', ['file', 'queryExtentsAndRefCounts', path]),
  // Only the means of spec section 6.1: `cp -c` once the same APFS volume is confirmed, `FICLONE`, or `robocopy`
  // without `/Z` or `/NOCLONE`.
  async copyTree(source, target, tool) {
    if (this.platform === 'win32') {
      // `/COPY:DAT` keeps the last write time and `/R:0 /W:0` refuses to wait for a locked file (spec section 12.5).
      const code = await tool('robocopy', [source, target, '/E', '/XJ', '/COPY:DAT', '/MT:32', '/R:0', '/W:0', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'])
      if (code >= ROBOCOPY_FAILURE) throw new Error(`robocopy exited with code ${code}`)
      // Bit 0 means files were copied. Extra files in a reused cache set bit 1 independently.
      if ((code & 1) === 0) return 'current'
      return
    }
    await mkdir(dirname(target), { recursive: true })
    if (this.platform === 'darwin') {
      const code = await tool('/bin/cp', ['-c', '-p', '-R', source, target])
      if (code !== 0) throw new Error(`cp exited with code ${code}`)
      return
    }
    await cp(source, target, { recursive: true, mode: CLONE_FORCE, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false })
  },
}

export interface CowProbe {
  readonly supported: boolean
  /** The native means available: `apfs` (`cp -c`), `reflink` (`FICLONE`) or `refs` (`robocopy`). */
  readonly method?: 'apfs' | 'reflink' | 'refs'
  /** Why cloning is unavailable, as a token without any path. */
  readonly reason?: string
  /** The source volume, for same-volume checks of cache directories. */
  readonly sourceVolume?: { readonly dev: number } | { readonly root: string }
}

const PROBE_PREFIX = '.wrenyard-cow-probe-'

/** A failure as a short token: an error code or name, never a message that could carry a path. */
function failureCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as NodeJS.ErrnoException).code
    if (typeof code === 'string') return code
    const name = (error as Error).name
    if (typeof name === 'string') return name
  }
  return 'error'
}

/** Why a native copy tool failed: its exit code when it reports one, else the error code. */
function copyFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  return /^(?:cp|robocopy) exited with code \d+$/u.test(message) ? message : failureCode(error)
}

/** Reference counts of every extent line: the last `0x` number on each line, whatever the localized labels are. */
export function parseExtentRefCounts(output: string): number[] {
  const counts: number[] = []
  for (const line of output.split(/\r?\n/u)) {
    const numbers = [...line.matchAll(/0x[0-9a-f]+/giu)]
    if (numbers.length) counts.push(Number.parseInt(numbers.at(-1)![0].slice(2), 16))
  }
  return counts
}

function normalizeVolumeRoot(root: string): string {
  return root.replaceAll('/', '\\').toLowerCase()
}

/**
 * Decides whether `source` (the directory the clone reads from, on the main checkout's volume)
 * can clone blocks into `targetRoot`. Never throws and leaves no probe file behind.
 */
export async function probeCow(source: string, targetRoot: string, platform: CowPlatform): Promise<CowProbe> {
  const unsupported = (reason: string): CowProbe => ({ supported: false, reason })
  let created = false
  try {
    await mkdir(targetRoot, { recursive: true })
    if (!await exists(source)) {
      created = await mkdir(source, { recursive: true }) !== undefined
    }
    if (platform.platform === 'darwin') {
      const dev = await platform.deviceId(source)
      if (dev !== await platform.deviceId(targetRoot)) return unsupported('cross_volume')
      const type = await platform.mountType(source)
      if (type !== 'apfs') return unsupported(`not_apfs(${type ?? 'unknown'})`)
      return { supported: true, method: 'apfs', sourceVolume: { dev } }
    }
    if (platform.platform === 'linux' || platform.platform === 'win32') {
      if (platform.platform === 'win32') {
        const build = Number(platform.osRelease().split('.')[2])
        if (!Number.isInteger(build) || build < WINDOWS_CLONE_BUILD) return unsupported('windows_build_below_26100')
        if (normalizeVolumeRoot(platform.volumeRoot(source)) !== normalizeVolumeRoot(platform.volumeRoot(targetRoot))) return unsupported('cross_volume')
      }
      const probe = join(source, `${PROBE_PREFIX}${randomBytes(4).toString('hex')}`)
      const copy = join(targetRoot, `${PROBE_PREFIX}${randomBytes(4).toString('hex')}`)
      try {
        await writeFile(probe, randomBytes(platform.platform === 'win32' ? 1024 * 1024 : 64 * 1024))
        try { await platform.cloneFile(probe, copy) } catch (error) { return unsupported(`clone_failed(${failureCode(error)})`) }
        if (platform.platform === 'win32') {
          const extents = await platform.extentRefCounts(copy)
          if (extents.code !== 0) return unsupported(`fsutil_failed(${extents.code})`)
          const counts = parseExtentRefCounts(extents.stdout)
          if (!counts.length) return unsupported('refcount_unparsed')
          if (counts.some(count => count < 2)) return unsupported(`refcount_${Math.min(...counts)}`)
          return { supported: true, method: 'refs', sourceVolume: { root: platform.volumeRoot(source) } }
        }
        return { supported: true, method: 'reflink', sourceVolume: { dev: await platform.deviceId(source) } }
      } finally {
        try { await rm(probe, { force: true }) } finally { await rm(copy, { force: true }) }
      }
    }
    return unsupported(`unsupported_platform(${platform.platform})`)
  } catch (error) {
    return unsupported(`probe_error(${failureCode(error)})`)
  } finally {
    if (created) {
      try { await rmdir(source) } catch { /* Something else started using the directory; leave it. */ }
    }
  }
}

async function sameVolume(probe: CowProbe, platform: CowPlatform, path: string): Promise<boolean> {
  const volume = probe.sourceVolume
  if (!volume) return false
  if ('dev' in volume) return await platform.deviceId(path) === volume.dev
  return normalizeVolumeRoot(platform.volumeRoot(path)) === normalizeVolumeRoot(volume.root)
}

/** How the checkout of a new worktree runs (spec section 6.2). */
export type CowCheckoutMode = 'refs' | 'lfs' | 'standard'

export interface CowCheckoutPlan {
  readonly probe: CowProbe
  /** The target commit tracks LFS pointers and `git lfs` is usable. */
  readonly usesLfs: boolean
  /** `refs`: Windows same-volume ReFS, `--no-checkout` then a `robocopy` clone. `lfs`: skip the smudge, then `git lfs checkout`. */
  readonly mode: CowCheckoutMode
}

interface CacheTarget {
  readonly checkout: string
  readonly worktreePath: string
  readonly prewarm?: readonly string[]
  readonly reused?: boolean
  /** Persistent per-worktree records for the lightweight source fingerprints. */
  readonly fingerprintPath?: string
}

export interface CheckoutTarget extends CacheTarget {
  /** The shared Git directory of the main checkout; LFS objects and the probe live on its volume. */
  readonly commonDir: string
}

async function must(runtime: CowRuntime, cwd: string, args: string[], maxBuffer?: number): Promise<string> {
  const result = await runtime.git(cwd, args, maxBuffer ? { maxBuffer } : undefined)
  if (result.code !== 0) throw new TicketError('git_failed', `git ${args[0]} failed in the new worktree: ${detail(result)}`)
  return result.stdout
}

/** The tail of a failed command without any local path (spec section 8). */
function detail(result: GitRunResult): string {
  return redactPaths(result.stderr.trim()).slice(-400) || `exit code ${result.code}`
}

/** Replaces home directories first, then any other absolute POSIX or Windows path. */
export function redactPaths(text: string): string {
  return text
    .replace(new RegExp(privateHomePath.source, 'giu'), '[private home path]')
    .replace(/(?<![\w-])\/[^\s'"]+/gu, '[path]')
    .replace(/[A-Za-z]:\\[^\s'"]+/gu, '[path]')
}

async function lfsAvailable(runtime: CowRuntime, checkout: string): Promise<boolean> {
  return (await runtime.git(checkout, ['lfs', 'version'])).code === 0
}

/** Spec section 6.2 condition 2: the target commit tracks LFS files and the repository stores LFS objects. */
async function targetUsesLfs(runtime: CowRuntime, target: CheckoutTarget, ref: string): Promise<boolean> {
  if (!await exists(join(target.commonDir, 'lfs', 'objects')) || !await lfsAvailable(runtime, target.checkout)) return false
  const files = await runtime.git(target.checkout, ['lfs', 'ls-files', '--name-only', ref])
  return files.code === 0 && files.stdout.trim().length > 0
}

/** Spec section 12.3: the paths the attributes mark as LFS, read by Git itself without starting git-lfs. */
async function lfsAttributePaths(runtime: CowRuntime, worktreePath: string): Promise<string[]> {
  const listing = await runtime.git(worktreePath, ['ls-files', '-z', '--', ':(attr:filter=lfs)'], { maxBuffer: MANIFEST_MAX_BUFFER })
  return listing.code === 0 ? listing.stdout.split('\0').filter(Boolean) : []
}

/** Steps 1 and the platform split for a new worktree; the probe result is reused by the checkout and the prewarm. */
export async function planCowCheckout(runtime: CowRuntime, target: CheckoutTarget, ref: string): Promise<CowCheckoutPlan> {
  const probe = await probeCow(target.commonDir, dirname(target.worktreePath), runtime.platform)
  runtime.log(probe.supported ? `cow: supported(${probe.method})` : `cow: unsupported(${probe.reason})`)
  // Windows ReFS never relies on git-lfs for cloning and never scans the whole manifest for LFS entries
  // (spec section 12.3); the other platforms skip the smudge only for LFS commits.
  const refs = probe.supported && runtime.platform.platform === 'win32'
  const usesLfs = refs ? false : await targetUsesLfs(runtime, target, ref)
  const mode: CowCheckoutMode = !probe.supported ? 'standard' : refs ? 'refs' : usesLfs ? 'lfs' : 'standard'
  return { probe, usesLfs, mode }
}

/** The `git worktree add` arguments and the environment of that one subprocess. */
export function cowWorktreeAdd(worktree: { attach: boolean; branch: string; path: string; startRef?: string }):
  { args: string[]; env?: NodeJS.ProcessEnv } {
  // Every worktree is registered as a shell. File expansion runs after the project lock is released.
  const args = ['worktree', 'add', '--no-checkout',
    ...(worktree.attach ? [worktree.path, worktree.branch]
      : ['-b', worktree.branch, worktree.path, ...(worktree.startRef ? [worktree.startRef] : [])])]
  return { args }
}

interface TrackedEntry {
  readonly mode: string
  readonly path: string
}

async function trackedEntries(runtime: CowRuntime, target: CheckoutTarget, ref: string): Promise<TrackedEntry[]> {
  return (await must(runtime, target.checkout, ['ls-tree', '-r', '-z', ref], MANIFEST_MAX_BUFFER)).split('\0').flatMap(record => {
    const match = /^(\d{6}) \w+ [0-9a-f]+\t(.+)$/su.exec(record)
    return match ? [{ mode: match[1]!, path: match[2]! }] : []
  })
}

const isGitlink = (entry: TrackedEntry) => entry.mode === '160000'
const chunked = (paths: string[], size = PATHSPEC_CHUNK): string[][] => Array.from({ length: Math.ceil(paths.length / size) }, (_, index) => paths.slice(index * size, (index + 1) * size))
/** Git's own comparison rules, for the one command that must not trust the stat of a clone (spec section 12.2). */
const STRICT_STAT = ['-c', 'core.checkStat=default', '-c', 'core.trustCtime=true']
/** Whether the path is a directory of its own, neither a symbolic link nor a path below a file. */
async function realDirectory(path: string): Promise<boolean> {
  try { return (await lstat(path)).isDirectory() } catch { return false }
}

/**
 * Spec section 12.2 step 1: whether the main checkout's index can seed the new worktree. The reason
 * is one of the `index_seed: fallback(<reason>)` tokens; no reason means the seed is usable.
 */
async function seedFallbackReason(runtime: CowRuntime, checkout: string, indexPath: string): Promise<string | undefined> {
  if (!await exists(indexPath)) return 'no_index'
  const config = async (key: string) => (await runtime.git(checkout, ['config', '--get', key])).stdout.trim().toLowerCase() === 'true'
  if (await config('core.splitIndex') || (await readdir(dirname(indexPath))).some(name => name.startsWith('sharedindex.'))) return 'split_index'
  if (await config('core.sparseCheckout')) return 'sparse_checkout'
  const flags = await runtime.git(checkout, ['ls-files', '-v', '-z'], { maxBuffer: MANIFEST_MAX_BUFFER })
  if (flags.code !== 0) return 'read_tree_merge_failed'
  // `ls-files -v` marks an assume-unchanged entry with a lowercase letter and a skip-worktree entry with `S`.
  for (const record of flags.stdout.split('\0')) {
    if (record && (record[0] === 'S' || /[a-z]/u.test(record[0]!))) return 'flagged_entries'
  }
  return undefined
}

/** Spec section 12.2 step 4: the stat comparison of the new worktree alone, written after the extension is on. */
async function configureWorktreeStat(runtime: CowRuntime, checkout: string, worktreePath: string): Promise<void> {
  const extension = await runtime.git(checkout, ['config', '--local', 'extensions.worktreeConfig', 'true'])
  if (extension.code !== 0) throw new TicketError('git_failed', `git config failed in the main checkout: ${detail(extension)}`)
  // Both keys are needed: `minimal` still compares the ctime while `core.trustCtime` is true.
  for (const [key, value] of [['core.checkStat', 'minimal'], ['core.trustCtime', 'false']]) {
    const written = await runtime.git(worktreePath, ['config', '--worktree', key, value])
    if (written.code !== 0) throw new TicketError('git_failed', `git config failed in the new worktree: ${detail(written)}`)
  }
}

/**
 * Spec section 6.3.1 steps 2 and 3 with the index seed of section 12.2: clone the main working tree
 * into the `--no-checkout` shell with `robocopy`, then make the index and the working tree agree
 * with `HEAD` for the files the main tree left behind, changed or never had.
 */
async function alignCloneWithHead(runtime: CowRuntime, target: CheckoutTarget, ref: string): Promise<void> {
  const entries = await trackedEntries(runtime, target, ref)
  const mainReal = await realpath(target.checkout)
  // Keep declared caches out of the bulk clone, even when a locked file would prevent a later copy.
  const excludedDirs: string[] = []
  if (target.prewarm?.length) {
    const tracked = trackedPaths(entries)
    for (const rel of target.prewarm) {
      if (!tracked.has(rel) && await realDirectory(join(target.checkout, rel))) excludedDirs.push(rel)
    }
  }
  const gitlinks = entries.filter(isGitlink).map(entry => entry.path)
  const args = [
    target.checkout, target.worktreePath, '/E', '/XJ', '/COPY:DAT', '/MT:32', '/R:0', '/W:0',
    // The new worktree's `.git` pointer file and the main tree's caches stay out of the clone.
    '/XD', '.git', 'Saved', '.vs', '.idea', ...[...excludedDirs, ...gitlinks].map(rel => join(mainReal, rel)),
    '/XF', '.git', '/NFL', '/NDL', '/NJH', '/NJS', '/NP',
  ]
  const mainIndex = (await must(runtime, target.checkout, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trimEnd()
  const worktreeIndex = (await must(runtime, target.worktreePath, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trimEnd()
  // The index is seeded before the files are cloned: a file rewritten during the clone changes its mtime and is noticed.
  const fallback = await seedFallbackReason(runtime, target.checkout, mainIndex)
  let seeded = false
  /** Paths the main checkout's own, stricter rules report as differing from its index (its ctime comparison sees a same-second rewrite). */
  let mainModified: string[] = []
  if (!fallback) {
    // The new worktree compares whole-second mtimes and sizes only, so a clone copy of such a path would pass its
    // check while holding other content than the entry's blob. Under Git's strict rules the main checkout names the
    // paths whose content differs from its index, whatever its own configuration says; only they are read and repaired
    // from the target. A clean main checkout names none, and nothing is read at all.
    mainModified = (await must(runtime, target.checkout, [...STRICT_STAT, 'diff-files', '--name-only', '-z'], MANIFEST_MAX_BUFFER)).split('\0').filter(Boolean)
    try { await copyFile(mainIndex, worktreeIndex); seeded = true } catch { seeded = false }
  }
  if (!seeded) runtime.log(`index_seed: fallback(${fallback ?? 'seed_copy_failed'})`, 'warn')
  const code = await runtime.run('robocopy', args)
  if (code >= ROBOCOPY_FAILURE) throw new TicketError('worktree_clone_failed', `Cloning the main checkout into the new worktree failed (robocopy exit ${code}).`)
  // Every new worktree gets the seeded stat comparison, including the fallback path (spec section 12.2 step 4).
  await configureWorktreeStat(runtime, target.checkout, target.worktreePath)
  if (seeded) {
    // A single-tree merge keeps the stat information of the entries whose blob already matches the target.
    const merge = (...flags: string[]) => runtime.git(target.worktreePath, ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', 'read-tree', '-m', ...flags, 'HEAD'])
    let merged = await merge()
    if (merged.code !== 0) {
      // Git protects a working tree file that differs from its seeded entry (an unstaged edit of the main
      // checkout to a file the target changed). The clone is disposable and the repair below realigns it, so
      // the same merge runs once more with that one check lifted; an unmerged index still refuses both.
      merged = await merge('-i')
    }
    if (merged.code !== 0) {
      runtime.log('index_seed: fallback(read_tree_merge_failed)', 'warn')
      seeded = false
    }
  }
  if (seeded) runtime.log('index_seed: main')
  else await must(runtime, target.worktreePath, ['read-tree', 'HEAD'])
  await runtime.git(target.worktreePath, ['-c', 'core.fsmonitor=false', 'update-index', '-q', '--refresh'])
  // A seeded entry whose blob matches the target is trusted by its stat alone, which the clone copy of a same-second
  // rewrite of the main tree still satisfies. Under Git's strict rules every clone looks changed (ctime, inode), so
  // asking about just the paths the main checkout reported reads exactly those: the ones whose content really differs
  // are repaired from the target, a stale stat alone (an expanded LFS asset of the pointer's recorded size) is not.
  const differed = (await must(runtime, target.worktreePath, ['diff', '--name-only', '-z', 'HEAD'])).split('\0').filter(Boolean)
  const changed = new Set(differed)
  for (const chunk of chunked(seeded ? mainModified : [])) {
    const unequal = await must(runtime, target.worktreePath, [...STRICT_STAT, '--literal-pathspecs', 'diff', '--name-only', '-z', 'HEAD', '--', ...chunk])
    for (const path of unequal.split('\0').filter(Boolean)) changed.add(path)
  }
  // A failed repair (an LFS object still missing, for example) is judged by the verification below. The repair runs
  // under the strict rules too: under the worktree's own rules Git would leave a file its stat calls clean untouched.
  for (const chunk of chunked([...changed])) await runtime.git(target.worktreePath, [...STRICT_STAT, '--literal-pathspecs', 'checkout', 'HEAD', '--', ...chunk])
  await must(runtime, target.worktreePath, ['clean', '-ffd'])
  // Git judges a file whose size differs from its seeded entry without reading it, so an expanded LFS asset
  // whose entry still carries the pointer's size stays "modified" although its content matches the target.
  // Registering such an entry again hashes the file, finds the same blob and refreshes only the stat; the
  // clone itself stays. A path the repair above failed on is left alone for the final status check to report.
  const repaired = new Set(changed)
  const stale = (await must(runtime, target.worktreePath, ['diff-files', '--name-only', '-z'])).split('\0').filter(path => path && !repaired.has(path))
  for (const chunk of chunked(stale)) await runtime.git(target.worktreePath, ['--literal-pathspecs', 'update-index', '--', ...chunk])
}

interface LfsEntry {
  readonly oid: string
  readonly checkedOut: boolean
  readonly path: string
}

/** `git lfs ls-files -l`: `<oid> <*|-> <path>` per line. */
function parseLfsListing(output: string): LfsEntry[] {
  return output.split('\n').flatMap(line => {
    const match = /^([0-9a-f]{64}) ([*-]) (.+)$/u.exec(line)
    return match ? [{ oid: match[1]!, checkedOut: match[2] === '*', path: match[3]! }] : []
  })
}

const POINTER_HEAD = 'version https://git-lfs.github.com/spec/v1'
/** The sha256 of the object a pointer names, without the `sha256:` prefix. */
function pointerOid(text: string): string | undefined {
  return /oid sha256:([0-9a-f]{64})/u.exec(text)?.[1]
}

async function isPointer(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isFile()) return true
    const file = await open(path, 'r')
    try {
      const head = Buffer.alloc(POINTER_HEAD.length)
      const { bytesRead } = await file.read(head, 0, head.length, 0)
      return bytesRead === head.length && head.toString('utf8') === POINTER_HEAD
    } finally { await file.close() }
  } catch { return true }
}

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function incomplete(worktreePath: string, entry: LfsEntry): Promise<boolean> {
  return !entry.checkedOut || isPointer(join(worktreePath, entry.path))
}

/**
 * Spec sections 6.3.1 and 6.3.2: no tracked LFS file may stay a pointer. Missing objects are pulled
 * per path, and every repaired file must hash to its oid.
 */
export async function verifyLfsCheckout(runtime: CowRuntime, worktreePath: string): Promise<void> {
  const list = async () => parseLfsListing(await must(runtime, worktreePath, ['lfs', 'ls-files', '-l']))
  const pending: LfsEntry[] = []
  for (const entry of await list()) {
    if (await incomplete(worktreePath, entry)) pending.push(entry)
  }
  if (pending.length) {
    await runtime.git(worktreePath, ['lfs', 'pull', '--include=' + pending.map(entry => entry.path).join(',')])
    const repaired = new Set(pending.map(entry => entry.path))
    for (const entry of await list()) {
      const path = join(worktreePath, entry.path)
      if (await incomplete(worktreePath, entry)) throw new TicketError('lfs_checkout_incomplete', `LFS object for ${entry.path} is not checked out.`)
      if (repaired.has(entry.path) && await sha256(path) !== entry.oid) throw new TicketError('lfs_checkout_incomplete', `LFS object for ${entry.path} does not match its oid.`)
    }
  }
}

/**
 * Spec section 12.3: on Windows ReFS no manifest is scanned. Git itself lists the paths the
 * attributes mark as LFS; only those are checked for pointers, pulled and verified against their oid.
 * A pointer that stays is a failure whether git-lfs is missing or leaves it behind (spec section 6.3.1 step 3).
 */
export async function verifyLfsByAttributes(runtime: CowRuntime, worktreePath: string): Promise<void> {
  const paths = await lfsAttributePaths(runtime, worktreePath)
  if (!paths.length) return
  const pending: string[] = []
  for (const path of paths) {
    if (await isPointer(join(worktreePath, path))) pending.push(path)
  }
  if (!pending.length) return
  const missing = (path: string) => new TicketError('lfs_checkout_incomplete', `LFS object for ${path} is not checked out.`)
  if (!await lfsAvailable(runtime, worktreePath)) {
    runtime.log(`lfs: git-lfs is unavailable and ${pending.length} tracked LFS file(s) are still pointers`, 'warn')
    throw missing(pending[0]!)
  }
  for (const chunk of chunked(pending)) await runtime.git(worktreePath, ['lfs', 'pull', '--include=' + chunk.join(',')])
  for (const path of pending) {
    const file = join(worktreePath, path)
    if (await isPointer(file)) throw missing(path)
    const oid = pointerOid(await must(runtime, worktreePath, ['cat-file', 'blob', `HEAD:${path}`]))
    if (!oid || await sha256(file) !== oid) throw new TicketError('lfs_checkout_incomplete', `LFS object for ${path} does not match its oid.`)
  }
}

/** Steps 2 and 3 after `git worktree add` succeeded. */
export async function finishCowCheckout(runtime: CowRuntime, plan: CowCheckoutPlan, target: CheckoutTarget, ref: string): Promise<void> {
  if (plan.mode === 'refs') await alignCloneWithHead(runtime, target, ref)
  else {
    const checkout = await runtime.git(target.worktreePath, ['checkout', '--force'], plan.mode === 'lfs' ? { env: { GIT_LFS_SKIP_SMUDGE: '1' } } : undefined)
    if (checkout.code !== 0) throw new TicketError('git_failed', `git checkout failed in the new worktree: ${detail(checkout)}`)
    if (plan.mode === 'lfs') await runtime.git(target.worktreePath, ['lfs', 'checkout'])
  }
  if (plan.mode === 'refs') await verifyLfsByAttributes(runtime, target.worktreePath)
  else if (plan.usesLfs) await verifyLfsCheckout(runtime, target.worktreePath)
  if (plan.mode === 'refs' && (await must(runtime, target.worktreePath, ['--no-optional-locks', 'status', '--porcelain', '-unormal'])).trim()) {
    throw new TicketError('worktree_mismatch', 'The cloned worktree does not match its target commit.')
  }
}

/**
 * Spec section 6.5: the checkout step of a borrowed pool slot. LFS files are expanded with
 * `git-lfs` on APFS and reflink file systems and verified on every platform.
 */
export async function checkoutPoolSlot(runtime: CowRuntime, path: string, branch: string, commit: string): Promise<CowProbe> {
  const commonDir = (await must(runtime, path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd()
  const target = { checkout: path, commonDir, worktreePath: path }
  const plan = await planCowCheckout(runtime, target, commit)
  const mode: CowCheckoutMode = plan.mode === 'refs' ? 'standard' : plan.mode
  const checkout = await runtime.git(path, ['checkout', '--force', branch], mode === 'lfs' ? { env: { GIT_LFS_SKIP_SMUDGE: '1' } } : undefined)
  if (checkout.code !== 0) throw new TicketError('git_failed', `git checkout failed in the pool slot: ${detail(checkout)}`)
  if (mode === 'lfs') await runtime.git(path, ['lfs', 'checkout'])
  if (plan.mode === 'refs') await verifyLfsByAttributes(runtime, path)
  else if (plan.usesLfs) await verifyLfsCheckout(runtime, path)
  return plan.probe
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Reject source links back to the checkout and any link that could redirect a bulk write. */
async function hasUnsafeLink(source: string, checkout?: string): Promise<boolean> {
  const real = checkout && await realpath(checkout)
  const walk = async (dir: string): Promise<boolean> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        if (!checkout || !real) return true
        const link = await readlink(join(dir, entry.name))
        if (isAbsolute(link) && (inside(checkout, link) || inside(real, link))) return true
      } else if (entry.isDirectory() && await walk(join(dir, entry.name))) return true
    }
    return false
  }
  return walk(source)
}

/** Include every ancestor so a partially tracked directory stays in the main clone. */
function trackedPaths(entries: readonly { path: string }[]): Set<string> {
  const tracked = new Set<string>()
  for (const { path } of entries) {
    tracked.add(path)
    for (let slash = path.indexOf('/'); slash > 0; slash = path.indexOf('/', slash + 1)) tracked.add(path.slice(0, slash))
  }
  return tracked
}

async function diskEntry(path: string) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
}

/** Find the destination volume without allowing a parent link to redirect a copy or its cleanup. */
async function cacheParent(root: string, rel: string): Promise<string | undefined> {
  let parent = root
  for (const part of rel.split('/').slice(0, -1)) {
    const path = join(parent, part)
    const entry = await diskEntry(path)
    if (!entry) break
    if (!entry.isDirectory()) return undefined
    parent = path
  }
  return parent
}

function cacheKey(platform: CowPlatform, path: string): string {
  return platform.platform === 'linux' ? path : path.toLowerCase()
}

/** The indexes are checked separately, including forced additions under ignored directories. */
async function ignoredDirectory(runtime: CowRuntime, root: string, rel: string, present: boolean): Promise<boolean> {
  if (!present) {
    // Missing directories need a trailing slash for directory-only rules. The verbose format
    // separates the matching pattern from the path with a tab.
    const result = await runtime.git(root, ['check-ignore', '-v', '--', `${rel}/`])
    if (result.code !== 0) return false
    if (result.stdout.includes('/\t')) return true
  }
  // Test the directory itself. A trailing slash can also match `dir/*`, which allows exceptions.
  return (await runtime.git(root, ['check-ignore', '--no-index', '-q', '--', rel])).code === 0
}

/** Check each parent once before passing paths to Git, which refuses paths beyond a symlink. */
async function ignoredCacheFiles(runtime: CowRuntime, probe: CowProbe, target: CacheTarget, rel: string, tracked: Set<string>, worktreeIgnored: boolean): Promise<string[] | string> {
  const { checkout, worktreePath } = target
  const listing = await must(runtime, checkout, ['--literal-pathspecs', 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', rel], MANIFEST_MAX_BUFFER)
  const paths = listing.split('\0').filter(path => path && !path.endsWith('/') && !tracked.has(cacheKey(runtime.platform, path)))
  if (!paths.length) return 'not_ignored'
  const checked = new Set<string>()
  for (const path of paths) {
    const dir = dirname(path)
    if (checked.has(dir)) continue
    const source = await cacheParent(checkout, path)
    const destination = await cacheParent(worktreePath, path)
    if (!source || !destination) return 'unsafe_parent'
    if (!await sameVolume(probe, runtime.platform, source) || !await sameVolume(probe, runtime.platform, destination)) return 'cross_volume'
    checked.add(dir)
  }
  if (worktreeIgnored) return paths
  // Branches may have different ignore rules. Check all candidates in one Git process.
  const ignored = await runtime.git(worktreePath, ['check-ignore', '--stdin', '-z'], { input: paths.join('\0') + '\0', maxBuffer: MANIFEST_MAX_BUFFER })
  if (ignored.code !== 0) return ignored.code === 1 ? 'not_ignored' : 'check_ignore_failed'
  return ignored.stdout.split('\0').filter(Boolean)
}

async function refreshCacheFile(platform: CowPlatform, source: string, destination: string) {
  const [from, to] = await Promise.all([lstat(source), diskEntry(destination)])
  if (!from.isFile() || (to && !to.isFile())) return 'unsafe_file'
  // Native copies and utimes can round fractional milliseconds differently.
  if (to && from.size === to.size && Math.abs(from.mtimeMs - to.mtimeMs) < 1) return 'current'
  const parent = dirname(destination)
  if (!to) await mkdir(parent, { recursive: true })
  // Clone beside the destination so a failure cannot truncate an existing cache file or a hard link.
  const temporary = join(parent, `.wrenyard-cow-${randomBytes(8).toString('hex')}`)
  try {
    await platform.cloneFile(source, temporary)
    await utimes(temporary, from.atimeMs / 1000, from.mtimeMs / 1000)
    await rename(temporary, destination)
    return 'copied'
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

/** Bound concurrent clones, especially on APFS where each copy starts a process. */
async function refreshCacheFiles(platform: CowPlatform, target: CacheTarget, paths: string[]) {
  let copied = 0
  let failure: string | undefined
  for (const batch of chunked(paths, 8)) {
    const results = await Promise.allSettled(batch.map(path => refreshCacheFile(platform, join(target.checkout, path), join(target.worktreePath, path))))
    for (const result of results) {
      if (result.status === 'rejected') failure ??= `copy_failed(${copyFailure(result.reason)})`
      else if (result.value === 'unsafe_file') failure ??= result.value
      else if (result.value === 'copied') copied++
    }
  }
  return { copied, failure }
}

/** Compare one directory at a time without materializing a Git manifest of the cache. */
async function refreshCacheTree(platform: CowPlatform, probe: CowProbe, target: CacheTarget, rel: string) {
  let copied = 0
  let failure: string | undefined
  async function visit(dir: string): Promise<void> {
    const files: string[] = []
    for (const entry of await readdir(join(target.checkout, dir), { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (!entry.isDirectory()) { files.push(path); continue }
      const destination = join(target.worktreePath, path)
      const present = await diskEntry(destination)
      if (present && !present.isDirectory()) { failure ??= 'unsafe_parent'; continue }
      if (!await sameVolume(probe, platform, join(target.checkout, path)) || (present && !await sameVolume(probe, platform, destination))) {
        failure ??= 'cross_volume'
        continue
      }
      await visit(path)
    }
    const result = await refreshCacheFiles(platform, target, files)
    copied += result.copied
    failure ??= result.failure
  }
  await visit(rel)
  return { copied, failure }
}

/** A shallow source fingerprint that catches directory membership and direct sentinel metadata changes. */
async function cacheSourceFingerprint(source: string): Promise<string> {
  const root = await lstat(source)
  const entries = await Promise.all((await readdir(source, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name)).map(async entry => {
    const metadata = await lstat(join(source, entry.name))
    return [entry.name, entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'link' : 'file', metadata.size, metadata.mtimeMs] as const
  }))
  return JSON.stringify({ version: 1, root: [root.size, root.mtimeMs], entries })
}

async function readCacheFingerprints(path: string | undefined): Promise<Record<string, string>> {
  if (!path) return {}
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    const records = (value as { records?: unknown }).records
    if (!records || typeof records !== 'object' || Array.isArray(records)) return {}
    return Object.fromEntries(Object.entries(records).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch { return {} }
}

async function writeCacheFingerprints(path: string | undefined, records: Record<string, string>): Promise<void> {
  if (!path) return
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(temporary, JSON.stringify({ version: 1, records }))
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }) }
}

/**
 * Verify that every direct entry and required directory present in `source`
 * still exists (and matches type, plus file size/mtime for direct files) in
 * `destination`. Target-only entries are ignored so slot-owned caches are
 * never treated as mismatches or deleted.
 */
async function prewarmTargetMatchesSource(source: string, destination: string): Promise<boolean> {
  try {
    const checkDir = async (srcDir: string, dstDir: string, depth: number): Promise<boolean> => {
      const dstInfo = await diskEntry(dstDir)
      if (!dstInfo || !dstInfo.isDirectory()) return false
      const entries = await readdir(srcDir, { withFileTypes: true })
      for (const entry of entries) {
        const srcChild = join(srcDir, entry.name)
        const dstChild = join(dstDir, entry.name)
        const dstChildInfo = await diskEntry(dstChild)
        if (!dstChildInfo) return false
        if (entry.isDirectory()) {
          if (!dstChildInfo.isDirectory()) return false
          // Recurse to verify required nested directories exist in the reused slot.
          if (depth < 8 && !await checkDir(srcChild, dstChild, depth + 1)) return false
        } else if (entry.isFile()) {
          if (!dstChildInfo.isFile()) return false
          if (depth === 0) {
            const srcChildInfo = await lstat(srcChild)
            if (srcChildInfo.size !== dstChildInfo.size || Math.abs(srcChildInfo.mtimeMs - dstChildInfo.mtimeMs) >= 1) {
              return false
            }
          }
        }
      }
      return true
    }
    return await checkDir(source, destination, 0)
  } catch {
    return false
  }
}

/** Check whole-directory ignores before considering per-file Git filtering. */
export async function prewarmCaches(runtime: CowRuntime, probe: CowProbe, target: CacheTarget): Promise<string[]> {
  const { checkout, worktreePath, prewarm } = target
  if (!prewarm?.length) return []
  const prewarmed: string[] = []
  const full: string[] = []
  const fingerprintPath = target.fingerprintPath
  const fingerprints = await readCacheFingerprints(fingerprintPath)
  let tracked: Set<string> | undefined
  for (const rel of prewarm) {
    const source = join(checkout, rel)
    const destination = join(worktreePath, rel)
    const skip = (reason: string) => runtime.log(`cache_prewarm_skipped(${rel}, ${reason})`, 'warn')
    let present = false
    try {
      if (!probe.supported) { skip(probe.reason ?? 'cow_unsupported'); continue }
      const parent = await cacheParent(worktreePath, rel)
      if (!parent || !await cacheParent(checkout, rel)) { skip('unsafe_parent'); continue }
      if (!await realDirectory(source)) { skip('not_directory'); continue }
      const entry = await diskEntry(destination)
      if (entry && !entry.isDirectory()) { skip('unsafe_parent'); continue }
      present = !!entry
      if (!await sameVolume(probe, runtime.platform, source) || !await sameVolume(probe, runtime.platform, present ? destination : parent)) { skip('cross_volume'); continue }
      const fingerprint = target.reused && present ? await cacheSourceFingerprint(source) : undefined
      if (fingerprint && fingerprints[rel] === fingerprint && await prewarmTargetMatchesSource(source, destination)) {
        runtime.log(`cache_prewarm_up_to_date(${rel}, fast_path)`)
        continue
      }
      if (!tracked) {
        const args = ['ls-files', '-z', '--', ...prewarm.map(path => `:(icase,literal)${path}`)]
        const indexes = await Promise.all([checkout, worktreePath].map(root => must(runtime, root, args, MANIFEST_MAX_BUFFER)))
        const paths = indexes.flatMap(index => index.split('\0').filter(Boolean))
        tracked = trackedPaths(paths.map(path => ({ path: cacheKey(runtime.platform, path) })))
      }
      const worktreeIgnored = await ignoredDirectory(runtime, worktreePath, rel, present)
      const wholeDirIgnored = worktreeIgnored && !tracked.has(cacheKey(runtime.platform, rel)) && await ignoredDirectory(runtime, checkout, rel, true)
      if (await hasUnsafeLink(source, checkout)) { skip('links_back'); continue }
      if (!wholeDirIgnored || (present && runtime.platform.platform !== 'win32')) {
        let result
        if (wholeDirIgnored) {
          result = await refreshCacheTree(runtime.platform, probe, target, rel)
        } else {
          const paths = await ignoredCacheFiles(runtime, probe, target, rel, tracked, worktreeIgnored)
          if (typeof paths === 'string') { skip(paths); continue }
          result = await refreshCacheFiles(runtime.platform, target, paths)
        }
        const { copied, failure } = result
        if (failure) skip(failure)
        if (copied) {
          prewarmed.push(rel)
          runtime.log(`cache_prewarmed(${rel}, files=${copied})`)
        } else if (!failure) runtime.log(`cache_prewarm_up_to_date(${rel})`)
        if (!failure && fingerprint) fingerprints[rel] = fingerprint
        continue
      }
      if (present && await hasUnsafeLink(destination)) { skip('unsafe_parent'); continue }
    } catch (error) {
      skip(`scan_failed(${failureCode(error)})`)
      continue
    }
    try {
      const result = await runtime.platform.copyTree(source, destination, runtime.run)
      if (present && result === 'current') { runtime.log(`cache_prewarm_up_to_date(${rel})`); if (target.reused) fingerprints[rel] = await cacheSourceFingerprint(source); continue }
      full.push(rel)
      prewarmed.push(rel)
      if (target.reused) fingerprints[rel] = await cacheSourceFingerprint(source)
    } catch (error) {
      skip(`copy_failed(${copyFailure(error)})`)
      if (present) continue
      try { await rm(destination, { recursive: true, force: true }) }
      catch (cleanup) { skip(`cleanup_failed(${failureCode(cleanup)})`) }
    }
  }
  await writeCacheFingerprints(fingerprintPath, fingerprints)
  if (full.length) runtime.log(`cache_prewarmed(${full.join(', ')})`)
  return prewarmed
}
