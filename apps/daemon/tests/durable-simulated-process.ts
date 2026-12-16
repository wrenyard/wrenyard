import { AsyncLocalStorage } from 'node:async_hooks'
import childProcess, { type ChildProcess } from 'node:child_process'
import { once, type EventEmitter } from 'node:events'
import fs, { type FSWatcher } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import net, { type Server, type Socket } from 'node:net'

/**
 * A process boundary for code that runs inside the test process.
 *
 * Everything started by `run` belongs to one simulated process. It sees the PID of a real stand-in process, so
 * locks, run ownership and liveness probes work on a PID that really dies. A crash takes effect between two
 * statements, like SIGKILL: from then on no code of the process can write, spawn, signal or answer, its timers
 * never fire and its sockets close. Its child processes stay alive, as orphans do.
 *
 * Importing this module patches the Node built-ins once. Code outside a simulated process is unaffected.
 */
export class SimulatedCrash extends Error {
  constructor() { super('The simulated process has stopped.') }
}

const context = new AsyncLocalStorage<SimulatedProcess>()
const realKill = process.kill.bind(process)
const realPid = process.pid
const { renameSync, existsSync } = fs
const { spawn } = childProcess
const { clearTimeout: stopTimer } = globalThis

export class SimulatedProcess {
  /** Like `once(child, 'close')` of a spawned daemon: its exit code and signal. */
  readonly closed: Promise<unknown[]>
  readonly pid: number
  stopped = false
  /** What the process wrote to its standard error. */
  log = ''
  readonly children = new Set<ChildProcess>()
  readonly servers = new Set<Server>()
  readonly sockets = new Set<Socket>()
  readonly watchers = new Set<FSWatcher>()
  readonly timers = new Set<NodeJS.Timeout>()
  // Exits with the code it reads, and on its own when the test process goes away.
  private readonly standIn = spawn('/bin/sh', ['-c', 'read -r code && exit "$code"'], { stdio: ['pipe', 'ignore', 'ignore'] })

  constructor() {
    if (!this.standIn.pid) throw new Error('Could not start the stand-in process.')
    this.pid = this.standIn.pid
    this.standIn.stdin!.on('error', () => {})
    this.closed = once(this.standIn, 'close')
  }

  run<T>(action: () => T): T { return context.run(this, action) }

  exit(code: number): void {
    if (this.stop()) this.standIn.stdin!.end(`${code}\n`)
  }

  crash(signal: NodeJS.Signals = 'SIGKILL'): void {
    if (this.stop()) this.standIn.kill(signal)
  }

  private stop(): boolean {
    if (this.stopped) return false
    this.stopped = true
    for (const timer of this.timers) stopTimer(timer)
    for (const watcher of this.watchers) watcher.close()
    // An orphan outlives its parent, but nobody handles its output or exit any more.
    for (const child of this.children) {
      child.removeAllListeners().on('error', () => {})
      for (const pipe of child.stdio) pipe?.removeAllListeners().on('error', () => {}).destroy()
    }
    for (const server of this.servers) {
      const path = server.address()
      // Closing a server unlinks its Unix socket. A stopped process leaves the stale file to its successor.
      const stale = typeof path === 'string' && existsSync(path)
      if (stale) renameSync(path, `${path}.stale`)
      server.close()
      if (stale) renameSync(`${path}.stale`, path)
    }
    for (const socket of this.sockets) socket.destroy()
    return true
  }
}

/** Run `effect` for the current process, unless that process has stopped. */
function live(): SimulatedProcess | undefined {
  const owner = context.getStore()
  if (owner?.stopped) throw new SimulatedCrash()
  return owner
}

type Callable = (...args: unknown[]) => unknown
function wrap(target: object, name: string, replace: (original: Callable) => Callable): void {
  const methods = target as Record<string, Callable>
  const original = methods[name]
  const wrapped = replace(original)
  // Keep custom promisify implementations and any other static property.
  Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original))
  methods[name] = wrapped
}

const fenced = (original: Callable): Callable => function (this: unknown, ...args) {
  live()
  return original.apply(this, args)
}

for (const name of ['writeFile', 'appendFile', 'rename', 'rm', 'rmdir', 'unlink', 'mkdir', 'mkdtemp', 'copyFile', 'cp', 'chmod',
  'symlink', 'link', 'open', 'truncate', 'utimes']) {
  wrap(fs, `${name}Sync`, fenced)
  // A pending operation of a stopped process never completes.
  wrap(fs.promises, name, original => (...args) => context.getStore()?.stopped ? new Promise(() => {}) : original.apply(fs.promises, args))
}
wrap(fs, 'watch', original => (...args) => {
  const owner = live()
  const watcher = original(...args) as FSWatcher
  owner?.watchers.add(watcher)
  return watcher
})
for (const name of ['execSync', 'execFileSync', 'spawnSync', 'exec', 'execFile', 'fork']) wrap(childProcess, name, fenced)
wrap(childProcess, 'spawn', original => (...args) => {
  const owner = live()
  const child = original(...args) as ChildProcess
  if (owner) {
    owner.children.add(child)
    child.once('close', () => owner.children.delete(child))
  }
  return child
})
// Node accepts a connection outside the context of the server that listens for it.
function adopt(owner: SimulatedProcess, emitter: EventEmitter): void {
  wrap(emitter, 'emit', original => (...args) => context.run(owner, () => original.apply(emitter, args)))
}
wrap(net.Server.prototype, 'listen', original => function (this: unknown, ...args) {
  const owner = live()
  const server = this as Server
  if (owner) {
    adopt(owner, server)
    owner.servers.add(server)
    server.prependListener('connection', (socket: Socket) => {
      adopt(owner, socket)
      owner.sockets.add(socket)
      socket.once('close', () => owner.sockets.delete(socket))
    })
    server.prependListener('request', (request: EventEmitter, response: EventEmitter) => {
      adopt(owner, request)
      adopt(owner, response)
    })
  }
  return original.apply(server, args)
})
syncBuiltinESMExports()

for (const name of ['setTimeout', 'setInterval'] as const) {
  wrap(globalThis, name, original => (...args) => {
    const timer = original(...args) as NodeJS.Timeout
    const owner = context.getStore()
    if (owner?.stopped) stopTimer(timer)
    else owner?.timers.add(timer)
    return timer
  })
}

Object.defineProperty(process, 'pid', { get: () => context.getStore()?.pid ?? realPid, configurable: true })
process.kill = (pid, signal) => {
  const owner = live()
  if (pid === realPid && signal !== 0) throw new Error('Code under test tried to stop the test process: it lost its simulated process.')
  if (pid !== owner?.pid || signal === 0) return realKill(pid, signal)
  owner.crash(signal as NodeJS.Signals)
  throw new SimulatedCrash()
}
wrap(process.stderr, 'write', original => function (this: unknown, ...args) {
  const owner = context.getStore()
  if (!owner) return original.apply(this, args)
  owner.log = (owner.log + String(args[0])).slice(-5000)
  return true
})

// The rest of an interrupted call chain unwinds as rejections that no code of the stopped process is left to handle.
wrap(process, 'emit', original => function (this: unknown, ...args) {
  const unwinding = (args[0] === 'unhandledRejection' || args[0] === 'uncaughtException') &&
    (args[1] instanceof SimulatedCrash || context.getStore()?.stopped)
  return unwinding || original.apply(this, args)
})
