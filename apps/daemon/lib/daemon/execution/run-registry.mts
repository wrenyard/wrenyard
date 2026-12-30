import { execFile, spawn, type ChildProcess, type ExecFileOptions } from 'node:child_process'
import { readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveWrenyardStateRoot, workspaceHash } from '@wrenyard/paths'
import type { ProcessIdentity } from '@wrenyard/protocol/workspace'
import { childHasExited } from '../../adapters/shell/process.mts'
import { processGroupExists, recoverLegacyGroups, signalGroup, signalPid } from '../../core/resources/managed-bash/process-groups.mts'
import { persistFile, underRuntimeLock } from '../../core/ticket/persistence.mts'

export interface RunOwner {
  /** Opaque display and ownership tag supplied by the caller; execution never branches on `kind`. */
  kind: string
  ref: string
}

export type { ProcessIdentity } from '@wrenyard/protocol/workspace'
interface RunGroup { pgid: number | null; group_started_at?: string }

export interface RunRecord extends RunGroup {
  run_id: string
  owner: RunOwner
  daemon: ProcessIdentity
  managed_bash?: boolean
  bash_groups?: (RunGroup & { tool_call_id: string })[]
  cwd: string
  session: { id?: string; dir?: string }
  /** `acp` for a run the ACP driver executes; absent or `pi` for a pi process. */
  driver?: 'pi' | 'acp'
  started_at: string
  state: 'starting' | 'running' | 'finished' | 'interrupted'
  /** Event copy of a run before transcripts read the session pi stores. Absent for every new record. */
  events_log?: string
  result_file: string
  /** Command-group records with no resumable session or result file are removed on sweep. */
  ephemeral?: boolean
  repair_mode?: 'session' | 'session-truncated'
  can_truncate?: boolean
}

export function runDirectory(workspace: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveWrenyardStateRoot(env), 'runs', workspaceHash(workspace))
}

export function runFileName(id: string): string {
  // encodeURIComponent leaves asterisks and trailing dots unsafe in Windows directory names.
  return encodeURIComponent(id).replaceAll('*', '%2A').replace(/\.$/, '%2E')
}

function errno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code
}

export const PROBE_TIMEOUT_MS = 60_000
const GROUP_IDENTITY_ERROR = 'Could not identify the spawned process group.'

function query(file: string, args: string[], options: ExecFileOptions = {}, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...options, ...(signal ? { signal } : {}), encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL', windowsHide: true },
      (error, stdout) => { if (error) reject(error); else resolve(stdout) })
  })
}

interface WindowsProbeRequest {
  pid: number
  signal?: AbortSignal
  resolve: (value: string) => void
  reject: (error: unknown) => void
  abort?: () => void
  abandoned?: boolean
  written?: boolean
  timer?: ReturnType<typeof setTimeout>
}

const WINDOWS_PROBE_SCRIPT = `$ErrorActionPreference = 'Stop'; while ($line = [Console]::ReadLine()) { try { $processId = [int]$line; $ticks = (Get-Process -Id $processId -ErrorAction Stop).StartTime.ToUniversalTime().Ticks; [Console]::Out.WriteLine($ticks) } catch { [Console]::Out.WriteLine('') }; [Console]::Out.Flush() }`

class WindowsProcessProbe {
  private child?: ChildProcess
  private generation = 0
  private output = ''
  private active?: WindowsProbeRequest
  private readonly queue: WindowsProbeRequest[] = []
  private closed = false
  private closing?: Promise<void>

  query(pid: number, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Windows process probe query aborted'))
    return new Promise((resolve, reject) => {
      const request: WindowsProbeRequest = { pid, signal, resolve, reject }
      request.abort = () => this.cancel(request)
      signal?.addEventListener('abort', request.abort, { once: true })
      this.queue.push(request)
      this.pump()
    })
  }

  private cancel(request: WindowsProbeRequest): void {
    const reason = request.signal?.reason ?? new Error('Windows process probe query aborted')
    if (this.active === request) {
      if (request.written) {
        request.abandoned = true
        request.signal?.removeEventListener('abort', request.abort!)
        request.reject(reason)
      } else {
        this.active = undefined
        this.reject(request, reason)
        this.pump()
      }
      return
    }
    const index = this.queue.indexOf(request)
    if (index !== -1) {
      this.queue.splice(index, 1)
      this.reject(request, reason)
    }
  }

  private timeout(request: WindowsProbeRequest): void {
    if (this.active !== request) return
    this.active = undefined
    this.reject(request, new Error('Windows process probe timed out'))
    this.restart()
  }

  private clear(request: WindowsProbeRequest): void {
    request.signal?.removeEventListener('abort', request.abort!)
    if (request.timer) clearTimeout(request.timer)
  }

  private reject(request: WindowsProbeRequest, error: unknown): void {
    this.clear(request)
    request.reject(error)
  }

  private resolve(request: WindowsProbeRequest, value: string): void {
    this.clear(request)
    request.resolve(value)
  }

  async close(): Promise<void> {
    this.closed = true
    const error = new Error('Windows process probe closed')
    if (this.active) {
      const active = this.active
      this.active = undefined
      if (active.abandoned) this.clear(active)
      else this.reject(active, error)
    }
    for (const request of this.queue.splice(0)) this.reject(request, error)
    const child = this.child
    if (!child) return
    this.child = undefined
    this.generation++
    this.closing ??= new Promise(resolve => child.once('close', resolve))
    child.stdin?.end()
    await this.closing
  }

  private pump(): void {
    if (this.closed || this.active || !this.queue.length) return
    let child = this.child
    if (!child) {
      try { child = this.start() } catch (error) {
        this.queue.shift()!.reject(error)
        return
      }
    }
    const request = this.queue.shift()!
    this.active = request
    if (request.signal?.aborted) return this.cancel(request)
    request.timer = setTimeout(() => this.timeout(request), PROBE_TIMEOUT_MS)
    try {
      if (!child.stdin || child.stdin.destroyed) throw new Error('Windows process probe stdin is unavailable')
      request.written = true
      child.stdin.write(`${request.pid}\n`)
    } catch (error) {
      this.fail(this.generation, error)
    }
  }

  private start(): ChildProcess {
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROBE_SCRIPT],
      { detached: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const generation = ++this.generation
    this.child = child
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', chunk => {
      if (generation !== this.generation) return
      this.output += String(chunk)
      let end
      while ((end = this.output.indexOf('\n')) !== -1) {
        const line = this.output.slice(0, end).replace(/\r$/, '')
        this.output = this.output.slice(end + 1)
        const request = this.active
        if (!request) continue
        this.active = undefined
        if (request.abandoned) {
          this.clear(request)
          this.pump()
        } else {
          this.resolve(request, line)
          this.pump()
        }
      }
    })
    child.stdin?.on('error', error => this.fail(generation, error))
    child.once('error', error => this.fail(generation, error))
    child.once('close', () => this.fail(generation, new Error('Windows process probe exited')))
    return child
  }

  private restart(): void {
    const child = this.child
    this.child = undefined
    this.generation++
    this.output = ''
    child?.stdin?.destroy()
    try { child?.kill('SIGKILL') } catch { /* The probe may have exited between abort and cleanup. */ }
    this.pump()
  }

  private fail(generation: number, error: unknown): void {
    if (generation !== this.generation) return
    const child = this.child
    this.child = undefined
    this.generation++
    this.output = ''
    const request = this.active
    this.active = undefined
    if (request) {
      this.clear(request)
      request.reject(error)
    }
    child?.stdin?.destroy()
    try { child?.kill('SIGKILL') } catch { /* The failed probe may have exited already. */ }
    if (!this.closed) this.pump()
  }
}

let windowsProbe: WindowsProcessProbe | undefined

function windowsProcessStart(pid: number, signal?: AbortSignal): Promise<string> {
  windowsProbe ??= new WindowsProcessProbe()
  return windowsProbe.query(pid, signal)
}

export async function closeWindowsProcessProbe(): Promise<void> {
  const probe = windowsProbe
  windowsProbe = undefined
  await probe?.close()
}
let bootId: Promise<string> | undefined

// undefined means the process has exited. null means identity could not be read.
async function processStart(pid: number, signal?: AbortSignal): Promise<string | null | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid process ID in run registry')
  if (signal?.aborted) return undefined
  try { process.kill(pid, 0) } catch (error) {
    return errno(error, 'ESRCH') ? undefined : null
  }
  if (process.platform === 'linux') {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (fields[0] === 'Z') return undefined
      if (!/^\d+$/.test(fields[19] ?? '')) return null
      bootId ??= readFile('/proc/sys/kernel/random/boot_id', 'utf8').then(value => value.trim(), () => '')
      return [await bootId, fields[19]].filter(Boolean).join(':')
    } catch { return null }
  }
  if (process.platform === 'win32') {
    try {
      const ticks = (await windowsProcessStart(pid, signal)).trim()
      return /^\d+$/.test(ticks) ? ticks : null
    } catch { return signal?.aborted ? undefined : null }
  }
  try {
    const stdout = await query('ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='],
      { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }, signal)
    const match = /^(\S+)\s+(.+)$/.exec(stdout.trim())
    return match?.[1].startsWith('Z') ? undefined : match?.[2] ?? null
  } catch { return null }
}

export async function processIdentity(pid: number): Promise<ProcessIdentity> {
  return { pid, started_at: await processStart(pid) ?? '' }
}

/** True when a different daemon can still be using the registered group. */
export async function ownerAlive(record: Pick<RunRecord, 'daemon'>): Promise<boolean> {
  const observed = await processStart(record.daemon.pid)
  if (observed === null) {
    // The process can exit while the platform query is in flight.
    try { return signalPid(record.daemon.pid, 0) } catch { return true }
  }
  return observed !== undefined && (!record.daemon.started_at || observed === record.daemon.started_at)
}

export class RunRegistry {
  private identity?: ProcessIdentity
  private sweeping?: Promise<void>

  constructor(private readonly env: NodeJS.ProcessEnv = process.env, identity?: ProcessIdentity) {
    this.identity = identity
  }

  read(workspace: string, id: string): Promise<RunRecord | undefined> {
    return this.readFile(this.path(workspace, id))
  }

  private path(workspace: string, id: string): string {
    return join(runDirectory(workspace, this.env), `${runFileName(id)}.json`)
  }

  private async readFile(path: string): Promise<RunRecord | undefined> {
    try { return JSON.parse(await readFile(path, 'utf8')) as RunRecord } catch (error) {
      if (errno(error, 'ENOENT')) return undefined
      throw error
    }
  }

  async start(workspace: string, input: Pick<RunRecord, 'run_id' | 'owner' | 'cwd' | 'session' | 'result_file' | 'repair_mode' | 'can_truncate' | 'managed_bash'> & Pick<Partial<RunRecord>, 'driver' | 'events_log' | 'ephemeral'>): Promise<RunRecord | undefined> {
    return underRuntimeLock(runDirectory(workspace, this.env), async () => {
      const previous = await this.read(workspace, input.run_id)
      if (previous && (this.active(previous) || previous.bash_groups?.length)) {
        if (await ownerAlive(previous) || !await this.killOrphans(previous)) return undefined
      }
      const identity = this.identity ?? await processIdentity(process.pid)
      if (identity.started_at) this.identity = identity
      const record: RunRecord = { ...input, daemon: identity, started_at: new Date().toISOString(), pgid: null, state: 'starting' }
      await persistFile(this.path(workspace, record.run_id), record)
      return record
    })
  }

  /** Command groups have no agent events or result file. */
  async startAcceptance(workspace: string, runId: string, ref: string, cwd: string): Promise<RunRecord> {
    const record = await this.start(workspace, { run_id: runId, owner: { kind: 'acceptance', ref }, cwd,
      session: {}, result_file: '', ephemeral: true })
    if (!record) throw new Error('The acceptance command is already running.')
    return record
  }

  private active(record: RunRecord): boolean { return record.state === 'starting' || record.state === 'running' }

  private async killOrphans(record: RunRecord): Promise<boolean> {
    if (this.active(record) && !await this.killOrphan(record)) return false
    for (const group of record.bash_groups ?? []) {
      if (!await this.killOrphan(group)) return false
    }
    delete record.bash_groups
    return true
  }

  private async killOrphan({ pgid, group_started_at }: RunGroup): Promise<boolean> {
    if (pgid === null) return true
    if (!Number.isSafeInteger(pgid) || pgid <= 1 || pgid === process.pid) return false
    const start = await processStart(pgid)
    if (start && group_started_at && start !== group_started_at) return true
    if (!processGroupExists(pgid)) return true
    // On Unix the group can outlive its leader. A leaderless group lacks a matchable identity.
    if (!start || !group_started_at) return false
    try {
      return await signalGroup(pgid, 'SIGKILL', async () => {
        const current = await processStart(pgid)
        if (current === undefined || (current && current !== group_started_at)) return true
        return current === group_started_at && (signalPid(pgid, 'SIGKILL') || !processGroupExists(pgid))
      })
    } catch (error) {
      // macOS can refuse SIGSTOP while the last group member is a zombie.
      if (process.platform !== 'darwin' || !errno(error, 'EPERM')) return false
      try {
        const stdout = await query('ps', ['-Ao', 'pgid=,stat='])
        return !stdout.split('\n').some(line => {
          const [group, state] = line.trim().split(/\s+/)
          return Number(group) === pgid && state && !state.startsWith('Z')
        })
      } catch { return false }
    }
  }

  private async group(child: ChildProcess): Promise<RunGroup | undefined> {
    if (childHasExited(child)) return undefined
    const pgid = child.pid
    if (!pgid) return undefined
    const controller = new AbortController()
    const abort = () => controller.abort()
    child.once('exit', abort)
    child.once('close', abort)
    let started: string | null | undefined
    try { started = await processStart(pgid, controller.signal) }
    finally {
      child.removeListener('exit', abort)
      child.removeListener('close', abort)
    }
    if (childHasExited(child)) return undefined
    if (!started) throw new Error(GROUP_IDENTITY_ERROR)
    return { pgid, group_started_at: started }
  }

  async running(workspace: string, record: RunRecord, child: ChildProcess): Promise<void> {
    const group = await this.group(child)
    if (!group) throw new Error(GROUP_IDENTITY_ERROR)
    await this.update(workspace, record, () => ({ ...group, state: 'running' }))
  }

  /** A run with no process to record (an in-process transport) is running all the same. */
  async markRunning(workspace: string, record: RunRecord): Promise<void> {
    await this.update(workspace, record, () => ({ state: 'running' }))
  }

  async attachBash(workspace: string, record: RunRecord, callId: string, child: ChildProcess): Promise<() => Promise<void>> {
    const identity = await this.group(child)
    if (!identity) return async () => {}
    const group = { ...identity, tool_call_id: callId }
    await this.update(workspace, record, () => ({ bash_groups: [...record.bash_groups ?? [], group] }))
    return () => this.update(workspace, record, () => {
      const remaining = record.bash_groups?.filter(entry => entry !== group)
      return { bash_groups: remaining?.length ? remaining : undefined }
    })
  }

  private async update(workspace: string, record: RunRecord, changes: () => Partial<RunRecord>): Promise<void> {
    await underRuntimeLock(runDirectory(workspace, this.env), async () => {
      const patch = changes()
      await persistFile(this.path(workspace, record.run_id), { ...record, ...patch })
      Object.assign(record, patch)
    })
  }

  write(workspace: string, record: RunRecord): Promise<void> {
    return this.update(workspace, record, () => ({}))
  }

  async remove(workspace: string, id: string, expected?: RunRecord): Promise<void> {
    const dir = runDirectory(workspace, this.env)
    const file = this.path(workspace, id)
    if (!await this.readFile(file)) return
    await underRuntimeLock(dir, async () => {
      const record = await this.readFile(file)
      if (!record || record.bash_groups?.length || (expected ? record.started_at !== expected.started_at ||
        record.daemon.pid !== expected.daemon.pid || record.daemon.started_at !== expected.daemon.started_at : this.active(record))) return
      await rm(join(dir, `${runFileName(id)}.effects.jsonl`), { force: true })
      await rm(file, { force: true })
    })
  }

  /** Stop an explicitly selected run whose child handle is held by an offline Worker host. */
  async stop(workspace: string, id: string, pgid: number): Promise<boolean> {
    const dir = runDirectory(workspace, this.env)
    return underRuntimeLock(dir, async () => {
      const record = await this.read(workspace, id)
      return !!record && this.active(record) && record.pgid === pgid && await this.killOrphan(record)
    })
  }

  /** Sweep all workspaces before starting any schedulers. */
  sweep(): Promise<void> {
    this.sweeping ??= this.sweepWorkspaces().finally(() => { this.sweeping = undefined })
    return this.sweeping
  }

  private async sweepWorkspaces(): Promise<void> {
    const stateRoot = resolveWrenyardStateRoot(this.env)
    await recoverLegacyGroups(join(stateRoot, 'router'))
    const root = join(stateRoot, 'runs')
    const owners = new Map<string, boolean>()
    for (const dir of (await this.entries(root)).filter(entry => entry.isDirectory())) {
      const path = join(root, dir.name)
      await underRuntimeLock(path, async () => {
        for (const entry of await this.entries(path)) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue
          const file = join(path, entry.name)
          const record = await this.readFile(file)
          if (!record || (!this.active(record) && !record.bash_groups?.length)) continue
          const key = JSON.stringify(record.daemon)
          const alive = owners.get(key) ?? await ownerAlive(record)
          owners.set(key, alive)
          if (alive || !await this.killOrphans(record)) continue
          if (record.ephemeral) {
            await rm(file, { force: true })
          } else {
            if (this.active(record)) record.state = 'interrupted'
            await persistFile(file, record)
          }
        }
      })
    }
  }

  private async entries(path: string) {
    try { return await readdir(path, { withFileTypes: true }) } catch (error) {
      if (errno(error, 'ENOENT')) return []
      throw error
    }
  }
}
