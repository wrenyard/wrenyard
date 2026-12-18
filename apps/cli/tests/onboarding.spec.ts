import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inspectPi } from '@wrenyard/client-pi'
import { loadWrenyardServiceConfig } from '@wrenyard/daemon/config'
import { discoverProjects } from '@wrenyard/daemon/core/project/loader'
import { runGitSync } from '@wrenyard/daemon/core/vcs/git'
import { checkPrerequisites } from '../src/commands/init.mts'
import { runWrenyardCli } from '../src/index.mts'

vi.mock('@wrenyard/client-pi', () => ({ inspectPi: vi.fn() }))
vi.mock('@wrenyard/daemon/core/vcs/git', () => {
  const git = vi.fn()
  return { runGit: git, runGitSync: git }
})

let sandbox: string, workspace: string, config: string, checkout: string
const request = vi.fn<typeof fetch>()
const key = 'example-credential'

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'onboarding-'))
  workspace = join(sandbox, 'workspace')
  config = join(sandbox, 'config.json')
  checkout = join(sandbox, 'demo')
  vi.stubEnv('WRENYARD_CONFIG_HOME', sandbox)
  vi.stubEnv('WRENYARD_WORKSPACE', undefined)
  vi.stubEnv('WRENYARD_ENDPOINT_TOKEN', undefined)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(inspectPi).mockResolvedValue({ installation: { state: 'installed', version: '1.0', executable: 'pi' } })
  vi.mocked(runGitSync).mockImplementation((_cwd, args) => {
    const outputs: Record<string, string> = {
      '--version': 'git version 2.45', 'rev-parse --show-toplevel': checkout,
      'for-each-ref --format=%(refname:strip=2) refs/heads': 'main\nfeature\nrelease',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/release', 'branch --show-current': 'feature',
    }
    const stdout = outputs[args.join(' ')]
    return { code: stdout ? 0 : 1, stdout: stdout ?? '', stderr: '' }
  })
  request.mockImplementation(async () => Response.json({ data: [{ id: 'one' }, { id: 'two' }] }))
  vi.stubGlobal('fetch', request)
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
    vi.mocked(runGitSync).mockReturnValue({ code: 1, stdout: '', stderr: '' })
    await expect(checkPrerequisites('24.18.9')).rejects.toThrow(/Node.js >= 24.19.*\nGit unavailable.*\nPi unavailable.*npm install/)
    expect(await runWrenyardCli(['init', '--yes', '--workspace', workspace, '--endpoint-url', 'Ollama'])).toBe(1)
    expect(request).not.toHaveBeenCalled()
    expect(existsSync(workspace)).toBe(false)
  })

  it('interactively selects a model and hides the API key', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true })
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin)
    const answers = [workspace, 'Anthropic', key, '2']
    let output = ''
    vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
      output += String(chunk)
      if (/^(Workspace directory|Provider|API key|Default model ID)/u.test(String(chunk))) {
        queueMicrotask(() => input.write(`${answers.shift()}\r`))
      }
      return true
    })
    expect(await runWrenyardCli(['init'])).toBe(0)
    expect(request).toHaveBeenCalledWith('https://api.anthropic.com/v1/models', expect.objectContaining({
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    }))
    expect(loadWrenyardServiceConfig(config)).toMatchObject({ workspaceRoot: workspace, models: { default: { model: 'two' } } })
    expect(output).not.toContain(key)
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain(key)
  })

  it('probes a custom endpoint, writes private config and preserves existing instructions and role settings', async () => {
    mkdirSync(workspace)
    writeFileSync(join(workspace, 'AGENTS.md'), 'keep')
    writeFileSync(config, JSON.stringify({ models: { worker: { model: 'one' } }, extra: true }))
    const url = 'https://models.example.org/v1'
    vi.stubEnv('WRENYARD_ENDPOINT_TOKEN', key)
    expect(await runWrenyardCli(['init', '--yes', '--workspace', workspace, '--endpoint-url', `${url}/`, '--model', 'two'])).toBe(0)
    vi.stubEnv('WRENYARD_ENDPOINT_TOKEN', undefined)
    expect(request).toHaveBeenCalledWith(`${url}/models`, expect.objectContaining({ headers: { Authorization: `Bearer ${key}` } }))
    expect(loadWrenyardServiceConfig(config)).toMatchObject({
      workspaceRoot: workspace, endpoint: { url, token: key }, models: { default: { model: 'two' }, worker: { model: 'one' } },
    })
    if (process.platform !== 'win32') expect(statSync(config).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(config, 'utf8')).extra).toBe(true)
    expect(readFileSync(join(workspace, 'AGENTS.md'), 'utf8')).toBe('keep')
    expect(statSync(join(workspace, 'MEMORY.md')).isFile()).toBe(true)
    for (const dir of ['projects', 'docs', 'tickets']) expect(statSync(join(workspace, dir)).isDirectory()).toBe(true)
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('wrenyard daemon run'))
    expect(await runWrenyardCli(['init', '--yes'])).toBe(0)
    expect(loadWrenyardServiceConfig(config)).toMatchObject({ workspaceRoot: workspace, models: { default: { model: 'two' } } })
  })

  it.each([
    ['OpenRouter', 'https://openrouter.ai/api/v1'], ['OpenAI', 'https://api.openai.com/v1'], ['Ollama', 'http://localhost:11434/v1'],
  ])('uses the %s preset and the default workspace', async (preset, url) => {
    vi.stubEnv('HOME', sandbox)
    vi.stubEnv('USERPROFILE', sandbox)
    if (preset !== 'Ollama') vi.stubEnv('WRENYARD_ENDPOINT_TOKEN', key)
    expect(await runWrenyardCli(['init', '--yes', '--endpoint-url', preset])).toBe(0)
    expect(loadWrenyardServiceConfig(config)).toMatchObject({ workspaceRoot: join(sandbox, 'wrenyard-workspace'), endpoint: { url }, models: { default: { model: 'one' } } })
  })

  it('does not forward saved tokens to a different host or save a failed probe or invalid choice', async () => {
    vi.stubEnv('WRENYARD_ENDPOINT_TOKEN', key)
    expect(await runWrenyardCli(['init', '--yes'])).toBe(1)
    vi.stubEnv('WRENYARD_ENDPOINT_TOKEN', undefined)
    expect(request).not.toHaveBeenCalled()
    const previous = JSON.stringify({ endpoint: { url: 'https://models.example.org/v1', token: key } })
    writeFileSync(config, previous)
    const args = ['init', '--yes', '--workspace', workspace, '--endpoint-url', 'OpenAI']
    expect(await runWrenyardCli(args)).toBe(1)
    expect(request).not.toHaveBeenCalled()
    vi.stubEnv('WRENYARD_ENDPOINT_TOKEN', 'replacement')
    request.mockResolvedValueOnce(new Response(key, { status: 401 }))
    expect(await runWrenyardCli(args)).toBe(1)
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('401'))
    expect(await runWrenyardCli([...args, '--model', 'missing'])).toBe(1)
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(key)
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
    expect(runGitSync).toHaveBeenCalledWith(nested, ['rev-parse', '--show-toplevel'])
    const dir = join(workspace, 'projects', 'demo')
    expect(discoverProjects(workspace).get('demo')).toMatchObject({
      file: join(dir, 'demo.wyproj'), config: {
        name: 'demo', hosts: { [hostname()]: checkout }, git: { default_branch: 'release' },
        automation: { ci: ['pnpm run ci', 'cargo test', 'go test ./...', 'python -m pytest'].map(command => ({ command })) },
        worktree: { prewarm: ['node_modules', 'target', 'vendor', '.venv'] },
      },
    })
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain('demo')
  })

  it('uses the current branch for a local repository without a conventional default', async () => {
    vi.mocked(runGitSync).mockImplementation((_cwd, [cmd]) => {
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
    expect(runGitSync).toHaveBeenCalledWith(process.cwd(), ['rev-parse', '--show-toplevel'])
    expect(await runWrenyardCli(args)).toBe(1)
    expect(discoverProjects(workspace, true).get('service')?.config).toMatchObject({
      git: { default_branch: 'feature' }, worktree: { pool: 3, prewarm: ['target'] }, automation: { ci: [{ command }, { command: 'cargo check' }] },
    })
  })

  it('rejects unsafe names, invalid settings and non-repositories before writing', async () => {
    for (const flags of [['--name', '../outside'], ['--name', 'NUL'], ['--branch', 'unknown'], ['--pool', '17'], ['--ci', ' ']]) {
      expect(await runWrenyardCli(['project', 'add', ...flags])).toBe(1)
    }
    vi.mocked(runGitSync).mockReturnValue({ code: 128, stdout: '', stderr: '' })
    expect(await runWrenyardCli(['project', 'add'])).toBe(1)
    expect(existsSync(workspace)).toBe(false)
  })
})
