import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parsePiListModelsOutput, type PiModelList } from '@wrenyard/client-pi'
import { discoverAcpClients, type ProbeHandshakeResult } from '@wrenyard/client-acp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { summarizeProbe } from '../lib/daemon/services/acp-discovery.mts'
import { loadWrenyardServiceConfig, normalizeAcpConfig } from '../lib/config/index.mts'
import { watchServiceConfig } from '../lib/config/manager.mts'
import {
  createPiModelDirectory,
  DEFAULT_CATALOG_TTL_MS,
  MODEL_CATALOG_CACHE_FILE,
  refreshModelDirectoryOnConfigChange,
  type AcpDiscoveryResult,
  type ModelDirectorySnapshot,
} from '../lib/daemon/services/pi-model-directory.mts'

const models = parsePiListModelsOutput(`openai-codex gpt-6.2-sol 200K 32K yes yes
magpie group/worker 1M 64K no no`)
const ready: PiModelList = { status: 'ready', available: true, models, defaultModel: 'magpie/group/worker' }

const tempDirs: string[] = []
function tempCachePath(name = MODEL_CATALOG_CACHE_FILE): string {
  const dir = mkdtempSync(join(tmpdir(), 'pi-model-directory-'))
  tempDirs.push(dir)
  return join(dir, name)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** A discovery pass over a fake `PATH` and in-memory handshakes; no process is started. */
function discovery(files: Record<string, boolean>, declared: Record<string, ProbeHandshakeResult>, custom?: unknown) {
  const lookup = { platform: 'linux' as const, env: { PATH: '/usr/local/bin' }, exists: (path: string) => path in files }
  return async (): Promise<AcpDiscoveryResult> => {
    const probes = await discoverAcpClients(custom, { lookup, handshake: async client => {
      if (client.id in declared) return declared[client.id]!
      throw new Error('initialize timed out')
    } })
    const summarized = probes.map(summarizeProbe)
    const failedClients = summarized.filter(entry => entry.failed).map(entry => entry.client.id)
    return {
      models: summarized.flatMap(entry => entry.models),
      clients: summarized.map(entry => entry.client),
      ...(failedClients.length > 0 && { failedClients }),
    }
  }
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

it('shares discovery across readers, exposes canonical IDs and reasoningEfforts, and refreshes after TTL or explicit refresh', async () => {
  vi.useFakeTimers()
  const probe = vi.fn(async () => ready)
  const directory = createPiModelDirectory(probe)
  const [snapshot, worker, legacy, canonical] = await Promise.all([
    directory.read(),
    directory.lookup('pi-default'),
    directory.lookup('group/worker'),
    directory.lookup('pi:openai-codex/gpt-6.2-sol:high'),
  ])
  expect(snapshot.models).toHaveLength(2)
  expect(snapshot.refreshing).toBe(false)
  expect(snapshot.defaultModel).toBe('pi:magpie/group/worker')
  expect(worker).toBe(legacy)
  expect(worker).toMatchObject({
    provider: 'magpie',
    id: 'group/worker',
    publicId: 'pi:magpie/group/worker',
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    capabilities: ['text'],
    reasoningEfforts: ['none'],
  })
  expect(canonical).toMatchObject({
    provider: 'openai-codex',
    id: 'gpt-6.2-sol',
    publicId: 'pi:openai-codex/gpt-6.2-sol',
    capabilities: ['text', 'image'],
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  })
  expect(await directory.lookup('gpt-6.2-sol', 'openai-codex')).toMatchObject({
    capabilities: ['text', 'image'],
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  })
  expect(await directory.lookup('group/worker', 'openai-codex')).toBeUndefined()
  expect(probe).toHaveBeenCalledOnce()

  // Within the 10-minute TTL, normal reads do not re-probe.
  vi.advanceTimersByTime(DEFAULT_CATALOG_TTL_MS - 1_000)
  const fresh = await directory.read()
  expect(fresh.refreshing).toBe(false)
  expect(probe).toHaveBeenCalledOnce()

  // Explicit refresh returns immediately with refreshing: true and updates in background.
  const refreshed = await directory.read(true)
  expect(refreshed.refreshing).toBe(true)
  await directory.waitForIdle()
  expect(probe).toHaveBeenCalledTimes(2)
  expect((await directory.read()).refreshing).toBe(false)

  // After 10 minutes (DEFAULT_CATALOG_TTL_MS = 600_000), stale read triggers background refresh without blocking.
  expect(DEFAULT_CATALOG_TTL_MS).toBe(600_000)
  vi.advanceTimersByTime(DEFAULT_CATALOG_TTL_MS)
  const stale = await directory.read()
  expect(stale.refreshing).toBe(true)
  await directory.waitForIdle()
  expect(probe).toHaveBeenCalledTimes(3)
})

it('prefers qualified IDs and never guesses between ambiguous provider-local IDs', async () => {
  const directory = createPiModelDirectory(async () => ({ ...ready, defaultModel: 'missing', models: [
    ...models, ...parsePiListModelsOutput('other group/worker 100K 16K yes no'),
  ] }))
  expect(await directory.lookup('group/worker')).toBeUndefined()
  expect(await directory.lookup('magpie/group/worker')).toMatchObject({ provider: 'magpie', id: 'group/worker', publicId: 'pi:magpie/group/worker' })
  expect(await directory.lookup('pi:magpie/group/worker')).toMatchObject({ provider: 'magpie', id: 'group/worker', publicId: 'pi:magpie/group/worker' })
  expect(await directory.lookup('pi-default')).toMatchObject({ publicId: 'pi:openai-codex/gpt-6.2-sol' })
})

// Unified catalog: Pi models plus explicitly declared ACP models (zero default items), refreshed together.
describe('unified Pi + ACP model catalog', () => {
  it('merges installed ACP clients with explicit <client>:<model> ids, thought levels, and zero default items', async () => {
    const probe = vi.fn(async () => ready)
    const discoverAcp = vi.fn(discovery(
      { '/usr/local/bin/agy': true, '/usr/local/bin/claude-code-acp': true },
      { agy: { models: ['gemini-3-pro'], thoughtLevels: ['low', 'high'] }, claude: [] },
    ))
    const directory = createPiModelDirectory(probe, { discoverAcp })
    const snapshot = await directory.read()
    expect(snapshot.models.map(model => model.publicId)).toEqual([
      'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker', 'agy:gemini-3-pro',
    ])
    expect(snapshot.models.some(model => model.publicId.includes(':default') || model.publicId.startsWith('acp:'))).toBe(false)
    expect(snapshot.acpClients).toEqual([
      { id: 'agy', displayName: 'Antigravity', available: true, modelsCount: 1 },
      { id: 'claude', displayName: 'Claude Code', available: true, modelsCount: 0 },
      { id: 'codex', displayName: 'Codex', available: false, modelsCount: 0 },
      { id: 'opencode', displayName: 'OpenCode', available: false, modelsCount: 0 },
    ])
    expect(await directory.lookup('agy:gemini-3-pro')).toMatchObject({
      provider: 'agy',
      publicId: 'agy:gemini-3-pro',
      inputModalities: ['text'],
      reasoningEfforts: ['low', 'high'],
    })
    // Legacy acp: lookup resolves to the same canonical model entry.
    expect(await directory.lookup('acp:agy/gemini-3-pro')).toMatchObject({ publicId: 'agy:gemini-3-pro' })
    // The Pi default stays a Pi model even when ACP models are listed after it.
    expect(await directory.lookup('pi-default')).toMatchObject({ publicId: 'pi:magpie/group/worker' })
    expect(probe).toHaveBeenCalledOnce()
    expect(discoverAcp).toHaveBeenCalledOnce()
    await directory.refresh()
    expect(probe).toHaveBeenCalledTimes(2)
    expect(discoverAcp).toHaveBeenCalledTimes(2)
  })

  it('keeps uninstalled clients out of the options, extends the registry through acp.clients, and survives a failed probe', async () => {
    const onlyPi = createPiModelDirectory(async () => ready)
    expect((await onlyPi.read()).models.map(model => model.publicId)).toEqual(['pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker'])
    expect((await onlyPi.read()).acpClients).toEqual([])

    // The normalized `acp.clients` block of config.json feeds the registry in its map shape.
    const acp = normalizeAcpConfig({ clients: { custom: { command: '/opt/my-agent', args: ['acp'], displayName: 'My Agent' }, agy: { command: 'agy-missing' } } })
    const extended = createPiModelDirectory(async () => ready, { discoverAcp: discovery(
      { '/usr/local/bin/codex-acp': true, '/opt/my-agent': true },
      { codex: ['gpt-5'], custom: ['mine'] },
      acp.clients,
    ) })
    const { models, acpClients } = await extended.read()
    expect(models.map(model => model.publicId)).toEqual([
      'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker', 'codex:gpt-5', 'custom:mine',
    ])
    // The `agy` builtin is replaced by the custom command that is not installed; custom entries follow the builtins.
    expect(acpClients.map(client => [client.id, client.available, client.modelsCount])).toEqual([
      ['claude', false, 0], ['codex', true, 1], ['opencode', false, 0], ['custom', true, 1], ['agy', false, 0],
    ])

    const failing = createPiModelDirectory(async () => ready, { discoverAcp: async () => { throw new Error('spawn failed') } })
    expect((await failing.read()).models.map(model => model.publicId)).toEqual(['pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker'])
  })

  it('keeps the Pi default Pi-only when Pi lists no models and emits zero default ACP items', async () => {
    const directory = createPiModelDirectory(async () => ({ status: 'no_auth', available: false, models: [] }),
      { discoverAcp: discovery({ '/usr/local/bin/agy': true }, { agy: ['gemini-3-pro'] }) })
    expect(await directory.lookup('pi-default')).toBeUndefined()
    expect((await directory.read()).models.map(model => model.publicId)).toEqual(['agy:gemini-3-pro'])
  })

  it('strips the out-of-band default sentinel from ACP and directory reasoningEfforts candidates', async () => {
    const summarized = summarizeProbe({
      id: 'agy',
      displayName: 'Antigravity',
      command: '/usr/local/bin/agy',
      args: ['acp'],
      source: 'builtin',
      installed: true,
      available: true,
      thoughtLevels: ['default', 'low', 'high'],
      models: [
        { id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', reasoningEfforts: ['default', 'medium'] },
        { id: 'gemini-3-only-default', displayName: 'Gemini 3 Only Default', reasoningEfforts: ['default'] },
      ],
    })
    expect(summarized.models).toEqual([
      { id: 'agy:gemini-3-pro', displayName: 'Gemini 3 Pro', client: 'agy', clientDisplayName: 'Antigravity', reasoningEfforts: ['medium'] },
      { id: 'agy:gemini-3-only-default', displayName: 'Gemini 3 Only Default', client: 'agy', clientDisplayName: 'Antigravity', reasoningEfforts: ['low', 'high'] },
    ])

    const directory = createPiModelDirectory(async () => ready, {
      discoverAcp: async () => ({
        models: [
          { id: 'agy:gemini-3-pro', displayName: 'Gemini 3 Pro', client: 'agy', clientDisplayName: 'Antigravity', reasoningEfforts: ['default', 'low', 'high'] },
          { id: 'agy:custom-default-only', displayName: 'Custom', client: 'agy', clientDisplayName: 'Antigravity', reasoningEfforts: ['default'] },
        ],
        clients: [{ id: 'agy', displayName: 'Antigravity', available: true, modelsCount: 2 }],
      }),
    })
    const snapshot = await directory.read()
    for (const model of snapshot.models) {
      expect(model.reasoningEfforts).not.toContain('default')
    }
    expect(await directory.lookup('agy:gemini-3-pro')).toMatchObject({ reasoningEfforts: ['low', 'high'] })
    expect(await directory.lookup('agy:custom-default-only')).toMatchObject({ reasoningEfforts: [] })
  })
})

describe('async SWR cache, persistence, singleflight and anti-negative-cache', () => {
  it('returns cached snapshot in < 50ms for normal, stale, and refresh: true reads even under a slow probe', async () => {
    let clock = 1_000_000
    const slowGate = deferred<PiModelList>()
    const nextModels = parsePiListModelsOutput('openai-codex gpt-7-fast 200K 32K yes yes')
    let callCount = 0
    const probe = vi.fn(async (): Promise<PiModelList> => {
      callCount += 1
      if (callCount === 1) return ready
      return slowGate.promise
    })
    const updates: ModelDirectorySnapshot[] = []
    const directory = createPiModelDirectory(probe, {
      now: () => clock,
      ttlMs: DEFAULT_CATALOG_TTL_MS,
      onUpdate: snapshot => updates.push(snapshot),
    })

    // Seed initial snapshot.
    const initial = await directory.read()
    expect(initial.models.map(m => m.publicId)).toEqual(['pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker'])
    expect(initial.refreshing).toBe(false)

    // Advance past 10-minute TTL so snapshot is stale; read must NOT wait for the slow probe.
    clock += DEFAULT_CATALOG_TTL_MS + 1
    const t0 = performance.now()
    const staleSnap = await directory.read()
    const staleDuration = performance.now() - t0
    expect(staleDuration).toBeLessThan(50)
    expect(staleSnap.models.map(m => m.publicId)).toEqual(['pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker'])
    expect(staleSnap.refreshing).toBe(true)

    // Explicit refresh: true while probe is slow also returns immediately with refreshing: true.
    const t1 = performance.now()
    const explicitSnap = await directory.read(true)
    const explicitDuration = performance.now() - t1
    expect(explicitDuration).toBeLessThan(50)
    expect(explicitSnap.refreshing).toBe(true)
    expect(probe).toHaveBeenCalledTimes(2)

    // Complete slow probe -> updates snapshot and broadcasts refreshing: false.
    slowGate.resolve({ status: 'ready', available: true, models: nextModels, defaultModel: 'openai-codex/gpt-7-fast' })
    await directory.waitForIdle()
    const updated = await directory.read()
    expect(updated.refreshing).toBe(false)
    expect(updated.models.map(m => m.publicId)).toEqual(['pi:openai-codex/gpt-7-fast'])
    expect(updates.at(-1)).toMatchObject({ refreshing: false })
  })

  it('persists snapshot atomically to disk, serves new instances in < 50ms on restart, and warms up silently in background', async () => {
    const cachePath = tempCachePath()
    const initialAcp = discovery({ '/usr/local/bin/agy': true }, { agy: ['gemini-3-pro'] })

    // Instance 1 populates and persists snapshot.
    const first = createPiModelDirectory(async () => ready, { cachePath, discoverAcp: initialAcp })
    await first.read()
    await first.waitForIdle()

    // No stray .tmp files left beside the snapshot file.
    const files = readdirSync(join(cachePath, '..'))
    expect(files).toEqual([MODEL_CATALOG_CACHE_FILE])

    // Instance 2 simulates daemon restart with a slow background probe.
    const slowPi = deferred<PiModelList>()
    const nextModels = parsePiListModelsOutput('anthropic claude-next 200K 32K yes yes')
    const probe2 = vi.fn(() => slowPi.promise)
    const acp2 = vi.fn(discovery({ '/usr/local/bin/agy': true }, { agy: ['gemini-3-pro', 'gemini-3-ultra'] }))
    const updates: ModelDirectorySnapshot[] = []
    const restarted = createPiModelDirectory(probe2, {
      cachePath,
      discoverAcp: acp2,
      onUpdate: snapshot => updates.push(snapshot),
    })

    // Async warmup starts in background without blocking.
    const warmupPromise = restarted.warmup()
    const t0 = performance.now()
    const hit = await restarted.read()
    const durationMs = performance.now() - t0
    expect(durationMs).toBeLessThan(50)
    expect(hit.refreshing).toBe(true)
    expect(hit.models.map(m => m.publicId)).toEqual([
      'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker', 'agy:gemini-3-pro',
    ])
    expect(probe2).toHaveBeenCalledOnce()

    // Background warmup finishes and silently updates both memory and disk.
    slowPi.resolve({ status: 'ready', available: true, models: nextModels, defaultModel: 'anthropic/claude-next' })
    await warmupPromise
    const fresh = await restarted.read()
    expect(fresh.refreshing).toBe(false)
    expect(fresh.models.map(m => m.publicId)).toEqual([
      'pi:anthropic/claude-next', 'agy:gemini-3-pro', 'agy:gemini-3-ultra',
    ])
    expect(updates.at(-1)?.refreshing).toBe(false)
  })

  it('degrades cleanly to an empty snapshot when the disk file is corrupt or missing', async () => {
    const corruptPath = tempCachePath('corrupt.json')
    writeFileSync(corruptPath, '{not-valid-json')
    const warnings: string[] = []
    const dir1 = createPiModelDirectory(async () => ready, {
      cachePath: corruptPath,
      log: (_level, message) => warnings.push(message),
    })
    expect(warnings.length).toBeGreaterThan(0)
    expect((await dir1.read()).models.map(m => m.publicId)).toEqual(['pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker'])

    const missingPath = tempCachePath('does-not-exist.json')
    const dir2 = createPiModelDirectory(async () => ready, { cachePath: missingPath })
    expect((await dir2.read()).models.map(m => m.publicId)).toEqual(['pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker'])
  })

  it('deduplicates 5 concurrent refresh calls into a single underlying probe (singleflight)', async () => {
    const gate = deferred<PiModelList>()
    const acpGate = deferred<AcpDiscoveryResult>()
    let piCalls = 0
    const probe = vi.fn(async () => {
      piCalls += 1
      return piCalls === 1 ? ready : gate.promise
    })
    let acpCalls = 0
    const discoverAcp = vi.fn(async () => {
      acpCalls += 1
      return acpCalls === 1
        ? { models: [], clients: [{ id: 'agy', displayName: 'Antigravity', available: false, modelsCount: 0 }] }
        : acpGate.promise
    })
    const directory = createPiModelDirectory(probe, { discoverAcp })
    await directory.read()
    expect(probe).toHaveBeenCalledTimes(1)
    expect(discoverAcp).toHaveBeenCalledTimes(1)

    // Trigger 5 concurrent refreshes (mix of read(true) and refresh()).
    const readResults = await Promise.all([
      directory.read(true),
      directory.read(true),
      directory.read(true),
      directory.read(true),
      directory.read(true),
    ])
    expect(readResults.every(snap => snap.refreshing)).toBe(true)
    expect(probe).toHaveBeenCalledTimes(2)
    expect(discoverAcp).toHaveBeenCalledTimes(2)

    gate.resolve(ready)
    acpGate.resolve({ models: [], clients: [{ id: 'agy', displayName: 'Antigravity', available: false, modelsCount: 0 }] })
    await directory.waitForIdle()
    expect(probe).toHaveBeenCalledTimes(2)
    expect(discoverAcp).toHaveBeenCalledTimes(2)
    expect((await directory.read()).refreshing).toBe(false)
  })

  it('discards out-of-order older generation results so late probes never overwrite a newer snapshot', async () => {
    const cachePath = tempCachePath()
    const gen1Gate = deferred<PiModelList>()
    const gen2Gate = deferred<PiModelList>()
    const v1Models = parsePiListModelsOutput('old-provider stale-model 100K 16K no no')
    const v2Models = parsePiListModelsOutput('new-provider fresh-model 200K 32K yes yes')
    let call = 0
    const probe = vi.fn(async () => {
      call += 1
      if (call === 1) return ready
      if (call === 2) return gen1Gate.promise
      return gen2Gate.promise
    })
    const updates: ModelDirectorySnapshot[] = []
    const directory = createPiModelDirectory(probe, {
      cachePath,
      onUpdate: snap => updates.push(snap),
    })

    await directory.read()
    updates.length = 0

    // Start generation 2 (slow).
    const slowRefresh = directory.refresh()
    // Supersede generation 2 (e.g. config change / timeout) and start generation 3 (fast).
    directory.invalidate()
    const fastRefresh = directory.refresh()

    // Newer generation finishes FIRST and commits v2.
    gen2Gate.resolve({ status: 'ready', available: true, models: v2Models, defaultModel: 'new-provider/fresh-model' })
    await fastRefresh
    expect((await directory.read()).models.map(m => m.publicId)).toEqual(['pi:new-provider/fresh-model'])
    const updatesAfterV2 = updates.length

    // Older generation arrives LATE with stale v1 -> must be discarded!
    gen1Gate.resolve({ status: 'ready', available: true, models: v1Models, defaultModel: 'old-provider/stale-model' })
    await slowRefresh
    await directory.waitForIdle()

    expect((await directory.read()).models.map(m => m.publicId)).toEqual(['pi:new-provider/fresh-model'])
    expect(updates.length).toBe(updatesAfterV2)
    // Disk snapshot must also still hold v2, never overwritten by late v1.
    const persisted = JSON.parse(readFileSync(cachePath, 'utf8'))
    expect(persisted.pi.models.map((m: { publicId: string }) => m.publicId)).toEqual(['pi:new-provider/fresh-model'])
  })

  it('recovers from a hung probe via timeout and discards its late resolution after a newer refresh succeeds', async () => {
    const hungGate = deferred<PiModelList>()
    const v2Models = parsePiListModelsOutput('new-provider recovered-model 200K 32K yes yes')
    let call = 0
    const probe = vi.fn(async () => {
      call += 1
      if (call === 1) return ready
      if (call === 2) return hungGate.promise
      return { status: 'ready' as const, available: true, models: v2Models, defaultModel: 'new-provider/recovered-model' }
    })
    const directory = createPiModelDirectory(probe, { probeTimeoutMs: 25 })
    await directory.read()

    // Gen 2 hangs and times out -> keeps previous snapshot and clears refreshing.
    const timedOutSnap = await directory.refresh()
    expect(timedOutSnap.refreshing).toBe(false)
    expect(timedOutSnap.models.map(m => m.publicId)).toEqual(['pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker'])

    // Gen 3 succeeds with v2.
    await directory.refresh()
    expect((await directory.read()).models.map(m => m.publicId)).toEqual(['pi:new-provider/recovered-model'])

    // Hung Gen 2 finally resolves late -> discarded!
    hungGate.resolve({ status: 'ready', available: true, models: parsePiListModelsOutput('stale old 100K 16K no no') })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect((await directory.read()).models.map(m => m.publicId)).toEqual(['pi:new-provider/recovered-model'])
  })

  it('preserves previous successful Pi and per-client ACP models on probe timeout/error without writing error/empty state to disk', async () => {
    const cachePath = tempCachePath()
    let piMode: 'ready' | 'probe_failed' | 'throw' = 'ready'
    let acpFiles: Record<string, boolean> = { '/usr/local/bin/agy': true, '/usr/local/bin/claude-code-acp': true }
    let acpDeclared: Record<string, ProbeHandshakeResult> = { agy: ['gemini-3-pro'], claude: ['sonnet-4'] }
    let acpThrow = false

    const directory = createPiModelDirectory(
      async () => {
        if (piMode === 'throw') throw new Error('ETIMEDOUT')
        if (piMode === 'probe_failed') return { status: 'probe_failed', available: false, models: [] }
        return ready
      },
      {
        cachePath,
        discoverAcp: async () => {
          if (acpThrow) throw new Error('acp runner crashed')
          return discovery(acpFiles, acpDeclared)()
        },
      },
    )

    // Initial successful discovery.
    const seeded = await directory.read()
    expect(seeded.models.map(m => m.publicId)).toEqual([
      'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker',
      'agy:gemini-3-pro', 'claude:sonnet-4',
    ])

    // Simulate high-load timeout: Pi returns probe_failed, agy handshake times out (still on PATH!), claude succeeds with new model.
    piMode = 'probe_failed'
    acpDeclared = { claude: ['sonnet-4', 'opus-4'] } // agy is still in acpFiles -> handshake throws timeout!
    await directory.refresh()
    const afterPartialFail = await directory.read()
    expect(afterPartialFail.status).toBe('ready')
    expect(afterPartialFail.models.map(m => m.publicId)).toEqual([
      'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker',
      'agy:gemini-3-pro', 'claude:sonnet-4', 'claude:opus-4',
    ])
    expect(afterPartialFail.acpClients.find(c => c.id === 'agy')).toMatchObject({ available: true, modelsCount: 1 })
    expect(afterPartialFail.acpClients.find(c => c.id === 'claude')).toMatchObject({ available: true, modelsCount: 2 })

    // Simulate total failure: Pi throws AND whole ACP discovery throws -> both memory and disk keep previous models intact.
    piMode = 'throw'
    acpThrow = true
    await directory.refresh()
    const afterTotalFail = await directory.read()
    expect(afterTotalFail.status).toBe('ready')
    expect(afterTotalFail.models.map(m => m.publicId)).toEqual([
      'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker',
      'agy:gemini-3-pro', 'claude:sonnet-4', 'claude:opus-4',
    ])
    const diskText = readFileSync(cachePath, 'utf8')
    expect(diskText).not.toContain('probe_failed')
    expect(diskText).not.toContain('ETIMEDOUT')
    expect(diskText).not.toContain('crashed')
    const persisted = JSON.parse(diskText)
    expect(persisted.pi.models).toHaveLength(2)
    expect(persisted.acp.models.map((m: { id: string }) => m.id)).toEqual([
      'agy:gemini-3-pro', 'claude:sonnet-4', 'claude:opus-4',
    ])
  })

  it('clears an ACP client only when its executable is uninstalled from PATH or removed from custom config', async () => {
    const cachePath = tempCachePath()
    let customClients: Record<string, { command: string; args: string[]; displayName: string }> | undefined = {
      myagent: { command: '/opt/my-agent', args: ['acp'], displayName: 'My Agent' },
    }
    let files: Record<string, boolean> = { '/usr/local/bin/agy': true, '/opt/my-agent': true }
    let declared: Record<string, ProbeHandshakeResult> = { agy: ['gemini-3-pro'], myagent: ['alpha'] }

    const directory = createPiModelDirectory(async () => ready, {
      cachePath,
      discoverAcp: () => discovery(files, declared, customClients)(),
    })

    const initial = await directory.read()
    expect(initial.models.map(m => m.publicId)).toEqual([
      'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker',
      'agy:gemini-3-pro', 'myagent:alpha',
    ])

    // 1. Uninstall agy (remove executable from PATH) -> agy is cleared; myagent stays.
    files = { '/opt/my-agent': true }
    await directory.refresh()
    const afterUninstall = await directory.read()
    expect(afterUninstall.models.map(m => m.publicId)).toEqual([
      'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker', 'myagent:alpha',
    ])
    expect(afterUninstall.acpClients.find(c => c.id === 'agy')).toMatchObject({ available: false, modelsCount: 0 })

    // 2. User removes custom client from acp.clients -> myagent is cleared from memory and disk.
    customClients = undefined
    await directory.refresh()
    const afterConfigRemoval = await directory.read()
    expect(afterConfigRemoval.models.map(m => m.publicId)).toEqual([
      'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker',
    ])
    expect(afterConfigRemoval.acpClients.find(c => c.id === 'myagent')).toBeUndefined()

    // Restarting from disk does not resurrect the uninstalled or removed clients.
    const restarted = createPiModelDirectory(async () => new Promise(() => {}), { cachePath })
    expect((await restarted.read()).models.map(m => m.publicId)).toEqual([
      'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker',
    ])
  })

  it('triggers immediate models-changed notification on external config.json models edit and deduplicates background probes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-model-directory-config-'))
    tempDirs.push(dir)
    const configPath = join(dir, 'config.json')
    writeFileSync(configPath, JSON.stringify({}))
    const initial = loadWrenyardServiceConfig(configPath)

    const watcher = watchServiceConfig(configPath, initial, { intervalMs: 60_000 })
    try {
      await watcher.refresh()

      const refreshGate = deferred<PiModelList>()
      let piCalls = 0
      const probe = vi.fn(async (): Promise<PiModelList> => {
        piCalls += 1
        return piCalls === 1 ? ready : refreshGate.promise
      })
      const discoverAcp = vi.fn(async () => discovery(
        { '/usr/local/bin/agy': true, '/opt/my-agent': true },
        { agy: ['gemini-3-pro'], custom: ['v2'] },
        watcher.read().acp?.clients,
      )())
      const updates: ModelDirectorySnapshot[] = []
      const modelsChangedNotifications = vi.fn()
      const directory = createPiModelDirectory(probe, {
        discoverAcp,
        onUpdate: snap => updates.push(snap),
      })

      // Seed initial snapshot before wiring config change refreshes (mirrors daemon startup).
      const initialSnap = await directory.read()
      expect(initialSnap.models.map(m => m.publicId)).toEqual([
        'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker', 'agy:gemini-3-pro',
      ])
      expect(probe).toHaveBeenCalledTimes(1)
      expect(discoverAcp).toHaveBeenCalledTimes(1)
      updates.length = 0

      watcher.setOnChange((next, previous) => {
        refreshModelDirectoryOnConfigChange(directory, next, previous, {
          onModelsConfigChanged: modelsChangedNotifications,
        })
      })

      // Unchanged polls and invalid edits must not trigger any refresh or broadcast.
      await watcher.refresh()
      await watcher.refresh()
      writeFileSync(configPath, '{broken-json')
      await watcher.refresh()
      expect(probe).toHaveBeenCalledTimes(1)
      expect(discoverAcp).toHaveBeenCalledTimes(1)
      expect(modelsChangedNotifications).not.toHaveBeenCalled()

      // External edit to `models` in config.json triggers immediate broadcast without waiting for slow probe!
      writeFileSync(configPath, JSON.stringify({
        models: { worker: { model: 'agy:gemini-3-pro:high' } },
      }))
      await watcher.refresh()
      expect(modelsChangedNotifications).toHaveBeenCalledTimes(1)

      // Update config.json adding a custom ACP client (without changing models): does not re-fire models-only hook, triggers refresh.
      writeFileSync(configPath, JSON.stringify({
        models: { worker: { model: 'agy:gemini-3-pro:high' } },
        acp: { clients: { custom: { command: '/opt/my-agent', args: ['acp'], displayName: 'My Agent' } } },
      }))
      await watcher.refresh()
      expect(modelsChangedNotifications).toHaveBeenCalledTimes(1)

      // Subsequent unchanged polls and concurrent explicit refreshes stay deduplicated to that single refresh.
      await watcher.refresh()
      await watcher.refresh()
      const t0 = performance.now()
      const duringRefresh = await directory.read()
      const readMs = performance.now() - t0
      expect(readMs).toBeLessThan(50)
      expect(duringRefresh.refreshing).toBe(true)
      expect(duringRefresh.models.map(m => m.publicId)).toEqual([
        'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker', 'agy:gemini-3-pro',
      ])
      expect((await directory.read(true)).refreshing).toBe(true)

      // A non-ACP, non-models config change while that refresh is still in-flight joins the same singleflight probe.
      const probeCallsBefore = probe.mock.calls.length
      writeFileSync(configPath, JSON.stringify({
        envName: 'workstation',
        models: { worker: { model: 'agy:gemini-3-pro:high' } },
        acp: { clients: { custom: { command: '/opt/my-agent', args: ['acp'], displayName: 'My Agent' } } },
      }))
      await watcher.refresh()
      expect(probe).toHaveBeenCalledTimes(probeCallsBefore)
      expect(modelsChangedNotifications).toHaveBeenCalledTimes(1)

      // Complete background refresh -> new custom ACP models appear and onUpdate fires.
      refreshGate.resolve(ready)
      await directory.waitForIdle()
      const afterRefresh = await directory.read()
      expect(afterRefresh.refreshing).toBe(false)
      expect(afterRefresh.models.map(m => m.publicId)).toEqual([
        'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker',
        'agy:gemini-3-pro', 'custom:v2',
      ])
      expect(updates.at(-1)).toMatchObject({ refreshing: false })
    } finally {
      watcher.close()
    }
  })

  it('supersedes an in-flight probe when acp.clients changes in config.json without blocking reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-model-directory-acp-config-'))
    tempDirs.push(dir)
    const configPath = join(dir, 'config.json')
    writeFileSync(configPath, JSON.stringify({}))
    const initial = loadWrenyardServiceConfig(configPath)

    const watcher = watchServiceConfig(configPath, initial, { intervalMs: 60_000 })
    try {
      await watcher.refresh()

      const staleGate = deferred<PiModelList>()
      const freshGate = deferred<PiModelList>()
      let piCalls = 0
      const probe = vi.fn(async (): Promise<PiModelList> => {
        piCalls += 1
        if (piCalls === 1) return ready
        if (piCalls === 2) return staleGate.promise
        return freshGate.promise
      })
      const discoverAcp = vi.fn(async () => discovery(
        { '/usr/local/bin/agy': true, '/opt/my-agent': true },
        { agy: ['gemini-3-pro'], custom: ['v2'] },
        watcher.read().acp?.clients,
      )())
      const directory = createPiModelDirectory(probe, { discoverAcp })
      await directory.read()

      watcher.setOnChange((next, previous) => {
        refreshModelDirectoryOnConfigChange(directory, next, previous)
      })

      // Start an in-flight refresh under the old config (no custom client).
      const staleRefresh = directory.refresh()
      await Promise.resolve()
      expect(probe).toHaveBeenCalledTimes(2)

      // Edit acp.clients while the older probe is still pending -> invalidates old generation and refreshes with new config.
      writeFileSync(configPath, JSON.stringify({
        acp: { clients: { custom: { command: '/opt/my-agent', args: ['acp'], displayName: 'My Agent' } } },
      }))
      await watcher.refresh()
      await Promise.resolve()
      expect(probe).toHaveBeenCalledTimes(3)

      // Reads remain non-blocking while both probes are settling.
      const t0 = performance.now()
      const during = await directory.read()
      expect(performance.now() - t0).toBeLessThan(50)
      expect(during.refreshing).toBe(true)

      // Newer probe finishes first with custom client; older probe settles late and is discarded.
      freshGate.resolve(ready)
      await directory.waitForIdle()
      staleGate.resolve({ status: 'ready', available: true, models: parsePiListModelsOutput('stale old 100K 16K no no') })
      await staleRefresh

      const finalSnap = await directory.read()
      expect(finalSnap.refreshing).toBe(false)
      expect(finalSnap.models.map(m => m.publicId)).toEqual([
        'pi:openai-codex/gpt-6.2-sol', 'pi:magpie/group/worker',
        'agy:gemini-3-pro', 'custom:v2',
      ])
    } finally {
      watcher.close()
    }
  })
})
