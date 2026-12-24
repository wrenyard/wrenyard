import { isIPv4 } from 'node:net'
import { isAbsolute, resolve } from 'node:path'
import { isReasoningEffort } from '@wrenyard/models'
import { MODEL_CONFIG_SLOTS, type LegacyBotSlot } from '@wrenyard/protocol'
import { RELAY_MIN_TOKEN_LENGTH } from '@wrenyard/protocol/relay'
import { MESH_DEFAULT_LAN_PORT, MESH_MIN_TOKEN_LENGTH, isExactHttpsOrigin } from '@wrenyard/protocol/mesh'
import { normalizeWorktreeRootConfig } from './worktree-roots.mts'
import { MIN_WORKSPACE_SYNC_INTERVAL_MS, type ConfigRecord, type MeshConfig, type ModelSlotConfig, type NodePeerConfig, type NodeRegistryConfig, type WrenyardEndpointConfig, type WrenyardModelsConfig, type WrenyardServiceConfig } from './types.mts'

export interface NormalizeWrenyardConfigOptions {
  configDir: string
  env?: NodeJS.ProcessEnv
  warn?: (message: string) => void
}

export function normalizeWrenyardServiceConfig(
  config: ConfigRecord,
  options: NormalizeWrenyardConfigOptions,
): WrenyardServiceConfig {
  const env = options.env ?? process.env
  const service = record(config.service)
  const serviceIpc = normalizeServiceIpcConfig(record(service.ipc))
  const workspace = record(config.workspace)
  const workspaceRoot = resolveWorkspaceRoot(workspace.root, options.configDir, env)
  const endpoint = normalizeWrenyardEndpointConfig(config.endpoint)
  const router = record(config.router)
  const bounded = (value: unknown, max: number) => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max ? value : undefined
  const intervalMs = bounded(router.intervalMs, 2147483647)
  const workspaceSync = record(config.workspaceSync)
  const syncIntervalMs = bounded(workspaceSync.intervalMs, 2147483647)
  if (Object.hasOwn(router, 'concurrency')) options.warn?.('router.concurrency is ignored; admission is dynamic')
  // `sessionTimeoutMs` is an alias of `workerTimeoutMs`: one limit for every external Pi session.
  const workerTimeoutMs = bounded(router.workerTimeoutMs ?? router.sessionTimeoutMs, 2147483647)
  // A ticket channel Bot turn keeps its own limit. An invalid value reads back as absent, so the default applies.
  const botTimeoutMs = bounded(router.botTimeoutMs, 2147483647)
  if (Object.hasOwn(router, 'botTimeoutMs') && botTimeoutMs === undefined) options.warn?.('router.botTimeoutMs is invalid; the default ticket Bot turn timeout applies')
  const maxWorkerRounds = router.maxWorkerRounds === 0 ? 0 : bounded(router.maxWorkerRounds, Number.MAX_SAFE_INTEGER)
  const reviewerMaxToolCalls = bounded(router.reviewerMaxToolCalls, Number.MAX_SAFE_INTEGER - 5)
  const compactionThresholdTokens = bounded(router.compactionThresholdTokens, Number.MAX_SAFE_INTEGER)
  if (Object.hasOwn(router, 'compactionThresholdTokens') && compactionThresholdTokens === undefined) options.warn?.('router.compactionThresholdTokens is invalid; the default compaction threshold applies')
  const pauseGraceMs = bounded(router.pauseGraceMs, 2147483647)
  const turnTimeoutMs = bounded(record(config.bots).turnTimeoutMs, 2147483647)
  const alerts = record(config.botAlerts)
  const bark = record(alerts.bark)
  const drainMode = router.drainMode === 'turn' || router.drainMode === 'instant' ? router.drainMode : undefined
  const worktreeRoots = normalizeWorktreeRootConfig(router, options.warn)
  const web = record(config.web)
  const allowedOrigins = web.allowedOrigins
  if (allowedOrigins !== undefined && !(Array.isArray(allowedOrigins) && allowedOrigins.every(isExactHttpsOrigin))) {
    throw new Error('web.allowedOrigins requires exact HTTPS origins')
  }
  const access = record(web.cfAccess)
  let cfAccess
  if (web.cfAccess !== undefined) {
    const domain = String(access.teamDomain).replace(/^https:\/\//, '').replace(/\/$/, '')
    if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/i.test(domain) || typeof access.aud !== 'string' || !access.aud.trim()) {
      throw new Error('Invalid web.cfAccess teamDomain or aud')
    }
    cfAccess = { teamDomain: domain, aud: access.aud }
  }
  const models = normalizeWrenyardModelsConfig(config.models, options.warn)
  const update = record(config.update)
  const manifestUrl = stringValue(update.manifestUrl, '')
  const updateIntervalMs = bounded(update.intervalMs, 2147483647)
  const envName = stringValue(config.envName, '')
  if (config.envName !== undefined && !envName) options.warn?.('envName is invalid; the host name applies')
  const nodes = normalizeNodeRegistryConfig(config.nodes)
  // Requests the relay forwards arrive under the relay's name, not as loopback requests: the web service must
  // verify Access tokens itself and accept the relay's origin, or it refuses every forwarded request.
  if (nodes?.relay.enabled) {
    if (!cfAccess) throw new Error('web.cfAccess is required when nodes.relay.enabled is true')
    if (!allowedOrigins?.includes(nodes.relay.url)) throw new Error('web.allowedOrigins must include nodes.relay.url when nodes.relay.enabled is true')
  }
  // The mesh public address is passed separately to webAccess so it does not pollute explicit web.allowedOrigins.
  if (nodes?.mesh?.publicUrl !== undefined && !cfAccess) throw new Error('web.cfAccess is required when nodes.publicUrl is set')

  // Project runtime settings from the raw document. Unknown keys are carried
  // through by config writes and never enter the runtime configuration.
  return {
    service: {
      enabled: booleanValue(service.enabled, true),
      ...(serviceIpc ? { ipc: serviceIpc } : {}),
    },
    ...(config.web === undefined ? {} : { web: { allowedOrigins, cfAccess } }),
    ...(nodes === undefined ? {} : { nodes }),
    ...(manifestUrl ? { update: { manifestUrl, intervalMs: updateIntervalMs } } : {}),
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(envName ? { envName } : {}),
    ...(config.workspaceSync === undefined ? {} : { workspaceSync: {
      enabled: workspaceSync.enabled === true,
      ...(syncIntervalMs === undefined ? {} : { intervalMs: Math.max(MIN_WORKSPACE_SYNC_INTERVAL_MS, syncIntervalMs) }),
    } }),
    ...(models === undefined ? {} : { models }),
    ...(config.botAlerts === undefined ? {} : { botAlerts: {
      app: alerts.app !== false,
      connectors: Object.fromEntries(Object.entries(record(alerts.connectors)).map(([id, enabled]) => [id, enabled !== false])),
      ...(typeof bark.url === 'string' && { bark: { enabled: bark.enabled === true, url: bark.url.trim(),
        minSeverity: bark.minSeverity === 'info' || bark.minSeverity === 'critical' ? bark.minSeverity : 'warning' } }),
    } }),
    ...(turnTimeoutMs === undefined ? {} : { bots: { turnTimeoutMs } }),
    ...(intervalMs || workerTimeoutMs || botTimeoutMs || maxWorkerRounds !== undefined || reviewerMaxToolCalls || compactionThresholdTokens || pauseGraceMs || drainMode || worktreeRoots.worktreeRoot || worktreeRoots.worktreeRoots ? {
      router: { intervalMs, workerTimeoutMs, ...(botTimeoutMs && { botTimeoutMs }), ...(maxWorkerRounds !== undefined && { maxWorkerRounds }),
        ...(reviewerMaxToolCalls && { reviewerMaxToolCalls }), ...(compactionThresholdTokens && { compactionThresholdTokens }), ...(pauseGraceMs && { pauseGraceMs }), ...(drainMode && { drainMode }), ...worktreeRoots },
    } : {}),
    workspaceRoot,
    ...(!stringValue(workspace.root, '') && !env.WRENYARD_WORKSPACE?.trim() && { workspaceFallback: true }),
  }
}

/**
 * Normalize the optional node block: the legacy peer list, the relay switch and the mesh self-description.
 * Every peer needs a name; a tunnel, the relay URL and the mesh addresses must be exact HTTPS origins, and
 * an enabled relay needs its URL and a shared credential of at least 32 characters. An invalid block is a
 * startup error, like an invalid `web` block.
 */
export function normalizeNodeRegistryConfig(value: unknown): NodeRegistryConfig | undefined {
  if (value === undefined) return undefined
  // record() hands back a fresh object for anything but a plain object.
  const raw = record(value)
  if (raw !== value) throw new Error('nodes must be an object')
  const entries = raw.peers === undefined ? [] : raw.peers
  const peers: NodePeerConfig[] = []
  if (!Array.isArray(entries)) throw new Error('nodes.peers must be an array of peers')
  for (const entry of entries) {
    const peer = record(entry)
    const name = stringValue(peer.name, '')
    const tunnel = peer.tunnel
    if (!name || (tunnel !== undefined && !isExactHttpsOrigin(tunnel))) {
      throw new Error('nodes.peers requires a name and an exact HTTPS tunnel origin for every peer')
    }
    peers.push({ name, ...(tunnel !== undefined && { tunnel }) })
  }
  const relay = record(raw.relay)
  const url = relay.url
  if (raw.relay !== undefined && (relay !== raw.relay || (relay.enabled !== undefined && typeof relay.enabled !== 'boolean')
    || (relay.token !== undefined && typeof relay.token !== 'string'))) {
    throw new Error('Invalid nodes.relay')
  }
  if (url !== undefined && !isExactHttpsOrigin(url)) throw new Error('nodes.relay.url requires an exact HTTPS origin')
  if (raw.agentTasks !== undefined && typeof raw.agentTasks !== 'boolean') {
    throw new Error('Invalid nodes.agentTasks')
  }
  const agentTasks = raw.agentTasks
  const mesh = normalizeMeshConfig(raw, peers)
  const extra = { ...(mesh && { mesh }), ...(agentTasks !== undefined && { agentTasks }) }
  if (relay.enabled !== true) return { peers, relay: { enabled: false }, ...extra }
  if (url === undefined) throw new Error('nodes.relay.url is required when nodes.relay.enabled is true')
  const token = stringValue(relay.token, '')
  if (!token) throw new Error('nodes.relay.token is required when nodes.relay.enabled is true')
  if (token.length < RELAY_MIN_TOKEN_LENGTH) {
    throw new Error(`nodes.relay.token requires at least ${RELAY_MIN_TOKEN_LENGTH} characters when nodes.relay.enabled is true`)
  }
  return { peers, relay: { enabled: true, url, token }, ...extra }
}

/**
 * The mesh self-description, or undefined while `nodes.meshToken` is not configured: the credential is the
 * switch of the mesh, so without it none of the other keys is read. A public address needs the credential and
 * Access verification, a directory service address needs the credential, and the tunnels of the legacy peer
 * list become seeds.
 */
function normalizeMeshConfig(raw: ConfigRecord, peers: NodePeerConfig[]): MeshConfig | undefined {
  const token = raw.meshToken
  if (token === undefined || (typeof token === 'string' && !token.trim())) {
    // Without the credential the mesh stays off, but an address only the mesh uses is still a configuration error.
    if (raw.publicUrl !== undefined) throw new Error('nodes.meshToken is required when nodes.publicUrl is set')
    if (raw.trackerUrl !== undefined) throw new Error('nodes.meshToken is required when nodes.trackerUrl is set')
    return undefined
  }
  if (typeof token !== 'string') throw new Error('Invalid nodes.meshToken')
  const meshToken = token.trim()
  if (meshToken.length < MESH_MIN_TOKEN_LENGTH) throw new Error(`nodes.meshToken requires at least ${MESH_MIN_TOKEN_LENGTH} characters`)
  const publicUrl = exactOrigin(raw.publicUrl, 'nodes.publicUrl')
  const trackerUrl = exactOrigin(raw.trackerUrl, 'nodes.trackerUrl')
  const seeds = raw.seeds === undefined ? [] : raw.seeds
  if (!Array.isArray(seeds)) throw new Error('nodes.seeds must be an array of exact HTTPS origins')
  const origins: string[] = []
  for (const seed of seeds) {
    if (!isExactHttpsOrigin(seed)) throw new Error('nodes.seeds requires an exact HTTPS origin for every entry')
    if (!origins.includes(seed)) origins.push(seed)
  }
  for (const peer of peers) if (peer.tunnel && !origins.includes(peer.tunnel)) origins.push(peer.tunnel)
  const lan = record(raw.lan)
  const port = lan.port === undefined || (typeof lan.port === 'number' && Number.isInteger(lan.port) && lan.port >= 1 && lan.port <= 65535)
  if (raw.lan !== undefined && (lan !== raw.lan || (lan.enabled !== undefined && typeof lan.enabled !== 'boolean') || !port)) {
    throw new Error('Invalid nodes.lan')
  }
  return {
    meshToken,
    ...(publicUrl !== undefined && { publicUrl }),
    ...(trackerUrl !== undefined && { trackerUrl }),
    seeds: origins,
    lan: { enabled: lan.enabled !== false, port: typeof lan.port === 'number' ? lan.port : MESH_DEFAULT_LAN_PORT },
  }
}

/** The exact HTTPS origin in `value`, absent when it is not configured. */
function exactOrigin(value: unknown, key: string): string | undefined {
  if (value === undefined) return undefined
  if (!isExactHttpsOrigin(value)) throw new Error(`${key} requires an exact HTTPS origin`)
  return value
}

export function parseModelEndpointUrl(value: string) {
  const url = URL.parse(value)
  if (!url || url.username || url.password || /[?#]/.test(value)) return undefined
  const host = url.hostname
  const loopback = host === 'localhost' || host === '[::1]' || (isIPv4(host) && host.startsWith('127.'))
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return undefined
  return { url: url.href.replace(/\/+$/, ''), loopback }
}

export function normalizeWrenyardEndpointConfig(value: unknown): WrenyardEndpointConfig | undefined {
  const raw = record(value)
  const base = parseModelEndpointUrl(stringValue(raw.url, ''))
  const token = stringValue(raw.token, '')
  if (!base || (!token && !base.loopback)) return undefined
  return { url: base.url, token }
}

/**
 * Normalize the optional static model slots beside the endpoint.
 * A missing model id or an unknown reasoning level reads back as
 * absent, so an incomplete entry never becomes a callable route.
 * A `fallback` left in a slot by an older version is ignored.
 */
export function normalizeWrenyardModelsConfig(value: unknown, warn?: (message: string) => void): WrenyardModelsConfig | undefined {
  const raw = record(value)
  const models: WrenyardModelsConfig = {}
  for (const role of MODEL_CONFIG_SLOTS) {
    const slot = normalizeDeterminedModelConfig(raw[role])
    if (slot) models[role] = slot
  }
  // Merged on read: the file keeps its retired keys until the model settings are saved.
  if (!models.bots) {
    const legacy = legacyBotSlot(raw, warn)
    if (legacy) models.bots = legacy.slot
  }
  return Object.keys(models).length ? models : undefined
}

/**
 * The Bot slot merged from the retired per-surface keys: `channelBot` first because that Bot also served
 * as the project Bot. Only the first usable key applies. Two keys with different models are reported once,
 * without naming the models.
 */
export function legacyBotSlot(raw: ConfigRecord, warn?: (message: string) => void): { role: LegacyBotSlot; slot: ModelSlotConfig } | undefined {
  const channel = normalizeDeterminedModelConfig(raw.channelBot)
  const ticket = normalizeDeterminedModelConfig(raw.ticketBot)
  if (channel?.model && ticket?.model && channel.model !== ticket.model) {
    warn?.('models.channelBot and models.ticketBot select different models; models.channelBot applies to every Bot until the model settings are saved')
  }
  if (channel) return { role: 'channelBot', slot: channel }
  if (ticket) return { role: 'ticketBot', slot: ticket }
  return undefined
}

function normalizeDeterminedModelConfig(value: unknown): ModelSlotConfig | undefined {
  const raw = record(value)
  const model = stringValue(raw.model, '')
  if (!model || (raw.reasoningEffort !== undefined && !isReasoningEffort(raw.reasoningEffort))) return undefined
  return { model, ...(isReasoningEffort(raw.reasoningEffort) ? { reasoningEffort: raw.reasoningEffort } : {}), ...(typeof raw.vision === 'boolean' ? { vision: raw.vision } : {}) }
}

function normalizeServiceIpcConfig(raw: ConfigRecord): WrenyardServiceConfig['service']['ipc'] | undefined {
  const path = stringValue(raw.path, '')
  return path ? { path } : undefined
}

function resolveWorkspaceRoot(value: unknown, configDir: string, env: NodeJS.ProcessEnv): string {
  const configured = stringValue(value, '')
  if (configured) return resolveConfigRelativePath(configured, configDir)

  const envWorkspace = env.WRENYARD_WORKSPACE?.trim()
  if (envWorkspace) return resolve(envWorkspace)

  return configDir
}

function resolveConfigRelativePath(value: string, configDir: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(configDir, value)
}

function record(value: unknown): ConfigRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ConfigRecord : {}
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}
