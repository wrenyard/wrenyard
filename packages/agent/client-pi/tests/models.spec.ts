import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listPiModels, parsePiListModelsOutput } from '../src/index.ts'

const header = 'provider       model         context  max-out  thinking  images'
const table = [
  header,
  'openai-codex   gpt-6.2-sol   200K     32K      yes       yes',
  'google-ai-ultra  gemini-pro  1M       65536    yes       no',
  'anthropic      sample        128000   8K       no        yes',
  'magpie         group/worker  -        unknown  no        no',
].join('\r\n')

it('parses OAuth, API key and custom models with their advertised limits and capabilities', () => {
  expect(parsePiListModelsOutput(table)).toStrictEqual([
    {
      id: 'openai-codex/gpt-6.2-sol', displayName: 'openai-codex/gpt-6.2-sol', provider: 'openai-codex', model: 'gpt-6.2-sol',
      contextWindow: 200_000, maxOutputTokens: 32_000, reasoning: true, input: ['text', 'image'],
    },
    {
      id: 'google-ai-ultra/gemini-pro', displayName: 'google-ai-ultra/gemini-pro', provider: 'google-ai-ultra', model: 'gemini-pro',
      contextWindow: 1_000_000, maxOutputTokens: 65_536, reasoning: true, input: ['text'],
    },
    {
      id: 'anthropic/sample', displayName: 'anthropic/sample', provider: 'anthropic', model: 'sample',
      contextWindow: 128_000, maxOutputTokens: 8_000, reasoning: false, input: ['text', 'image'],
    },
    {
      id: 'magpie/group/worker', displayName: 'magpie/group/worker', provider: 'magpie', model: 'group/worker',
      reasoning: false, input: ['text'],
    },
  ])
})

describe('listPiModels', () => {
  let home: string
  let env: NodeJS.ProcessEnv

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pi-models-'))
    env = { HOME: home, WRENYARD_PI_BIN: await realpath(process.execPath), PATH: '' }
  })
  afterEach(() => rm(home, { recursive: true, force: true }))

  it('runs only --list-models with the host environment and reads the selected agent settings', async () => {
    const dir = join(home, 'custom')
    await mkdir(dir)
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ defaultProvider: 'magpie', defaultModel: 'group/worker' }))
    env.PI_CODING_AGENT_DIR = dir
    const run = vi.fn(async () => table)
    const result = await listPiModels({ env, run })
    expect(run).toHaveBeenCalledExactlyOnceWith(env.WRENYARD_PI_BIN, ['--list-models'], { env, timeout: 15_000 })
    expect(result).toEqual({ available: true, status: 'ready', models: parsePiListModelsOutput(table), defaultModel: 'magpie/group/worker' })
  })

  it('uses the home profile by default and tolerates malformed settings', async () => {
    const dir = join(home, '.pi', 'agent')
    await mkdir(dir, { recursive: true })
    const settings = join(dir, 'settings.json')
    await writeFile(settings, JSON.stringify({ defaultProvider: 'anthropic', defaultModel: 'sample' }))
    const run = async () => table
    expect((await listPiModels({ env, run })).defaultModel).toBe('anthropic/sample')
    await writeFile(settings, '{')
    expect(await listPiModels({ env, run })).toStrictEqual({ available: true, status: 'ready', models: parsePiListModelsOutput(table) })
  })

  it('reports missing Pi without running a command', async () => {
    const run = vi.fn()
    const result = await listPiModels({ env: { HOME: home, PATH: '' }, execPath: join(home, 'node'), run })
    expect(run).not.toHaveBeenCalled()
    expect(result).toEqual({ available: false, status: 'pi_missing', models: [] })
  })

  it.each(['No models available. Set an API key.', header, ''])('reports no authentication for %j', async stdout => {
    expect(await listPiModels({ env, run: async () => stdout })).toEqual({ available: false, status: 'no_auth', models: [] })
  })

  it.each([
    [{ code: 1, stderr: 'No models available.' }, 'no_auth'],
    [{ code: 1, stderr: 'command failed' }, 'probe_failed'],
    [{ killed: true, signal: 'SIGKILL', stdout: table }, 'probe_failed'],
  ] as const)('handles command failure %j', async (failure, status) => {
    const run = vi.fn().mockRejectedValue(failure)
    expect(await listPiModels({ env, run, timeoutMs: 100 })).toEqual({ available: false, status, models: [] })
    expect(run).toHaveBeenCalledWith(env.WRENYARD_PI_BIN, ['--list-models'], { env, timeout: 100 })
  })
})
