import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { runGit } from '../lib/core/vcs/git.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { registerProject } from './worktree-git-fixture.ts'

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile) }
})
vi.mock('../lib/core/vcs/git.mts', () => ({
  runGit: vi.fn(),
  runGitSync: () => { throw new Error('Unexpected synchronous Git call') },
}))

const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const project = 'sample'
const id = 'abcdef01'
const branch = `wrenyard/${id}`
const base = 'a'.repeat(40)
const candidate = 'b'.repeat(40)
const newer = 'c'.repeat(40)
let root: string
let checkout: string
let path: string
let service: TicketRouterService
let rpc: RpcRouter

function call<M extends WrenyardMethod>(method: M, params: MethodParams<M>) {
  return rpc.invoke(method, params) as Promise<MethodResult<M>>
}

function gate() {
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const released = new Promise<void>(resolve => { release = resolve })
  return { entered, release, async wait() { enter(); await released } }
}

beforeEach(async ({ onTestFinished }) => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'router-responsive-')))
  const workspace = join(root, 'workspace')
  const state = join(root, 'state')
  checkout = join(root, 'checkout')
  path = join(state, 'worktrees', id)
  const metadata = join(state, 'worktrees', WORKTREE_METADATA_DIR)
  await Promise.all([mkdir(metadata, { recursive: true }), mkdir(path, { recursive: true }), mkdir(join(checkout, '.git'), { recursive: true })])
  await writeFile(join(metadata, `${id}.json`), JSON.stringify({ id, project, path }))
  registerProject(workspace, project, checkout, { git: { default_branch: 'main' } })
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, envName: 'fixture', models: { default: { model: 'fixture/model' } } }, { configDir: workspace })
  const budget = await fixedBudget()
  const runtime = new PiRuntimeService({ readConfig: config })
  service = new TicketRouterService(workspace, config, budget, runtime)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, config)
  onTestFinished(async () => {
    await service.stop()
    await runtime.shutdown()
    await budget.close()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
})

afterEach(() => vi.resetAllMocks())

const success = (stdout = '') => ({ code: 0, stdout, stderr: '' })
const status = () => call('router.status', {})

it('answers status and ticket reads before a tick finishes scanning a todo file', async () => {
  const { key } = await call('ticket.create', { title: 'Track the release', type: 'story' })
  const dir = service.engine.state.todosDir
  const name = join(dir, `${id}.json`)
  await mkdir(dir, { recursive: true })
  await writeFile(name, JSON.stringify({ id, status: 'done', ticket_key: key, worker: { result_file: join(root, 'result') } }))
  const scan = gate()
  vi.mocked(readFile).mockImplementation(async (file, options) => {
    if (file === name) await scan.wait()
    return fs.readFile(file, options)
  })
  vi.mocked(runGit).mockImplementation(async (_cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'list') return success()
    throw new Error(`Unexpected Git command: ${args.join(' ')}`)
  })
  const tick = call('router.tick', {})
  try {
    await Promise.race([scan.entered, tick.then(() => { throw new Error('Tick finished without reading the todo.') })])
    await expect(status()).resolves.toMatchObject({ active: 0, heartbeat: null })
    await expect(call('ticket.get', { key })).resolves.toMatchObject({ key, status: 'backlog' })
  } finally {
    scan.release()
    await tick
  }
  await expect(status()).resolves.toMatchObject({ heartbeat: expect.any(String) })
})

it.each(['intent', 'HEAD'] as const)('rejects a delivery when its %s changes during a Git probe', async changed => {
  const { key } = await call('ticket.create', { project, title: 'Deliver the reviewed change' })
  await call('ticket.update', { key, worktree_id: id })
  await call('ticket.transition', { key, to: 'in_progress' })
  await call('ticket.transition', { key, to: 'in_review' })
  const probe = gate()
  let head = candidate
  let paused = false
  vi.mocked(runGit).mockImplementation(async (cwd, args) => {
    switch (args[0]) {
      case 'rev-parse':
        if (args.includes('--show-toplevel')) return success(checkout)
        if (args.includes('--git-common-dir')) return success(join(checkout, '.git'))
        if (args[1] === 'HEAD') return success(head)
        break
      case 'for-each-ref': return success(`refs/heads/main\0${base}\0${checkout}\0`)
      case 'branch': return success(cwd === path ? branch : 'main')
      case 'merge-base': return { code: 1, stdout: '', stderr: '' }
      case '--no-replace-objects': return success()
      case '--no-optional-locks':
        if (cwd === path && !paused) {
          paused = true
          await probe.wait()
        }
        return success()
    }
    throw new Error(`Unexpected Git command: ${args.join(' ')}`)
  })

  const delivery = call('ticket.deliver', { key, commit: candidate }).catch(error => error)
  try {
    await Promise.race([probe.entered, delivery.then(result => { throw new Error('Delivery finished before the Git probe.', { cause: result }) })])
    expect(await service.engine.state.tryDeliveryLock(project)).toBeNull()
    await expect(status()).resolves.toMatchObject({ active: 0 })
    await expect(call('ticket.get', { key })).resolves.toMatchObject({ status: 'in_review' })
    if (changed === 'intent') await call('ticket.update', { key, description: 'Review the adjusted requirements.' })
    else head = newer
  } finally { probe.release() }
  expect(await delivery).toMatchObject({ data: { code: 'candidate_changed' } })
  await expect(call('ticket.get', { key })).resolves.toMatchObject({ status: 'in_review', meta: { worktree_id: id } })
  const released = await service.engine.state.tryDeliveryLock(project)
  expect(released).not.toBeNull()
  await released?.release()
})
