import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { GatewayModel } from '@wrenyard/ai-protocol'
import { discoverPiModels, type PiAvailableModel, type PiModelList } from '../execution/index.mts'
import { models as builtinModels, type ReasoningEffort } from '@wrenyard/models'
import {
  PI_CLIENT_ID,
  formatCanonicalModelId,
  isDefaultModelId,
  isSelectableThinkingLevel,
  parseModelId,
  type AcpClientStatus,
} from '@wrenyard/protocol'
import { PI_DEFAULT_MODEL } from '../../config/endpoint.mts'
import type { WrenyardServiceConfig } from '../../config/types.mts'
import { atomicWriteAsync } from '../../core/ticket/persistence.mts'

/** Background silent refresh interval for the cached model catalog (10 minutes). */
export const DEFAULT_CATALOG_TTL_MS = 600_000

/** Outer timeout for one background catalog probe pass so a hung subprocess never wedges singleflight. */
export const DEFAULT_PROBE_TIMEOUT_MS = 30_000

/** Persisted snapshot filename under `<stateRoot>`. */
export const MODEL_CATALOG_CACHE_FILE = 'model-catalog-cache.json'

const SNAPSHOT_VERSION = 2

/** Default adjustable thinking levels for reasoning-capable Pi models not listed in the static registry. */
const DEFAULT_PI_REASONING_EFFORTS: readonly ReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh']

function filterSelectableEfforts(values: readonly string[] | undefined): ReasoningEffort[] {
  if (!values?.length) return []
  return [...new Set(values.filter(isSelectableThinkingLevel))]
}

function builtinReasoningEffortsFor(rawModel: string): ReasoningEffort[] | undefined {
  const bare = rawModel.split('/').map(segment => segment.trim()).filter(Boolean).at(-1)
  if (!bare) return undefined
  const registered = builtinModels.get(bare) ?? builtinModels.get(bare.toLowerCase())
  const efforts = filterSelectableEfforts(registered?.defaults.reasoningEfforts)
  return efforts.length > 0 ? efforts : undefined
}

function resolvePiReasoningEfforts(model: PiAvailableModel): ReasoningEffort[] {
  if (!model.reasoning) return ['none']
  return builtinReasoningEffortsFor(model.model) ?? [...DEFAULT_PI_REASONING_EFFORTS]
}

function resolveAcpReasoningEfforts(model: AcpDiscoveredModel, rawModel: string): ReasoningEffort[] {
  const valid = filterSelectableEfforts(model.reasoningEfforts)
  if (valid.length > 0) return valid
  return builtinReasoningEffortsFor(rawModel) ?? []
}

function normalizePiDefaultModel(defaultModel: string | undefined): string | undefined {
  if (!defaultModel?.trim()) return undefined
  const parsed = parseModelId(defaultModel)
  if (!parsed || parsed.client !== PI_CLIENT_ID || isDefaultModelId(parsed.id)) return undefined
  return parsed.baseId
}

function metadata(model: PiAvailableModel): GatewayModel | undefined {
  const parsed = parseModelId(model.id)
  if (!parsed || isDefaultModelId(parsed.id)) return undefined
  const publicId = formatCanonicalModelId(PI_CLIENT_ID, model.id)
  return {
    id: model.model, publicId, provider: model.provider, displayName: model.displayName,
    protocols: [], capabilities: model.input, inputModalities: model.input,
    contextWindow: model.contextWindow, maxOutputTokens: model.maxOutputTokens,
    reasoningEfforts: resolvePiReasoningEfforts(model),
  }
}

function normalizeDiscoveredAcpModel(model: AcpDiscoveredModel): AcpDiscoveredModel | undefined {
  const parsed = parseModelId(model.id)
  if (!parsed || parsed.client === PI_CLIENT_ID || isDefaultModelId(parsed.id)) return undefined
  const reasoningEfforts = filterSelectableEfforts(model.reasoningEfforts)
  return {
    id: parsed.baseId,
    displayName: model.displayName,
    client: parsed.client,
    clientDisplayName: model.clientDisplayName,
    ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
  }
}

function acpGatewayModel(model: AcpDiscoveredModel): GatewayModel {
  const parsed = parseModelId(model.id)
  const internalModel = parsed?.model ?? model.id
  return {
    id: internalModel,
    publicId: parsed?.baseId ?? model.id,
    provider: parsed?.client ?? model.client,
    displayName: model.displayName,
    protocols: [],
    capabilities: ['text'],
    inputModalities: ['text'],
    reasoningEfforts: resolveAcpReasoningEfforts(model, internalModel),
  }
}

/** One ACP client model as canonical `<client>:<model>`; the client id is the provider. */
export interface AcpDiscoveredModel {
  readonly id: string
  readonly displayName: string
  readonly client: string
  readonly clientDisplayName: string
  readonly reasoningEfforts?: readonly ReasoningEffort[]
}

/** The result of one ACP discovery pass over the registered clients. */
export interface AcpDiscoveryResult {
  readonly models: readonly AcpDiscoveredModel[]
  readonly clients: readonly AcpClientStatus[]
  /** Client ids whose executable is installed on PATH, but whose handshake transiently failed or timed out. */
  readonly failedClients?: readonly string[]
}

export interface ModelDirectorySnapshot {
  status: PiModelList['status']
  defaultModel: string | undefined
  models: GatewayModel[]
  piModelIds: Set<string>
  acpClients: AcpClientStatus[]
  refreshing: boolean
  updatedAt?: number
}

export interface PiModelDirectoryOptions {
  /** Discovers the installed ACP clients and their models; absent merges no ACP models. */
  readonly discoverAcp?: () => Promise<AcpDiscoveryResult>
  /** Path to the local JSON snapshot persisted atomically across restarts. */
  readonly cachePath?: string
  /** Silent background refresh TTL in milliseconds; defaults to 10 minutes. */
  readonly ttlMs?: number
  /** Outer watchdog timeout for a single discovery pass; defaults to 30 seconds. */
  readonly probeTimeoutMs?: number
  /** Clock function for TTL calculations; defaults to `Date.now`. */
  readonly now?: () => number
  /** Invoked when a background refresh settles for the active generation (updates models or converges `refreshing`). */
  readonly onUpdate?: (snapshot: ModelDirectorySnapshot) => void
  /** Optional diagnostic logger for corrupt snapshots, timeouts, or persistence failures. */
  readonly log?: (level: 'info' | 'warn', message: string, meta?: unknown) => void
}

interface PiCatalogState {
  status: PiModelList['status']
  defaultModel?: string
  models: GatewayModel[]
}

interface AcpCatalogState {
  models: AcpDiscoveredModel[]
  clients: AcpClientStatus[]
}

interface CatalogState {
  updatedAt: number
  pi: PiCatalogState
  acp: AcpCatalogState
}

interface PersistedCatalog {
  version: typeof SNAPSHOT_VERSION
  updatedAt: number
  pi?: {
    status: 'ready'
    defaultModel?: string
    models: GatewayModel[]
  }
  acp?: {
    models: AcpDiscoveredModel[]
    clients: AcpClientStatus[]
  }
}

type ProbeOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isValidGatewayModel(value: unknown): value is GatewayModel {
  if (!isRecord(value)) return false
  if (typeof value.id !== 'string' || !value.id) return false
  if (typeof value.publicId !== 'string' || !value.publicId) return false
  if (typeof value.provider !== 'string' || !value.provider) return false
  if (typeof value.displayName !== 'string' || !value.displayName) return false
  if (!isStringArray(value.protocols) || !isStringArray(value.capabilities) || !isStringArray(value.inputModalities)
    || !Array.isArray(value.reasoningEfforts) || !value.reasoningEfforts.every(isSelectableThinkingLevel)) {
    return false
  }
  if (value.contextWindow !== undefined && (typeof value.contextWindow !== 'number' || !Number.isFinite(value.contextWindow))) return false
  if (value.maxOutputTokens !== undefined && (typeof value.maxOutputTokens !== 'number' || !Number.isFinite(value.maxOutputTokens))) return false
  return true
}

function isValidAcpModel(value: unknown): value is AcpDiscoveredModel {
  return isRecord(value)
    && typeof value.id === 'string' && value.id.length > 0 && !isDefaultModelId(value.id)
    && typeof value.displayName === 'string' && value.displayName.length > 0
    && typeof value.client === 'string' && value.client.length > 0
    && typeof value.clientDisplayName === 'string' && value.clientDisplayName.length > 0
    && (value.reasoningEfforts === undefined || (Array.isArray(value.reasoningEfforts) && value.reasoningEfforts.every(isSelectableThinkingLevel)))
}

function isValidAcpClient(value: unknown): value is AcpClientStatus {
  return isRecord(value)
    && typeof value.id === 'string' && value.id.length > 0
    && typeof value.displayName === 'string' && value.displayName.length > 0
    && typeof value.available === 'boolean'
    && typeof value.modelsCount === 'number' && Number.isInteger(value.modelsCount) && value.modelsCount >= 0
}

function loadPersistedCatalog(cachePath: string | undefined, log?: PiModelDirectoryOptions['log']): CatalogState | undefined {
  if (!cachePath) return undefined
  let raw: string
  try {
    raw = readFileSync(cachePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      log?.('warn', 'failed to read model catalog snapshot; starting empty', { cachePath, error: error instanceof Error ? error.message : String(error) })
    }
    return undefined
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || parsed.version !== SNAPSHOT_VERSION) {
      log?.('warn', 'ignoring model catalog snapshot with invalid version', { cachePath })
      return undefined
    }
    if (typeof parsed.updatedAt !== 'number' || !Number.isFinite(parsed.updatedAt)) {
      log?.('warn', 'ignoring model catalog snapshot with invalid timestamp', { cachePath })
      return undefined
    }
    let pi: PiCatalogState = { status: 'no_auth', models: [] }
    if (parsed.pi !== undefined) {
      if (!isRecord(parsed.pi) || parsed.pi.status !== 'ready' || !Array.isArray(parsed.pi.models) || !parsed.pi.models.every(isValidGatewayModel)) {
        log?.('warn', 'ignoring corrupt pi section in model catalog snapshot', { cachePath })
        return undefined
      }
      if (parsed.pi.defaultModel !== undefined && typeof parsed.pi.defaultModel !== 'string') {
        log?.('warn', 'ignoring corrupt pi defaultModel in model catalog snapshot', { cachePath })
        return undefined
      }
      if (parsed.pi.models.length > 0) {
        pi = {
          status: 'ready',
          ...(parsed.pi.defaultModel ? { defaultModel: parsed.pi.defaultModel } : {}),
          models: parsed.pi.models.map(model => ({ ...model })),
        }
      }
    }
    let acp: AcpCatalogState = { models: [], clients: [] }
    if (parsed.acp !== undefined) {
      if (!isRecord(parsed.acp) || !Array.isArray(parsed.acp.models) || !parsed.acp.models.every(isValidAcpModel)
        || !Array.isArray(parsed.acp.clients) || !parsed.acp.clients.every(isValidAcpClient)) {
        log?.('warn', 'ignoring corrupt acp section in model catalog snapshot', { cachePath })
        return undefined
      }
      acp = {
        models: parsed.acp.models.map(model => ({ ...model })),
        clients: parsed.acp.clients.map(client => ({ ...client })),
      }
    }
    if (pi.models.length === 0 && acp.models.length === 0 && acp.clients.length === 0) return undefined
    return { updatedAt: parsed.updatedAt, pi, acp }
  } catch (error) {
    log?.('warn', 'corrupt model catalog snapshot; degrading to empty catalog', {
      cachePath, error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

function buildPersistedPayload(state: CatalogState): PersistedCatalog {
  const payload: PersistedCatalog = {
    version: SNAPSHOT_VERSION,
    updatedAt: state.updatedAt,
  }
  if (state.pi.status === 'ready' && state.pi.models.length > 0) {
    payload.pi = {
      status: 'ready',
      ...(state.pi.defaultModel ? { defaultModel: state.pi.defaultModel } : {}),
      models: state.pi.models,
    }
  }
  if (state.acp.models.length > 0 || state.acp.clients.length > 0) {
    // Only persist models for available clients and clean status rows (never error payloads).
    const availableClientIds = new Set(state.acp.clients.filter(client => client.available).map(client => client.id))
    const clients = state.acp.clients.map(({ id, displayName, available, modelsCount }) => ({ id, displayName, available, modelsCount }))
    const models = state.acp.models.filter(model => !clients.length || availableClientIds.has(model.client))
    payload.acp = { models, clients }
  }
  return payload
}

function toSnapshot(state: CatalogState | undefined, refreshing: boolean): ModelDirectorySnapshot {
  const models = new Map<string, GatewayModel>()
  const piModelIds = new Set<string>()
  if (state) {
    for (const model of state.pi.models) {
      if (!models.has(model.publicId)) {
        models.set(model.publicId, model)
        piModelIds.add(model.publicId)
      }
    }
    // ACP ids carry their `<client>:` prefix, so they never collide with a `pi:<provider/model>` id.
    for (const model of state.acp.models) {
      const normalized = normalizeDiscoveredAcpModel(model)
      if (!normalized || models.has(normalized.id)) continue
      models.set(normalized.id, acpGatewayModel(normalized))
    }
  }
  return {
    status: state?.pi.status ?? 'probe_failed',
    defaultModel: state?.pi.defaultModel,
    models: [...models.values()],
    piModelIds,
    acpClients: state ? state.acp.clients.map(client => ({ ...client })) : [],
    refreshing,
    ...(state ? { updatedAt: state.updatedAt } : {}),
  }
}

async function runDiscovery(
  probe: () => Promise<PiModelList>,
  discoverAcp: PiModelDirectoryOptions['discoverAcp'],
): Promise<{ pi: ProbeOutcome<PiModelList>; acp: ProbeOutcome<AcpDiscoveryResult> | { ok: true; skipped: true } }> {
  const piPromise: Promise<ProbeOutcome<PiModelList>> = Promise.resolve()
    .then(() => probe())
    .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
  const acpPromise: Promise<ProbeOutcome<AcpDiscoveryResult> | { ok: true; skipped: true }> = discoverAcp
    ? Promise.resolve()
      .then(() => discoverAcp())
      .then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }))
    : Promise.resolve({ ok: true as const, skipped: true as const })
  const [pi, acp] = await Promise.all([piPromise, acpPromise])
  return { pi, acp }
}

function dedupePiModels(models: readonly PiAvailableModel[]): GatewayModel[] {
  const seen = new Set<string>()
  const out: GatewayModel[] = []
  for (const model of models) {
    const entry = metadata(model)
    if (!entry || seen.has(entry.publicId)) continue
    seen.add(entry.publicId)
    out.push(entry)
  }
  return out
}

function mergeDiscovery(
  prev: CatalogState | undefined,
  piOutcome: ProbeOutcome<PiModelList>,
  acpOutcome: ProbeOutcome<AcpDiscoveryResult> | { ok: true; skipped: true },
  updatedAt: number,
  hasDiskState: boolean,
): { state: CatalogState; shouldPersist: boolean } {
  // 1. Pi anti-negative-cache: transient probe failure / timeout preserves last successful Pi catalog.
  const piTransientFailure = !piOutcome.ok || piOutcome.value.status === 'probe_failed'
  let nextPi: PiCatalogState
  if (piTransientFailure) {
    if (prev?.pi.status === 'ready' && prev.pi.models.length > 0) {
      nextPi = prev.pi
    } else {
      nextPi = {
        status: 'probe_failed',
        defaultModel: piOutcome.ok ? normalizePiDefaultModel(piOutcome.value.defaultModel) : prev?.pi.defaultModel,
        models: [],
      }
    }
  } else {
    nextPi = {
      status: piOutcome.value.status,
      defaultModel: normalizePiDefaultModel(piOutcome.value.defaultModel),
      models: dedupePiModels(piOutcome.value.models),
    }
  }

  // 2. Per-client ACP anti-negative-cache:
  //    - Whole ACP discovery failure preserves previous ACP state.
  //    - A client in `failedClients` (executable installed, handshake timed out / failed) preserves its previous successful models.
  //    - An uninstalled client (not on PATH -> absent from `failedClients`) or removed custom client (absent from `clients`) is cleared.
  let nextAcp: AcpCatalogState
  let acpHadAuthoritativeUpdate = false
  if ('skipped' in acpOutcome) {
    nextAcp = { models: [], clients: [] }
  } else if (!acpOutcome.ok) {
    nextAcp = prev?.acp ?? { models: [], clients: [] }
  } else {
    const result = acpOutcome.value
    const failedIds = new Set(result.failedClients ?? [])
    const prevClientsById = new Map<string, AcpClientStatus>(prev?.acp.clients.map(client => [client.id, client]) ?? [])
    const prevModelsByClient = new Map<string, AcpDiscoveredModel[]>()
    for (const model of prev?.acp.models ?? []) {
      const normalized = normalizeDiscoveredAcpModel(model)
      if (!normalized) continue
      const list = prevModelsByClient.get(normalized.client) ?? []
      list.push(normalized)
      prevModelsByClient.set(normalized.client, list)
    }
    const newModelsByClient = new Map<string, AcpDiscoveredModel[]>()
    for (const model of result.models) {
      const normalized = normalizeDiscoveredAcpModel(model)
      if (!normalized) continue
      const list = newModelsByClient.get(normalized.client) ?? []
      list.push(normalized)
      newModelsByClient.set(normalized.client, list)
    }

    const clients: AcpClientStatus[] = []
    const models: AcpDiscoveredModel[] = []
    const seenClientIds = new Set<string>()
    for (const client of result.clients) {
      seenClientIds.add(client.id)
      const prevClient = prevClientsById.get(client.id)
      if (client.available) {
        acpHadAuthoritativeUpdate = true
        const clientModelsList = newModelsByClient.get(client.id) ?? []
        clients.push({ id: client.id, displayName: client.displayName, available: true, modelsCount: clientModelsList.length })
        models.push(...clientModelsList)
      } else if (failedIds.has(client.id) && prevClient?.available) {
        // Installed client transiently failed handshake: preserve previous successful models and status.
        const prevModels = prevModelsByClient.get(client.id) ?? []
        clients.push({ ...prevClient, modelsCount: prevModels.length })
        models.push(...prevModels)
      } else {
        // Client genuinely uninstalled (not on PATH) or never succeeded before.
        if (!failedIds.has(client.id)) acpHadAuthoritativeUpdate = true
        clients.push({ id: client.id, displayName: client.displayName, available: false, modelsCount: 0 })
      }
    }
    // Preserve any models whose client id was not listed in `result.clients`.
    for (const [clientId, clientModelsList] of newModelsByClient) {
      if (!seenClientIds.has(clientId)) {
        acpHadAuthoritativeUpdate = true
        models.push(...clientModelsList)
      }
    }
    // If a custom client was removed from `acp.clients` (present in prev, absent in result), that is an authoritative removal.
    if (prev?.acp.clients.some(client => !seenClientIds.has(client.id))) {
      acpHadAuthoritativeUpdate = true
    }
    nextAcp = { models, clients }
  }

  const nextState: CatalogState = { updatedAt, pi: nextPi, acp: nextAcp }
  const hasAnySuccess = (nextPi.status === 'ready' && nextPi.models.length > 0) || nextAcp.models.length > 0
  const hasAnyAuthoritativeUpdate = !piTransientFailure || acpHadAuthoritativeUpdate
  // Never persist an empty/error-only snapshot; only persist when we have successful data
  // or an authoritative removal/logout cleared a previously persisted disk snapshot.
  const shouldPersist = hasAnyAuthoritativeUpdate && (hasAnySuccess || hasDiskState)
  return { state: nextState, shouldPersist }
}

export function createPiModelDirectory(probe: () => Promise<PiModelList> = discoverPiModels, options: PiModelDirectoryOptions = {}) {
  const ttlMs = options.ttlMs ?? DEFAULT_CATALOG_TTL_MS
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const now = options.now ?? (() => Date.now())

  let state: CatalogState | undefined = loadPersistedCatalog(options.cachePath, options.log)
  let hasDiskState = state !== undefined
  let generation = 0
  let appliedGeneration = 0
  let inFlight: { generation: number; promise: Promise<ModelDirectorySnapshot> } | undefined
  let persistChain = Promise.resolve()

  function snapshotOf(refreshing: boolean): ModelDirectorySnapshot {
    return toSnapshot(state, refreshing)
  }

  function isStale(): boolean {
    return !state || (now() - state.updatedAt >= ttlMs)
  }

  async function persistSnapshot(gen: number, nextState: CatalogState): Promise<void> {
    if (!options.cachePath) return
    const cachePath = options.cachePath
    const payload = buildPersistedPayload(nextState)
    persistChain = persistChain.catch(() => {}).then(async () => {
      if (gen !== appliedGeneration) return
      try {
        await mkdir(dirname(cachePath), { recursive: true })
        await atomicWriteAsync(cachePath, `${JSON.stringify(payload, null, 2)}\n`)
        hasDiskState = true
      } catch (error) {
        options.log?.('warn', 'failed to persist model catalog snapshot', {
          cachePath, error: error instanceof Error ? error.message : String(error),
        })
      }
    })
    await persistChain
  }

  function startRefresh(): Promise<ModelDirectorySnapshot> {
    if (inFlight) return inFlight.promise
    const gen = ++generation
    const run = async (): Promise<ModelDirectorySnapshot> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const probePromise = runDiscovery(probe, options.discoverAcp)
      const outcome = await (Number.isFinite(probeTimeoutMs) && probeTimeoutMs > 0
        ? Promise.race([
            probePromise.then(value => ({ timedOut: false as const, value })),
            new Promise<{ timedOut: true }>(resolve => {
              timer = setTimeout(() => resolve({ timedOut: true }), probeTimeoutMs)
              timer.unref?.()
            }),
          ])
        : probePromise.then(value => ({ timedOut: false as const, value })))
      if (timer !== undefined) clearTimeout(timer)

      if (outcome.timedOut) {
        options.log?.('warn', 'model directory probe timed out', { generation: gen, timeoutMs: probeTimeoutMs })
        if (inFlight?.generation === gen) inFlight = undefined
        // Suppress unhandled rejection when the timed-out probe eventually settles.
        void probePromise.catch(() => {})
        const snap = snapshotOf(inFlight !== undefined)
        if (gen === generation && gen >= appliedGeneration) {
          options.onUpdate?.(snap)
        }
        return snap
      }

      // Discard stale out-of-order generation results before mutating memory or disk.
      if (gen < generation || gen <= appliedGeneration) {
        return snapshotOf(inFlight !== undefined)
      }

      const merged = mergeDiscovery(state, outcome.value.pi, outcome.value.acp, now(), hasDiskState)
      state = merged.state
      appliedGeneration = gen
      if (merged.shouldPersist) {
        await persistSnapshot(gen, merged.state)
      }
      if (inFlight?.generation === gen) inFlight = undefined
      const snap = snapshotOf(inFlight !== undefined)
      if (gen === appliedGeneration) {
        options.onUpdate?.(snap)
      }
      return snap
    }

    const promise = run().finally(() => {
      if (inFlight?.generation === gen) inFlight = undefined
    })
    inFlight = { generation: gen, promise }
    return promise
  }

  /**
   * Read the model catalog using stale-while-revalidate semantics:
   * - When a memory or disk snapshot exists, returns immediately without blocking on subprocess probes.
   *   If stale (>= TTL) or `refresh` is true, triggers/joins a singleflight background refresh and reports `refreshing: true`.
   * - Only on a cold start with neither memory nor disk snapshot does `read()` await the initial singleflight probe.
   */
  async function read(refresh = false): Promise<ModelDirectorySnapshot> {
    if (state) {
      if (refresh || isStale()) {
        void startRefresh().catch(() => {})
      }
      return snapshotOf(inFlight !== undefined)
    }
    return startRefresh()
  }

  /** Trigger (or join) a singleflight background refresh and resolve once it settles. */
  function refresh(): Promise<ModelDirectorySnapshot> {
    return startRefresh()
  }

  /** Async startup warmup: kicks off a singleflight background refresh without blocking callers. */
  function warmup(): Promise<ModelDirectorySnapshot> {
    return startRefresh()
  }

  /** Advance generation and detach any in-flight probe so a subsequent refresh supersedes it. */
  function invalidate(): void {
    generation += 1
    inFlight = undefined
  }

  /** Await any currently in-flight background refresh (returns immediately if idle). */
  async function waitForIdle(): Promise<void> {
    if (inFlight) await inFlight.promise
    await persistChain
  }

  async function lookup(id: string, provider?: string) {
    const { models, defaultModel, piModelIds } = await read()
    if (provider !== undefined) return models.find(row => row.provider === provider && row.id === id)
    // The Pi default resolves among Pi models only: an ACP model never stands in for the Pi default.
    if (id === PI_DEFAULT_MODEL || id.trim().toLowerCase() === 'pi:default') {
      return models.find(row => row.publicId === defaultModel && piModelIds.has(row.publicId)) ?? models.find(row => piModelIds.has(row.publicId))
    }
    const exact = models.find(row => row.publicId === id)
    if (exact) return exact
    const parsed = parseModelId(id)
    if (parsed) {
      const byBase = models.find(row => row.publicId === parsed.baseId)
      if (byBase) return byBase
    }
    const bare = parsed?.client === PI_CLIENT_ID ? parsed.model : id
    const matches = models.filter(row => row.id === bare && piModelIds.has(row.publicId))
    return matches.length === 1 ? matches[0] : undefined
  }

  return { read, refresh, warmup, invalidate, waitForIdle, lookup }
}

export type PiModelDirectory = ReturnType<typeof createPiModelDirectory>

export interface RefreshModelDirectoryOnConfigChangeOptions {
  readonly onError?: (error: unknown) => void
  /** Invoked immediately when `config.json`'s `models` section changed, without waiting for subprocess probes. */
  readonly onModelsConfigChanged?: () => void
}

/**
 * Trigger one background singleflight refresh when `config.json` changes without clearing
 * the cached snapshot, so reads keep returning immediately without blocking. When `models`
 * changes externally, notify immediately so UI subscribers refresh without waiting for probes.
 * When `acp` configuration changes, advance generation so any in-flight probe started with
 * the old `acp.clients` registry is superseded and cannot overwrite the new discovery.
 */
export function refreshModelDirectoryOnConfigChange(
  directory: PiModelDirectory,
  next: Pick<WrenyardServiceConfig, 'acp' | 'models'>,
  previous: Pick<WrenyardServiceConfig, 'acp' | 'models'>,
  options?: ((error: unknown) => void) | RefreshModelDirectoryOnConfigChangeOptions,
): void {
  const onError = typeof options === 'function' ? options : options?.onError
  const onModelsConfigChanged = typeof options === 'function' ? undefined : options?.onModelsConfigChanged
  if (JSON.stringify(next.models ?? null) !== JSON.stringify(previous.models ?? null)) {
    onModelsConfigChanged?.()
  }
  if (JSON.stringify(next.acp ?? null) !== JSON.stringify(previous.acp ?? null)) {
    directory.invalidate()
  }
  void directory.refresh().catch(error => onError?.(error))
}
