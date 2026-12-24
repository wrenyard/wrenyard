import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveRoleLaunchModel } from '../lib/config/index.mts'
import type { WrenyardModelsConfig } from '../lib/config/types.mts'
import { teardownDaemonResources } from '../lib/daemon/daemon.mts'
import type { ResourceBudgetManager } from '../lib/core/resources/budget-manager.mts'
import {
    PiRuntimeError,
    PiRuntimeService,
    resolvePiExecutable,
    settlePiRun,
    shouldCleanupWorktree,
    type PiLaunchSpec
} from '../lib/daemon/execution/pi-runtime-service.mts'
import { workerCompactionExtension } from '../lib/daemon/execution/worker-compaction.mts'
import { installFakePi } from './fake-pi.ts'

// Source for every case below: Wrenyard V2 Spec 01, Feature 1 (unified PiRuntimeService).

let dir: string
let fakePi: string
let argvLog: string
let grandchildPidFile: string
const services: PiRuntimeService[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pi-runtime-'))
  // A JS entry is started through Node on Windows, as the npm pi.cmd shim resolves, so the
  // Windows command line measured below carries both paths.
  fakePi = join(dir, 'pi entry.cjs')
  renameSync(installFakePi(dir), fakePi)
  argvLog = join(dir, 'argv.jsonl')
  grandchildPidFile = join(dir, 'grandchild.pid')
})

afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.shutdown()))
  rmSync(dir, { recursive: true, force: true })
})

/** A runtime on the fake pi. `sessions` makes the fake keep session files under an isolated agent directory, as pi does under the home directory. */
function service(models: WrenyardModelsConfig, budget?: ResourceBudgetManager, sessions = false): PiRuntimeService {
  const created = new PiRuntimeService({
    readConfig: () => ({ models }),
    ...(budget ? { budget } : {}),
    env: { ...process.env, FAKE_PI_ARGV_LOG: argvLog, FAKE_PI_CHILD_PID: grandchildPidFile, ...(sessions && { FAKE_PI_SESSIONS: '1', PI_CODING_AGENT_DIR: join(dir, 'pi-agent') }) },
    resolveExecutable: async () => fakePi,
  })
  services.push(created)
  return created
}

function spec(overrides: Partial<PiLaunchSpec> = {}): PiLaunchSpec {
  return {
    runId: 'run-1',
    role: 'worker',
    cwd: dir,
    prompt: 'Implement the ticket; keep $(this) and `that` literal',
    resultFilePath: join(dir, 'run', 'result.json'),
    ...overrides,
  }
}

function invocations(): string[][] {
  if (!existsSync(argvLog)) return []
  return readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[])
}

describe('PiRuntimeService launch', () => {

  it('rejects a relative result file path before anything spawns', async () => {
    const runtime = service({ worker: { model: 'ok/worker', reasoningEffort: 'high' } })
    await expect(runtime.launch(spec({ resultFilePath: 'result.json' }))).rejects.toBeInstanceOf(PiRuntimeError)
    expect(invocations()).toEqual([])
  })
})

describe('role launch model resolution', () => {
  const models: WrenyardModelsConfig = {
    default: { model: 'default-model', reasoningEffort: 'high' },
    worker: { model: 'worker-model', reasoningEffort: 'xhigh' },
  }

  it('launches a configured role slot on its own model', () => {
    expect(resolveRoleLaunchModel({ models }, 'worker')).toEqual({ model: 'worker-model', reasoningEffort: 'xhigh' })
  })

  it('runs an unconfigured role on models.default', () => {
    expect(resolveRoleLaunchModel({ models }, 'bots')).toEqual({ model: 'default-model', reasoningEffort: 'medium' })
  })

  it('applies an effort-only override to the role model', () => {
    expect(resolveRoleLaunchModel({ models }, 'worker', { reasoningEffort: 'low' })).toEqual({ model: 'worker-model', reasoningEffort: 'low' })
  })
})

describe('pi executable resolution', () => {
  it('prefers WRENYARD_PI_BIN over PATH', async () => {
    expect(await resolvePiExecutable({ WRENYARD_PI_BIN: fakePi, PATH: '' })).toBe(await import('node:fs').then(fs => fs.realpathSync(fakePi)))
  })

  it('fails with pi_binary_missing when no pi can be found', async () => {
    await expect(resolvePiExecutable({ PATH: join(dir, 'missing') })).rejects.toMatchObject({ code: 'pi_binary_missing' })
  })
})

describe('daemon shutdown', () => {

  it('refuses new launches after shutdown', async () => {
    const runtime = service({ worker: { model: 'ok/worker', reasoningEffort: 'high' } })
    await teardownDaemonResources({ piRuntime: runtime })
    await expect(runtime.launch(spec())).rejects.toMatchObject({ code: 'pi_runtime_closed' })
    expect(invocations()).toEqual([])
  })
})

describe('worktree cleanup policy', () => {
  const base = { role: 'worker' as const, owner: { kind: 'worker' as const, ref: 'todo' } }

  it('only enables cleanup for explicitly marked worktree Workers', () => {
    expect(shouldCleanupWorktree({ ...base, worktreePath: '/trees/job-1' })).toBe(true)
    expect(shouldCleanupWorktree({ ...base, worktreePath: undefined })).toBe(false)
    expect(shouldCleanupWorktree({ role: 'reviewer', owner: { kind: 'reviewer', ref: 'ticket' }, worktreePath: '/trees/job-1' })).toBe(false)
    expect(shouldCleanupWorktree({ role: 'planner', owner: { kind: 'planner', ref: 'story' }, worktreePath: '/trees/job-1' })).toBe(false)
    expect(shouldCleanupWorktree({ role: 'bots', owner: { kind: 'bot-task', ref: 'task' }, worktreePath: '/trees/job-1' })).toBe(false)
  })

  it('cleans after a rejected run and releases even when cleanup fails', async () => {
    const events: string[] = []
    const cleanup = vi.fn(async () => { events.push('cleanup'); throw new Error('scan failed') })
    const release = vi.fn(() => { events.push('release') })
    const log = vi.fn()
    await settlePiRun(Promise.reject(new Error('run failed')), cleanup, release, log, 'run-1')
    expect(events).toEqual(['release', 'cleanup'])
    expect(cleanup).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith('warn', 'worktree process cleanup failed', expect.objectContaining({ runId: 'run-1' }))
    expect(log).toHaveBeenCalledWith('warn', 'pi settlement failed', expect.objectContaining({ runId: 'run-1' }))
  })
})

// Managed context compaction threshold for all Pi sessions.
describe('Pi session compaction threshold', () => {
  /** Load the extension the way Pi does, as an ES module, and collect its event handlers. */
  async function handlersOf(source: string, settings: object): Promise<Map<string, (event: unknown, ctx: { model: { provider?: string; id?: string; contextWindow: number } | undefined }) => void>> {
    const path = join(dir, 'loaded-compaction.mjs')
    writeFileSync(path, source)
    const handlers = new Map<string, (event: unknown, ctx: { model: { provider?: string; id?: string; contextWindow: number } | undefined }) => void>()
    await import(`${path}?${Math.random()}`).then(module => module.default({ on: (name: string, handler: (event: unknown, ctx: { model: { provider?: string; id?: string; contextWindow: number } | undefined }) => void) => handlers.set(name, handler), getSettings: () => settings }))
    return handlers
  }

  it('caps a session context window so Pi compacts at the configured threshold (default 200000 tokens)', async () => {
    // Pi compacts once contextTokens > contextWindow - reserveTokens. The extension therefore caps
    // the window at the threshold plus the reserve, and leaves a window that already fits alone.
    const defaults = await handlersOf(workerCompactionExtension(), {})
    expect([...defaults.keys()]).toEqual(['session_start', 'before_agent_start'])
    const large = { contextWindow: 1_000_000 }
    defaults.get('session_start')!({}, { model: large })
    expect(large.contextWindow).toBe(200_000 + 16_384)
    // Applying again on the capped window keeps the same trigger.
    defaults.get('before_agent_start')!({}, { model: large })
    expect(large.contextWindow).toBe(200_000 + 16_384)
    const small = { contextWindow: 200_000 }
    for (const handler of defaults.values()) handler({}, { model: small })
    expect(small.contextWindow).toBe(200_000)
    // A reserve the user configured moves the cap so the trigger stays on the threshold.
    const custom = { contextWindow: 1_000_000 }
    const configured = await handlersOf(workerCompactionExtension(), { compaction: { reserveTokens: 50_000 } })
    configured.get('session_start')!({}, { model: custom })
    expect(custom.contextWindow).toBe(250_000)
    // A per-model reserve override takes precedence over the ordinary setting.
    const overridden = { provider: 'magpie', id: 'model-a', contextWindow: 1_000_000 }
    const withOverride = await handlersOf(workerCompactionExtension(150_000), { compaction: { reserveTokens: 50_000, modelOverrides: { 'magpie/model-a': { reserveTokens: 10_000 } } } })
    withOverride.get('session_start')!({}, { model: overridden })
    expect(overridden.contextWindow).toBe(160_000)
    // No active model leaves nothing to cap.
    for (const handler of defaults.values()) expect(() => handler({}, { model: undefined })).not.toThrow()
  })
})
