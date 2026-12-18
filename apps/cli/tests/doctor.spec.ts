import { accessSync, mkdirSync, mkdtempSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { handleDoctor } from '../src/commands/doctor.mts'

const { connect, git } = vi.hoisted(() => ({ connect: vi.fn(), git: vi.fn() }))
vi.mock('@wrenyard/daemon/control/ipc-client', () => ({ connectIpcWrenyardClient: connect }))
vi.mock('@wrenyard/daemon/core/vcs/git', () => ({ runGitSync: git }))
vi.mock('@wrenyard/client-pi', () => ({ inspectPi: async () => ({ installation: { version: '1.0', executable: 'pi' } }) }))
vi.mock('@wrenyard/daemon/core/router/evidence-programs', () => ({ checkEvidencePrograms: async () => ({ ffmpeg: true, ffprobe: true }) }))
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), execFileSync: vi.fn() }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, accessSync: vi.fn(fs.accessSync), statfsSync: vi.fn() }
})

let root: string, workspace: string, config: string, checkout: string
const endpoint = { url: 'https://models.example.test/v1/', token: 'private-test-value' }
const fetchModels = vi.fn()
const output = vi.fn()
const status = { ok: true, idle: true, shutting_down: false, activeExecutionCount: 0 }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'doctor-'))
  workspace = join(root, 'workspace')
  config = join(root, 'config.json')
  checkout = join(root, 'checkout')
  mkdirSync(join(workspace, 'projects'), { recursive: true })
  mkdirSync(join(checkout, '.git'), { recursive: true })
  writeFileSync(config, JSON.stringify({ workspace: { root: 'workspace' }, endpoint, models: { default: { model: 'sample' } } }))
  writeFileSync(join(workspace, 'projects', 'demo.wyproj'), JSON.stringify({ name: 'demo', description: 'Local Git', git: {}, hosts: { [hostname()]: checkout } }))
  vi.stubEnv('WRENYARD_WORKSPACE', undefined)
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  vi.stubGlobal('fetch', fetchModels.mockResolvedValue(Response.json({ data: [{ id: 'sample' }] })))
  vi.spyOn(console, 'log').mockImplementation(output)
  vi.mocked(statfsSync).mockReturnValue({ bavail: 20, bsize: 1024 ** 3 } as ReturnType<typeof statfsSync>)
  connect.mockResolvedValue({ close() {}, health: { ping: async () => ({ ok: true }) }, daemon: { status: async () => status } })
  git.mockImplementation((path: string, args: string[]) => ({ code: 0, stdout: args[0] === 'rev-parse' ? path : 'wrenyard/branch' }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  rmSync(root, { recursive: true, force: true })
})

async function report(code: number) {
  expect(await handleDoctor(['--config', config, '--json'])).toBe(code)
  expect(output).toHaveBeenCalledOnce()
  const text = output.mock.calls[0][0]
  expect(text).not.toContain(endpoint.token)
  return JSON.parse(text)
}

it('checks the configured workspace and endpoint, including local-only Git and exactly 20 GB', async () => {
  expect(await report(0)).toMatchObject({ ok: true, workspace, workspace_check: { ok: true },
    endpoint: { ok: true }, models: { ok: true, available: ['sample'] }, daemon: { ok: true, running: true },
    disk: { ok: true, diskFreeGB: 20 }, projects: { ok: true, count: 1, unmerged_managed_branches: 1 } })
  expect(statfsSync).toHaveBeenCalledWith(root)
  expect(fetchModels).toHaveBeenCalledWith(`${endpoint.url}models`, expect.objectContaining({ headers: { Authorization: `Bearer ${endpoint.token}` } }))
})

it('points an unconfigured workspace to initialization and registration', async () => {
  writeFileSync(config, JSON.stringify({ endpoint }))
  expect(await report(1)).toMatchObject({ workspace_check: { ok: false, fix: expect.stringContaining('wrenyard init --config') },
    projects: { count: 0, ok: false, fix: expect.stringContaining('wrenyard project add . --config') } })
})

it('rejects a nested Git directory and excludes credentials echoed as model IDs', async () => {
  git.mockReturnValueOnce({ code: 0, stdout: 'common-dir\nnested/\n' })
  fetchModels.mockResolvedValue(Response.json({ data: [{ id: endpoint.token }, { id: 'sample' }] }))
  expect(await report(1)).toMatchObject({ models: { ok: true, available: ['sample'] },
    projects: { ok: false, issues: [{ name: 'demo', path: checkout, error: 'not a Git checkout root', fix: expect.stringContaining('demo.wyproj') }] } })
})

it('reports independent failures and remedies when the daemon is offline', async () => {
  connect.mockRejectedValue(new Error('offline'))
  vi.mocked(accessSync).mockImplementationOnce(() => { throw new Error('EACCES') })
  writeFileSync(join(workspace, 'projects', 'bad.wyproj'), JSON.stringify({ name: 'bad', description: 'Moved', git: {}, hosts: { [hostname()]: join(root, 'gone') } }))
  fetchModels.mockResolvedValue(Response.json({ error: endpoint.token }, { status: 401 }))
  expect(await report(1)).toMatchObject({ ok: false, workspace_check: { ok: false, error: 'EACCES', fix: expect.stringContaining('workspace.root') },
    daemon: { ok: false, running: false, fix: expect.stringContaining('wrenyard daemon run --config') },
    endpoint: { ok: false, error: 'HTTP 401', fix: expect.stringContaining('endpoint.token') }, models: { skipped: true },
    projects: { ok: false, issues: [{ name: 'bad', fix: expect.stringContaining('bad.wyproj') }] } })
})

it.each([
  { data: [], error: 'No usable models returned' },
  { data: [{ id: 'other' }], error: 'Unavailable model selections: default' },
])('distinguishes a reachable endpoint from unusable models: $error', async ({ data, error }) => {
  fetchModels.mockResolvedValue(Response.json({ data }))
  expect(await report(1)).toMatchObject({ endpoint: { ok: true }, models: { ok: false, error, fix: expect.any(String) } })
})

it('reports admission pressure even when the daemon responds and disk space is sufficient', async () => {
  const admission = { zone: 'brake', reason: 'cpu', diskFreeGB: 20, memUsedPct: 40, cpuBusyPct: 86 }
  connect.mockResolvedValue({ close() {}, health: { ping: async () => ({ ok: true }) }, daemon: { status: async () => ({ ...status, admission }) } })
  expect(await report(1)).toMatchObject({ daemon: { ok: true }, disk: { ok: true },
    admission: { ...admission, ok: false, fix: expect.stringContaining('wrenyard router status') } })
})

it('prints the low disk warning and a cleanup command without rounding up to the threshold', async () => {
  vi.mocked(statfsSync).mockReturnValue({ bavail: 20 * 1024 - 1, bsize: 1024 ** 2 } as ReturnType<typeof statfsSync>)
  expect(await handleDoctor(['--config', config])).toBe(1)
  expect(output.mock.calls.flat().join('\n')).toMatch(/WARNING.*19\.9 GB.*Below 20 GB.*paused.*\n.*wrenyard storage preview/)
})
