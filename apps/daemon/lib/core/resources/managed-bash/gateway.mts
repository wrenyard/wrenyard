import { randomBytes } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { constants as osConstants } from 'node:os'
import { isAbsolute, relative, sep } from 'node:path'
import { boundWindowsOutputDrain, childHasExited } from '../../../adapters/shell/process.mts'
import { spawnCommand } from '../../../adapters/shell/shell.mts'
import type { RunRecord, RunRegistry } from '../../../daemon/execution/run-registry.mts'
import { ToolEffects } from '../../../daemon/execution/tool-effects.mts'
import { groupExists, type BashRequestClass, type Lease, type LeaseOwner, type ResourceBudgetManager } from '../budget-manager.mts'
import { signalChildGroup } from './process-groups.mts'

const HOST = '127.0.0.1'
const MAX_REQUEST_BYTES = 1024 * 1024
const MAX_TIMEOUT_SECONDS = 2_147_483.647
// Match pi's model-facing bash output limits in the durable result.
const MAX_OUTPUT_BYTES = 50 * 1024
const MAX_OUTPUT_LINES = 2_000
const QUICK_COMMANDS = new Set(['basename', 'cat', 'dirname', 'file', 'find', 'grep', 'head', 'ls', 'pwd', 'realpath', 'rg', 'stat', 'tail', 'type', 'wc', 'which'])
const QUICK_GIT_COMMANDS = new Set(['branch', 'config', 'describe', 'diff', 'grep', 'log', 'ls-files', 'remote', 'rev-parse', 'show', 'status', 'symbolic-ref', 'tag'])

export function classifyBashCommand(command: string): BashRequestClass {
  if (!command.trim() || /[;&|`$()<>\n\r]/.test(command)) return 'regular'
  const tokens = command.trim().split(/\s+/)
  let index = 0
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index++
  if (index >= tokens.length) return 'regular'
  const executable = tokens[index].split('/').pop()
  if (executable === 'git') {
    index++
    while (index < tokens.length) {
      const option = tokens[index]
      if (option === '-C' || option === '-c' || option === '--git-dir' || option === '--work-tree') index += 2
      else if (option.startsWith('--git-dir=') || option.startsWith('--work-tree=')) index++
      else if (option.startsWith('-')) index++
      else break
    }
    return QUICK_GIT_COMMANDS.has(tokens[index] ?? '') ? 'quick' : 'regular'
  }
  if (!executable || !QUICK_COMMANDS.has(executable)) return 'regular'
  if (executable === 'find' && tokens.some(token => token === '-exec' || token === '-execdir')) return 'regular'
  if (executable === 'rg' && tokens.some(token => token === '--pre' || token === '--hostname-bin')) return 'regular'
  return 'quick'
}
export const BASH_URL = 'WRENYARD_BASH_URL'
export const BASH_TOKEN = 'WRENYARD_BASH_TOKEN'
export const PI_SESSION_ENV = ['PI_SESSION_ID', 'PI_SESSION_FILE', 'PI_PROVIDER', 'PI_MODEL', 'PI_REASONING_LEVEL'] as const

interface Registration {
  root: string
  workspace: string
  record: RunRecord
  env: NodeJS.ProcessEnv
  owner: LeaseOwner
}
interface Run extends Registration {
  runId: string
  effects: ToolEffects
  token: string
  jobs: Set<Job>
  queuedOnly: boolean
}
interface Job {
  controller: AbortController
  state: 'starting' | 'queued' | 'running'
  done?: Promise<void>
}
interface Command {
  callId: string
  command: string
  cwd: string
  timeout?: number
  session?: Record<string, string>
}
type ExitFrame = { t: 'x' } & ({ code: number } | { timeout: true })
type Log = (level: 'warn', message: string, meta?: unknown) => void
class InvalidCommand extends Error {}

async function readCommand(req: IncomingMessage): Promise<Command> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_REQUEST_BYTES) throw new InvalidCommand('Bash request is too large.')
    chunks.push(chunk)
  }
  let value: Command
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new InvalidCommand('Invalid bash request.') }
  if (!value || typeof value.callId !== 'string' || !value.callId.trim() || value.callId.length > 1024) {
    throw new InvalidCommand('Invalid bash tool call ID.')
  }
  if (typeof value.command !== 'string' || value.command.includes('\0') || typeof value.cwd !== 'string' || !isAbsolute(value.cwd)) {
    throw new InvalidCommand('Invalid bash command or working directory.')
  }
  if (value.timeout !== undefined && (!Number.isFinite(value.timeout) || value.timeout <= 0)) {
    throw new InvalidCommand('Invalid timeout: must be a finite number of seconds')
  }
  if (value.timeout !== undefined && value.timeout > MAX_TIMEOUT_SECONDS) {
    throw new InvalidCommand(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`)
  }
  return value
}

function checkedCwd(root: string, cwd: string): string {
  try {
    const path = realpathSync(cwd)
    const location = relative(root, path)
    if (location !== '..' && !location.startsWith(`..${sep}`) && !isAbsolute(location) && statSync(path).isDirectory()) return path
  } catch { /* Resolve missing directories and invalid paths to the same error. */ }
  throw new InvalidCommand('Bash working directory must be inside the worktree.')
}

function commandEnv(env: NodeJS.ProcessEnv, session: Command['session']): NodeJS.ProcessEnv {
  const clean = { ...env }
  for (const key of [BASH_URL, BASH_TOKEN, 'WRENYARD_GATEWAY_TOKEN', 'WRENYARD_BOT_TOOL_URL', 'WRENYARD_BOT_TOOL_TOKEN']) delete clean[key]
  for (const key of PI_SESSION_ENV) {
    delete clean[key]
    const value = session?.[key]
    if (typeof value === 'string' && !value.includes('\0')) clean[key] = value
  }
  return clean
}

function fail(res: ServerResponse, status: number, message: string): void {
  if (res.destroyed) return
  if (res.headersSent) res.destroy()
  else res.writeHead(status, { 'Content-Type': 'text/plain', Connection: 'close' }).end(message)
}

function recordedOutput(tail: Buffer, totalBytes: number) {
  let start = 0
  if (totalBytes > tail.length) {
    while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++
  }
  const decoded = Buffer.from(new TextDecoder().decode(tail.subarray(start)))
  start = Math.max(0, decoded.length - MAX_OUTPUT_BYTES)
  const clipped = totalBytes > tail.length || start > 0
  const partialLine = start > 0 && decoded[start - 1] !== 10
  while (start < decoded.length && (decoded[start] & 0xc0) === 0x80) start++
  let output = decoded.subarray(start).toString('utf8')
  if (partialLine && output.includes('\n')) {
    const afterFirstLine = output.slice(output.indexOf('\n') + 1)
    if (afterFirstLine.trim()) output = afterFirstLine
  }
  const lines = output.split('\n')
  const lineLimit = output.endsWith('\n') ? MAX_OUTPUT_LINES + 1 : MAX_OUTPUT_LINES
  const truncated = clipped || lines.length > lineLimit
  return { output: truncated ? lines.slice(-lineLimit).join('\n') : output, truncated }
}

function recordedResult(tail: Buffer, totalBytes: number, code: number, wallMs: number, timeout?: number) {
  const { output, truncated } = recordedOutput(tail, totalBytes)
  const text = [output || (timeout === undefined ? '(no output)' : ''),
    truncated ? '[Output truncated to the last 2,000 lines or 50 KB.]' : '',
    timeout !== undefined ? `Command timed out after ${timeout} seconds` : code !== 0 ? `Command exited with code ${code}` : '',
  ].filter(Boolean).join('\n\n')
  return { content: [{ type: 'text', text }], isError: timeout !== undefined || code !== 0,
    details: { exitCode: code }, structuredContent: { output, truncated, exit_code: code, wall_time_seconds: Math.round(wallMs / 100) / 10 } }
}

async function execute(registry: RunRegistry, run: Run, params: Command, cwd: string, res: ServerResponse, lease: Lease, signal: AbortSignal): Promise<ExitFrame> {
  const { child, gated, release } = await (async () => {
    try {
      return await spawnCommand(params.command, { cwd, env: commandEnv(run.env, params.session), preferBash: true, gated: true, work: 'bash',
        beforeFallback: () => signal.throwIfAborted() })
    } catch (error) {
      lease.release()
      throw error
    }
  })()
  boundWindowsOutputDrain(child)
  const pgid = child.pid
  const gate = child.stdin
  let killing: Promise<void> | undefined
  let killSent = false
  let rejectTermination: (error: unknown) => void
  const terminationFailed = new Promise<never>((_, reject) => { rejectTermination = reject })
  const kill = (name: NodeJS.Signals) => {
    if (name !== 'SIGKILL' && process.platform !== 'win32') {
      void signalChildGroup(child, name).catch(error => { failure ??= error })
      return
    }
    // Reuse the result if exit, cancellation and cleanup all request SIGKILL.
    killing ??= signalChildGroup(child, 'SIGKILL').then(sent => {
      if (!sent) throw new Error('Could not terminate the managed command tree.')
      killSent = true
    }).catch(error => {
      failure ??= error
      rejectTermination(error)
    })
  }
  const stdout = child.stdout!
  const stderr = child.stderr!
  let tail: Buffer = Buffer.alloc(0)
  let totalBytes = 0
  const resumeOutput = () => { stdout.resume(); stderr.resume() }
  const onData = (data: Buffer) => {
    totalBytes += data.length
    tail = Buffer.concat([tail, data]).subarray(-2 * MAX_OUTPUT_BYTES)
    if (res.destroyed) return
    if (!res.write(JSON.stringify({ t: 'o', d: data.toString('base64') }) + '\n')) {
      stdout.pause()
      stderr.pause()
    }
  }
  stdout.on('data', onData)
  stderr.on('data', onData)
  res.on('drain', resumeOutput)
  res.once('close', resumeOutput)
  let failure: Error | undefined
  let escalation: NodeJS.Timeout | undefined
  const terminate = () => {
    if (process.platform === 'win32') return kill('SIGKILL')
    if (escalation) return
    kill('SIGTERM')
    escalation = setTimeout(() => kill('SIGKILL'), 2_000)
  }
  child.once('error', error => { failure ??= error })
  gate?.on('error', error => { failure ??= error })
  const closed = new Promise<number>(resolve => {
    child.once('close', (code, exitSignal) => resolve(code ?? (exitSignal ? 128 + osConstants.signals[exitSignal] : 1)))
  })
  let timedOut = false
  let interrupted = false
  let timeout: NodeJS.Timeout | undefined
  const abort = () => {
    if (!timedOut && child.exitCode === null && child.signalCode === null) interrupted = true
    terminate()
  }
  // The shell can exit while background processes still hold the output pipes.
  child.once('exit', () => {
    clearTimeout(timeout)
    clearTimeout(escalation)
    kill('SIGKILL')
    if (interrupted) {
      // A disconnected client cannot consume output. Release the pipes even if a helper still holds them open.
      stdout.destroy()
      stderr.destroy()
      gate?.destroy()
    }
  })
  const outcome = Promise.race([closed, terminationFailed])
  void outcome.catch(() => {})
  let forget: (() => Promise<void>) | undefined
  try {
    if (pgid) {
      lease.attach(pgid)
      try { forget = await registry.attachBash(run.workspace, run.record, params.callId, child) } catch (error) {
        if (gated || !childHasExited(child)) throw error
      }
    }
    signal.addEventListener('abort', abort, { once: true })
    const startedAt = performance.now()
    if (signal.aborted) abort()
    else {
      if (params.timeout !== undefined) timeout = setTimeout(() => {
        timedOut = true
        terminate()
      }, params.timeout * 1_000)
      release()
    }
    const code = await outcome
    await killing
    if (failure) throw failure
    if (!interrupted) await run.effects.finish(params.callId, 'bash',
      recordedResult(tail, totalBytes, code, performance.now() - startedAt, timedOut ? params.timeout : undefined))
    return timedOut ? { t: 'x', timeout: true } : { t: 'x', code }
  } finally {
    gate?.destroy()
    clearTimeout(timeout)
    clearTimeout(escalation)
    signal.removeEventListener('abort', abort)
    res.removeListener('drain', resumeOutput)
    res.removeListener('close', resumeOutput)
    try {
      kill('SIGKILL')
      await killing
      if (killSent) {
        await closed
        await forget?.()
      }
    } finally {
      // Keep the journal and reservation if the process group could not be killed.
      if (killSent || !pgid || (process.platform === 'win32' && child.exitCode !== null) || !groupExists(pgid)) lease.release()
    }
  }
}

/** One loopback listener serves all coding workers in this daemon. */
export class ManagedBashGateway {
  private readonly runs = new Map<string, Run>()
  private readonly tokens = new Map<string, Run>()
  private readonly server = createServer((req, res) => this.accept(req, res))
  private listening?: Promise<string>
  private stopped = false

  constructor(private readonly budget: ResourceBudgetManager, private readonly registry: RunRegistry,
    private readonly onQueueChange: (runId: string, queuedOnly: boolean) => void, private readonly log: Log = () => {}) {}

  start(): Promise<string> {
    if (this.stopped) return Promise.reject(new Error('Managed bash gateway is closed.'))
    this.listening ??= new Promise<string>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, HOST, () => {
        this.server.removeListener('error', reject)
        this.server.on('error', error => this.log('warn', 'Managed bash gateway failed', error))
        this.server.unref()
        const address = this.server.address()
        if (!address || typeof address === 'string') return reject(new Error('Missing managed bash address.'))
        resolve(`http://${HOST}:${address.port}/bash`)
      })
    })
    return this.listening
  }

  async register(registration: Registration, effects: ToolEffects): Promise<{ url: string; token: string }> {
    const { run_id: runId } = registration.record
    const url = await this.start()
    if (this.stopped) throw new Error('Managed bash gateway is closed.')
    if (this.runs.has(runId)) throw new Error('Managed bash run is already registered.')
    const token = randomBytes(32).toString('hex')
    const run: Run = { ...registration, runId, root: realpathSync(registration.root), effects, token, jobs: new Set(), queuedOnly: false }
    this.runs.set(runId, run)
    this.tokens.set(`Bearer ${token}`, run)
    return { url, token }
  }

  queuedOnly(runId: string): boolean { return this.runs.get(runId)?.queuedOnly === true }

  async unregister(runId: string): Promise<void> {
    const run = this.runs.get(runId)
    if (!run) return
    this.tokens.delete(`Bearer ${run.token}`)
    for (const job of run.jobs) job.controller.abort()
    await Promise.all([...run.jobs].map(job => job.done))
    if (this.runs.get(runId) === run) this.runs.delete(runId)
  }

  async close(): Promise<void> {
    this.stopped = true
    const cleanup = Promise.all([...this.runs.keys()].map(runId => this.unregister(runId)))
    await this.listening?.catch(() => undefined)
    const closed = new Promise<void>(resolve => { this.server.close(() => resolve()) })
    this.server.closeAllConnections()
    await Promise.all([cleanup, closed])
  }

  private accept(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== 'POST' || req.url !== '/bash') return fail(res, 404, 'Not found.')
    const run = this.tokens.get(req.headers.authorization ?? '')
    if (!run) return fail(res, 401, 'Invalid bash authorization.')
    const job: Job = { controller: new AbortController(), state: 'starting' }
    const disconnect = () => job.controller.abort()
    res.once('close', disconnect)
    // A partial upload can also be waiting when the owning run stops.
    job.controller.signal.addEventListener('abort', () => res.destroy(), { once: true })
    run.jobs.add(job)
    this.updateQueue(run)
    job.done = this.serve(req, res, run, job).catch(error => {
      if (job.controller.signal.aborted) return
      if (error instanceof InvalidCommand) fail(res, 400, error.message)
      else {
        this.log('warn', 'Managed bash request failed', error)
        fail(res, 500, 'Could not execute bash command.')
      }
    }).finally(() => {
      res.removeListener('close', disconnect)
      run.jobs.delete(job)
      this.updateQueue(run)
    })
  }

  private updateQueue(run: Run): void {
    const queuedOnly = run.jobs.size > 0 && [...run.jobs].every(job => job.state === 'queued')
    if (queuedOnly === run.queuedOnly) return
    run.queuedOnly = queuedOnly
    this.onQueueChange(run.runId, queuedOnly)
  }

  private async serve(req: IncomingMessage, res: ServerResponse, run: Run, job: Job): Promise<void> {
    const params = await readCommand(req)
    checkedCwd(run.root, params.cwd)
    const { signal } = job.controller
    const previous = (await run.effects.read()).get(run.effects.key(params.callId))
    if (previous) return this.replay(res, previous)
    const lease = await this.budget.acquire('bash', run.owner, { signal, bashClass: classifyBashCommand(params.command), onQueued: () => {
      job.state = 'queued'
      this.updateQueue(run)
    } })
    let cwd: string
    try {
      signal.throwIfAborted()
      // Recheck after waiting, since a path can have become a symlink in the meantime.
      cwd = checkedCwd(run.root, params.cwd)
      const effect = await run.effects.start(params.callId, 'bash', signal)
      signal.throwIfAborted()
      if (effect) {
        lease.release()
        return this.replay(res, effect)
      }
    } catch (error) {
      lease.release()
      throw error
    }
    job.state = 'running'
    this.updateQueue(run)
    res.setHeader('Content-Type', 'application/x-ndjson')
    const frame = await execute(this.registry, run, params, cwd, res, lease, signal)
    if (!signal.aborted) res.end(JSON.stringify(frame) + '\n')
  }

  private replay(res: ServerResponse, effect: NonNullable<Awaited<ReturnType<ToolEffects['start']>>>): void {
    if (effect.state === 'started') {
      return fail(res, 409, 'This bash call already started. It may have left partial effects. Inspect the current state before running it again.')
    }
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' }).end(JSON.stringify({ t: 'r', result: effect.result }) + '\n')
  }
}
