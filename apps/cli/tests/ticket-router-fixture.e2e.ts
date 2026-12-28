/**
 * In-process fixture of the ticket Router closed loop, shared by the `ticket-router-*.e2e.ts` suites.
 *
 * Real: CLI dispatch, the IPC socket, the daemon with its Router and Pi runtime, file locks and Git.
 * Substituted: the daemon runs inside the test process instead of a child process, the resource sampler
 * reports a fixed machine, and `pi` is a scripted executable. `ticket-router-loop.e2e.ts` covers the
 * process boundary this fixture removes.
 *
 * Importing suites run the contract at the end of this file first, so a broken fixture fails as such.
 */
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, hostname, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'
import { loadWrenyardServiceConfig, type WrenyardServiceConfig } from '@wrenyard/daemon/config'
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest'
import type { WrenyardDaemon } from '../../daemon/lib/daemon/daemon.mts'
import { WORKTREE_METADATA_DIR } from '../../daemon/lib/core/storage/legacy-state.mts'
import { fixedMachine, seedAdmissionLimit } from '../../daemon/tests/resource-fixtures.ts'
import type { RuntimeTodoRecord } from '../src/router/types.mts'
import { runCli } from './ticket-daemon.ts'

// Contract shapes of the CLI's JSON output.
export interface AcceptanceEvidence { kind: 'screenshot' | 'video'; uri: string; sha256: string; bytes: number; width?: number; height?: number }
export interface DeliveryMeta {
  todo_id: string | null
  worktree_id: string | null
  branch: string | null
  candidate_commit: string | null
  commit: string | null
  merged_branch: string | null
  merged_at: string | null
  attempts: number
  last_failure?: { code: string; detail: string }
  acceptance_evidence: AcceptanceEvidence[]
}
export interface TicketJson {
  key: string
  status: string
  resolution: string | null
  blocked_reason: string | null
  description: string
  meta: DeliveryMeta | null
  spec_tests: { id: string; example: string; status: string; evidence?: string }[]
  history: { action: string; from_status?: string; to_status?: string }[]
}
export interface RuntimeTodo {
  id: string
  ticket_key: string
  project: string
  status: string
  attempt: number
  worktree_id: string
  worktree_path: string
  branch: string
  candidate_commit: string | null
  verified_commit: string | null
  merged_commit: string | null
  worker: RuntimeTodoRecord['worker']
}
export interface TickJson { picked_up?: string[]; skipped?: string }
export interface WorkerCall {
  argv: string[]; scope: string; context: string[]; instructionDirs?: string; skillFiles: string | null
  systemPrompt: string; cwd: string; stdinDevNull: boolean; pid: number
}
/** How the scripted Worker behaves; `block` and the second attempt of `retry` wait for `release`. */
export type WorkerMode = 'commit' | 'screenshot' | 'hang' | 'block' | 'dirty' | 'nocommit' | 'leak' | 'scrubbed-leak' | 'retry' | 'crash'

export const TODO_ID_RE = /^[0-9a-f]{8}$/
export const NOREPLY_RE = /@users\.noreply\.github\.com$|^noreply@github\.com$/i
// Built at runtime so the public-identifier scanner never sees a home path literal in source.
const LEAKED_PATH = ['', 'Users', 'alice', 'secret'].join('/')
const SCRUBBED_PATH = ['', 'home', 'fixture', 'secret'].join('/')
const SCREENSHOT = fileURLToPath(new URL('../../../docs/images/mobile/390x844-light.png', import.meta.url))

// On macOS `git` on PATH is a launcher that resolves the developer tools on every call. Its exec path holds the program itself.
const gitPath = [execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), process.env.PATH].join(delimiter)

export function git(cwd: string, ...args: string[]): string {
  // Never the developer's own Git configuration, such as commit signing or hooks.
  const env = { ...process.env, PATH: gitPath, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' }
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim()
}

/** The Worker writes what it was called with and commits; the ticket Bot approves every verified candidate. */
export const fakePi = `#!${process.execPath}
if (process.argv[2] === '--list-models') process.exit(0)
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
// The sandbox is the home directory of its daemon, so every sandbox of a suite can share one executable.
const ctl = path.join(process.env.HOME, 'ctl')
const cwd = process.cwd()
const id = path.basename(cwd)
const prompt = process.argv.at(-1)
if (prompt.startsWith('[ticket-trigger-batch ')) {
  const input = JSON.parse(prompt.split('\\n')[1])
  if (fs.existsSync(path.join(ctl, 'manual-delivery')) || !input.triggers.some(trigger => trigger.kind === 'worker.finished')) process.exit(0)
  const commits = input.factPack.sections.commits.content
  // A retained branch may contain multiple candidate commits. Report one subject within the review limit.
  const args = { whatChanged: commits.text.split('\\n')[0].slice(0, 120), whatVerified: 'Checked candidate ' + commits.candidate, reason: 'Candidate meets the requested checks.' }
  // Every turn is a new process, and \`fetch\` takes longer to load than the rest of this script to run.
  const approve = attempt => require('node:http').request(process.env.WRENYARD_BOT_TOOL_URL,
    { method: 'POST', headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN } }, async response => {
      let body = ''
      for await (const chunk of response) body += chunk
      if (response.statusCode === 200) process.exit(0)
      // Like a model, call again when another ticket holds the board. A lost approval would wait for the Router's next wake, minutes later.
      if (!/retry/i.test(body)) process.exit(1)
      setTimeout(approve, 10, attempt + 1)
    }).end(JSON.stringify({ id: 'approve-' + attempt, name: 'ticket_deliver', arguments: JSON.stringify(args) }))
  approve(1)
  return
}
if (process.env.WRENYARD_BOT_TOOL_URL) {
  // Channel Bot turns do not count as Worker attempts.
  process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'I could not resolve this gate.' }] } }) + '\\n')
  process.exit(0)
}
for (const dir of ['calls', 'release']) fs.mkdirSync(path.join(ctl, dir), { recursive: true })
let stdinDevNull = false
try {
  const stdin = fs.fstatSync(0)
  const devNull = fs.statSync('/dev/null')
  stdinDevNull = stdin.isCharacterDevice() && stdin.rdev === devNull.rdev
} catch {}
const attemptFile = path.join(ctl, 'attempts-' + id)
const attempt = (fs.existsSync(attemptFile) ? Number(fs.readFileSync(attemptFile, 'utf8')) : 0) + 1
fs.writeFileSync(attemptFile, String(attempt))
const argv = process.argv.slice(2)
// Rename into place: a reader that polls for this file never sees half of it.
const call = path.join(ctl, 'calls', id + '.json')
fs.writeFileSync(call + '.tmp', JSON.stringify({ argv, scope: process.env.WRENYARD_SCOPE,
  context: ['WRENYARD_WORKSPACE', 'WRENYARD_AGENT_FILES', 'WRENYARD_LABELS', 'WRENYARD_EVIDENCE_DIR'].map(key => process.env[key]),
  instructionDirs: process.env.WRENYARD_INSTRUCTION_DIRS, skillFiles: process.env.WRENYARD_SKILL_FILES ?? null,
  systemPrompt: argv[argv.indexOf('--append-system-prompt') + 1], cwd, stdinDevNull, pid: process.pid }))
fs.renameSync(call + '.tmp', call)
const modeFile = [process.env.WRENYARD_TICKET_KEY, 'default'].map(name => path.join(ctl, 'mode-' + name)).find(file => fs.existsSync(file))
const mode = modeFile ? fs.readFileSync(modeFile, 'utf8') : 'commit'
const run = (...args) => execFileSync('git', args, { cwd, stdio: 'ignore' })
const note = path.join(cwd, 'notes', id + '-' + attempt + '.txt')
function commit(body) {
  fs.mkdirSync(path.dirname(note), { recursive: true })
  fs.writeFileSync(note, body)
  run('add', '-A')
  run('commit', '-q', '-m', 'feat: add delivery note')
}
function finish(code) {
  process.stdout.write(JSON.stringify({ type: 'agent_end', mode }) + '\\n')
  process.exit(code)
}
if (mode === 'screenshot') fs.copyFileSync(${JSON.stringify(SCREENSHOT)}, path.join(process.env.WRENYARD_EVIDENCE_DIR, 'product.png'))
if (mode === 'hang') {
  setTimeout(() => finish(0), 50000)
} else if (mode === 'block' || (mode === 'retry' && attempt === 2)) {
  const started = Date.now()
  const timer = setInterval(() => {
    const released = fs.existsSync(path.join(ctl, 'release', id)) || fs.existsSync(path.join(ctl, 'release', 'all'))
    if (released) { clearInterval(timer); commit('first delivered line\\nsecond delivered line\\n'); finish(0) }
    else if (Date.now() - started > 45000) { clearInterval(timer); finish(2) }
  }, 10)
} else if (mode === 'dirty') {
  fs.writeFileSync(path.join(cwd, 'uncommitted.txt'), 'left behind\\n')
  finish(0)
} else if (mode === 'nocommit') {
  finish(0)
} else if (mode === 'leak') {
  commit('config lives at ' + ${JSON.stringify(LEAKED_PATH)} + '\\nsecond line\\n')
  finish(0)
} else if (mode === 'scrubbed-leak') {
  commit('config lives at ' + ${JSON.stringify(SCRUBBED_PATH)} + '\\n')
  commit('second line\\n')
  finish(0)
} else if (mode === 'retry' && attempt === 1) {
  finish(3)
} else if (mode === 'crash') {
  finish(3)
} else {
  commit('first delivered line\\nsecond delivered line\\n')
  finish(0)
}
`

// --- media ----------------------------------------------------------------------
function uint32(value: number): Buffer {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(value)
  return bytes
}
function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  return Buffer.concat([uint32(data.length), body, uint32(crc32(body))])
}
/** A well-formed PNG of one pixel: too small to be evidence. */
export function tinyPng(): Buffer {
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', Buffer.concat([uint32(1), uint32(1), Buffer.from([8, 6, 0, 0, 0])])),
    pngChunk('IDAT', deflateSync(Buffer.alloc(5))), pngChunk('IEND', Buffer.alloc(0))])
}
function mp4Box(type: string, payload: Buffer): Buffer {
  return Buffer.concat([uint32(payload.length + 8), Buffer.from(type, 'ascii'), payload])
}
export function sampleMp4(): Buffer {
  const ftyp = mp4Box('ftyp', Buffer.concat([Buffer.from('isom', 'ascii'), Buffer.from([0, 0, 2, 0]), Buffer.from('isomiso2mp41', 'ascii')]))
  return Buffer.concat([ftyp, mp4Box('moov', mp4Box('mvhd', Buffer.alloc(100))), mp4Box('mdat', randomBytes(2048))])
}

// --- template repositories ------------------------------------------------------
const templates = new Map<string, string>()
afterAll(() => {
  for (const path of templates.values()) rmSync(path, { recursive: true, force: true })
  templates.clear()
})

export interface ProjectOptions {
  defaultBranch?: string
  /** Commands of the project's integration gate. */
  ci?: string[]
}

// Durability of a throwaway repository has no observer. Everything else keeps Git's defaults.
const GIT_CONFIG = '[core]\n\tfsync = none\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n'

function projectDefinition(root: string, { defaultBranch = 'main', ci = [] }: ProjectOptions): string {
  return ['name: demo', 'description: Demo project', 'git:', `  remote: ${JSON.stringify(join(root, 'origin.git'))}`,
    `  default_branch: ${defaultBranch}`,
    'hosts:', `  ${JSON.stringify(hostname())}: ${JSON.stringify(join(root, 'project'))}`,
    ...(ci.length ? [`delivery: ${JSON.stringify({ checks: ci.map(command => ({ command })) })}`] : []), ''].join('\n')
}

/** A bare origin, a checkout that tracks it and a workspace that registers the project: built once per suite and branch. */
function template(defaultBranch: string): string {
  const existing = templates.get(defaultBranch)
  if (existing) return existing
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wy-router-template-')))
  templates.set(defaultBranch, root)
  const origin = join(root, 'origin.git')
  const identify = (path: string) => { git(path, 'config', 'user.name', 'Spec Dev'); git(path, 'config', 'user.email', 'dev@example.com') }
  const commit = (path: string, message: string) => { git(path, 'add', '-A'); git(path, 'commit', '-q', '-m', message) }
  git(root, 'init', '-q', '--template=', '-b', defaultBranch, join(root, 'project'))
  identify(join(root, 'project'))
  writeFileSync(join(root, 'project', 'README.md'), '# Demo project\n')
  commit(join(root, 'project'), 'chore: seed demo project')
  git(root, 'clone', '-q', '--bare', '--template=', join(root, 'project'), origin)
  git(join(root, 'project'), 'remote', 'add', '-f', 'origin', origin)
  git(join(root, 'project'), 'branch', '--set-upstream-to', `origin/${defaultBranch}`)
  const workspace = join(root, 'workspace')
  git(root, 'init', '-q', '--template=', '-b', 'main', workspace)
  identify(workspace)
  writeFileSync(join(workspace, '.gitignore'), '**/.?*/\n')
  mkdirSync(join(workspace, 'projects', 'demo'), { recursive: true })
  writeFileSync(join(workspace, 'projects', 'demo', 'demo.fmproj'), projectDefinition(root, { defaultBranch }))
  commit(workspace, 'chore: register demo project')
  // macOS assesses each new executable file on its first start, so this one is written once and shared.
  writeFileSync(join(root, 'pi'), fakePi, { mode: 0o755 })
  return root
}

/** Copies the template project into a sandbox directory and returns the path of the scripted Pi executable. */
export function copyProject(root: string, options: ProjectOptions = {}): string {
  const source = template(options.defaultBranch ?? 'main')
  for (const name of ['origin.git', 'project', 'workspace']) cpSync(join(source, name), join(root, name), { recursive: true })
  const remote = join(root, 'project', '.git', 'config')
  writeFileSync(remote, readFileSync(remote, 'utf8').replace(join(source, 'origin.git'), join(root, 'origin.git')))
  writeFileSync(join(root, 'workspace', 'projects', 'demo', 'demo.fmproj'), projectDefinition(root, options))
  mkdirSync(join(root, 'ctl'))
  writeFileSync(join(root, 'gitconfig'), GIT_CONFIG)
  return join(source, 'pi')
}

export interface LoopSandboxOptions extends ProjectOptions {
  models?: WrenyardServiceConfig['models']
  routerConfig?: WrenyardServiceConfig['router']
}

type Cleanup = () => void | Promise<void>

async function startDaemon(config: string, onClose: (cleanup: Cleanup) => void): Promise<WrenyardDaemon> {
  // The daemon logs each line to stderr and to its log file; the file is enough here.
  const output = [vi.spyOn(process.stderr, 'write').mockReturnValue(true), vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'info').mockImplementation(() => {})]
  onClose(() => { for (const spy of output) spy.mockRestore() })
  const { WrenyardDaemon } = await import('../../daemon/lib/daemon/daemon.mts')
  const daemon: WrenyardDaemon = new WrenyardDaemon({ config: loadWrenyardServiceConfig(config), configPath: config,
    // Hold AIMD in its deadband so the seeded scheduling limit stays deterministic.
    deps: { resourceSampler: { sample: async () => ({ machine: fixedMachine({ cpuBusyPct: 65, rawCpuBusyPct: 65 }), processes: [], stateDiskMB: 0 }) } } })
  onClose(async () => {
    daemon.requestShutdown('test finished', true)
    await daemon.stop()
  })
  await daemon.start()
  // The daemon polls once on start. A tick that met this poll would return as locked.
  while (!daemon.isIdle()) await sleep(1)
  return daemon
}

async function openSandbox({ models, routerConfig, ...project }: LoopSandboxOptions, onClose: (cleanup: Cleanup) => void) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'wy-router-')))
  onClose(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const ws = join(tmp, 'workspace')
  const stateRoot = join(tmp, 'state')
  const config = join(tmp, 'config', 'config.json')
  // A socket path has a short limit, which the temporary directory can exceed.
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\wy-${randomUUID()}` : join(tmpdir(), `wy-${randomUUID().slice(0, 12)}.sock`)
  const checkout = join(tmp, 'project')
  const origin = join(tmp, 'origin.git')
  const ctl = join(tmp, 'ctl')
  const pi = copyProject(tmp, project)
  mkdirSync(join(tmp, 'config'))

  onClose(() => { vi.unstubAllEnvs() })
  for (const [name, value] of Object.entries({
    HOME: tmp, USERPROFILE: tmp, PATH: gitPath, GIT_CONFIG_GLOBAL: join(tmp, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    // The CLI represents the local user even when Vitest runs inside a Worker.
    WRENYARD_SCOPE: undefined, WRENYARD_AGENT_ACTOR: undefined, WRENYARD_WORKSPACE: undefined,
    WRENYARD_STATE_HOME: stateRoot, WRENYARD_CONFIG_HOME: join(tmp, 'config'), WRENYARD_CONFIG: config, WRENYARD_IPC_PATH: socket,
    WRENYARD_PI_BIN: pi, WRENYARD_WEB_PORT: '0', WRENYARD_MIN_FREE_DISK_BYTES: '0',
  })) vi.stubEnv(name, value)
  seedAdmissionLimit(ws, stateRoot, 4)
  // The suites drive each tick themselves after the daemon's first empty poll.
  writeFileSync(config, JSON.stringify({ workspace: { root: ws }, service: { ipc: { path: socket } }, router: { intervalMs: 3_600_000, ...routerConfig },
    models: models ?? { default: { model: 'example/worker', reasoningEffort: 'high' } } }))
  const daemon = await startDaemon(config, onClose)

  // Computed here on purpose: the suites compare the product's state layout with it.
  const wsHash = createHash('sha256').update(ws).digest('hex').slice(0, 12)
  const todosDir = join(stateRoot, 'todos', wsHash)
  const routerDir = join(stateRoot, 'router', wsHash)
  const slotsDir = join(routerDir, 'slots')
  const worktreesDir = join(stateRoot, 'worktrees')

  /** Sets how Workers behave from now on: all of them, or those of one ticket. */
  const setMode = (mode: WorkerMode, key = 'default') => writeFileSync(join(ctl, `mode-${key}`), mode)
  const release = (todoId: string) => {
    mkdirSync(join(ctl, 'release'), { recursive: true })
    writeFileSync(join(ctl, 'release', todoId), '')
  }

  const ticket = (...args: string[]) => runCli(['ticket', ...args, '--workspace', ws])
  const router = (...args: string[]) => runCli(['router', ...args, '--workspace', ws])
  async function ticketJson<T = TicketJson>(...args: string[]): Promise<T> {
    const result = await ticket(...args, '--json')
    expect(result.code, `ticket ${args.join(' ')} failed: ${result.stderr}`).toBe(0)
    return result.json<T>()
  }
  const show = (key: string) => ticketJson('show', key)
  const create = (title: string, ...extra: string[]) =>
    ticketJson('create', '--project', 'demo', '--prefix', 'WY', '--type', 'task', '--title', title, ...extra)
  async function tick(...flags: string[]): Promise<TickJson> {
    const result = await router('tick', '--json', ...flags)
    expect(result.code, `router tick failed: ${result.stderr}`).toBe(0)
    return result.json<TickJson>()
  }

  let finishedRuns = 0
  onClose(daemon.executor.subscribe(event => { if (event.type === 'run.ended') finishedRuns++ }))
  const waitIdle = async (ms: number, until = () => false) => {
    for (const deadline = Date.now() + ms; !daemon.isIdle() && !until() && Date.now() < deadline;) await sleep(2)
  }
  /**
   * Ticks until the condition holds. Between two ticks it waits for a Pi run to end or for the daemon to
   * become idle, since nothing else gives the Router new work: there is no interval to tune or to wait out.
   */
  async function tickUntil(predicate: () => boolean | Promise<boolean>, afterTick?: () => void): Promise<void> {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      const seen = finishedRuns
      await tick()
      afterTick?.()
      if (await predicate()) return
      await waitIdle(500, () => finishedRuns > seen)
      // A Bot turn records its decision right after its run ended. Other Workers can keep the daemon busy.
      await waitIdle(20)
    }
    throw new Error('The Router ticks did not reach the expected condition.')
  }
  const runtimeTodo = (todoId: string) => JSON.parse(readFileSync(join(todosDir, `${todoId}.json`), 'utf8')) as RuntimeTodo
  const statusIs = (key: string, status: string) => async () => (await show(key)).status === status
  const gateFailed = (key: string) => async () => !!(await show(key)).meta?.last_failure
  const candidateReady = (key: string) => async () => {
    const { status, meta } = await show(key)
    return status === 'in_progress' && !!meta?.todo_id && runtimeTodo(meta.todo_id).status === 'ready'
  }
  const slotCount = (admittedOnly = false) => {
    if (!existsSync(slotsDir)) return 0
    const slots = readdirSync(slotsDir).filter(name => name.endsWith('.json'))
    return admittedOnly ? slots.filter(name => {
      const slot = JSON.parse(readFileSync(join(slotsDir, name), 'utf8'))
      return !slot.continuation && !slot.paused
    }).length : slots.length
  }
  const worktreeDirs = () => (existsSync(worktreesDir) ? readdirSync(worktreesDir).filter(name => name !== WORKTREE_METADATA_DIR) : [])
  const call = (todoId: string) => JSON.parse(readFileSync(join(ctl, 'calls', `${todoId}.json`), 'utf8')) as WorkerCall
  /** The call of a Worker that may still be starting. */
  const called = (todoId: string) => vi.waitFor(() => call(todoId), { timeout: 10_000, interval: 5 })

  return {
    tmp, ws, checkout, origin, stateRoot, ctl, todosDir, routerDir, slotsDir, worktreesDir,
    setMode, release, ticket, ticketJson, show, create, router, tick, tickUntil, statusIs, gateFailed, candidateReady,
    slotCount, worktreeDirs, runtimeTodo, call, called,
    ticketFile: (key: string) => join(ws, 'tickets', `${key}.json`),
    statePath: (uri: string) => join(stateRoot, uri.slice('state://'.length)),
    originMain: () => git(origin, 'rev-parse', 'refs/heads/main'),
  }
}

export type LoopSandbox = Awaited<ReturnType<typeof openSandbox>>

/** Runs the collected steps newest first, all of them even when one fails. */
function cleanupStack() {
  const steps: Cleanup[] = []
  const close = async () => {
    const failures: unknown[] = []
    for (const step of steps.splice(0).reverse()) {
      try { await step() } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, 'Router sandbox cleanup failed')
  }
  return { add: (step: Cleanup) => { steps.push(step) }, close }
}

/** A sandbox of the current test. The environment points at one sandbox, so a process holds one at a time. */
export async function createLoopSandbox(options: LoopSandboxOptions = {}): Promise<LoopSandbox> {
  const cleanup = cleanupStack()
  onTestFinished(cleanup.close)
  return openSandbox(options, cleanup.add)
}

/**
 * Runs one scenario for the enclosing `describe` and gives its tests the recorded result. Tests of a
 * shared scenario only read it, or change tickets that no other test uses.
 */
export function sharedScenario<T>(options: LoopSandboxOptions, scenario: (s: LoopSandbox) => Promise<T>): () => T & { s: LoopSandbox } {
  const cleanup = cleanupStack()
  let result: (T & { s: LoopSandbox }) | undefined
  beforeAll(async () => {
    const s = await openSandbox(options, cleanup.add)
    result = { ...await scenario(s), s }
  }, 60_000)
  afterAll(cleanup.close)
  return () => {
    if (!result) throw new Error('The shared scenario did not finish.')
    return result
  }
}

it('[FIXTURE CONTRACT] copies a template project that is independent of its source', () => {
  const source = template('main')
  const copy = realpathSync(mkdtempSync(join(tmpdir(), 'wy-router-copy-')))
  onTestFinished(() => rmSync(copy, { recursive: true, force: true }))
  cpSync(source, copy, { recursive: true })
  expect(git(join(copy, 'project'), 'status', '--porcelain', '-uall')).toBe('')
  expect(git(join(copy, 'project'), 'rev-parse', 'HEAD')).toBe(git(join(copy, 'origin.git'), 'rev-parse', 'refs/heads/main'))
  git(join(copy, 'project'), 'commit', '-q', '--allow-empty', '-m', 'test: advance the copy')
  expect(git(join(copy, 'project'), 'rev-parse', 'HEAD')).not.toBe(git(join(source, 'project'), 'rev-parse', 'HEAD'))
})
