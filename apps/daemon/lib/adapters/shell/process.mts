import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
  type StdioOptions,
} from 'node:child_process'
import { isSea } from 'node:sea'
import { lowerGatedPriority, reportBatchPriorityFailure, type ProcessWork } from '@wrenyard/execution'
import { bundledNodePath } from '../../daemon/launch.mts'
import { bundledSuiteRoot } from '../../layout/suite-root.mts'

export function spawnShellProcess(
  command: string,
  args: string[],
  options: SpawnOptions = {},
): ChildProcess {
  const win32 = process.platform === 'win32'
  return spawn(command, args, {
    ...options,
    ...(win32 ? { detached: false } : {}),
    windowsHide: options.windowsHide ?? (win32 ? true : undefined),
  })
}

const TREE_KILL_MS = 10_000

// The launcher stays alive as the Windows tree root. EOF before release leaves no workload.
const WINDOWS_GATE = String.raw`
const { execFile, spawn } = require('node:child_process')
let child
let stopping = false
let terminating = false
let finished = false
function disconnectWhenDone() {
  if (finished && !terminating && process.connected) process.disconnect()
}
process.on('message', signal => {
  if (terminating) return
  stopping = true
  terminating = true
  const done = () => { terminating = false; disconnectWhenDone() }
  const reply = sent => { if (process.connected) process.send(sent, done); else done() }
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return reply(true)
  try {
    if (process.platform === 'win32') {
      const root = process.env.SystemRoot
      const taskkill = root ? root + '\\System32\\taskkill.exe' : 'taskkill.exe'
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: ${TREE_KILL_MS}, killSignal: 'SIGKILL' }, error => reply(!error))
    } else reply(child.kill(signal))
  } catch { reply(false) }
})
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => { input += chunk })
process.stdin.on('end', () => {
  if (!input || stopping) { finished = true; disconnectWhenDone(); return }
  const [file, args, options, nodeOptions] = JSON.parse(input)
  process.stdout.on('error', () => {})
  process.stderr.on('error', () => {})
  // Avoid inherited stdio descriptors so libuv keeps CREATE_NO_WINDOW on the Windows workload.
  child = spawn(file, args, { ...options, env: { ...process.env, ...nodeOptions }, detached: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  child.stdout?.on('error', () => {})
  child.stderr?.on('error', () => {})
  child.stdout?.pipe(process.stdout, { end: false })
  child.stderr?.pipe(process.stderr, { end: false })
  let drain
  const armDrain = () => {
    clearTimeout(drain)
    drain = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy() }, 1000)
    drain.unref?.()
  }
  child.once('error', error => {
    clearTimeout(drain)
    console.error(error.message)
    process.exitCode = 1
    finished = true
    disconnectWhenDone()
  })
  child.once('exit', () => {
    armDrain()
    child.stdout?.on('data', armDrain)
    child.stderr?.on('data', armDrain)
  })
  child.once('close', code => {
    clearTimeout(drain)
    if (finished) return
    process.exitCode = code ?? 1
    finished = true
    disconnectWhenDone()
  })
})
process.send('ready', () => {})`

const releasedGates = new WeakSet<ChildProcess>()

export function childHasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function waitForGate(child: ChildProcess): Promise<Error | undefined> {
  child.stdin?.on('error', () => {})
  return new Promise(resolve => {
    const done = (error?: Error) => {
      clearTimeout(timer)
      child.off('message', onMessage)
      child.off('error', done)
      child.off('close', closed)
      resolve(error)
    }
    const onMessage = (message: unknown) => { if (message === 'ready') done() }
    const closed = () => done(new Error('Process launcher exited before readiness.'))
    const timer = setTimeout(() => done(Object.assign(new Error('Process launcher readiness timed out.'), { code: 'ETIMEDOUT' })), 3_000)
    child.on('message', onMessage)
    child.once('error', done)
    child.once('close', closed)
  })
}

export async function spawnWindowsGated(file: string, args: string[], options: SpawnOptions,
  { work, beforeFallback }: { work?: ProcessWork; beforeFallback?: () => void } = {}) {
  const { argv0, windowsVerbatimArguments, stdio, detached: _detached, ...launcher } = options
  const env = { ...launcher.env ?? process.env }
  const nodeOptions: NodeJS.ProcessEnv = {}
  for (const key of Object.keys(env)) {
    // Preloads belong to the workload and must start after release.
    if (key.toUpperCase() !== 'NODE_OPTIONS') continue
    nodeOptions[key] = env[key]
    delete env[key]
  }
  const payload = JSON.stringify([file, args, { argv0, windowsVerbatimArguments }, nodeOptions])
  const stdout = Array.isArray(stdio) ? stdio[1] : 'pipe'
  const stderr = Array.isArray(stdio) ? stdio[2] : 'pipe'
  const childStdio: StdioOptions = ['pipe', stdout, stderr, 'ipc']
  // The resident daemon is Node, but the offline worker can be the SEA CLI.
  const node = isSea() ? bundledNodePath(bundledSuiteRoot) : process.execPath
  const child = spawnShellProcess(node, ['-e', WINDOWS_GATE], { ...launcher, env, detached: false, windowsHide: true, stdio: childStdio })
  const failure = await waitForGate(child)
  if (!failure) {
    return { child, gated: true, release: () => {
      if (work && !lowerGatedPriority(child, work)) {
        child.stdin?.end()
        return
      }
      releasedGates.add(child)
      child.stdin?.end(payload)
    } }
  }
  // No payload has been sent. The launcher cannot have started the workload.
  if (work) reportBatchPriorityFailure(work, failure)
  child.on('error', () => {})
  child.stdin?.destroy()
  if (child.pid && !childHasExited(child)) child.kill('SIGKILL')
  beforeFallback?.()
  const direct = spawnShellProcess(file, args, { ...options, detached: false, windowsHide: true, stdio: ['ignore', stdout, stderr] })
  return { child: direct, gated: false, release: () => {} }
}

/** Target the workload directly if taskkill against the Windows launcher failed. */
export function signalChildFallback(child: ChildProcess, signal: NodeJS.Signals): boolean | Promise<boolean> {
  if (childHasExited(child)) return true
  if (!releasedGates.has(child)) return child.kill(signal) || childHasExited(child)
  return new Promise(resolve => {
    const finish = (sent: boolean) => {
      clearTimeout(timer)
      child.off('message', replied)
      child.off('exit', onExit)
      resolve(sent)
    }
    const replied = (message: unknown) => finish(message === true)
    const onExit = () => finish(false)
    const timer = setTimeout(onExit, TREE_KILL_MS + 1_000)
    child.once('message', replied)
    child.once('exit', onExit)
    child.send(signal, error => { if (error) finish(false) })
  })
}

/** A descendant can hold the output pipes open after the Windows root PID is released. */
export function closeExitedWindowsOutput(child: ChildProcess): boolean {
  if (process.platform !== 'win32' || !childHasExited(child)) return false
  child.stdout?.destroy()
  child.stderr?.destroy()
  return true
}

/** Give normal output time to drain before closing any inherited pipes still open. */
export function boundWindowsOutputDrain(child: ChildProcess): void {
  if (process.platform !== 'win32') return
  child.once('exit', () => {
    const timer = setTimeout(() => closeExitedWindowsOutput(child), 1_000)
    child.once('close', () => clearTimeout(timer))
  })
}
