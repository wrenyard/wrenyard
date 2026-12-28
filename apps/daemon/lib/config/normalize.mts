import { isAbsolute, resolve } from 'node:path'
import { normalizeAcpCustomClients } from '../daemon/execution/index.mts'
import { isReasoningEffort } from '@wrenyard/models'
import {
  MODEL_CONFIG_SLOTS,
  isDefaultModelId,
  parseModelId,
  slotAllowsAcp,
  slotAllowsClient,
  type LegacyBotSlot,
  type ModelConfigSlot,
} from '@wrenyard/protocol'
import { RELAY_MIN_TOKEN_LENGTH } from '@wrenyard/protocol/relay'
import { MESH_DEFAULT_LAN_PORT, MESH_MIN_TOKEN_LENGTH, isExactHttpsOrigin } from '@wrenyard/protocol/mesh'
import { parseBarkUrl } from '../daemon/services/bark.mts'
import { normalizeWorktreeRootConfig } from './worktree-roots.mts'
import { MIN_WORKSPACE_SYNC_INTERVAL_MS, type AcpConfig, type BotAlertsConfig, type ConfigRecord, type MeshConfig, type ModelSlotConfig, type NodePeerConfig, type NodeRegistryConfig, type WrenyardModelsConfig, type WrenyardServiceConfig } from './types.mts'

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
  if (Object.hasOwn(config, 'endpoint')) options.warn?.('endpoint is deprecated and ignored. Configure models and authentication in Pi.')
  const router = record(config.router)
  const bounded = (value: unknown, max: number) => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max ? value : undefined
  const intervalMs = bounded(router.intervalMs, 2147483647)
  const workspaceSync = record(config.workspaceSync)
  const syncIntervalMs = bounded(workspaceSync.intervalMs, 2147483647)
  if (Object.hasOwn(router, 'concurrency')) options.warn?.('router.concurrency is ignored; admission is dynamic')
  // `sessionTimeoutMs` is an alias of `workerTimeoutMs`: one limit for every agent run and session.
  const workerTimeoutMs = bounded(router.workerTimeoutMs ?? router.sessionTimeoutMs, 2147483647)
  const maxWorkerRounds = router.maxWorkerRounds === 0 ? 0 : bounded(router.maxWorkerRounds, Number.MAX_SAFE_INTEGER)
  const acpInitializeTimeoutMs = bounded(router.acpInitializeTimeoutMs, 2_147_483_647)
  const pauseGraceMs = bounded(router.pauseGraceMs, 2147483647)
  const minFreeDiskMb = router.minFreeDiskMb === 0 ? 0 : bounded(router.minFreeDiskMb, 2147483647)
  const alerts = record(config.botAlerts)
  const bark = normalizeBarkConfig(alerts.bark)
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
    ...(envName ? { envName } : {}),
    ...(config.workspaceSync === undefined ? {} : { workspaceSync: {
      enabled: workspaceSync.enabled === true,
      ...(syncIntervalMs === undefined ? {} : { intervalMs: Math.max(MIN_WORKSPACE_SYNC_INTERVAL_MS, syncIntervalMs) }),
    } }),
    ...(models === undefined ? {} : { models }),
    ...(config.acp === undefined ? {} : { acp: normalizeAcpConfig(config.acp, options.warn) }),
    ...(config.botAlerts === undefined ? {} : { botAlerts: {
      app: alerts.app !== false,
      connectors: Object.fromEntries(Object.entries(record(alerts.connectors)).map(([id, enabled]) => [id, enabled !== false])),
      ...(bark === undefined ? {} : { bark }),
    } }),
    ...(intervalMs || workerTimeoutMs || maxWorkerRounds !== undefined || pauseGraceMs || drainMode || acpInitializeTimeoutMs || minFreeDiskMb !== undefined || worktreeRoots.worktreeRoot || worktreeRoots.worktreeRoots ? {
      router: { ...(intervalMs && { intervalMs }), ...(workerTimeoutMs && { workerTimeoutMs }), ...(maxWorkerRounds !== undefined && { maxWorkerRounds }),
        ...(pauseGraceMs && { pauseGraceMs }), ...(drainMode && { drainMode }), ...(acpInitializeTimeoutMs && { acpInitializeTimeoutMs }), ...(minFreeDiskMb !== undefined && { minFreeDiskMb }), ...worktreeRoots },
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

/**
 * Normalize the optional `acp` block. Invalid `acp.clients` entries are skipped with one warning naming no command.
 * The result keeps the registry's map shape so discovery applies the same rule: a custom id replaces a builtin.
 */
export function normalizeAcpConfig(value: unknown, warn?: (message: string) => void): AcpConfig {
  const raw = record(value)
  if (raw !== value) throw new Error('acp must be an object')
  if (raw.clients === undefined) return {}
  const clients: NonNullable<AcpConfig['clients']> = {}
  for (const client of normalizeAcpCustomClients(raw.clients)) {
    clients[client.id] = { command: client.command, args: [...client.args], displayName: client.displayName }
  }
  const requested = raw.clients && typeof raw.clients === 'object' ? Object.keys(raw.clients).length : 0
  if (requested > Object.keys(clients).length) {
    warn?.(`acp.clients: ${requested - Object.keys(clients).length} invalid ${requested - Object.keys(clients).length === 1 ? 'entry was' : 'entries were'} ignored`)
  }
  return { clients }
}

/**
 * Normalize the optional static model slots.
 * A missing model id or an unknown reasoning level reads back as
 * absent, so an incomplete entry never becomes a callable route.
 * A `fallback` left in a slot by an older version is ignored.
 * `fallbacks` is kept for the Worker and Reviewer, the slots with an ACP driver, and dropped elsewhere.
 */
export function normalizeWrenyardModelsConfig(value: unknown, warn?: (message: string) => void): WrenyardModelsConfig | undefined {
  const raw = record(value)
  const models: WrenyardModelsConfig = {}
  for (const role of MODEL_CONFIG_SLOTS) {
    const slot = normalizeDeterminedModelConfig(raw[role], role)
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
  const channel = normalizeDeterminedModelConfig(raw.channelBot, 'bots')
  const ticket = normalizeDeterminedModelConfig(raw.ticketBot, 'bots')
  if (channel?.model && ticket?.model && channel.model !== ticket.model) {
    warn?.('models.channelBot and models.ticketBot select different models; models.channelBot applies to every Bot until the model settings are saved')
  }
  if (channel) return { role: 'channelBot', slot: channel }
  if (ticket) return { role: 'ticketBot', slot: ticket }
  return undefined
}

function normalizeDeterminedModelConfig(value: unknown, role?: ModelConfigSlot): ModelSlotConfig | undefined {
  const raw = record(value)
  const rawModel = stringValue(raw.model, '')
  if (!rawModel || (raw.reasoningEffort !== undefined && !isReasoningEffort(raw.reasoningEffort))) return undefined
  const parsed = parseModelId(rawModel)
  if (!parsed || isDefaultModelId(parsed.id)) return undefined
  if (role && !slotAllowsClient(role, parsed.client)) return undefined
  const fallbacks = role && slotAllowsAcp(role) ? normalizedModelList(raw.fallbacks) : []
  return {
    model: parsed.id,
    ...(isReasoningEffort(raw.reasoningEffort) ? { reasoningEffort: raw.reasoningEffort } : {}),
    ...(typeof raw.vision === 'boolean' ? { vision: raw.vision } : {}),
    ...(fallbacks.length ? { fallbacks } : {}),
  }
}

/** Valid, non-default, deduplicated canonical model ids of an array; anything else is dropped. */
function normalizedModelList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const parsed = parseModelId(item)
    if (!parsed || isDefaultModelId(parsed.id) || out.includes(parsed.id)) continue
    out.push(parsed.id)
  }
  return out
}

function normalizeBarkConfig(value: unknown): BotAlertsConfig['bark'] | undefined {
  if (value === undefined) return undefined
  const bark = record(value)
  if (bark !== value) throw new Error('botAlerts.bark must be an object')
  if (bark.url !== undefined && typeof bark.url !== 'string') {
    throw new Error('Bark 推送地址格式无效，请填写不含认证信息的完整地址')
  }
  const url = typeof bark.url === 'string' ? bark.url.trim() : ''
  if (url) parseBarkUrl(url)
  return {
    enabled: bark.enabled === true && !!url,
    url,
    minSeverity: bark.minSeverity === 'info' || bark.minSeverity === 'critical' ? bark.minSeverity : 'warning',
  }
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
