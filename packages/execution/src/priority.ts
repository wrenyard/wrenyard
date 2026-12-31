import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { constants, getPriority, setPriority } from 'node:os'
import { isSea } from 'node:sea'
import { signalProcessTree } from './process.ts'

export type ProcessWork = 'worker' | 'reviewer' | 'bot' | 'ci' | 'bash' | 'git' | 'copy' | 'evidence' | 'update' | 'disk'

const POSIX_BATCH_NICE = 10
const lastWarning = new Map<string, number>()

function errorCode(error: unknown): string | undefined {
  const system = error as (NodeJS.ErrnoException & { info?: { code?: string } }) | undefined
  return system?.info?.code ?? system?.code
}

export { priorityFailure as reportBatchPriorityFailure }

function priorityFailure(work: ProcessWork, error: unknown): void {
  const value = errorCode(error)
  const category = typeof value === 'string' && /^[A-Z_]{2,40}$/.test(value) ? value : 'UNKNOWN'
  const key = `${work}:${process.platform}:${category}`
  const now = Date.now()
  if (now - (lastWarning.get(key) ?? -Infinity) < 30_000) return
  lastWarning.set(key, now)
  process.emitWarning(`Could not lower process priority (${work}, ${process.platform}, ${category})`, { code: 'WRENYARD_BATCH_PRIORITY' })
}

/** Call only for a child owned by this launch that is still waiting on its startup gate. */
export function lowerGatedPriority(child: ChildProcess, work: ProcessWork): boolean {
  const pid = child.pid
  if (!pid || pid === process.pid || child.exitCode !== null || child.signalCode !== null) return false
  return lowerPriority(pid, work)
}

export function lowerOwnPriority(work: ProcessWork): void {
  lowerPriority(0, work)
}

function lowerPriority(pid: number, work: ProcessWork): boolean {
  try {
    const target = process.platform === 'win32' ? constants.priority.PRIORITY_BELOW_NORMAL : POSIX_BATCH_NICE
    const current = getPriority(pid)
    if (current < target) setPriority(pid, target)
  } catch (error) {
    if (errorCode(error) === 'ESRCH') return false
    priorityFailure(work, error)
  }
  return true
}

function niceCommand(file: string, args: readonly string[], work: ProcessWork): [string, readonly string[]] {
  try {
    const increment = POSIX_BATCH_NICE - getPriority()
    if (increment <= 0) return [file, args]
    // Use the system utility regardless of the command's PATH. `nice` execs in place.
    const nice = '/usr/bin/nice'
    accessSync(nice, fsConstants.X_OK)
    return [nice, ['-n', String(increment), '--', file, ...args]]
  } catch (error) {
    priorityFailure(work, error)
    return [file, args]
  }
}

// The Windows launcher stays alive until its command exits so taskkill /T can track the tree.
// Callers send the native argv and quoting options over IPC after registering the root.
const windowsLauncher = `
const { spawn } = require('node:child_process')
const { constants, getPriority, setPriority } = require('node:os')
function launch({ file, args, argv0, windowsVerbatimArguments, inheritStdin = false, pipeStdout = true, pipeStderr = true }) {
  try {
    const target = constants.priority.PRIORITY_BELOW_NORMAL
    if (getPriority() < target) setPriority(0, target)
  } catch (error) {
    const category = error.info?.code || error.code || 'UNKNOWN'
    process.send({ priorityError: category })
  }
  if (process.connected) process.disconnect()
  process.stdout?.on?.('error', () => {})
  process.stderr?.on?.('error', () => {})
  // Avoid inherited stdio descriptors so libuv keeps CREATE_NO_WINDOW on the Windows workload.
  const child = spawn(file, args, {
    argv0,
    windowsVerbatimArguments,
    detached: false,
    windowsHide: true,
    stdio: [inheritStdin ? 'pipe' : 'ignore', pipeStdout ? 'pipe' : 'ignore', pipeStderr ? 'pipe' : 'ignore'],
  })
  if (inheritStdin && child.stdin && typeof process.stdin?.pipe === 'function') {
    child.stdin.on('error', () => {})
    process.stdin.on?.('error', () => {})
    process.stdin.pipe(child.stdin)
  }
  if (pipeStdout && child.stdout && typeof process.stdout?.on === 'function') {
    child.stdout.on('error', () => {})
    child.stdout.pipe(process.stdout, { end: false })
  }
  if (pipeStderr && child.stderr && typeof process.stderr?.on === 'function') {
    child.stderr.on('error', () => {})
    child.stderr.pipe(process.stderr, { end: false })
  }
  let drain
  const armDrain = () => {
    if (typeof setTimeout !== 'function') return
    clearTimeout(drain)
    drain = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy() }, 1000)
    drain.unref?.()
  }
  const releaseStdin = () => {
    if (inheritStdin && child.stdin && typeof process.stdin?.unpipe === 'function') {
      process.stdin.unpipe(child.stdin)
      process.stdin.destroy?.()
    }
  }
  child.once('error', error => {
    if (typeof clearTimeout === 'function') clearTimeout(drain)
    releaseStdin()
    process.stderr.write(error.message + '\\n')
    process.exitCode = 127
  })
  child.once('exit', (code, signal) => {
    process.exitCode = code ?? 128 + (constants.signals[signal] || 0)
    releaseStdin()
    armDrain()
    child.stdout?.on('data', armDrain)
    child.stderr?.on('data', armDrain)
  })
  child.once('close', () => { if (typeof clearTimeout === 'function') clearTimeout(drain) })
}
process.once('message', launch)
process.once('disconnect', () => process.removeListener('message', launch))
`

function launcherNode(): string {
  return isSea() ? process.env.WRENYARD_NODE || 'node.exe' : process.execPath
}

const windowsGates = new WeakMap<ChildProcess, () => void>()

function outputStdio(options: SpawnOptions, index: 1 | 2) {
  return typeof options.stdio === 'string' ? options.stdio : options.stdio?.[index] ?? 'pipe'
}

export function spawnWindowsBatch(file: string, args: readonly string[], options: SpawnOptions, work: ProcessWork): ChildProcess {
  const { argv0, windowsVerbatimArguments, detached: _detached, ...launcherOptions } = options
  const stdin = typeof options.stdio === 'string' ? options.stdio : options.stdio?.[0] ?? 'ignore'
  const stdout = outputStdio(options, 1)
  const stderr = outputStdio(options, 2)
  const child = spawn(launcherNode(), ['--eval', windowsLauncher], {
    ...launcherOptions, detached: false, windowsHide: true, stdio: [stdin, stdout, stderr, 'ipc'],
  })
  if (!child.pid) {
    // No launcher PID means the OS never created it and it could not have run the payload.
    child.once('error', error => priorityFailure(work, error))
    return spawn(file, args, { ...options, detached: false, windowsHide: true })
  }
  child.on('message', (message: { priorityError?: string }) => {
    if (message.priorityError) priorityFailure(work, { code: message.priorityError })
  })
  windowsGates.set(child, () => {
    if (child.connected) {
      child.send({
        file,
        args,
        argv0,
        windowsVerbatimArguments,
        inheritStdin: stdin !== 'ignore',
        pipeStdout: stdout !== 'ignore',
        pipeStderr: stderr !== 'ignore',
      }, () => {})
    }
  })
  return child
}

/** Release a registered shell or Windows launcher. A failed priority change never launches a second payload. */
export function releaseProcessGate(child: ChildProcess, work?: ProcessWork): void {
  const release = windowsGates.get(child)
  if (release) {
    windowsGates.delete(child)
    release()
  } else if (child.stdin && !child.stdin.writableEnded && !child.stdin.destroyed) {
    const ready = !work || lowerGatedPriority(child, work)
    child.stdin.end(ready ? 'start\n' : undefined)
  }
}

export function spawnBatch(file: string, args: readonly string[], options: SpawnOptions, work: ProcessWork): ChildProcess {
  if (process.platform === 'win32') {
    const child = spawnWindowsBatch(file, args, options, work)
    releaseProcessGate(child)
    return child
  }
  const [command, argv] = niceCommand(file, args, work)
  const child = spawn(command, argv, options)
  if (command === file || child.pid) return child
  child.once('error', error => priorityFailure(work, error))
  return spawn(file, args, options)
}

export interface BatchExecOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeout?: number
  killSignal?: NodeJS.Signals | number
  maxBuffer?: number
  input?: string
}

/** Run an argv-based batch command with bounded UTF-8 capture and process-tree cleanup. */
export async function execBatchFile(file: string, args: readonly string[], options: BatchExecOptions, work: ProcessWork): Promise<{ stdout: string; stderr: string }> {
  const { signal, timeout, input, maxBuffer = 1024 * 1024 } = options
  signal?.throwIfAborted()
  const child = spawnBatch(file, args, { cwd: options.cwd, env: options.env, detached: process.platform !== 'win32',
    windowsHide: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] }, work)
  return new Promise((resolve, reject) => {
    let failure: unknown
    let escalation: NodeJS.Timeout | undefined
    let drain: NodeJS.Timeout | undefined
    let terminating = false
    let killing: Promise<void> | undefined
    const exited = () => child.exitCode !== null || child.signalCode !== null
    const kill = (name: NodeJS.Signals) => {
      if (!child.pid || (process.platform === 'win32' && exited())) return
      killing = signalProcessTree(child.pid, name, () => exited() || child.kill(name) || exited()).then(sent => {
        if (!sent) throw new Error('Could not terminate the batch command tree.')
      }).catch(error => { failure ??= error })
    }
    const stop = (error: unknown, reason = options.killSignal ?? 'SIGTERM') => {
      failure ??= error
      if (terminating) return
      terminating = true
      const name = typeof reason === 'number' ? signalName(reason) : reason
      kill(name)
      if (process.platform !== 'win32' && name !== 'SIGKILL') escalation = setTimeout(() => kill('SIGKILL'), 2_000)
    }
    const abort = () => stop(signal?.reason)
    signal?.addEventListener('abort', abort, { once: true })
    const deadline = timeout ? setTimeout(() => stop(Object.assign(new Error('Batch command timed out'), { code: 'ETIMEDOUT' })), timeout) : undefined
    const capture = (stream: NonNullable<ChildProcess['stdout']>) => {
      const chunks: Buffer[] = []
      let size = 0
      stream.on('data', (chunk: Buffer) => {
        const remaining = maxBuffer - size
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining))
        size += chunk.length
        if (size > maxBuffer) stop(Object.assign(new Error('Batch command exceeded maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }))
      })
      return () => Buffer.concat(chunks).toString('utf8')
    }
    const stdout = capture(child.stdout!)
    const stderr = capture(child.stderr!)
    child.once('error', error => { failure ??= error })
    child.stdin?.on('error', error => { failure ??= error })
    if (input !== undefined) child.stdin?.end(input)
    child.once('exit', () => {
      if (process.platform === 'win32') drain = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy() }, 1_000)
    })
    child.once('close', async (code, exitSignal) => {
      clearTimeout(deadline)
      if (escalation) {
        clearTimeout(escalation)
        kill('SIGKILL')
      }
      clearTimeout(drain)
      signal?.removeEventListener('abort', abort)
      await killing
      const output = { stdout: stdout(), stderr: stderr() }
      if (code !== 0 || failure) {
        const error = failure instanceof Error ? failure : Object.assign(new Error(output.stderr || 'Batch command failed'), { code, signal: exitSignal })
        reject(Object.assign(error, output))
      } else resolve(output)
    })
    if (signal?.aborted) abort()
  })
}

function signalName(number: number): NodeJS.Signals {
  return (Object.entries(constants.signals).find(([, value]) => value === number)?.[0] ?? 'SIGTERM') as NodeJS.Signals
}
