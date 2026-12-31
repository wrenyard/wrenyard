import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, open, readdir } from 'node:fs/promises'
import { basename, dirname, posix, win32 } from 'node:path'
import { isSea } from 'node:sea'
import { promisify } from 'node:util'
import { signalProcessTree } from '@wrenyard/execution'
import type { PipelineLogStream } from '@wrenyard/protocol/pipeline'
import { mergeEnv } from '../../../core/project/env.mts'
import { groupExists } from '../../../core/resources/budget-manager.mts'
import {
  descendantPids,
  isSafeWorktreePath,
  matchesWorktree,
  parseWindowsProcesses,
  type WorktreeProcess,
} from '../../../core/resources/worktree-processes.mts'
import { bundledNodePath } from '../../launch.mts'
import { bundledSuiteRoot } from '../../../layout/suite-root.mts'
import {
  PIPELINE_LOG_TRUNCATION_MARKER,
  PIPELINE_MAX_LOG_BYTES,
  PipelineLogWriter,
  readDetachedRunResult,
  type DetachedRunResult,
} from './store.mts'

const execFileAsync = promisify(execFile)
const DETACHED_SPEC_ENV = 'WRENYARD_PIPELINE_DETACHED_SPEC'
const ATTACHED_STOP_GRACE_MS = 5_000
const MANAGED_EXIT_CONFIRM_POLL_MS = 100
const MANAGED_EXIT_CONFIRM_TIMEOUT_MS = 3_000
const MANAGED_STDIO_DRAIN_GRACE_MS = 250
const WINDOWS_JOB_COMMAND_TIMEOUT_MS = 5_000
const DETACHED_POLL_MS = 200
const DETACHED_TAIL_READ_BYTES = 64 * 1024
export const DETACHED_RESULT_GRACE_MS = 2_000
const DETACHED_DEAD_MIN_POLLS = 2
const DETACHED_TEMP_RESULT_EXTRA_POLLS = 10

const STRIPPED_PIPELINE_ENV_KEYS = new Set([
  'WRENYARD_WORKTREE_DIR',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
])

export interface PipelineCheckoutEnvInfo {
  worktreeId: string
  branch: string
  ref?: string
  sha: string
}

export interface BuildPipelineCommandEnvInput {
  baseEnv: NodeJS.ProcessEnv
  declaredEnv?: Record<string, string>
  executionCwd: string
  projectRoot: string
  runId: string
  checkout?: PipelineCheckoutEnvInfo
  platform?: NodeJS.Platform
}

function shouldStripPipelineEnvKey(key: string, platform: NodeJS.Platform): boolean {
  const normalized = platform === 'win32' ? key.toUpperCase() : key
  return STRIPPED_PIPELINE_ENV_KEYS.has(normalized) || normalized.startsWith('WRENYARD_CHECKOUT_')
}

function stripResidualPipelineEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (shouldStripPipelineEnvKey(key, platform)) continue
    cleaned[key] = value
  }
  return cleaned
}

function resolvePlatformPath(pathValue: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? win32.resolve(pathValue) : posix.resolve(pathValue)
}

/**
 * Build the child command environment:
 * 1. Strip residual `WRENYARD_WORKTREE_DIR`, `WRENYARD_CHECKOUT_*`, `GIT_DIR`,
 *    `GIT_WORK_TREE`, and `GIT_INDEX_FILE` inherited from the daemon environment.
 * 2. Merge project and ancestor `env:` values (already interpolated using `executionCwd`
 *    for `${worktree}`).
 * 3. Overwrite authoritative `WRENYARD_PROJECT_ROOT` and `WRENYARD_PIPELINE_RUN_ID` in
 *    all modes, plus `WRENYARD_WORKTREE_DIR` and `WRENYARD_CHECKOUT_*` only when isolated
 *    `checkout` is enabled; never set `WRENYARD_WORKTREE_DIR` when `checkout` is omitted.
 */
export function buildPipelineCommandEnv(input: BuildPipelineCommandEnvInput): NodeJS.ProcessEnv {
  const platform = input.platform ?? process.platform
  const cleanedBase = stripResidualPipelineEnv(input.baseEnv, platform)
  const merged = input.declaredEnv
    ? mergeEnv(cleanedBase, input.declaredEnv, platform)
    : cleanedBase
  const sanitized = stripResidualPipelineEnv(merged, platform)
  const resolvedProjectRoot = resolvePlatformPath(input.projectRoot, platform)
  const overrides: NodeJS.ProcessEnv = {
    WRENYARD_PROJECT_ROOT: resolvedProjectRoot,
    WRENYARD_PIPELINE_RUN_ID: input.runId,
  }
  if (input.checkout) {
    overrides.WRENYARD_WORKTREE_DIR = resolvePlatformPath(input.executionCwd, platform)
    overrides.WRENYARD_CHECKOUT_WORKTREE_ID = input.checkout.worktreeId
    overrides.WRENYARD_CHECKOUT_BRANCH = input.checkout.branch
    overrides.WRENYARD_CHECKOUT_SHA = input.checkout.sha
    if (input.checkout.ref !== undefined) {
      overrides.WRENYARD_CHECKOUT_REF = input.checkout.ref
    }
  }
  return mergeEnv(sanitized, overrides, platform)
}

export interface ManagedProcessRegistration {
  readonly pid: number
  readonly pgid: number
}

export interface ManagedTreeExitConfirmation {
  readonly confirmed: boolean
  readonly reason?: 'process_exit_unconfirmed'
  readonly detail?: string
}

export interface WindowsProcessTreeContainer {
  readonly pid: number
  attach(): Promise<void> | void
  isAlive(): Promise<boolean> | boolean
  terminate(): Promise<boolean> | boolean
  close(): Promise<void> | void
}

export interface WindowsProcessTreeController {
  createContainer(pid: number, runId: string, cwd?: string): Promise<WindowsProcessTreeContainer> | WindowsProcessTreeContainer
}

export interface DefaultWindowsProcessTreeControllerOptions {
  /** Optional Job Object helper factory override (for deterministic tests). */
  createJobObjectHandle?: (pid: number, runId: string) => Promise<WindowsJobObjectHandle | null>
  /** Optional Windows process snapshot lister override (`Win32_Process`). */
  listProcesses?: () => Promise<readonly WorktreeProcess[]>
  /** Optional process-tree terminator override for a PID. */
  terminatePid?: (pid: number) => Promise<boolean>
  /** Optional PID liveness check override. */
  isPidAlive?: (pid: number) => boolean
}

export interface WindowsJobObjectHandle {
  queryActiveCount(): Promise<number>
  terminate(): Promise<boolean>
  close(): Promise<void>
}

export interface ManagedCommandOptions extends AttachedCommandOptions {
  /**
   * Invoked after spawn (with `{ pid, pgid }`) and BEFORE the startup latch is
   * released so the caller can durably persist `pid`/`pgid` into the worktree
   * lease and pipeline state store before user command execution begins.
   */
  onProcessRegistered?: (info: ManagedProcessRegistration) => Promise<void> | void
  platform?: NodeJS.Platform
  nodeExecutable?: string
  isProcessGroupAlive?: (pgid: number) => boolean
  signalProcessGroup?: (pgid: number, signal: NodeJS.Signals) => boolean
  windowsContainerController?: WindowsProcessTreeController
  stopGraceMs?: number
  exitConfirmPollMs?: number
  exitConfirmTimeoutMs?: number
  /** Bounded grace (ms) after main process `exit` before detaching inherited stdio pipes. */
  stdioDrainGraceMs?: number
}

export interface ManagedCommandHandle extends AttachedCommandHandle {
  readonly pgid?: number
  /**
   * Confirm that the entire managed process tree (including backgrounded
   * descendants) has exited before releasing the isolated worktree lease.
   */
  confirmTreeExited(): Promise<ManagedTreeExitConfirmation>
}

export type PipelineSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface PipelineShellCommand {
  file: string
  args: string[]
  kind: 'posix' | 'cmd'
}

export interface PipelineLogChunkCallbackPayload {
  stream: PipelineLogStream
  chunk: string
  offset: number
}

export interface AttachedCommandOptions {
  runId: string
  command: string
  cwd: string
  env: NodeJS.ProcessEnv
  logPath: string
  maxLogBytes?: number
  truncationMarker?: string
  spawnFn?: PipelineSpawnFn
  now?: () => Date
  onLogChunk?: (payload: PipelineLogChunkCallbackPayload) => void
  onError?: (error: unknown) => void
}

export interface AttachedCommandResult {
  exitCode: number | null
  signal: string | null
  finishedAt: string
  error?: string
  truncated: boolean
}

export interface AttachedCommandHandle {
  readonly pid?: number
  wait(): Promise<AttachedCommandResult>
  stop(): Promise<void>
}

export interface DetachedCommandOptions {
  runId: string
  command: string
  cwd: string
  env: NodeJS.ProcessEnv
  logPath: string
  resultPath: string
  maxLogBytes?: number
  truncationMarker?: string
  spawnFn?: PipelineSpawnFn
  nodeExecutable?: string
}

export interface DetachedCommandLaunch {
  pid?: number
  child: ChildProcess
}

export interface DetachedMonitorOptions {
  runId: string
  pid?: number
  logPath: string
  resultPath: string
  initialOffset?: number
  pollMs?: number
  /** Bounded grace duration (ms) to keep polling for `<runId>.result.json` after observing a dead PID (defaults to 2000ms). */
  resultGraceMs?: number
  now?: () => Date
  isProcessAlive?: (pid: number) => boolean
  onLogChunk?: (payload: PipelineLogChunkCallbackPayload) => void
  onError?: (error: unknown) => void
}

export interface DetachedMonitorHandle {
  /** Resolves with the detached run result once settled, or `undefined` if detached (e.g. daemon stopping). */
  wait(): Promise<DetachedRunResult | undefined>
  /** Stop monitoring without signalling the detached process group. */
  detach(): void
}

function windowsEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(entry => entry.toLowerCase() === name.toLowerCase())
  return key ? env[key] : undefined
}

/** Resolve the platform command shell asynchronously without any `*Sync` fs calls. */
export async function resolvePipelineShellAsync(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<PipelineShellCommand> {
  if (platform === 'win32') {
    const root = windowsEnvValue(env, 'SystemRoot')
    const comspec = windowsEnvValue(env, 'ComSpec')?.trim().replace(/^"(.*)"$/u, '$1')
    const file = comspec || (root ? win32.join(root, 'System32', 'cmd.exe') : 'cmd.exe')
    return {
      file,
      args: ['/d', '/s', '/v:off', '/c', command],
      kind: 'cmd',
    }
  }
  const bash = posix.join('/bin', 'bash')
  try {
    await access(bash, constants.X_OK)
    return { file: bash, args: ['-c', command], kind: 'posix' }
  } catch {
    return { file: '/bin/sh', args: ['-c', command], kind: 'posix' }
  }
}

/** Check whether a PID is still alive on this host (`process.kill(pid, 0)`). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'EPERM') return true
    return false
  }
}

/** Terminate a detached pipeline process group on explicit user stop (`pipeline.stop`). */
export async function stopDetachedProcess(pid: number): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false
  try {
    return await signalProcessTree(pid, 'SIGTERM', () => {
      try {
        process.kill(pid, 'SIGTERM')
        return true
      } catch {
        return false
      }
    })
  } catch {
    return false
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as NodeJS.ErrnoException).code === code
}

/**
 * Inline Windows managed launcher that stays paused behind an IPC startup latch
 * until the daemon persists `pid`/`pgid` and attaches the root process to the
 * process-tree container, preserving `CREATE_NO_WINDOW` (`detached: false`).
 * Also avoids hanging indefinitely on `close` if a background descendant keeps
 * inherited stdout/stderr pipe handles open after the main child exits.
 */
export const WINDOWS_MANAGED_LAUNCHER_SCRIPT = String.raw`
const { spawn } = require('node:child_process');
function launch({ file, args }) {
  if (process.connected) process.disconnect();
  const child = spawn(file, args, {
    cwd: process.cwd(),
    env: process.env,
    detached: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let exitGraceTimer;
  let finished = false;
  const finish = (code, signal, forceExit) => {
    if (finished) return;
    finished = true;
    if (exitGraceTimer) clearTimeout(exitGraceTimer);
    if (forceExit) {
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
    }
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    if (forceExit) {
      process.exit(code ?? 0);
      return;
    }
    process.exitCode = code ?? 0;
  };
  child.stdout?.on('error', () => {});
  child.stderr?.on('error', () => {});
  process.stdout?.on('error', () => {});
  process.stderr?.on('error', () => {});
  child.stdout?.pipe(process.stdout);
  child.stderr?.pipe(process.stderr);
  child.once('error', (err) => {
    process.stderr.write(err.message + '\n');
    finish(127, null, false);
  });
  child.once('exit', (code, signal) => {
    if (finished) return;
    exitGraceTimer = setTimeout(() => finish(code, signal, true), 250);
    exitGraceTimer.unref?.();
  });
  child.once('close', (code, signal) => {
    finish(code, signal, false);
  });
}
process.once('message', launch);
process.once('disconnect', () => process.removeListener('message', launch));
`.trim()

const WINDOWS_JOB_OBJECT_HOST_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class WrenyardWinJob {
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpInfo, uint cbInfo);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbInfo, out uint lpReturnLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  public static IntPtr CreateManagedJob() {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    if (job == IntPtr.Zero) return IntPtr.Zero;
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = 0x2000;
    uint size = (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    if (!SetInformationJobObject(job, 9, ref info, size)) {
      CloseHandle(job);
      return IntPtr.Zero;
    }
    return job;
  }

  public static bool AttachPid(IntPtr job, int pid) {
    IntPtr proc = OpenProcess(0x0101, false, pid);
    if (proc == IntPtr.Zero) return false;
    try {
      return AssignProcessToJobObject(job, proc);
    } finally {
      CloseHandle(proc);
    }
  }

  public static int QueryActiveCount(IntPtr job) {
    uint size = 1024;
    IntPtr buf = Marshal.AllocHGlobal((int)size);
    try {
      uint retLen;
      bool ok = QueryInformationJobObject(job, 3, buf, size, out retLen);
      int err = Marshal.GetLastWin32Error();
      if (!ok && err != 234) return -1;
      return Marshal.ReadInt32(buf, 0);
    } finally {
      Marshal.FreeHGlobal(buf);
    }
  }
}
"@
$job = [WrenyardWinJob]::CreateManagedJob()
if ($job -eq [IntPtr]::Zero) {
  [Console]::Out.WriteLine('{"ok":false,"error":"CreateJobObjectW failed"}')
  exit 1
}
[Console]::Out.WriteLine('{"ok":true,"ready":true}')
[Console]::Out.Flush()
try {
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $parts = $line.Trim().Split(' ')
    $cmd = $parts[0]
    if ($cmd -eq 'attach') {
      $targetPid = [int]$parts[1]
      $ok = [WrenyardWinJob]::AttachPid($job, $targetPid)
      if ($ok) { [Console]::Out.WriteLine('{"ok":true}') }
      else { [Console]::Out.WriteLine('{"ok":false,"error":"AssignProcessToJobObject failed"}') }
      [Console]::Out.Flush()
    } elseif ($cmd -eq 'query') {
      $count = [WrenyardWinJob]::QueryActiveCount($job)
      if ($count -lt 0) { [Console]::Out.WriteLine('{"ok":false,"error":"QueryInformationJobObject failed"}') }
      else { [Console]::Out.WriteLine(('{"ok":true,"count":' + $count + '}')) }
      [Console]::Out.Flush()
    } elseif ($cmd -eq 'terminate') {
      $ok = [WrenyardWinJob]::TerminateJobObject($job, 1)
      if ($ok) { [Console]::Out.WriteLine('{"ok":true}') }
      else { [Console]::Out.WriteLine('{"ok":false,"error":"TerminateJobObject failed"}') }
      [Console]::Out.Flush()
    } elseif ($cmd -eq 'close') {
      [void][WrenyardWinJob]::CloseHandle($job)
      $job = [IntPtr]::Zero
      [Console]::Out.WriteLine('{"ok":true}')
      [Console]::Out.Flush()
      break
    }
  }
} finally {
  if ($job -ne [IntPtr]::Zero) {
    [void][WrenyardWinJob]::CloseHandle($job)
  }
}
`.trim()

function defaultSignalPosixProcessGroup(pgid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 1 || pgid === process.pid) return false
  try {
    process.kill(-pgid, signal)
    return true
  } catch (error) {
    if (isErrno(error, 'ESRCH')) return false
    throw error
  }
}

async function listWindowsProcessesDefault(): Promise<readonly WorktreeProcess[]> {
  const script = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'
  const result = await execFileAsync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: WINDOWS_JOB_COMMAND_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  })
  return parseWindowsProcesses(result.stdout)
}

async function terminateWindowsPidDefault(pid: number): Promise<boolean> {
  if (!isProcessAlive(pid)) return true
  try {
    return await signalProcessTree(pid, 'SIGKILL', () => {
      try {
        process.kill(pid, 'SIGKILL')
        return true
      } catch (error) {
        return isErrno(error, 'ESRCH')
      }
    })
  } catch {
    return !isProcessAlive(pid)
  }
}

async function createRealWindowsJobObjectHandle(pid: number): Promise<WindowsJobObjectHandle | null> {
  if (process.platform !== 'win32') return null
  const host = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_JOB_OBJECT_HOST_SCRIPT], {
    detached: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  host.stdin?.on('error', () => {})
  host.stdout?.on('error', () => {})
  host.stderr?.on('error', () => {})

  let closed = false
  let buffer = ''
  const pendingLines: string[] = []
  let waiter: { resolve: (line: string) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> } | undefined

  const failPending = (reason: string) => {
    closed = true
    if (waiter) {
      const current = waiter
      waiter = undefined
      clearTimeout(current.timer)
      current.reject(new Error(reason))
    }
  }

  host.stdout?.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString('utf8')
    let newlineIdx = buffer.indexOf('\n')
    while (newlineIdx >= 0) {
      const line = buffer.slice(0, newlineIdx).trim()
      buffer = buffer.slice(newlineIdx + 1)
      if (line) {
        if (waiter) {
          const current = waiter
          waiter = undefined
          clearTimeout(current.timer)
          current.resolve(line)
        } else {
          pendingLines.push(line)
        }
      }
      newlineIdx = buffer.indexOf('\n')
    }
  })
  host.once('error', (error) => failPending(`Windows Job Object host error: ${error.message}`))
  host.once('exit', (code, signal) => failPending(`Windows Job Object host exited unexpectedly (code=${code}, signal=${signal})`))

  const nextLine = (): Promise<string> => {
    const queued = pendingLines.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (closed) return Promise.reject(new Error('Windows Job Object host is closed'))
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (waiter) {
          waiter = undefined
          reject(new Error('Timed out waiting for Windows Job Object host response'))
        }
      }, WINDOWS_JOB_COMMAND_TIMEOUT_MS)
      timer.unref?.()
      waiter = { resolve, reject, timer }
    })
  }

  const sendCommand = async (command: string): Promise<Record<string, unknown>> => {
    if (closed || !host.stdin || host.stdin.destroyed) {
      throw new Error('Windows Job Object host is unavailable')
    }
    host.stdin.write(`${command}\n`)
    const line = await nextLine()
    const parsed = JSON.parse(line) as Record<string, unknown>
    if (parsed.ok !== true) {
      throw new Error(typeof parsed.error === 'string' ? parsed.error : `Windows Job Object command '${command}' failed`)
    }
    return parsed
  }

  const destroyHost = () => {
    closed = true
    try {
      host.stdin?.end()
    } catch {
      // Ignore close error.
    }
    try {
      host.kill('SIGKILL')
    } catch {
      // Ignore ESRCH.
    }
  }

  try {
    const ready = JSON.parse(await nextLine()) as Record<string, unknown>
    if (ready.ok !== true) {
      destroyHost()
      return null
    }
    await sendCommand(`attach ${pid}`)
  } catch {
    destroyHost()
    return null
  }

  return {
    async queryActiveCount(): Promise<number> {
      const res = await sendCommand('query')
      if (typeof res.count !== 'number' || !Number.isFinite(res.count)) {
        throw new Error('Windows Job Object query returned invalid process count')
      }
      return res.count
    },
    async terminate(): Promise<boolean> {
      await sendCommand('terminate')
      return true
    },
    async close(): Promise<void> {
      if (closed) return
      try {
        await sendCommand('close')
      } catch {
        // Fall back to killing helper process; KILL_ON_JOB_CLOSE closes the kernel job.
      } finally {
        destroyHost()
      }
    },
  }
}

/**
 * Default Windows process-tree controller for isolated-checkout pipeline runs:
 * - Primary: attaches the gated launcher to a Win32 Job Object with
 *   `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, querying `JobObjectBasicProcessIdList`
 *   to detect any surviving descendant even after the launcher PID exits, and
 *   terminating the entire tree via `TerminateJobObject`.
 * - Fallback (when Job Object creation/attachment is unavailable): tracks the
 *   full `Win32_Process` descendant tree and worktree-bound processes, refusing
 *   to treat root-PID exit alone as tree exit. If descendant verification fails,
 *   throws so `confirmTreeExited()` returns `{ confirmed: false }` and triggers
 *   worktree quarantine.
 */
export function createDefaultWindowsProcessTreeController(
  options: DefaultWindowsProcessTreeControllerOptions = {},
): WindowsProcessTreeController {
  const createJobObjectHandle = options.createJobObjectHandle ?? createRealWindowsJobObjectHandle
  const listProcesses = options.listProcesses ?? listWindowsProcessesDefault
  const terminatePid = options.terminatePid ?? terminateWindowsPidDefault
  const isPidAlive = options.isPidAlive ?? isProcessAlive

  return {
    createContainer(pid: number, runId: string, cwd?: string): WindowsProcessTreeContainer {
      let jobHandle: WindowsJobObjectHandle | null = null
      let mode: 'unattached' | 'job' | 'descendant_scan' = 'unattached'
      const trackedPids = new Set<number>([pid])
      const safeWorktreeCwd = cwd && isSafeWorktreePath(cwd) ? cwd : undefined

      const collectLiveDescendantPids = async (): Promise<Set<number>> => {
        const snapshot = await listProcesses()
        const liveByPid = new Set<number>()
        for (const proc of snapshot) {
          if (Number.isSafeInteger(proc.pid) && proc.pid > 1 && proc.pid !== process.pid) {
            liveByPid.add(proc.pid)
          }
        }
        const treePids = descendantPids(snapshot, trackedPids)
        for (const discovered of treePids) {
          if (discovered > 1 && discovered !== process.pid) {
            trackedPids.add(discovered)
          }
        }
        const liveTree = new Set<number>()
        for (const candidate of trackedPids) {
          if (liveByPid.has(candidate)) {
            liveTree.add(candidate)
          }
        }
        if (safeWorktreeCwd) {
          for (const proc of snapshot) {
            if (!liveByPid.has(proc.pid)) continue
            if (matchesWorktree(proc, safeWorktreeCwd)) {
              trackedPids.add(proc.pid)
              liveTree.add(proc.pid)
            }
          }
        }
        if (isPidAlive(pid)) {
          liveTree.add(pid)
        }
        return liveTree
      }

      return {
        pid,
        async attach() {
          const handle = await createJobObjectHandle(pid, runId).catch(() => null)
          if (handle) {
            jobHandle = handle
            mode = 'job'
            return
          }
          // Job Object unavailable: verify Win32_Process enumeration works before releasing latch.
          await collectLiveDescendantPids()
          mode = 'descendant_scan'
        },
        async isAlive() {
          if (mode === 'job') {
            if (!jobHandle) {
              throw new Error(`Windows Job Object handle for pid ${pid} was lost before exit confirmation.`)
            }
            const activeCount = await jobHandle.queryActiveCount()
            return activeCount > 0
          }
          if (mode === 'descendant_scan') {
            const liveTree = await collectLiveDescendantPids()
            return liveTree.size > 0
          }
          throw new Error(`Windows process tree container for pid ${pid} was never attached.`)
        },
        async terminate() {
          if (mode === 'job' && jobHandle) {
            try {
              await jobHandle.terminate()
              return true
            } catch {
              // Fall through to process-tree kill attempt; isAlive() will still verify & fail closed if needed.
            }
          }
          let targets: Set<number>
          try {
            targets = await collectLiveDescendantPids()
          } catch {
            targets = new Set<number>(trackedPids)
          }
          targets.add(pid)
          let allOk = true
          for (const targetPid of targets) {
            if (targetPid <= 1 || targetPid === process.pid) continue
            const ok = await terminatePid(targetPid).catch(() => false)
            if (!ok) allOk = false
          }
          return allOk
        },
        async close() {
          if (jobHandle) {
            const handle = jobHandle
            jobHandle = null
            await handle.close().catch(() => {})
          }
        },
      }
    },
  }
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms))
    timer.unref?.()
  })
}

async function pollUntilCondition(
  check: () => Promise<boolean> | boolean,
  timeoutMs: number,
  pollMs: number,
): Promise<boolean> {
  if (await check()) return true
  const deadline = Date.now() + Math.max(0, timeoutMs)
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await delayMs(Math.min(Math.max(1, pollMs), remaining))
    if (await check()) return true
  }
  return await check()
}

/**
 * Spawn an isolated-checkout command inside a managed process tree with a
 * startup latch:
 * - POSIX: spawns a new process group (`detached: true`, `pgid = child.pid`)
 *   paused behind a stdin gate until `onProcessRegistered({ pid, pgid })`
 *   persists metadata, then execs the user shell command with `</dev/null`.
 * - Windows: spawns a `CREATE_NO_WINDOW` (`detached: false`, `windowsHide: true`)
 *   gated launcher attached to a `WindowsProcessTreeContainer` until
 *   `onProcessRegistered({ pid, pgid })` finishes, then releases the IPC latch.
 * - `confirmTreeExited()` verifies all descendants have exited (escalating
 *   SIGTERM -> SIGKILL / container terminate if needed) before worktree release.
 */
export async function launchManagedCommand(
  options: ManagedCommandOptions,
): Promise<ManagedCommandHandle> {
  const platform = options.platform ?? process.platform
  const isWindows = platform === 'win32'
  const spawnFn = options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts))
  const now = options.now ?? (() => new Date())
  const shell = await resolvePipelineShellAsync(options.command, options.env, platform)
  const stopGraceMs = Math.max(0, options.stopGraceMs ?? ATTACHED_STOP_GRACE_MS)
  const exitConfirmPollMs = Math.max(1, options.exitConfirmPollMs ?? MANAGED_EXIT_CONFIRM_POLL_MS)
  const exitConfirmTimeoutMs = Math.max(0, options.exitConfirmTimeoutMs ?? MANAGED_EXIT_CONFIRM_TIMEOUT_MS)
  const stdioDrainGraceMs = Math.max(0, options.stdioDrainGraceMs ?? MANAGED_STDIO_DRAIN_GRACE_MS)
  const isPosixGroupAlive = options.isProcessGroupAlive ?? groupExists
  const signalPosixGroup = options.signalProcessGroup ?? defaultSignalPosixProcessGroup
  const windowsController = options.windowsContainerController ?? createDefaultWindowsProcessTreeController()

  const logWriter = new PipelineLogWriter(options.logPath, {
    maxBytes: options.maxLogBytes ?? PIPELINE_MAX_LOG_BYTES,
    truncationMarker: options.truncationMarker ?? PIPELINE_LOG_TRUNCATION_MARKER,
    append: true,
    onError: options.onError,
  })
  await logWriter.ready()

  const nodePath = options.nodeExecutable
    ?? (isSea() ? bundledNodePath(bundledSuiteRoot) : process.execPath)

  const child = isWindows
    ? spawnFn(nodePath, ['-e', WINDOWS_MANAGED_LAUNCHER_SCRIPT], {
      cwd: options.cwd,
      env: options.env,
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    })
    : spawnFn(
      shell.file,
      ['-c', 'IFS= read -r _wrenyard_go || exit 0; exec "$1" -c "$2" </dev/null', '--', shell.file, options.command],
      {
        cwd: options.cwd,
        env: options.env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )

  const pid = child.pid
  const pgid = pid

  let spawnError: Error | undefined
  let exited = false
  let windowsContainer: WindowsProcessTreeContainer | undefined

  const onChunk = (stream: PipelineLogStream) => (chunk: Buffer | string) => {
    const written = logWriter.write(chunk)
    if (written.acceptedText) {
      options.onLogChunk?.({
        stream,
        chunk: written.acceptedText,
        offset: written.offset,
      })
    }
  }

  const onStdoutData = onChunk('stdout')
  const onStderrData = onChunk('stderr')
  child.stdout?.on('error', () => {})
  child.stderr?.on('error', () => {})
  child.stdout?.on('data', onStdoutData)
  child.stderr?.on('data', onStderrData)

  const detachStdio = (destroyStreams: boolean) => {
    child.stdout?.off('data', onStdoutData)
    child.stderr?.off('data', onStderrData)
    if (destroyStreams) {
      try {
        if (child.stdout && !child.stdout.destroyed) child.stdout.destroy()
      } catch {
        // Ignore stream destroy error.
      }
      try {
        if (child.stderr && !child.stderr.destroyed) child.stderr.destroy()
      } catch {
        // Ignore stream destroy error.
      }
    }
  }

  const waitPromise = new Promise<AttachedCommandResult>((resolve) => {
    let settled = false
    let stdioDrainTimer: ReturnType<typeof setTimeout> | undefined
    const finish = async (
      exitCode: number | null,
      signal: string | null,
      errorMessage?: string,
      destroyStdio = false,
    ) => {
      if (settled) return
      settled = true
      exited = true
      if (stdioDrainTimer !== undefined) {
        clearTimeout(stdioDrainTimer)
        stdioDrainTimer = undefined
      }
      detachStdio(destroyStdio)
      if (errorMessage) {
        const line = `[pipeline] process error: ${errorMessage}\n`
        const written = logWriter.write(line)
        if (written.acceptedText) {
          options.onLogChunk?.({
            stream: 'system',
            chunk: written.acceptedText,
            offset: written.offset,
          })
        }
      }
      await logWriter.close()
      resolve({
        exitCode,
        signal,
        finishedAt: now().toISOString(),
        ...(errorMessage ? { error: errorMessage } : {}),
        truncated: logWriter.truncated,
      })
    }

    child.once('error', (error) => {
      spawnError = error
      void finish(null, null, error.message, true)
    })

    // Do not block indefinitely on `close` if a backgrounded descendant inherits
    // and keeps stdout/stderr pipe descriptors open after the main process exits.
    child.once('exit', (code, signal) => {
      exited = true
      if (settled) return
      if (stdioDrainTimer !== undefined) clearTimeout(stdioDrainTimer)
      stdioDrainTimer = setTimeout(() => {
        stdioDrainTimer = undefined
        void finish(code, signal, spawnError?.message, true)
      }, stdioDrainGraceMs)
      stdioDrainTimer.unref?.()
    })

    child.once('close', (code, signal) => {
      void finish(code, signal, spawnError?.message, false)
    })
  })

  const abortBeforeLatch = async () => {
    if (isWindows) {
      try {
        if (typeof child.disconnect === 'function' && child.connected) child.disconnect()
      } catch {
        // Ignore disconnect race.
      }
      if (windowsContainer) {
        await Promise.resolve(windowsContainer.terminate()).catch(() => {})
        await Promise.resolve(windowsContainer.close()).catch(() => {})
      } else {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore ESRCH.
        }
      }
    } else {
      try {
        if (child.stdin && !child.stdin.writableEnded && !child.stdin.destroyed) {
          child.stdin.end()
        }
      } catch {
        // Ignore stdin close error.
      }
      if (pgid !== undefined) {
        try {
          signalPosixGroup(pgid, 'SIGTERM')
        } catch {
          // Ignore ESRCH.
        }
        try {
          signalPosixGroup(pgid, 'SIGKILL')
        } catch {
          // Ignore ESRCH.
        }
      }
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore ESRCH.
      }
    }
    await logWriter.close().catch(() => {})
  }

  try {
    if (pid !== undefined && pgid !== undefined) {
      if (isWindows) {
        windowsContainer = await windowsController.createContainer(pid, options.runId, options.cwd)
        await windowsContainer.attach()
      }
      await options.onProcessRegistered?.({ pid, pgid })
    }

    // Release startup latch only after container attachment & durable pid/pgid persistence succeeded.
    if (isWindows) {
      if (typeof child.send === 'function') {
        child.send({ file: shell.file, args: shell.args })
      }
    } else if (child.stdin && !child.stdin.writableEnded && !child.stdin.destroyed) {
      child.stdin.end('start\n')
    }
  } catch (error) {
    await abortBeforeLatch()
    throw error
  }

  const terminateTree = async (): Promise<boolean> => {
    if (pid === undefined || pgid === undefined) return true
    if (isWindows) {
      if (!windowsContainer) return !exited ? false : true
      if (!await windowsContainer.isAlive()) return true
      await windowsContainer.terminate()
      return pollUntilCondition(async () => !(await windowsContainer!.isAlive()), exitConfirmTimeoutMs, exitConfirmPollMs)
    }

    if (!isPosixGroupAlive(pgid)) return true
    try {
      signalPosixGroup(pgid, 'SIGTERM')
    } catch {
      // Fall through to liveness check & SIGKILL.
    }
    if (await pollUntilCondition(() => !isPosixGroupAlive(pgid), stopGraceMs, exitConfirmPollMs)) {
      return true
    }
    try {
      signalPosixGroup(pgid, 'SIGKILL')
    } catch {
      // Check liveness below.
    }
    return pollUntilCondition(() => !isPosixGroupAlive(pgid), exitConfirmTimeoutMs, exitConfirmPollMs)
  }

  const stop = async (): Promise<void> => {
    if (!exited) {
      if (isWindows) {
        if (windowsContainer) {
          await Promise.resolve(windowsContainer.terminate()).catch(() => {})
        }
        try {
          child.kill('SIGTERM')
        } catch {
          // Ignore ESRCH.
        }
      } else {
        if (pgid !== undefined) {
          try {
            signalPosixGroup(pgid, 'SIGTERM')
          } catch {
            // Fall back to direct child signal.
          }
        }
        try {
          child.kill('SIGTERM')
        } catch {
          // Ignore ESRCH.
        }
        const exitedInGrace = await pollUntilCondition(
          () => exited && (pgid === undefined || !isPosixGroupAlive(pgid)),
          stopGraceMs,
          exitConfirmPollMs,
        )
        if (!exitedInGrace) {
          if (pgid !== undefined) {
            try {
              signalPosixGroup(pgid, 'SIGKILL')
            } catch {
              // Ignore ESRCH.
            }
          }
          try {
            child.kill('SIGKILL')
          } catch {
            // Ignore ESRCH.
          }
        }
      }
    }
    await waitPromise
  }

  const confirmTreeExited = async (): Promise<ManagedTreeExitConfirmation> => {
    if (pid === undefined || pgid === undefined) {
      return { confirmed: true }
    }
    try {
      if (isWindows) {
        if (!windowsContainer) return { confirmed: true }
        let alive = await windowsContainer.isAlive()
        if (alive) {
          await windowsContainer.terminate()
          alive = !(await pollUntilCondition(
            async () => !(await windowsContainer!.isAlive()),
            exitConfirmTimeoutMs,
            exitConfirmPollMs,
          ))
        }
        await Promise.resolve(windowsContainer.close()).catch(() => {})
        if (alive) {
          return {
            confirmed: false,
            reason: 'process_exit_unconfirmed',
            detail: `Managed Windows process tree container for pid ${pid} still has live descendants after termination.`,
          }
        }
        return { confirmed: true }
      }

      const gone = await terminateTree()
      if (!gone) {
        return {
          confirmed: false,
          reason: 'process_exit_unconfirmed',
          detail: `Managed POSIX process group ${pgid} still has live descendants after SIGKILL.`,
        }
      }
      return { confirmed: true }
    } catch (error) {
      return {
        confirmed: false,
        reason: 'process_exit_unconfirmed',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  return {
    pid,
    pgid,
    wait: () => waitPromise,
    stop,
    confirmTreeExited,
  }
}

/**
 * Spawn an attached (`detached: false`) command directly in the project checkout
 * directory and stream stdout/stderr asynchronously to `<runId>.log`.
 */
export async function launchAttachedCommand(
  options: AttachedCommandOptions,
): Promise<AttachedCommandHandle> {
  const spawnFn = options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts))
  const now = options.now ?? (() => new Date())
  const shell = await resolvePipelineShellAsync(options.command, options.env)

  const logWriter = new PipelineLogWriter(options.logPath, {
    maxBytes: options.maxLogBytes ?? PIPELINE_MAX_LOG_BYTES,
    truncationMarker: options.truncationMarker ?? PIPELINE_LOG_TRUNCATION_MARKER,
    append: true,
    onError: options.onError,
  })
  await logWriter.ready()

  const child = spawnFn(shell.file, shell.args, {
    cwd: options.cwd,
    env: options.env,
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let spawnError: Error | undefined
  let exited = false
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined

  const onChunk = (stream: PipelineLogStream) => (chunk: Buffer | string) => {
    const written = logWriter.write(chunk)
    if (written.acceptedText) {
      options.onLogChunk?.({
        stream,
        chunk: written.acceptedText,
        offset: written.offset,
      })
    }
  }

  child.stdout?.on('data', onChunk('stdout'))
  child.stderr?.on('data', onChunk('stderr'))

  const waitPromise = new Promise<AttachedCommandResult>((resolve) => {
    let settled = false
    const finish = async (exitCode: number | null, signal: string | null, errorMessage?: string) => {
      if (settled) return
      settled = true
      exited = true
      if (forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer)
        forceKillTimer = undefined
      }
      if (errorMessage) {
        const line = `[pipeline] process error: ${errorMessage}\n`
        const written = logWriter.write(line)
        if (written.acceptedText) {
          options.onLogChunk?.({
            stream: 'system',
            chunk: written.acceptedText,
            offset: written.offset,
          })
        }
      }
      await logWriter.close()
      resolve({
        exitCode,
        signal,
        finishedAt: now().toISOString(),
        ...(errorMessage ? { error: errorMessage } : {}),
        truncated: logWriter.truncated,
      })
    }

    child.once('error', (error) => {
      spawnError = error
      void finish(null, null, error.message)
    })

    child.once('close', (code, signal) => {
      void finish(code, signal, spawnError?.message)
    })
  })

  const stop = async (): Promise<void> => {
    if (exited) return
    try {
      child.kill('SIGTERM')
    } catch {
      // Ignore ESRCH if child exited concurrently.
    }
    forceKillTimer = setTimeout(() => {
      forceKillTimer = undefined
      if (exited) return
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore ESRCH.
      }
    }, ATTACHED_STOP_GRACE_MS)
    forceKillTimer.unref?.()
    await waitPromise
  }

  return {
    pid: child.pid,
    wait: () => waitPromise,
    stop,
  }
}

/**
 * Inline Node supervisor executed inside the independent detached process group.
 * Never writes any file into the workspace or checkout; streams stdout/stderr to
 * `logPath` (enforcing the 20 MB cap + truncation marker) and atomically writes
 * `resultPath` (`tmp + rename`) upon completion.
 */
export const DETACHED_RUNNER_SCRIPT = String.raw`
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { mkdir, rename, stat, unlink, writeFile } = require('node:fs/promises');
const { basename, dirname, join } = require('node:path');

async function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, '.' + basename(filePath) + '.' + process.pid + '.' + randomUUID() + '.tmp');
  try {
    await writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function main() {
  const raw = process.env.WRENYARD_PIPELINE_DETACHED_SPEC;
  if (!raw) process.exit(1);
  const spec = JSON.parse(raw);
  const childEnv = { ...process.env };
  delete childEnv.WRENYARD_PIPELINE_DETACHED_SPEC;

  await mkdir(dirname(spec.logPath), { recursive: true });
  let writtenBytes = 0;
  let truncated = false;
  try {
    const info = await stat(spec.logPath);
    writtenBytes = info.size;
    if (writtenBytes > spec.maxLogBytes) truncated = true;
  } catch {}

  const logStream = createWriteStream(spec.logPath, { flags: 'a' });
  logStream.on('error', () => {});

  const appendChunk = (chunk) => {
    if (truncated) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    if (buf.length === 0) return;
    if (writtenBytes + buf.length <= spec.maxLogBytes) {
      logStream.write(buf);
      writtenBytes += buf.length;
      return;
    }
    const remaining = Math.max(0, spec.maxLogBytes - writtenBytes);
    if (remaining > 0) logStream.write(buf.subarray(0, remaining));
    const marker = Buffer.from(spec.truncationMarker, 'utf8');
    logStream.write(marker);
    writtenBytes += remaining + marker.length;
    truncated = true;
  };

  const closeLog = () => new Promise((resolve) => {
    if (logStream.writableFinished || logStream.destroyed) return resolve();
    logStream.once('finish', resolve);
    logStream.once('close', resolve);
    logStream.once('error', resolve);
    logStream.end();
  });

  const child = spawn(spec.shellFile, spec.shellArgs, {
    cwd: process.cwd(),
    env: childEnv,
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  child.stdout?.on('data', appendChunk);
  child.stderr?.on('data', appendChunk);

  let forwardedSignal = null;
  const forward = (sig) => {
    forwardedSignal = sig;
    try { child.kill(sig); } catch {}
  };
  process.on('SIGTERM', () => forward('SIGTERM'));
  process.on('SIGINT', () => forward('SIGINT'));

  let settled = false;
  const finalize = async (exitCode, signal, errorMessage) => {
    if (settled) return;
    settled = true;
    if (errorMessage) appendChunk('[pipeline] process error: ' + errorMessage + '\n');
    await closeLog();
    await atomicWriteJson(spec.resultPath, {
      runId: spec.runId,
      pid: process.pid,
      exitCode,
      signal: signal ?? forwardedSignal ?? null,
      finishedAt: new Date().toISOString(),
      ...(errorMessage ? { error: errorMessage } : {}),
    });
    process.exit(0);
  };

  child.once('error', (err) => { void finalize(null, null, err.message); });
  child.once('close', (code, sig) => { void finalize(code, sig); });
}

main().catch((err) => {
  try {
    const raw = process.env.WRENYARD_PIPELINE_DETACHED_SPEC;
    if (raw) {
      const spec = JSON.parse(raw);
      void atomicWriteJson(spec.resultPath, {
        runId: spec.runId,
        pid: process.pid,
        exitCode: 1,
        signal: null,
        finishedAt: new Date().toISOString(),
        error: err && err.message ? err.message : String(err),
      }).finally(() => process.exit(1));
      return;
    }
  } catch {}
  process.exit(1);
});
`.trim()

/**
 * Spawn a `detached: true` pipeline in an independent process group (`detached: true`
 * + `unref()`). The detached supervisor streams logs to `logPath` and atomically writes
 * `<runId>.result.json` on exit so the old Daemon can drain and exit without waiting.
 */
export async function launchDetachedCommand(
  options: DetachedCommandOptions,
): Promise<DetachedCommandLaunch> {
  const spawnFn = options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts))
  const shell = await resolvePipelineShellAsync(options.command, options.env)
  await mkdir(dirname(options.logPath), { recursive: true })
  await mkdir(dirname(options.resultPath), { recursive: true })

  const spec = {
    runId: options.runId,
    shellFile: shell.file,
    shellArgs: shell.args,
    logPath: options.logPath,
    resultPath: options.resultPath,
    maxLogBytes: options.maxLogBytes ?? PIPELINE_MAX_LOG_BYTES,
    truncationMarker: options.truncationMarker ?? PIPELINE_LOG_TRUNCATION_MARKER,
  }

  const nodePath = options.nodeExecutable
    ?? (isSea() ? bundledNodePath(bundledSuiteRoot) : process.execPath)

  const wrapperEnv: NodeJS.ProcessEnv = {
    ...options.env,
    [DETACHED_SPEC_ENV]: JSON.stringify(spec),
  }

  // Keep detached: false on Windows so libuv passes CREATE_NO_WINDOW instead of DETACHED_PROCESS;
  // child.unref() still lets the daemon drain and exit without waiting for the pipeline.
  const child = spawnFn(nodePath, ['-e', DETACHED_RUNNER_SCRIPT], {
    cwd: options.cwd,
    env: wrapperEnv,
    detached: process.platform !== 'win32',
    stdio: 'ignore',
    windowsHide: true,
  })
  child.on?.('error', () => {})
  child.unref?.()

  return {
    pid: child.pid,
    child,
  }
}

/** Check whether an atomic temp file for `<runId>.result.json` is currently in flight. */
export async function hasPendingDetachedResultTempFile(resultPath: string): Promise<boolean> {
  const dir = dirname(resultPath)
  const prefix = `.${basename(resultPath)}.`
  try {
    const entries = await readdir(dir)
    return entries.some(entry => entry.startsWith(prefix) && entry.endsWith('.tmp'))
  } catch {
    return false
  }
}

/**
 * Observe a running detached pipeline using an unref'd async timer: tails newly
 * appended bytes from `<runId>.log` and watches for `<runId>.result.json` (or dead PID).
 * Calling `detach()` cancels observation without signalling the detached process.
 */
export function createDetachedMonitor(options: DetachedMonitorOptions): DetachedMonitorHandle {
  const pollMs = options.pollMs ?? DETACHED_POLL_MS
  const resultGraceMs = Math.max(0, options.resultGraceMs ?? DETACHED_RESULT_GRACE_MS)
  const now = options.now ?? (() => new Date())
  const aliveCheck = options.isProcessAlive ?? isProcessAlive

  let tailOffset = options.initialOffset ?? 0
  let detached = false
  let settled = false
  let checking = false
  let deadObservedAtMs: number | undefined
  let deadPollCount = 0
  let tempResultExtraPolls = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let resolveWait!: (result: DetachedRunResult | undefined) => void

  const waitPromise = new Promise<DetachedRunResult | undefined>((resolve) => {
    resolveWait = resolve
  })

  const tailLogOnce = async (): Promise<void> => {
    let handle: Awaited<ReturnType<typeof open>>
    try {
      handle = await open(options.logPath, 'r')
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return
      throw error
    }
    try {
      const info = await handle.stat()
      while (tailOffset < info.size && !detached) {
        const toRead = Math.min(DETACHED_TAIL_READ_BYTES, info.size - tailOffset)
        const buf = Buffer.allocUnsafe(toRead)
        const { bytesRead } = await handle.read(buf, 0, toRead, tailOffset)
        if (bytesRead <= 0) break
        const offset = tailOffset
        tailOffset += bytesRead
        const text = buf.subarray(0, bytesRead).toString('utf8')
        options.onLogChunk?.({ stream: 'stdout', chunk: text, offset })
      }
    } finally {
      await handle.close()
    }
  }

  const settle = (result: DetachedRunResult | undefined) => {
    if (settled) return
    settled = true
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
    resolveWait(result)
  }

  const checkOnce = async () => {
    if (detached || settled || checking) return
    checking = true
    try {
      await tailLogOnce()
      if (detached || settled) return

      const result = await readDetachedRunResult(options.resultPath)
      if (result) {
        await tailLogOnce().catch(() => {})
        settle(result)
        return
      }

      if (options.pid !== undefined) {
        if (aliveCheck(options.pid)) {
          deadObservedAtMs = undefined
          deadPollCount = 0
          tempResultExtraPolls = 0
          return
        }

        // Re-check result file after dead-PID observation to avoid race with result file rename.
        const postDeadResult = await readDetachedRunResult(options.resultPath)
        await tailLogOnce().catch(() => {})
        if (postDeadResult) {
          settle(postDeadResult)
          return
        }

        const currentMs = Date.now()
        if (deadObservedAtMs === undefined || currentMs < deadObservedAtMs) {
          deadObservedAtMs = currentMs
        }
        deadPollCount += 1

        // Bounded wait after observing a dead PID: keep polling the official result file on every
        // tick until both the minimum retry count and grace duration have elapsed.
        if (deadPollCount < DETACHED_DEAD_MIN_POLLS || currentMs - deadObservedAtMs < resultGraceMs) {
          return
        }

        // If an atomic temp file is still in flight when the grace window expires,
        // allow a bounded extension for rename to complete.
        if (
          tempResultExtraPolls < DETACHED_TEMP_RESULT_EXTRA_POLLS
          && await hasPendingDetachedResultTempFile(options.resultPath)
        ) {
          tempResultExtraPolls += 1
          return
        }

        // Final re-check of the official result file before declaring a crash so an atomic rename
        // completing right before or during the temp-file check is never lost.
        const finalResult = await readDetachedRunResult(options.resultPath)
        await tailLogOnce().catch(() => {})
        if (finalResult) {
          settle(finalResult)
          return
        }

        settle({
          runId: options.runId,
          pid: options.pid,
          exitCode: null,
          signal: null,
          finishedAt: now().toISOString(),
          error: 'Detached 进程已退出但未写入结果文件',
        })
      }
    } catch (error) {
      options.onError?.(error)
    } finally {
      checking = false
    }
  }

  timer = setInterval(() => {
    void checkOnce()
  }, pollMs)
  timer.unref?.()
  // Run an immediate async check so already-finished detached runs reconcile without waiting a full poll cycle.
  void checkOnce()

  return {
    wait: () => waitPromise,
    detach: () => {
      detached = true
      settle(undefined)
    },
  }
}
