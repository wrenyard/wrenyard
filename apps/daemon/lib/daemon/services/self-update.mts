import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, type Stats } from 'node:fs'
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { execBatchFile } from '@wrenyard/execution'
import type { SelfUpdateStatus } from '@wrenyard/protocol/daemon'
import type { WrenyardServiceConfig } from '../../config/types.mts'
import {
  compareVersions, initializeCurrentVersion, isReleaseVersion, prepareCurrentVersion, readCurrentVersion,
  resolveManagedInstall, type ManagedInstall,
} from '../../layout/managed-install.mts'
import { nodeLaunchers } from '../../layout/node-launchers.mts'

const checkDelay = 2 * 60_000
const checkInterval = 30 * 60_000
/** How often a staged release rechecks the drain it requested before it switches. */
const drainPollInterval = 1_000

interface SelfUpdateOptions {
  bundled: boolean
  suiteRoot: string
  currentVersion: string
  config?: WrenyardServiceConfig['update']
  previousVersion?: string
  rejectedVersion?: string
  /** Close Router admission and gracefully pause its running Workers and Reviewers, the same drain the local CI requests. */
  drain: () => Promise<void>
  /** Reopen Router admission after a drain that did not end in a restart. */
  resume: () => Promise<void>
  /** True once every admitted execution has settled after the drain. */
  isIdle: () => boolean
  /** Ends once the Router tick in flight has ended; undefined while no tick runs. */
  tickEnded: () => Promise<void> | undefined
  /** Hold admission closed while idle, publish the pointer and request a graceful restart. */
  switchWhenIdle: (publish: () => Promise<boolean>) => Promise<boolean>
  log: (level: 'info' | 'warn', message: string) => void
}

interface NodeRelease {
  version: string
  url: URL
  sha256: string
  size: number
  minNode: string
}

async function fetchRelease(url: string, signal: AbortSignal): Promise<NodeRelease> {
  const manifestUrl = new URL(url)
  const response = await fetchChecked(manifestUrl, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
  const value: unknown = await response.json()
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid node release manifest')
  const { schema, version, commit, url: relative, sha256, size, minNode, publishedAt } = value as Record<string, unknown>
  if (schema !== 1 || !isReleaseVersion(version) || !isReleaseVersion(minNode)
    || typeof commit !== 'string' || commit.length !== 40 || /[^0-9a-f]/.test(commit)
    || typeof sha256 !== 'string' || sha256.length !== 64 || /[^0-9a-f]/.test(sha256)
    || typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0
    || typeof publishedAt !== 'string' || !Number.isFinite(Date.parse(publishedAt))
    || typeof relative !== 'string' || !relative.trim() || URL.canParse(relative) || !URL.canParse(relative, manifestUrl)) {
    throw new Error('Invalid node release manifest')
  }
  const archive = new URL(relative, manifestUrl)
  if (archive.origin !== manifestUrl.origin || /^[\\/]{2}/.test(relative.trim())) {
    throw new Error('Node release archive URL must be relative to the manifest')
  }
  return { version, url: archive, sha256, size, minNode }
}

async function fetchChecked(url: URL, signal: AbortSignal): Promise<Response> {
  const host = url.hostname
  const loopback = host === '[::1]' || (isIPv4(host) && host.startsWith('127.'))
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('Update URLs must use HTTPS (HTTP is allowed for loopback IP addresses)')
  }
  const response = await fetch(url, { cache: 'no-store', redirect: 'manual', signal })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Update request returned HTTP ${response.status}`)
  }
  return response
}

async function downloadRelease(release: NodeRelease, file: string, signal: AbortSignal): Promise<void> {
  const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)])
  const response = await fetchChecked(release.url, downloadSignal)
  if (!response.body) throw new Error('Node release download has no body')
  const hash = createHash('sha256')
  let bytes = 0
  const verify = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length
      if (bytes > release.size) return callback(new Error('Node release size mismatch'))
      hash.update(chunk)
      callback(null, chunk)
    },
  })
  const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>)
  await pipeline(body, verify, createWriteStream(file), { signal: downloadSignal })
  if (bytes !== release.size) throw new Error('Node release size mismatch')
  if (hash.digest('hex') !== release.sha256) throw new Error('Node release SHA-256 mismatch')
}

async function hasInstalledVersion(versionDir: string, version: string): Promise<boolean> {
  const suite = join(versionDir, 'wrenyard')
  try {
    return (await lstat(versionDir)).isDirectory()
      && (await lstat(suite)).isDirectory()
      && (await lstat(join(suite, 'daemon'))).isDirectory()
      && (await lstat(join(suite, 'cli.mjs'))).isFile()
      && (await lstat(join(suite, 'daemon', 'daemon.mjs'))).isFile()
      && (await lstat(join(suite, 'SUITE_VERSION'))).isFile()
      && (await readFile(join(suite, 'SUITE_VERSION'), 'utf8')).trim() === version
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function sameIdentity(before: Stats, after: Stats | undefined): boolean {
  return !!after && before.dev === after.dev && before.ino === after.ino
    && before.uid === after.uid && before.birthtimeMs === after.birthtimeMs
}

async function inspectLayout(install: ManagedInstall) {
  const root = await realpath(install.root)
  const rootStats = await lstat(root)
  const versions = await lstat(install.versionsDir)
  if (!rootStats.isDirectory() || !versions.isDirectory() || versions.dev !== rootStats.dev) {
    throw new Error('Managed installation directories are unsafe')
  }
  return async () => {
    if (await realpath(install.root) !== root || !sameIdentity(rootStats, await lstat(root))
      || !sameIdentity(versions, await lstat(install.versionsDir))) {
      throw new Error('Managed installation directories changed')
    }
  }
}

async function repairLauncher(root: string, name: string, content: string): Promise<void> {
  const file = join(root, name)
  const stats = await statIfPresent(file)
  if (stats && !stats.isFile()) throw new Error(`Managed launcher ${name} is not a regular file`)
  const modeMatches = name !== 'wrenyard' || process.platform === 'win32' || (stats && (stats.mode & 0o777) === 0o755)
  if (modeMatches && stats && await readFile(file, 'utf8') === content) return
  const temporary = join(root, `.launcher-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o755 })
    if (name === 'wrenyard' && process.platform !== 'win32') await chmod(temporary, 0o755)
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
}

async function initializeLayout(install: ManagedInstall, signal: AbortSignal, previousVersion?: string): Promise<void> {
  const { root, version, versionsDir } = install
  const validateLayout = await inspectLayout(install)
  signal.throwIfAborted()
  const current = await initializeCurrentVersion(root, version)
  for (const [name, content] of Object.entries(nodeLaunchers(true))) {
    await validateLayout()
    signal.throwIfAborted()
    await repairLauncher(root, name, content)
  }
  const entries = await readdir(versionsDir, { withFileTypes: true })
  if (!await hasInstalledVersion(join(versionsDir, current), current)) throw new Error('Current managed version is incomplete')
  const installed = entries.filter(entry => entry.isDirectory() && isReleaseVersion(entry.name))
    .map(entry => entry.name).sort((a, b) => compareVersions(b, a))
  const keep = new Set([current, version])
  // Prefer the CLI's actual rollback version over a superseded staged release.
  if (previousVersion && !keep.has(previousVersion) && installed.includes(previousVersion)
    && await hasInstalledVersion(join(versionsDir, previousVersion), previousVersion)) {
    keep.add(previousVersion)
  } else if (current === version) {
    for (const candidate of installed) {
      if (!keep.has(candidate) && await hasInstalledVersion(join(versionsDir, candidate), candidate)) {
        keep.add(candidate)
        break
      }
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || keep.has(entry.name)
      || !(entry.name.startsWith('.staging-') || isReleaseVersion(entry.name))) continue
    const path = join(versionsDir, entry.name)
    const stats = await statIfPresent(path)
    if (!stats?.isDirectory()) continue
    await validateLayout()
    if (!sameIdentity(stats, await statIfPresent(path))) continue
    if (await readCurrentVersion(root) !== current) throw new Error('Managed installation current version changed during cleanup')
    signal.throwIfAborted()
    await rm(path, { recursive: true })
  }
}

/** Resolve after `ms`, as soon as `signal` aborts or as soon as `ended` settles. */
function pause(ms: number, signal: AbortSignal, ended?: Promise<void>): Promise<void> {
  return new Promise(resolve => {
    const finish = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    if (signal.aborted) finish()
    else signal.addEventListener('abort', finish, { once: true })
    void ended?.then(finish, finish)
  })
}

export class SelfUpdate {
  private readonly install: ManagedInstall | undefined
  private readonly manifestUrl: string | undefined
  private readonly state: SelfUpdateStatus
  private readonly controller = new AbortController()
  private checkTimer?: ReturnType<typeof setTimeout>
  private initializing?: Promise<void>
  private checking?: Promise<void>
  private switching?: Promise<void>
  private staged?: string

  constructor(private readonly options: SelfUpdateOptions) {
    const install = options.bundled ? resolveManagedInstall(options.suiteRoot) : undefined
    if (install?.version === options.currentVersion) this.install = install
    this.manifestUrl = options.config?.manifestUrl?.trim()
    this.state = { enabled: Boolean(this.install && this.manifestUrl), currentVersion: options.currentVersion, phase: 'idle' }
  }

  status(): SelfUpdateStatus {
    return { ...this.state }
  }

  start(): Promise<void> {
    if (!this.install) return Promise.resolve()
    if (this.initializing) return this.initializing
    const { signal } = this.controller
    this.initializing = initializeLayout(this.install, signal, this.options.previousVersion).catch(error => {
      if (!signal.aborted) this.fail(error)
    })
    if (this.manifestUrl) this.scheduleCheck(this.install, this.manifestUrl, checkDelay)
    return this.initializing
  }

  async stop(): Promise<void> {
    this.controller.abort()
    clearTimeout(this.checkTimer)
    await Promise.allSettled([this.initializing, this.checking, this.switching])
  }

  private scheduleCheck(install: ManagedInstall, manifestUrl: string, delay: number): void {
    this.checkTimer = setTimeout(() => {
      this.checking = this.check(install, manifestUrl).finally(() => {
        this.checking = undefined
        if (!this.controller.signal.aborted && this.state.phase !== 'switching') {
          this.scheduleCheck(install, manifestUrl, this.options.config?.intervalMs ?? checkInterval)
        }
      })
    }, delay).unref()
  }

  private async check(install: ManagedInstall, manifestUrl: string): Promise<void> {
    const { signal } = this.controller
    try {
      await this.initializing
      signal.throwIfAborted()
      this.state.checkedAt = new Date().toISOString()
      delete this.state.error
      const release = await fetchRelease(manifestUrl, signal)
      this.state.latestVersion = release.version
      if (compareVersions(release.version, install.version) > 0) {
        if (compareVersions(release.minNode, process.versions.node) > 0) {
          this.state.error = `Version ${release.version} requires Node ${release.minNode} or later`
        } else if (release.version === this.options.rejectedVersion) {
          this.state.error = `Version ${release.version} failed to start and was rolled back`
        } else if (!this.staged || compareVersions(release.version, this.staged) > 0) {
          await this.stage(install, release, signal)
          if (this.state.phase === 'switching') return
          this.staged = release.version
          this.options.log('info', `node update ${release.version} staged`)
        }
      }
      if (this.state.phase === 'switching') return
      if (this.state.error) this.options.log('info', this.state.error)
      this.state.phase = this.staged ? 'staged' : 'idle'
      if (this.staged && !this.switching && !signal.aborted) {
        this.switching = this.cutover(install).finally(() => { this.switching = undefined })
      }
    } catch (error) {
      if (!signal.aborted && this.state.phase !== 'switching') this.fail(error)
    }
  }

  private async stage(install: ManagedInstall, release: NodeRelease, signal: AbortSignal): Promise<void> {
    const validateLayout = await inspectLayout(install)
    const destination = join(install.versionsDir, release.version)
    if (await hasInstalledVersion(destination, release.version)) return
    if (this.state.phase === 'switching' || signal.aborted) return
    this.state.phase = 'downloading'
    this.options.log('info', `downloading node update ${release.version}`)
    const staging = await mkdtemp(join(install.versionsDir, `.staging-${release.version}-`))
    const archive = join(staging, 'package.tar.gz')
    try {
      await downloadRelease(release, archive, signal)
      await execBatchFile('tar', ['-xzf', 'package.tar.gz', 'wrenyard'], { cwd: staging, signal, timeout: 60_000 }, 'update')
      await rm(archive)
      if (!(await hasInstalledVersion(staging, release.version))) throw new Error('Extracted node release has missing files or a mismatched SUITE_VERSION')
      await validateLayout()
      if (await hasInstalledVersion(destination, release.version)) return
      const existing = await statIfPresent(destination)
      const current = await readCurrentVersion(install.root)
      if (current !== install.version) throw new Error('Managed installation current version changed while staging an update')
      signal.throwIfAborted()
      if (existing) {
        if (!existing.isDirectory()) throw new Error('Managed release destination is not a regular directory')
        if (!sameIdentity(existing, await statIfPresent(destination))) throw new Error('Managed release destination changed')
        signal.throwIfAborted()
        await rm(destination, { recursive: true })
        await validateLayout()
        if (await readCurrentVersion(install.root) !== current) throw new Error('Managed installation current version changed while staging an update')
        signal.throwIfAborted()
      }
      await rename(staging, destination)
    } finally {
      try {
        await validateLayout()
        await rm(staging, { recursive: true, force: true })
      } catch (error) {
        this.options.log('warn', `node update staging cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * The cutover the local CI performs: drain the Router instead of waiting
   * for running tickets to finish, recheck the drain at a short interval and
   * switch the moment the daemon is idle. Every exit before the switch, an
   * abort, a refusal or an error, reopens admission so no drain outlives it.
   */
  private async cutover(install: ManagedInstall): Promise<void> {
    const { signal } = this.controller
    try {
      this.options.log('info', `draining for node update ${this.staged}`)
      await this.options.drain()
      while (!signal.aborted && this.staged) {
        if (this.options.isIdle() && await this.switch(install, signal)) return
        // Look again as soon as the Router tick in flight ended: scheduled at the interval of these rechecks,
        // a tick would keep the node busy at every recheck and the staged release would never switch.
        await pause(drainPollInterval, signal, this.options.tickEnded())
      }
    } catch (error) {
      if (!signal.aborted) this.fail(error)
    } finally {
      if (this.state.phase !== 'switching') {
        if (!signal.aborted) this.options.log('info', `node update ${this.staged} not switched; router admission resumed`)
        await this.options.resume().catch(error => this.options.log('warn', `node update resume failed: ${error instanceof Error ? error.message : String(error)}`))
      }
    }
  }

  /** Atomically move the version pointer to the newest staged release and request the restart. */
  private async switch(install: ManagedInstall, signal: AbortSignal): Promise<boolean> {
    const target = this.staged!
    const validateLayout = await inspectLayout(install)
    if (!await hasInstalledVersion(join(install.versionsDir, target), target)) throw new Error('Staged managed version is incomplete')
    const pointer = await prepareCurrentVersion(install.root, target)
    try {
      const switched = await this.options.switchWhenIdle(async () => {
        await validateLayout()
        if (await readCurrentVersion(install.root) !== install.version) {
          throw new Error('Managed installation current version changed while daemon was running')
        }
        if (signal.aborted || target !== this.staged) return false
        await pointer.publish()
        return true
      })
      if (!switched) return false
      this.staged = undefined
      this.state.phase = 'switching'
      this.options.log('info', `switched node update from ${install.version} to ${target}`)
      return true
    } finally {
      await pointer.discard().catch(error => this.options.log('warn', `node update pointer cleanup failed: ${error instanceof Error ? error.message : String(error)}`))
    }
  }

  private fail(error: unknown): void {
    this.state.phase = 'failed'
    this.state.error = error instanceof Error ? error.message : String(error)
    this.options.log('warn', `node update failed: ${this.state.error}`)
  }
}
