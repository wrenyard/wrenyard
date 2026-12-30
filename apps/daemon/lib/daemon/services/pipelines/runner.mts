import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, open, readdir } from 'node:fs/promises'
import { basename, dirname, posix, win32 } from 'node:path'
import { isSea } from 'node:sea'
import { signalProcessTree } from '@wrenyard/execution'
import type { PipelineLogStream } from '@wrenyard/protocol/pipeline'
import { bundledNodePath } from '../../launch.mts'
import { bundledSuiteRoot } from '../../../layout/suite-root.mts'
import {
  PIPELINE_LOG_TRUNCATION_MARKER,
  PIPELINE_MAX_LOG_BYTES,
  PipelineLogWriter,
  readDetachedRunResult,
  type DetachedRunResult,
} from './store.mts'

const DETACHED_SPEC_ENV = 'WRENYARD_PIPELINE_DETACHED_SPEC'
const ATTACHED_STOP_GRACE_MS = 5_000
const DETACHED_POLL_MS = 200
const DETACHED_TAIL_READ_BYTES = 64 * 1024
export const DETACHED_RESULT_GRACE_MS = 2_000
const DETACHED_DEAD_MIN_POLLS = 2
const DETACHED_TEMP_RESULT_EXTRA_POLLS = 10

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

  const child = spawnFn(nodePath, ['-e', DETACHED_RUNNER_SCRIPT], {
    cwd: options.cwd,
    env: wrapperEnv,
    detached: true,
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
