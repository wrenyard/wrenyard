import type { EffectiveModelChoice, LegacyBotSlot, ModelConfigSlot } from '@wrenyard/protocol'
import type { WorktreeRootConfig } from './worktree-roots.mts'

/** Default work timeout of one external Pi session: a coding Worker or a read-only reviewer. */
export const DEFAULT_PI_SESSION_TIMEOUT_MS = 2 * 60 * 60 * 1000

/** Default timeout of one Bot turn: the ticket channel Bot and a channel Bot. */
export const DEFAULT_BOT_TURN_TIMEOUT_MS = 30 * 60_000

/** Default auto-compaction context threshold for every Pi session (Worker, Reviewer, Planner, Bot, interactive). */
export const DEFAULT_COMPACTION_THRESHOLD_TOKENS = 200_000

export const DEFAULT_WORKSPACE_SYNC_INTERVAL_MS = 5 * 60_000
export const MIN_WORKSPACE_SYNC_INTERVAL_MS = 60_000

export type ConfigRecord = Record<string, unknown>

export interface WorkspaceSyncConfig {
  enabled: boolean
  intervalMs?: number
}

/** The daemon's Chat Base URL and bearer credential. */
export type WrenyardEndpointConfig = {
  url: string
  token: string
}

export type ConfiguredModelChoice = Omit<EffectiveModelChoice, 'reasoningEffort'> & { reasoningEffort?: EffectiveModelChoice['reasoningEffort'] }
export type ModelChoice = EffectiveModelChoice
/** The model of one slot: an effort can be omitted so the target role supplies its default. */
export type ModelSlotConfig = ConfiguredModelChoice

export type WrenyardModelsConfig = Partial<Record<ModelConfigSlot, ModelSlotConfig>>

/** The hosted Web App: the only origin allowed when `web.allowedOrigins` is not configured. */
export const hostedWebOrigin = 'https://app.wrenyard.com'

export interface WebConfig {
  allowedOrigins?: string[]
  cfAccess?: { teamDomain: string; aud: string }
}

/** One entry of the legacy peer list; `name` equals the `envName` that device reports. */
export interface NodePeerConfig {
  name: string
  /** Exact HTTPS origin of the device's tunnel; absent when the device has no tunnel. */
  tunnel?: string
}

/** What a device says about itself to join the mesh. Present once `nodes.meshToken` is configured; that credential is the switch of every mesh behavior. */
export interface MeshConfig {
  /** The shared credential of every device. It never leaves the daemon. */
  meshToken: string
  /** Exact HTTPS origin this device is reached at from the public internet; a device with one forwards for the others. */
  publicUrl?: string
  /** Exact HTTPS origin of the directory service. */
  trackerUrl?: string
  /** Exact HTTPS origins tried first when the directory service is down and nothing is cached: `nodes.seeds`, then the tunnels of `nodes.peers`. */
  seeds: string[]
  lan: { enabled: boolean; port: number }
}

export interface NodeRegistryConfig {
  /** The legacy peer list. It is optional, and once the mesh is on only its tunnels are read, as seeds. */
  peers: NodePeerConfig[]
  /** An enabled relay carries everything the outbound tunnel needs; its credential never leaves the daemon. */
  relay: { enabled: false } | { enabled: true; url: string; token: string }
  mesh?: MeshConfig
  /** Set to `false` to refuse background agent tasks from other devices; defaults to accepting when omitted. */
  agentTasks?: boolean
}

export type AlertSeverity = 'info' | 'warning' | 'critical'

export interface BotAlertsConfig {
  app?: boolean
  /** Per-connector overrides keyed by device-local connector id. */
  connectors?: Record<string, boolean>
  bark?: { enabled: boolean; url: string; minSeverity?: AlertSeverity }
}

export interface WrenyardServiceConfig {
  botAlerts?: BotAlertsConfig
  web?: WebConfig
  /** Peer devices and the relay switch, published by `/api/health`; absent when the device registers none. */
  nodes?: NodeRegistryConfig
  update?: { manifestUrl?: string; intervalMs?: number }
  service: {
    enabled: boolean
    ipc?: {
      path?: string
    }
  }
  endpoint?: WrenyardEndpointConfig
  /** Device name reported by `daemon.status` and `/api/health`; defaults to the host name. */
  envName?: string
  workspaceSync?: WorkspaceSyncConfig
  models?: WrenyardModelsConfig
  bots?: { turnTimeoutMs: number }
  /** `workerTimeoutMs` limits every external Pi session; `botTimeoutMs` limits one ticket channel Bot turn; `compactionThresholdTokens` sets the auto-compaction threshold for every Pi session (default 200,000). */
  router?: ({ intervalMs?: number; workerTimeoutMs?: number; botTimeoutMs?: number; maxWorkerRounds?: number; reviewerMaxToolCalls?: number; compactionThresholdTokens?: number; pauseGraceMs?: number; drainMode?: 'turn' | 'instant' } & WorktreeRootConfig)
  workspaceRoot: string
  /** The config directory was used because no workspace was selected. */
  workspaceFallback?: boolean
}
