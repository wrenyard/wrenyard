import { accessSync, mkdirSync, mkdtempSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { handleDoctor } from '../src/commands/doctor.mts'

const { connect, git } = vi.hoisted(() => ({ connect: vi.fn(), git: vi.fn() }))
vi.mock('@wrenyard/daemon/control/ipc-client', () => ({ connectIpcWrenyardClient: connect }))
vi.mock('@wrenyard/daemon/core/vcs/git', () => ({ runGit: git }))
vi.mock('@wrenyard/daemon/daemon/execution', async original => ({ ...await original<typeof import('@wrenyard/daemon/daemon/execution')>(), discoverPiModels: () => probe(), inspectPi: async () => ({ installation: { version: '1.0', executable: 'pi' } }) }))
vi.mock('@wrenyard/daemon/core/router/evidence-programs', () => ({ checkEvidencePrograms: async () => ({ ffmpeg: true, ffprobe: true }) }))
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), execFileSync: vi.fn() }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, accessSync: vi.fn(fs.accessSync), statfsSync: vi.fn() }
})

let root: string, workspace: string, config: string, checkout: string
const endpoint = { url: 'https://models.example.test/v1/', token: 'private-test-value' }
const probe = vi.fn()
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
  vi.stubGlobal('fetch', vi.fn())
  probe.mockResolvedValue({ status: 'ready', models: [{ id: 'example/sample', model: 'sample' }] })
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
  expect(fetch).not.toHaveBeenCalled()
  return JSON.parse(text)
}

it('checks the configured workspace and local Pi, including local-only Git and exactly 20 GB', async () => {
  expect(await report(0)).toMatchObject({ ok: true, workspace, workspace_check: { ok: true },
    models: { ok: true, available: ['example/sample'] }, daemon: { ok: true, running: true },
    disk: { ok: true, diskFreeGB: 20 }, projects: { ok: true, count: 1, unmerged_managed_branches: 1 } })
  expect(statfsSync).toHaveBeenCalledWith(root)
  expect(probe).toHaveBeenCalledOnce()
})

it('matches qualified OAuth IDs and unique Magpie routes across role slots without a gateway', async () => {
  const models = { default: { model: 'openai-codex/gpt-6.2-sol' }, worker: { model: 'group/worker' }, reviewer: { model: 'magpie/group/reviewer' } }
  writeFileSync(config, JSON.stringify({ workspace: { root: workspace }, models }))
  probe.mockResolvedValue({ status: 'ready', models: [
    { id: 'openai-codex/gpt-6.2-sol', model: 'gpt-6.2-sol' },
    { id: 'magpie/group/worker', model: 'group/worker' },
    { id: 'magpie/group/reviewer', model: 'group/reviewer' },
  ] })
  const result = await report(0)
  expect(result.models).toEqual({ ok: true, available: ['openai-codex/gpt-6.2-sol', 'magpie/group/worker', 'magpie/group/reviewer'] })
  expect(result).not.toHaveProperty('endpoint')
})

it('points an unconfigured workspace to initialization and registration', async () => {
  writeFileSync(config, JSON.stringify({ endpoint }))
  expect(await report(1)).toMatchObject({ workspace_check: { ok: false, fix: expect.stringContaining('wrenyard init --config') },
    projects: { count: 0, ok: false, fix: expect.stringContaining('wrenyard project add . --config') } })
})

it('rejects a nested Git directory independently of model availability', async () => {
  git.mockReturnValueOnce({ code: 0, stdout: 'common-dir\nnested/\n' })
  expect(await report(1)).toMatchObject({ models: { ok: true, available: ['example/sample'] },
    projects: { ok: false, issues: [{ name: 'demo', path: checkout, error: 'not a Git checkout root', fix: expect.stringContaining('demo.wyproj') }] } })
})

it('reports independent failures and remedies when the daemon is offline', async () => {
  connect.mockRejectedValue(new Error('offline'))
  vi.mocked(accessSync).mockImplementationOnce(() => { throw new Error('EACCES') })
  writeFileSync(join(workspace, 'projects', 'bad.wyproj'), JSON.stringify({ name: 'bad', description: 'Moved', git: {}, hosts: { [hostname()]: join(root, 'gone') } }))
  probe.mockResolvedValue({ status: 'no_auth', models: [] })
  expect(await report(1)).toMatchObject({ ok: false, workspace_check: { ok: false, error: 'EACCES', fix: expect.stringContaining('workspace.root') },
    daemon: { ok: false, running: false, fix: expect.stringContaining('wrenyard daemon run --config') },
    models: { ok: false, fix: expect.stringContaining('pi auth login') },
    projects: { ok: false, issues: [{ name: 'bad', fix: expect.stringContaining('bad.wyproj') }] } })
})

it('reports failed Pi discovery and how to check the provider configuration', async () => {
  probe.mockResolvedValue({ status: 'probe_failed', models: [] })
  expect(await report(1)).toMatchObject({ models: { ok: false, error: 'pi --list-models failed',
    fix: expect.stringContaining('~/.pi/agent/models.json') } })
})

it.each([
  { data: [{ id: 'example/other', model: 'other' }] },
  { data: [{ id: 'one/sample', model: 'sample' }, { id: 'two/sample', model: 'sample' }] },
])('flags missing and ambiguous Pi selections', async ({ data }) => {
  writeFileSync(config, JSON.stringify({ workspace: { root: workspace }, models: { worker: { model: 'sample' }, bots: { model: 'unknown' } } }))
  probe.mockResolvedValue({ status: 'ready', models: data })
  expect(await report(1)).toMatchObject({ models: { ok: false, error: 'Unavailable model selections: worker, bots', fix: expect.stringContaining('pi auth login') } })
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
