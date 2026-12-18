import { execFile, type ChildProcess, type ExecFileOptions } from 'node:child_process'
import { readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveWrenyardStateRoot, workspaceHash } from '@wrenyard/paths'
import type { ProcessIdentity } from '@wrenyard/protocol/workspace'
import { childHasExited } from '../../adapters/shell/process.mts'
import { processGroupExists, recoverLegacyGroups, signalGroup, signalPid } from '../../core/resources/managed-bash/process-groups.mts'
import { persistFile, underRuntimeLock } from '../../core/ticket/persistence.mts'

export interface RunOwner {
  /** A Router coding `worker`, a read-only `reviewer`, a ticket working `session`, a `ticket-bot` turn, a durable channel Bot `bot-wake`, a channel Bot `bot-turn` that keeps no record of its own, or an `acceptance` command group. */
  kind: 'worker' | 'ticket-bot' | 'bot-wake' | 'bot-turn' | 'bot-task' | 'reviewer' | 'planner' | 'session' | 'acceptance'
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
  started_at: string
  state: 'starting' | 'running' | 'finished' | 'interrupted'
  /** Event copy of a run before transcripts read the session pi stores. Absent for every new record. */
  events_log?: string
  result_file: string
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

const PROBE_TIMEOUT_MS = 3_000
const GROUP_IDENTITY_ERROR = 'Could not identify the spawned process group.'

function query(file: string, args: string[], options: ExecFileOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...options, encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL' },
      (error, stdout) => { if (error) reject(error); else resolve(stdout) })
  })
}
let bootId: Promise<string> | undefined

// undefined means the process has exited. null means identity could not be read.
async function processStart(pid: number): Promise<string | null | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid process ID in run registry')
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
      const ticks = (await query('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], { windowsHide: true })).trim()
      return /^\d+$/.test(ticks) ? ticks : null
    } catch { return null }
  }
  try {
    const stdout = await query('ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='],
      { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })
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

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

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

  async start(workspace: string, input: Pick<RunRecord, 'run_id' | 'owner' | 'cwd' | 'session' | 'result_file' | 'repair_mode' | 'can_truncate' | 'managed_bash'>): Promise<RunRecord | undefined> {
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

  /** Command groups have no pi events or result file. */
  async startAcceptance(workspace: string, runId: string, ref: string, cwd: string): Promise<RunRecord> {
    const record = await this.start(workspace, { run_id: runId, owner: { kind: 'acceptance', ref }, cwd,
      session: {}, result_file: '' })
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
    const started = pgid && await processStart(pgid)
    if (childHasExited(child)) return undefined
    if (!started || !pgid) throw new Error(GROUP_IDENTITY_ERROR)
    return { pgid, group_started_at: started }
  }

  async running(workspace: string, record: RunRecord, child: ChildProcess): Promise<void> {
    const group = await this.group(child)
    if (!group) throw new Error(GROUP_IDENTITY_ERROR)
    await this.update(workspace, record, () => ({ ...group, state: 'running' }))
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
          if (record.owner.kind === 'acceptance') await rm(file, { force: true })
          else {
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
