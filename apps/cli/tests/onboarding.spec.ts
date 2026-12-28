import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { discoverPiModels, inspectPi } from '@wrenyard/daemon/daemon/execution'
import { loadWrenyardServiceConfig } from '@wrenyard/daemon/config'
import { discoverProjects } from '@wrenyard/daemon/core/project/loader'
import { runGit } from '@wrenyard/daemon/core/vcs/git'
import { checkPrerequisites } from '../src/commands/init.mts'
import { runWrenyardCli } from '../src/index.mts'

vi.mock('@wrenyard/daemon/daemon/execution', async original => ({ ...await original<typeof import('@wrenyard/daemon/daemon/execution')>(), inspectPi: vi.fn(), discoverPiModels: vi.fn() }))
vi.mock('@wrenyard/daemon/core/vcs/git', () => ({ runGit: vi.fn() }))

let sandbox: string, workspace: string, config: string, checkout: string

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'onboarding-'))
  workspace = join(sandbox, 'workspace')
  config = join(sandbox, 'config.json')
  checkout = join(sandbox, 'demo')
  vi.stubEnv('WRENYARD_CONFIG_HOME', sandbox)
  vi.stubEnv('WRENYARD_WORKSPACE', undefined)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(inspectPi).mockResolvedValue({ installation: { state: 'installed', version: '1.0', executable: 'pi' } })
  vi.mocked(runGit).mockImplementation(async (_cwd, args) => {
    const outputs: Record<string, string> = {
      '--version': 'git version 2.45', 'rev-parse --show-toplevel': checkout,
      'for-each-ref --format=%(refname:strip=2) refs/heads': 'main\nfeature\nrelease',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/release', 'branch --show-current': 'feature',
    }
    const stdout = outputs[args.join(' ')]
    return { code: stdout ? 0 : 1, stdout: stdout ?? '', stderr: '' }
  })
  vi.stubGlobal('fetch', vi.fn())
  vi.mocked(discoverPiModels).mockResolvedValue({ available: true, status: 'ready', defaultModel: 'openai-codex/gpt-6.2-sol', models: [
    ['openai-codex', 'gpt-6.2-sol'], ['google-ai-ultra', 'gemini-pro'],
  ].map(([provider, model]) => ({ provider, model, id: `${provider}/${model}`, displayName: model, reasoning: true, input: ['text'] })) })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(sandbox, { recursive: true, force: true })
})

describe('wrenyard init', () => {
  it('checks the minimum Node version and reports all missing tools before probing or writing', async () => {
    await expect(checkPrerequisites('24.19.0')).resolves.toMatchObject({ node: '24.19.0' })
    vi.mocked(inspectPi).mockResolvedValue({ installation: { state: 'missing' } })
    vi.mocked(runGit).mockResolvedValue({ code: 1, stdout: '', stderr: '' })
    await expect(checkPrerequisites('24.18.9')).rejects.toThrow(/Node.js >= 24.19.*\nGit unavailable.*\nPi unavailable.*npm install/)
    expect(await runWrenyardCli(['init', '--yes', '--workspace', workspace])).toBe(1)
    expect(discoverPiModels).not.toHaveBeenCalled()
    expect(existsSync(workspace)).toBe(false)
  })

  it.each([
    ['2', 'google-ai-ultra/gemini-pro'],
    ['openai-codex/gpt-6.2-sol', 'openai-codex/gpt-6.2-sol'],
    ['', undefined],
  ])('selects a local OAuth model or follows Pi with input "%s"', async (choice, model) => {
    if (!choice) writeFileSync(config, JSON.stringify({ models: { default: { model: 'old' } } }))
    const input = Object.assign(new PassThrough(), { isTTY: true })
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin)
    const answers = [workspace, choice]
    let output = ''
    vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
      output += String(chunk)
      if (/^(Workspace directory|Provider|API key|Default model ID)/u.test(String(chunk))) {
        queueMicrotask(() => input.write(`${answers.shift()}\r`))
      }
      return true
    })
    expect(await runWrenyardCli(['init'])).toBe(0)
    expect(discoverPiModels).toHaveBeenCalledOnce()
    expect(console.error).toHaveBeenCalledWith('1. openai-codex/gpt-6.2-sol (Pi default)\n2. google-ai-ultra/gemini-pro')
    const saved = JSON.parse(readFileSync(config, 'utf8'))
    expect(saved.workspace.root).toBe(workspace)
    expect(saved.models?.default).toEqual(model ? { model } : undefined)
    expect(saved).not.toHaveProperty('endpoint')
    expect(fetch).not.toHaveBeenCalled()
    expect(output).not.toMatch(/Provider|URL|API key/i)
  })

  it.each(['group/worker', 'magpie/group/worker'])('accepts %s and preserves legacy fields and role settings', async model => {
    vi.mocked(discoverPiModels).mockResolvedValue({ available: true, status: 'ready', models: [{
      provider: 'magpie', model: 'group/worker', id: 'magpie/group/worker', displayName: 'Worker', reasoning: true, input: ['text'],
    }] })
    mkdirSync(workspace)
    writeFileSync(join(workspace, 'AGENTS.md'), 'keep')
    const previous = { endpoint: { url: 'https://example.test' }, models: { worker: { model: 'group/worker' }, default: { model: 'old', vision: true } }, extra: true }
    writeFileSync(config, JSON.stringify(previous))
    expect(await runWrenyardCli(['init', '--yes', '--workspace', workspace, '--model', model])).toBe(0)
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({
      ...previous, workspace: { root: workspace }, models: { ...previous.models, default: { model, vision: true } },
    })
    if (process.platform !== 'win32') expect(statSync(config).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(workspace, 'AGENTS.md'), 'utf8')).toBe('keep')
    expect(statSync(join(workspace, 'MEMORY.md')).isFile()).toBe(true)
    for (const dir of ['projects', 'docs', 'tickets']) expect(statSync(join(workspace, dir)).isDirectory()).toBe(true)
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('wrenyard daemon run'))
    expect(await runWrenyardCli(['init', '--yes'])).toBe(0)
    expect(loadWrenyardServiceConfig(config)).toMatchObject({ workspaceRoot: workspace, models: { default: { model: `pi:${model}` } } })
  })

  it('uses the Pi default without saving credentials or pinning the first model', async () => {
    vi.stubEnv('HOME', sandbox)
    vi.stubEnv('USERPROFILE', sandbox)
    expect(await runWrenyardCli(['init', '--yes'])).toBe(0)
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ workspace: { root: join(sandbox, 'wrenyard-workspace') } })
  })

  it.each(['no_auth', 'probe_failed'] as const)('explains %s before creating a workspace or configuration', async status => {
    vi.mocked(discoverPiModels).mockResolvedValueOnce({ available: false, status, models: [] })
    expect(await runWrenyardCli(['init', '--yes', '--workspace', workspace])).toBe(1)
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/pi auth login openai-codex.*pi auth login google-ai-ultra.*~\/.pi\/agent\/models.json/))
    expect(existsSync(config)).toBe(false)
    expect(existsSync(workspace)).toBe(false)
  })

  it('rejects missing, blank and ambiguous model IDs without changing existing configuration', async () => {
    const previous = JSON.stringify({ models: { default: { model: 'old' } } })
    writeFileSync(config, previous)
    vi.mocked(discoverPiModels).mockResolvedValue({ available: true, status: 'ready', models: ['one', 'two'].map(provider => ({
      provider, model: 'shared', id: `${provider}/shared`, displayName: 'Shared', reasoning: true, input: ['text'],
    })) })
    for (const model of ['missing', ' ', 'shared']) {
      expect(await runWrenyardCli(['init', '--yes', '--workspace', workspace, '--model', model])).toBe(1)
    }
    expect(readFileSync(config, 'utf8')).toBe(previous)
    expect(existsSync(workspace)).toBe(false)
  })
})

describe('wrenyard project add', () => {
  beforeEach(() => {
    mkdirSync(checkout)
    writeFileSync(config, JSON.stringify({ workspace: { root: workspace } }))
  })

  it('discovers a checkout from a subdirectory and writes loadable checks and caches for each stack', async () => {
    const nested = join(checkout, 'src')
    mkdirSync(nested)
    for (const file of ['pnpm-lock.yaml', 'Cargo.toml', 'go.mod', 'pyproject.toml']) writeFileSync(join(checkout, file), '')
    writeFileSync(join(checkout, 'package.json'), JSON.stringify({ scripts: { ci: 'verify' } }))
    expect(await runWrenyardCli(['project', 'add', nested])).toBe(0)
    expect(runGit).toHaveBeenCalledWith(nested, ['rev-parse', '--show-toplevel'])
    const dir = join(workspace, 'projects', 'demo')
    expect(discoverProjects(workspace).get('demo')).toMatchObject({
      file: join(dir, 'demo.wyproj'), config: {
        name: 'demo', hosts: { [hostname()]: checkout }, git: { default_branch: 'release' },
        delivery: { checks: ['pnpm run ci', 'cargo test', 'go test ./...', 'python -m pytest'].map(command => ({ command })) },
        worktree: { prewarm: ['node_modules', 'target', 'vendor', '.venv'] },
      },
    })
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain('demo')
  })

  it('uses the current branch for a local repository without a conventional default', async () => {
    vi.mocked(runGit).mockImplementation(async (_cwd, [cmd]) => {
      const stdout = cmd === 'rev-parse' ? checkout : cmd === 'symbolic-ref' ? '' : 'trunk'
      return { code: stdout ? 0 : 1, stdout, stderr: '' }
    })
    expect(await runWrenyardCli(['project', 'add', checkout])).toBe(0)
    expect(discoverProjects(workspace).get('demo')?.config.git).toMatchObject({ default_branch: 'trunk' })
  })

  it('defaults to cwd, honors overrides, and refuses to overwrite a registration', async () => {
    writeFileSync(join(checkout, 'Cargo.toml'), '')
    const args = ['project', 'add', '--name', 'service', '--pool', '3', '--branch', 'feature']
    const command = 'echo "check: #1"'
    expect(await runWrenyardCli([...args, '--ci', command, '--ci', 'cargo check'])).toBe(0)
    expect(runGit).toHaveBeenCalledWith(process.cwd(), ['rev-parse', '--show-toplevel'])
    expect(await runWrenyardCli(args)).toBe(1)
    expect(discoverProjects(workspace, true).get('service')?.config).toMatchObject({
      git: { default_branch: 'feature' }, worktree: { pool: 3, prewarm: ['target'] }, delivery: { checks: [{ command }, { command: 'cargo check' }] },
    })
  })

  it('rejects unsafe names, invalid settings and non-repositories before writing', async () => {
    for (const flags of [['--name', '../outside'], ['--name', 'NUL'], ['--branch', 'unknown'], ['--pool', '17'], ['--ci', ' ']]) {
      expect(await runWrenyardCli(['project', 'add', ...flags])).toBe(1)
    }
    vi.mocked(runGit).mockResolvedValue({ code: 128, stdout: '', stderr: '' })
    expect(await runWrenyardCli(['project', 'add'])).toBe(1)
    expect(existsSync(workspace)).toBe(false)
  })
})
