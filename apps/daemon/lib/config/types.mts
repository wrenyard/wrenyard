import type { EffectiveModelChoice, LegacyBotSlot, ModelConfigSlot } from '@wrenyard/protocol'
import type { WorktreeRootConfig } from './worktree-roots.mts'

/** Default hard timeout of every agent run and session (Worker, Reviewer, Planner, Bot, interactive). */
export const DEFAULT_PI_SESSION_TIMEOUT_MS = 2 * 60 * 60 * 1000
/** Default minimum free disk space floor (5 GiB = 5120 MiB) required before creating a new worktree. */
export const DEFAULT_ROUTER_MIN_FREE_DISK_MB = 5 * 1024

export const DEFAULT_WORKSPACE_SYNC_INTERVAL_MS = 5 * 60_000
export const MIN_WORKSPACE_SYNC_INTERVAL_MS = 60_000

export type ConfigRecord = Record<string, unknown>

export interface WorkspaceSyncConfig {
  enabled: boolean
  intervalMs?: number
}

export type ConfiguredModelChoice = Omit<EffectiveModelChoice, 'reasoningEffort'> & { reasoningEffort?: EffectiveModelChoice['reasoningEffort'] }
export type ModelChoice = EffectiveModelChoice
/** The model of one slot: an effort can be omitted so the target role supplies its default. */
export type ModelSlotConfig = ConfiguredModelChoice

export type WrenyardModelsConfig = Partial<Record<ModelConfigSlot, ModelSlotConfig>>

/** Custom ACP clients added through `acp.clients`, merged into the built-in discovery registry. */
export interface AcpConfig {
  /** Validated entries by client id, in the shape the discovery registry merges (a custom id replaces a builtin). */
  clients?: Record<string, { command: string; args: string[]; displayName: string }>
}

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
  /** Device name reported by `daemon.status` and `/api/health`; defaults to the host name. */
  envName?: string
  workspaceSync?: WorkspaceSyncConfig
  models?: WrenyardModelsConfig
  acp?: AcpConfig
  /** `workerTimeoutMs` (or alias `sessionTimeoutMs`) limits every agent run and session (default 2 hours). */
  router?: ({ intervalMs?: number; workerTimeoutMs?: number; maxWorkerRounds?: number; pauseGraceMs?: number; drainMode?: 'turn' | 'instant'; acpInitializeTimeoutMs?: number; minFreeDiskMb?: number } & WorktreeRootConfig)
  workspaceRoot: string
  /** The config directory was used because no workspace was selected. */
  workspaceFallback?: boolean
}
