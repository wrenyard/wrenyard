import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { WrenyardIpcClient } from '@wrenyard/control'
import { workspaceHash } from '@wrenyard/paths'
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest'
import { RouterStateStore } from '../lib/core/router/state-store.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { TicketChannel } from '../lib/daemon/services/ticket-channel.mts'
import { processAlive } from './fake-pi.ts'
import { seedAdmissionLimit } from './resource-fixtures.ts'

/** A daemon under test. `closed` settles with its exit code and signal. */
export interface TestDaemon {
  readonly pid: number
  /** Set for a daemon that runs on the thread of the test. */
  readonly inProcess?: boolean
  /** Rejects when the daemon stops before it serves requests. */
  readonly ready: Promise<void>
  readonly closed: Promise<unknown[]>
  kill(signal: 'SIGTERM' | 'SIGKILL'): void
}
/** Starts a daemon for a device whose environment is already in place. */
export type LaunchDaemon = (device: DurableDevice) => TestDaemon

export const poll = { timeout: 5000, interval: 10 }
/** Poll at a pace that follows the in-process daemon closely. */
export const eventually = <T,>(read: () => T, timeout = poll.timeout) => expect.poll(read, { ...poll, timeout })

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

// A delivery runs about a hundred Git commands. Skip the launcher that macOS puts in front of the real executable.
const gitDirectory = git(tmpdir(), '--exec-path')

/** One isolated device: a workspace with one project, its checkout, the state root and a scripted pi. */
export class DurableDevice {
  readonly root = mkdtempSync(join(tmpdir(), 'durable-'))
  readonly workspace = join(this.root, 'workspace')
  readonly state = join(this.root, 'state')
  readonly checkout = join(this.root, 'checkout')
  readonly config = join(this.root, 'config.json')
  readonly piHome = join(this.root, 'pi-agent')
  // Unix socket paths are short.
  readonly socket = join('/tmp', `durable-${randomUUID().slice(0, 8)}.sock`)
  private readonly daemons: TestDaemon[] = []
  private readonly daemonEnv = new Set<string>()

  constructor(private readonly launch: LaunchDaemon, readonly pi: string, repository: string) {
    vi.stubEnv('WRENYARD_STATE_HOME', this.state)
    vi.stubEnv('PI_CODING_AGENT_DIR', this.piHome)
    vi.stubEnv('WRENYARD_SCOPE', undefined)
    vi.stubEnv('WRENYARD_AGENT_ACTOR', undefined)
    vi.stubEnv('PATH', [gitDirectory, process.env.PATH].join(delimiter))
    const project = join(this.workspace, 'projects', 'app')
    mkdirSync(project, { recursive: true })
    cpSync(repository, this.checkout, { recursive: true })
    writeFileSync(join(project, 'app.fmproj'), JSON.stringify({ name: 'app', description: 'Test project',
      hosts: { [hostname()]: this.checkout }, git: { remote: this.checkout, default_branch: 'main' } }))
    seedAdmissionLimit(this.workspace, this.state, 2)
    this.configure({})
  }

  configure(router: object): void {
    writeFileSync(this.config, JSON.stringify({ workspace: { root: this.workspace }, service: { ipc: { path: this.socket } },
      router: { intervalMs: 3600000, ...router }, models: { default: { model: 'fixture/model', reasoningEffort: 'low' } } }))
  }

  path(...names: string[]): string { return join(this.root, ...names) }
  lines(file: string): string[] { return existsSync(this.path(file)) ? readFileSync(this.path(file), 'utf8').trim().split('\n') : [] }
  board<T>(action: (store: TicketBoard) => T, readOnly = true): T {
    // Waiting for a lock blocks the thread. An in-process daemon that holds it across a Git step could never release it,
    // so fail at once and let the caller poll.
    const lock = join(this.workspace, 'tickets', '.lock')
    const holder = this.daemons.find(daemon => daemon.inProcess && existsSync(join(lock, `owner.${daemon.pid}.json`)))
    if (holder && processAlive(holder.pid)) throw new Error('The in-process daemon holds the board lock.')
    return TicketBoard.run(this.workspace, readOnly, action)
  }
  // The in-process daemon can hold the board lock across an await; readLatest yields and waits for its release.
  view(key: string) { return TicketBoard.readLatest(this.workspace, store => store.view(key)) }
  store() { return new RouterStateStore(this.workspace) }
  async todo(key: string) { return this.store().readTodo((await this.view(key)).meta!.todo_id!) }
  registry() { return new RunRegistry() }

  async workerSettled(key: string): Promise<boolean> {
    const { worker } = await this.todo(key)
    if (!existsSync(worker.result_file)) return false
    // The result is available before the runtime finishes releasing the run.
    const record = worker.run_id && await this.registry().read(this.workspace, worker.run_id)
    return !record || record.state === 'finished' || record.state === 'interrupted'
  }

  async rpc<T = unknown>(method: string, params: object = {}): Promise<T> {
    const client = new WrenyardIpcClient({ path: this.socket })
    try { return await client.request<T>(method, params) } finally { client.close() }
  }

  /** Start a daemon on the persisted state. `env` applies to this daemon and the pi processes it launches. */
  async start(env: Record<string, string> = {}): Promise<TestDaemon> {
    for (const name of this.daemonEnv) vi.stubEnv(name, undefined)
    this.daemonEnv.clear()
    for (const [name, value] of Object.entries({ ...env, HOME: this.root, USERPROFILE: this.root, WRENYARD_CONFIG_HOME: this.root,
      WRENYARD_CONFIG: this.config, WRENYARD_WEB_PORT: '0', WRENYARD_WORKSPACE: this.workspace, WRENYARD_IPC_PATH: this.socket,
      WRENYARD_MIN_FREE_DISK_BYTES: '0', WRENYARD_PI_BIN: this.pi, TEST_ROOT: this.root })) vi.stubEnv(name, value)
    for (const name of Object.keys(env)) this.daemonEnv.add(name)
    const daemon = this.launch(this)
    this.daemons.push(daemon)
    await daemon.ready
    return daemon
  }

  async waitForReviewCompletion(key: string) {
    await eventually(async () => (await this.view(key)).meta?.review_summary).toBeDefined()
    // The verdict precedes journal acknowledgement. Delivery skips a still-active review turn.
    const channel = new TicketChannel(join(this.state, 'ticket-chats', workspaceHash(this.workspace), key), key)
    await eventually(() => channel.binding().turn).toBeUndefined()
  }

  routerIdle(): Promise<void> {
    return eventually(async () => (await this.rpc<{ skipped?: string }>('router.tick', { dryRun: true })).skipped).toBeUndefined()
  }

  async dispose(): Promise<void> {
    const lockPath = join(this.store().routerDir, 'merge-app.lock')
    const activeGit = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')).child?.pid : undefined
    for (const daemon of this.daemons) daemon.kill('SIGKILL')
    await Promise.all(this.daemons.map(daemon => daemon.closed))
    await this.registry().sweep()
    if (activeGit) await eventually(() => processAlive(activeGit)).toBe(false)
    vi.unstubAllEnvs()
    rmSync(this.socket, { force: true })
  }
}

/** Gives every test its own device. `release` lists the files whose gates must open before a device can go. */
export function useDevice(launch: LaunchDaemon, pi: string, release: string[] = []): () => DurableDevice {
  let shared: string
  let template: string
  let executable: string
  let device: DurableDevice | undefined
  const removed: Promise<void>[] = []
  beforeAll(() => {
    shared = mkdtempSync(join(tmpdir(), 'durable-shared-'))
    // macOS inspects every new executable on its first start, so all tests of a file launch the same one.
    executable = join(shared, 'pi')
    writeFileSync(executable, `#!${process.execPath}\n${pi}`, { mode: 0o700 })
    template = join(shared, 'repository')
    mkdirSync(template)
    git(template, 'init', '-q', '-b', 'main', '--template=')
    mkdirSync(join(template, '.git', 'hooks'))
    git(template, 'config', 'user.name', 'Fixture')
    git(template, 'config', 'user.email', 'noreply@example.org')
    git(template, 'commit', '-q', '--allow-empty', '-m', 'chore: initialize repository')
  })
  afterAll(async () => {
    await Promise.all(removed)
    await rm(shared, { recursive: true, force: true })
  })
  beforeEach(() => { device = new DurableDevice(launch, executable, template) })
  afterEach(async () => {
    for (const file of release) writeFileSync(device!.path(file), '')
    await device!.dispose()
    removed.push(rm(device!.root, { recursive: true, force: true, maxRetries: 5 }))
  })
  return () => device!
}
