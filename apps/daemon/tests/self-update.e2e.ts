import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DaemonStatusResult } from '@wrenyard/protocol/daemon'
import { RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { SelfUpdate } from '../lib/daemon/services/self-update.mts'
import { RouterStateStore } from '../lib/core/router/state-store.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { acquireBoardLockAsync } from '../lib/core/ticket/persistence.mts'
import type { RouterStatus } from '../lib/protocol/methods/ticket.mts'
import { closeServer, listen, Sandbox } from '../../../tests/spec/_sandbox.ts'
import { processAlive } from './fake-pi.ts'
import { resourceFixtureEnv, seedAdmissionLimit } from './resource-fixtures.ts'

const currentVersion = '2.0.6'
const nextVersion = '2.0.9'
const firstCheckMs = 120_000
/** The cutover rechecks its drain at this interval. */
const drainPollMs = 1_000
let root: string
let versions: string
let suiteRoot: string
let server: Server
let manifestUrl: string
let manifest: Record<string, unknown>
let archive: Buffer
let beforeManifest: (() => Promise<void>) | undefined
let redirectPath: string | undefined
let requests: string[]
let updater: SelfUpdate | undefined
const children = new Map<ChildProcess, Promise<unknown[]>>()
const stderrOf = new Map<ChildProcess, () => string>()

function makeSuite(parent: string, version: string, daemon = 'export {}\n'): string {
  const suite = join(parent, 'wrenyard')
  mkdirSync(join(suite, 'daemon'), { recursive: true })
  writeFileSync(join(suite, 'SUITE_VERSION'), `${version}\n`)
  writeFileSync(join(suite, 'cli.mjs'), 'console.log(process.argv.slice(2).join(" "))\n')
  writeFileSync(join(suite, 'daemon', 'daemon.mjs'), daemon)
  return suite
}

function serveArchive(body: Buffer): void {
  archive = body
  manifest = { ...manifest, size: body.length, sha256: createHash('sha256').update(body).digest('hex') }
}

function makeArchive(version: string, daemon?: string): Buffer {
  const payload = mkdtempSync(join(root, 'payload-'))
  makeSuite(payload, version, daemon)
  const result = spawnSync('tar', ['-czf', 'node.tar.gz', 'wrenyard'], { cwd: payload })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.toString())
  return readFileSync(join(payload, 'node.tar.gz'))
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'wrenyard node-update-'))
  versions = join(root, 'versions')
  suiteRoot = makeSuite(join(versions, currentVersion), currentVersion)
  requests = []
  manifest = {
    schema: 1, version: nextVersion, commit: 'a'.repeat(40), url: 'node.tar.gz',
    minNode: '24.0.0', publishedAt: new Date().toISOString(),
  }
  serveArchive(makeArchive(nextVersion))
  beforeManifest = undefined
  redirectPath = undefined
  server = createServer(async (request, response) => {
    requests.push(request.url ?? '')
    if (request.url === redirectPath) {
      response.writeHead(302, { location: new URL('/redirect-target', manifestUrl).href }).end()
    } else if (request.url === '/releases/latest.json') {
      await beforeManifest?.()
      response.end(JSON.stringify(manifest))
    } else if (request.url === '/releases/node.tar.gz') response.end(archive)
    else response.writeHead(404).end()
  })
  manifestUrl = `http://127.0.0.1:${await listen(server)}/releases/latest.json`
})

afterEach(async () => {
  try {
    await updater?.stop()
    updater = undefined
    for (const [child, closed] of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    }
    children.clear()
    if (server?.listening) await closeServer(server)
  } finally {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})

async function start(overrides: Partial<ConstructorParameters<typeof SelfUpdate>[0]> = {}): Promise<SelfUpdate> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  updater = new SelfUpdate({
    bundled: true, suiteRoot, currentVersion, config: { manifestUrl },
    drain: async () => {}, resume: async () => {}, isIdle: () => true, tickEnded: () => undefined,
    switchWhenIdle: publish => publish(),
    log: () => {}, ...overrides,
  })
  await updater.start()
  return updater
}

// External node release spec C4: all three prerequisites are required even for the first timer.
it.each(['source checkout', 'slot bundle', 'unconfigured managed bundle'])('schedules no update checks for a %s', async mode => {
  const update = await start({
    bundled: mode !== 'source checkout',
    suiteRoot: mode === 'slot bundle' ? join(root, 'slots', 'green', 'wrenyard') : suiteRoot,
    config: mode === 'unconfigured managed bundle' ? undefined : { manifestUrl },
  })
  expect(update.status()).toMatchObject({ enabled: false, phase: 'idle' })
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(firstCheckMs)
  expect(requests).toEqual([])
})

// External node release spec C4: skip equal and older versions and releases requiring a newer Node.
it.each([
  { version: currentVersion }, { version: '2.0.5' }, { version: nextVersion, minNode: '999.0.0' },
])('checks $version without downloading an ineligible release', async fields => {
  Object.assign(manifest, fields)
  const update = await start()
  await vi.advanceTimersByTimeAsync(firstCheckMs)
  await vi.waitFor(() => expect(update.status()).toMatchObject({ phase: 'idle', latestVersion: fields.version, checkedAt: expect.any(String) }))
  if (fields.minNode) expect(update.status().error).toContain(fields.minNode)
  expect(requests).toEqual(['/releases/latest.json'])
})

// External node release spec C4: HTTP is allowed only for loopback IP addresses.
it('rejects a public HTTP manifest before making a request', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected update request'))
  try {
    const update = await start({ config: { manifestUrl: 'http://127.example.invalid/releases/latest.json' } })
    await vi.advanceTimersByTimeAsync(firstCheckMs)
    await vi.waitFor(() => expect(update.status()).toMatchObject({ phase: 'failed', error: expect.stringContaining('HTTPS') }))
    expect(fetch).not.toHaveBeenCalled()
    expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${currentVersion}\n`)
  } finally {
    fetch.mockRestore()
  }
})

// External node release spec C4: neither request may follow a redirect to an HTTP endpoint.
it.each([
  ['/releases/latest.json', ['/releases/latest.json']],
  ['/releases/node.tar.gz', ['/releases/latest.json', '/releases/node.tar.gz']],
] as const)('rejects an HTTP redirect from %s without requesting the destination', async (path, expectedRequests) => {
  redirectPath = path
  const update = await start()
  await vi.advanceTimersByTimeAsync(firstCheckMs)
  await vi.waitFor(() => expect(update.status()).toMatchObject({ phase: 'failed', error: expect.stringContaining('HTTP 302') }))
  expect(requests).toEqual(expectedRequests)
  expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${currentVersion}\n`)
  expect(readdirSync(versions)).toEqual([currentVersion])
})

// External node release spec C4: invalid manifest fields prevent archive downloads.
it.each([
  { version: '2.0.x' }, { sha256: 'invalid' },
  { url: 'https://example.org/node.tar.gz' }, { url: 'http://example.org/node.tar.gz' },
])('refuses a malformed manifest containing %j', async fields => {
  Object.assign(manifest, fields)
  const update = await start()
  await vi.advanceTimersByTimeAsync(firstCheckMs)
  await vi.waitFor(() => expect(update.status()).toMatchObject({ phase: 'failed', error: expect.stringMatching(/manifest/) }))
  expect(requests).toEqual(['/releases/latest.json'])
  expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${currentVersion}\n`)
})

// External node release spec C4: errors during download, validation and extraction leave the active version intact.
it.each(['missing archive', 'size', 'SHA-256', 'gzip', 'SUITE_VERSION'])('preserves current and removes staging after a %s failure', async failure => {
  switch (failure) {
    case 'missing archive': manifest.url = 'missing.tar.gz'; break
    case 'size': manifest.size = archive.length - 1; break
    case 'SHA-256': manifest.sha256 = '0'.repeat(64); break
    case 'gzip': serveArchive(Buffer.from('invalid gzip')); break
    case 'SUITE_VERSION': serveArchive(makeArchive('2.0.8')); break
  }
  const update = await start()
  await vi.advanceTimersByTimeAsync(firstCheckMs)
  await vi.waitFor(() => expect(update.status()).toMatchObject({ phase: 'failed', error: expect.any(String) }))
  const error = failure === 'missing archive' ? '404' : failure === 'gzip' ? 'tar' : failure
  expect(update.status().error).toContain(error)
  expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${currentVersion}\n`)
  expect(readdirSync(versions)).toEqual([currentVersion])
})

// External node release spec C4: real archives stage while busy; the cutover switches only once the daemon is idle.
it('prefers the latest staged release and switches only once the daemon is idle', async () => {
  let idle = false
  const update = await start({ config: { manifestUrl, intervalMs: 30_000 }, isIdle: () => idle })
  await vi.advanceTimersByTimeAsync(firstCheckMs - 1)
  expect(requests).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  await vi.waitFor(() => expect(update.status()).toMatchObject({ phase: 'staged', latestVersion: nextVersion }))
  expect(readFileSync(join(versions, nextVersion, 'wrenyard', 'SUITE_VERSION'), 'utf8')).toBe(`${nextVersion}\n`)
  expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${currentVersion}\n`)

  const newer = '2.0.10'
  manifest.version = newer
  serveArchive(makeArchive(newer))
  await vi.advanceTimersByTimeAsync(30_000)
  await vi.waitFor(() => {
    expect(existsSync(join(versions, newer, 'wrenyard', 'daemon', 'daemon.mjs'))).toBe(true)
    expect(update.status()).toMatchObject({ phase: 'staged', latestVersion: newer })
  })
  expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${currentVersion}\n`)

  const previousPointer = openSync(join(root, 'current'), 'r')
  try {
    idle = true
    await vi.advanceTimersByTimeAsync(drainPollMs)
    await vi.waitFor(() => expect(update.status()).toMatchObject({ phase: 'switching' }))
    expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${newer}\n`)
    expect(readFileSync(previousPointer, 'utf8')).toBe(`${currentVersion}\n`)
    expect(existsSync(join(root, 'current.tmp'))).toBe(false)
  } finally {
    closeSync(previousPointer)
  }
})

// External node release spec C4 step 6: a staged release drains the Router at once, rechecks the drain every second and switches when it settles.
it('drains the Router while busy and switches as soon as the drain settles', async () => {
  const events: string[] = []
  let idle = false
  const update = await start({
    drain: async () => { events.push('drain') },
    isIdle: () => { events.push('poll'); return idle },
    resume: async () => { events.push('resume') },
    switchWhenIdle: publish => { events.push('switch'); return publish() },
  })
  await vi.advanceTimersByTimeAsync(firstCheckMs)
  await vi.waitFor(() => expect(events).toContain('drain'))
  const polls = () => events.filter(event => event === 'poll').length
  const before = polls()
  await vi.advanceTimersByTimeAsync(3 * drainPollMs)
  // While busy: one recheck per second, no switch and no resume.
  expect(polls() - before).toBe(3)
  expect(update.status()).toMatchObject({ phase: 'staged' })
  expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${currentVersion}\n`)
  idle = true
  await vi.advanceTimersByTimeAsync(drainPollMs)
  await vi.waitFor(() => expect(update.status()).toMatchObject({ phase: 'switching' }))
  expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${nextVersion}\n`)
  expect(events.filter(event => event === 'switch')).toHaveLength(1)
  expect(events).not.toContain('resume')
})

// External node release spec C4 step 6: a cutover that is aborted, refused or failed reopens admission instead of leaving the Router drained.
it('resumes Router admission when stopped before the drain settles', async () => {
  let resumed = 0
  const update = await start({
    isIdle: () => false,
    resume: async () => { resumed++ },
    switchWhenIdle: () => { throw new Error('Unexpected switch') },
  })
  await vi.advanceTimersByTimeAsync(firstCheckMs)
  await vi.waitFor(() => expect(update.status()).toMatchObject({ phase: 'staged' }))
  await vi.advanceTimersByTimeAsync(3 * drainPollMs)
  await update.stop()
  expect(resumed).toBe(1)
  expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${currentVersion}\n`)
})

it.each(['drain', 'switch'])('resumes Router admission when the %s step fails', async step => {
  let resumed = 0
  const update = await start({
    drain: async () => { if (step === 'drain') throw new Error('Router refused the drain') },
    switchWhenIdle: async publish => {
      if (step === 'switch') throw new Error('Managed installation current version changed while daemon was running')
      return publish()
    },
    resume: async () => { resumed++ },
  })
  await vi.advanceTimersByTimeAsync(firstCheckMs)
  await vi.waitFor(() => expect(update.status()).toMatchObject({ phase: 'failed', error: expect.stringContaining(step === 'drain' ? 'refused' : 'changed') }))
  await vi.waitFor(() => expect(resumed).toBe(1))
  expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${currentVersion}\n`)
})

// External node release spec C4: bootstrap repairs managed launchers and retains two versions.
it('initializes the managed layout even without a configured release feed', async () => {
  makeSuite(join(versions, '2.0.2'), '2.0.2')
  makeSuite(join(versions, '2.0.5'), '2.0.5')
  mkdirSync(join(versions, '.staging-incomplete'))
  writeFileSync(join(root, 'wrenyard.cmd'), 'stale launcher')

  await start({ config: undefined })

  expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${currentVersion}\n`)
  expect(readdirSync(versions).sort()).toEqual(['2.0.5', currentVersion])
  expect(readFileSync(join(root, 'wrenyard.cmd'), 'utf8')).toContain('cli.mjs')
  expect(readFileSync(join(root, 'wrenyard'), 'utf8')).toContain('cli.mjs')
  const windows = process.platform === 'win32'
  const command = windows ? 'cmd.exe' : join(root, 'wrenyard')
  const args = windows ? ['/d', '/c', 'wrenyard.cmd', 'first', 'second'] : ['first', 'second']
  const result = spawnSync(command, args, { cwd: root, env: { ...process.env, WRENYARD_NODE: process.execPath }, encoding: 'utf8', timeout: 5_000 })
  expect(result.stdout.trim(), result.stderr).toBe('first second')
  expect(result.status).toBe(0)
})

/**
 * The real daemon entry point bundled as the release build does. Admission reads
 * the fixed resource sample of the IPC fixtures; everything else is the product.
 */
let bundle: string | undefined
async function daemonBundle(): Promise<string> {
  if (!bundle) {
    const contents = [
      "import { resolveWrenyardStateRoot } from '@wrenyard/paths'",
      "import { SystemResourceSampler } from './core/resources/sampler.mts'",
      "import { fixedMachine } from '../tests/resource-fixtures.ts'",
      "import { runWrenyardService } from './server-bootstrap/service.mts'",
      "const sampler = new SystemResourceSampler(resolveWrenyardStateRoot())",
      "const machine = JSON.parse(process.env.WRENYARD_TEST_RESOURCE_SAMPLE ?? '{}')",
      'const [command, ...args] = process.argv.slice(2)',
      "if (command !== 'run') { process.stderr.write('Usage: daemon run [--config <path>] [--work-dir <dir>]\\n'); process.exitCode = 2 }",
      'else process.exitCode = await runWrenyardService(args, { resourceSampler: {',
      '  async sample() {',
      '    const sample = await sampler.sample()',
      '    return { ...sample, machine: { ...fixedMachine(machine), sampledAt: Date.now() } }',
      '  },',
      '} })',
    ].join('\n')
    bundle = join(mkdtempSync(join(tmpdir(), 'wrenyard-node-update-bundle-')), 'daemon.mjs')
    await build({
      stdin: { contents, loader: 'ts', resolveDir: fileURLToPath(new URL('../lib/', import.meta.url)) },
      outfile: bundle, bundle: true, platform: 'node', format: 'esm', target: 'node24',
      define: { __WRENYARD_BUNDLE_SUITE_ROOT__: JSON.stringify('..') },
      banner: { js: "import { createRequire as bundleRequire } from 'node:module'; const require = bundleRequire(import.meta.url);" },
    })
  }
  return bundle
}

afterAll(() => {
  if (bundle) rmSync(join(bundle, '..'), { recursive: true, force: true })
})

/**
 * Scripted pi for a coding Worker. The first run holds its turn until `release-1`
 * appears so a drain finds it running; a run resumed with `--session` holds until
 * `release-2`. Each call appends its argv to `pi-calls.jsonl`.
 */
const PI = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const argv = process.argv.slice(2)
if (argv[0] === '--list-models') process.exit(0)
const resume = argv.includes('--session') ? argv[argv.indexOf('--session') + 1] : undefined
const emit = record => console.log(JSON.stringify(record))
const root = process.env.TEST_ROOT
const prompt = argv.at(-1)
const time = '2026-11-01T00:00:00.000Z'
const dir = path.join(process.env.PI_CODING_AGENT_DIR, 'sessions', '--' + process.cwd().replace(/^[\/]+/, '').replace(/[\/]/g, '-') + '--')
fs.mkdirSync(dir, { recursive: true })
const selected = resume ? fs.readdirSync(dir).find(name => name.endsWith('_' + resume + '.jsonl')) : undefined
const id = selected ? resume : 'session-' + process.pid
const file = path.join(dir, selected || '2026-11-01T00-00-00-000Z_' + id + '.jsonl')
const text = (role, value) => ({ role, content: [{ type: 'text', text: value }], timestamp: Date.now() })
const entry = (id, parentId, message) => ({ type: 'message', id, parentId, timestamp: time, message })
const save = record => fs.appendFileSync(file, JSON.stringify(record) + '\n')
const worker = !process.env.WRENYARD_TICKET_BOT_CONTEXT && !process.env.WRENYARD_BOT_TOOL_URL
fs.appendFileSync(path.join(root, 'pi-calls.jsonl'), JSON.stringify({ pid: process.pid, argv, id, file, resumed: !!selected, worker }) + '\n')
if (!worker) {
  emit({ type: 'message_end', message: text('assistant', 'Bot turn') })
  process.exit(0)
}
if (!selected) {
  save({ type: 'session', version: 3, id, timestamp: time, cwd: process.cwd() })
  save(entry('00000001', null, text('user', prompt)))
}
emit({ type: 'session', id, timestamp: time })
emit({ type: 'turn_start', timestamp: Date.now() })
async function run() {
  const round = selected ? 2 : 1
  while (!fs.existsSync(path.join(root, 'release-' + round))) await new Promise(resolve => setTimeout(resolve, 20))
  fs.writeFileSync('work.txt', 'round ' + round + '\n')
  execFileSync('git', ['add', 'work.txt'])
  execFileSync('git', ['commit', '-qm', 'feat: record round ' + round])
  emit({ type: 'message_end', message: text('assistant', 'Round ' + round + ' done') })
  emit({ type: 'turn_end', timestamp: Date.now() })
  emit({ type: 'agent_end', messages: [] })
}
void run()
`

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

interface WorkerCall { pid: number; argv: string[]; id: string; file: string; resumed: boolean; worker: boolean }
const calls = (): WorkerCall[] => {
  const path = join(root, 'pi-calls.jsonl')
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as WorkerCall) : []
}
const workerCalls = () => calls().filter(call => call.worker)

/** Start a bundled daemon the way `wrenyard daemon run` does, with the first update check due after 5 ms. */
async function startDaemon(box: Sandbox, suite: string): Promise<ChildProcess> {
  const clock = join(root, 'clock.mjs')
  if (!existsSync(clock)) {
    writeFileSync(clock, `
      const set = globalThis.setTimeout
      globalThis.setTimeout = (fn, delay, ...args) => set(fn, delay === ${firstCheckMs} ? 5 : delay, ...args)
    `)
  }
  // The daemon must not inherit the identity or the workspace of a launching ticket worker.
  const host = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('WRENYARD_') && !key.startsWith('PI_')))
  const child = spawn(process.execPath, ['--import', pathToFileURL(clock).href, join(suite, 'daemon', 'daemon.mjs'), 'run', '--config', box.config], {
    env: { ...host, ...box.env, ...resourceFixtureEnv, WRENYARD_MIN_FREE_DISK_BYTES: '0', TEST_ROOT: root },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000) })
  stderrOf.set(child, () => stderr)
  children.set(child, once(child, 'close'))
  await expect.poll(async () => box.rpc('daemon.status').then(() => true, () => false), { timeout: 20_000 }).toBe(true)
  return child
}

/** A sandbox with one `todo` ticket of a registered project, whose update feed answers only once `respond()` is called. */
async function busyNode(router: Record<string, unknown>) {
  const bundle = await daemonBundle()
  copyFileSync(bundle, join(suiteRoot, 'daemon', 'daemon.mjs'))
  serveArchive(makeArchive(nextVersion, readFileSync(bundle, 'utf8')))
  let respond!: () => void
  let requested!: () => void
  const requestSeen = new Promise<void>(resolve => { requested = resolve })
  const responseAllowed = new Promise<void>(resolve => { respond = resolve })
  beforeManifest = () => { requested(); return responseAllowed }
  const box = new Sandbox()
  try {
    const fixture = join(root, 'pi-fixture.cjs')
    writeFileSync(fixture, `#!${process.execPath}\n${PI}`)
    await box.init({ update: { manifestUrl }, router: { intervalMs: drainPollMs, ...router },
      models: { default: { model: 'fixture/model', reasoningEffort: 'low' } } }, { piFixture: pathToFileURL(fixture) })
    seedAdmissionLimit(box.workspace, box.env.WRENYARD_STATE_HOME!, 2)
    const checkout = join(root, 'checkout')
    git(root, 'init', '-q', '-b', 'main', checkout)
    git(checkout, 'config', 'user.name', 'Fixture')
    git(checkout, 'config', 'user.email', 'noreply@example.org')
    git(checkout, 'commit', '-q', '--allow-empty', '-m', 'chore: initialize repository')
    mkdirSync(join(box.workspace, 'projects', 'app'), { recursive: true })
    writeFileSync(join(box.workspace, 'projects', 'app', 'app.fmproj'), JSON.stringify({ name: 'app', description: 'Test project',
      hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
    vi.stubEnv('WRENYARD_STATE_HOME', box.env.WRENYARD_STATE_HOME!)
    const view = (key: string) => TicketBoard.read(box.workspace, board => board.view(key))
    const todo = async (key: string) => new RouterStateStore(box.workspace).readTodo((await view(key)).meta!.todo_id!)
    const { key } = TicketBoard.run(box.workspace, false, board =>
      board.create({ title: 'Pause and resume across the update', project: 'app', type: 'task', status: 'todo' }))
    const child = await startDaemon(box, suiteRoot)
    await requestSeen
    await box.rpc('router.tick')
    await expect.poll(() => workerCalls().length, { timeout: 15_000 }).toBe(1)
    const original = workerCalls()[0]
    const runId = (await todo(key)).worker.run_id!
    await expect.poll(async () => (await new RunRegistry().read(box.workspace, runId))?.session.id).toBe(original.id)
    return { box, key, view, todo, child, original, runId, respond }
  } catch (error) {
    respond()
    await dispose(box)
    throw error
  }
}

async function dispose(box: Sandbox): Promise<void> {
  for (const [child, closed] of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
  children.clear()
  await new RunRegistry().sweep()
  await box.dispose()
}

// External node release spec C4: the real bundled daemon reports update state and exits gracefully with code 75.
it('exits with code 75 from the bundled daemon entry point after publishing the update', async () => {
  const box = new Sandbox()
  const entry = join(suiteRoot, 'daemon', 'daemon.mjs')
  let requested!: () => void
  let respond!: () => void
  const requestSeen = new Promise<void>(resolve => { requested = resolve })
  const responseAllowed = new Promise<void>(resolve => { respond = resolve })
  beforeManifest = () => { requested(); return responseAllowed }
  try {
    copyFileSync(await daemonBundle(), entry)
    await box.init({ envName: 'Atlas', update: { manifestUrl }, workspaceSync: { enabled: true } })
    const child = await startDaemon(box, suiteRoot)
    const closed = children.get(child)!
    await requestSeen
    await expect.poll(() => box.rpc<DaemonStatusResult>('daemon.status')).toMatchObject({
      idle: true,
      // Multi-device environment management spec, D2: both optional service states coexist with device identity.
      envName: 'Atlas',
      selfUpdate: { enabled: true, currentVersion, phase: 'idle', checkedAt: expect.any(String) },
      workspaceSync: { enabled: true },
    })
    respond()
    expect(await closed, stderrOf.get(child)!()).toEqual([75, null])
    expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${nextVersion}\n`)
    expect(existsSync(join(box.env.WRENYARD_STATE_HOME, 'daemon.lock'))).toBe(false)
  } finally {
    respond()
    await dispose(box)
  }
}, 20_000)

// External node release spec C4 step 6: a busy node drains its Router, restarts into the verified release and resumes the paused Worker.
describe.skipIf(process.platform === 'win32')('Bundled daemon cutover of a busy node', () => {
  it.each(['instant', 'turn'])('drains a running Worker in %s mode, exits with code 75 and the next version resumes its session', async drainMode => {
    const { box, key, view, todo, child, original, respond } = await busyNode({ drainMode })
    try {
      if (drainMode === 'turn') {
        const release = await acquireBoardLockAsync(join(box.workspace, 'tickets'), true)
        try {
          respond()
          // Admission closes and status stays responsive even while the pause waits for the board.
          await expect.poll(async () => (await box.rpc<RouterStatus>('router.status')).draining, { timeout: 15_000 }).toBe(true)
          expect(await box.rpc<RouterStatus>('router.status')).toMatchObject({ active: 1, paused: 0 })
          expect(processAlive(original.pid)).toBe(true)
        } finally { await release() }
        await expect.poll(async () => (await todo(key)).paused).toMatchObject({ phase: 'worker', forced: false })
        writeFileSync(join(root, 'release-1'), '')
      } else respond()
      expect(await children.get(child)!, stderrOf.get(child)!()).toEqual([75, null])
      expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${nextVersion}\n`)
      const paused = await todo(key)
      expect(paused).toMatchObject({ status: 'in_progress', paused: { reason: 'cutover_paused', phase: 'worker', forced: drainMode !== 'turn' } })
      expect(await view(key)).toMatchObject({ status: 'in_progress', meta: { attempts: 1 } })
      expect((await view(key)).meta?.worker_rounds ?? 0).toBe(0)
      expect((await view(key)).meta?.last_failure).toBeUndefined()
      expect(JSON.parse(readFileSync(paused.worker.result_file!, 'utf8')))
        .toMatchObject({ cancelled: true, cancel_reason: drainMode === 'turn' ? 'pause' : 'shutdown' })

      // The next version starts on the same state and continues the paused round from its pi session.
      const next = await startDaemon(box, join(versions, nextVersion, 'wrenyard'))
      await expect.poll(() => workerCalls().length, { timeout: 15_000 }).toBe(2)
      const resumed = workerCalls()[1]
      expect(resumed).toMatchObject({ id: original.id, file: original.file, resumed: true })
      expect(resumed.argv).toContain('--session')
      expect((await todo(key)).worker).toMatchObject({ run_id: `${paused.worker.run_id}-r1`, resume_mode: 'session' })
      expect((await todo(key)).paused).toBeUndefined()
      expect(await view(key)).toMatchObject({ status: 'in_progress', meta: { attempts: 1 } })
      expect((await view(key)).meta?.last_failure).toBeUndefined()
      // Work committed before the pause is still in the worktree.
      if (drainMode === 'turn') expect(git(paused.worktree_path!, 'log', '--format=%s', '-1')).toBe('feat: record round 1')
      next.kill('SIGKILL')
      await children.get(next)
    } finally {
      await dispose(box)
    }
  }, 60_000)

  // External node release spec C4 step 6: a cutover that cannot switch reopens admission and the paused Worker continues in the same daemon.
  it('resumes admission and the paused Worker when the switch fails', async () => {
    const { box, key, view, todo, child, original, runId, respond } = await busyNode({ drainMode: 'turn' })
    try {
      respond()
      await expect.poll(async () => (await box.rpc<RouterStatus>('router.status')).draining, { timeout: 15_000 }).toBe(true)
      // The pointer moves elsewhere while the node drains: the switch must refuse and release the drain.
      writeFileSync(join(root, 'current'), '2.0.7\n')
      writeFileSync(join(root, 'release-1'), '')
      await expect.poll(async () => (await box.rpc<RouterStatus>('router.status')).draining, { timeout: 15_000 }).toBe(false)
      expect(await box.rpc<DaemonStatusResult>('daemon.status')).toMatchObject({
        selfUpdate: { phase: 'failed', error: expect.stringContaining('current version changed') },
      })
      expect(readFileSync(join(root, 'current'), 'utf8')).toBe('2.0.7\n')
      await expect.poll(() => workerCalls().length, { timeout: 15_000 }).toBe(2)
      expect(workerCalls()[1]).toMatchObject({ id: original.id, file: original.file, resumed: true })
      expect((await todo(key)).worker.run_id).toBe(`${runId}-r1`)
      expect(await view(key)).toMatchObject({ status: 'in_progress', meta: { attempts: 1 } })
      expect((await view(key)).meta?.last_failure).toBeUndefined()
      // Only a shutdown request ends this daemon.
      child.kill('SIGTERM')
      expect(await children.get(child)!, stderrOf.get(child)!()).toEqual([0, null])
      expect(readFileSync(join(root, 'current'), 'utf8')).toBe('2.0.7\n')
    } finally {
      await dispose(box)
    }
  }, 60_000)
})
