import type { ReasoningEffort } from '@wrenyard/models'
import type { RpcMethod } from '../common/methods.ts'
import type { AttachmentInput } from './attachments.ts'
import type {
  ContextInspection,
  SessionContextInspectParams,
} from './context.ts'
import type {
  SessionEventsParams,
  SessionEventsResult,
  SessionInterruptParams,
  SessionInterruptResult,
  SessionListParams,
  SessionListResult,
  SessionSendResult,
} from './types.ts'

/**
 * The unified public reasoning-effort ladder. Declared here as a plain string
 * union so the wire DTO stays independent of any runtime package; it mirrors
 * the exact vocabulary `@wrenyard/models` owns.
 */
export type SessionReasoningEffort = ReasoningEffort

/** Params of `session.send`, with the optional attachment batch. */
export interface SessionSendParams {
  sessionId: string
  text: string
  model:
    | { provider: string; model: string; reasoningEffort?: SessionReasoningEffort; fast?: boolean }
    /** Auto selects the shared automatic route resolution at send time. */
    | { auto: true; reasoningEffort?: SessionReasoningEffort }
  attachments?: AttachmentInput[]
  /** Optional provenance of a bot-originated send; absent on ordinary sends. */
  sender?: { botId: string }
}

/** Params of `session.media.read`: one session file by its canonical path. */
export interface SessionMediaReadParams {
  sessionId: string
  /** The session file's canonical absolute path. */
  path: string
}

/**
 * Result of `session.media.read`: the reference's canonical path and MIME type.
 * `dataUrl` is present only when a bounded image preview was produced; a
 * non-image (or non-previewable) reference returns metadata only.
 */
export interface SessionMediaReadResult {
  path: string
  mime: string
  dataUrl?: string
}

/**
 * Params of `session.updateMetadata`: one session and the list flags to change.
 * A field that is omitted keeps its prior value; at least one must be present.
 */
export interface SessionUpdateMetadataParams {
  sessionId: string
  archived?: boolean
  pinned?: boolean
}

/** Result of `session.updateMetadata`: empty on success. */
export type SessionUpdateMetadataResult = Record<string, never>

/** The gateway protocol a selectable main reasoning model runs through. */
export type SessionInferenceMode = 'openai_chat' | 'openai_responses' | 'anthropic_messages'

/**
 * One selectable main-session model row: the shared supply DTO consumed by the
 * composer and the settings model pickers. `runtime` is the one inference mode
 * chosen for this row; the remaining facts mirror the provider catalog so the
 * picker can render descriptive tooltips and badges without re-resolving.
 */
export interface SessionModelEntry {
  /** Provider/model public id, exactly `provider/model`. */
  publicId: string
  provider: string
  providerDisplayName: string
  model: string
  displayName: string
  runtime: SessionInferenceMode
  /** Required non-empty route-owned reasoning levels this model can materialize. */
  reasoningEfforts: ReasoningEffort[]
  /** Input modalities supported by this model when declared. */
  capabilities?: readonly ('text' | 'image')[]
  /** Maximum input tokens this route accepts when declared. */
  maxInputTokens?: number
  /** Full input modalities this route accepts when declared. */
  inputModalities?: readonly string[]
  /** Quota provider id backing this model: the catalog `quotaProvider`, else `provider`. */
  quotaProvider?: string
  contextWindow?: number
  maxOutputTokens?: number
  free?: boolean
  effectiveTps?: number | null
  /** Unified quota state of this offering; absent when no quota was assessed. */
  quotaState?: 'abundant' | 'sufficient' | 'insufficient' | 'exhausted'
  /** How that state was obtained; absent when no quota was assessed. */
  quotaEvidence?: 'measured' | 'unknown_by_design' | 'not_obtained'
  /** Per-provider quota summary shown in the model picker group header. */
  providerQuotaSummary?: string
  /** True when a verified, distinct upstream Fast mode exists for this route. */
  supportsFast?: boolean
  /** Catalog intelligence tier of this offering; absent when genuinely unknown. */
  intelligence?: 'low' | 'mid' | 'high' | 'premium'
  /** Automatic routing preview score for this provider/model; absent when unrated. */
  routingScore?: number
  /** True when the route's recent health window exceeds the configured
   *  error-rate threshold; absent when no health data was available. */
  unhealthy?: boolean
  /** Circuit state of this model's own route; absent while the route is healthy. */
  routeState?: 'rate_limited' | 'quota_exhausted' | 'auth_failed' | 'access_denied' | 'model_unavailable'
  /** Phase of the route: `open` while a fault blocks it. */
  routePhase?: 'closed' | 'open'
  /** When the route admits requests again (ISO 8601), while it is blocked. */
  routeUntil?: string
}

export interface SessionMethods {
  'session.list': RpcMethod<SessionListParams, SessionListResult>
  'session.send': RpcMethod<SessionSendParams, SessionSendResult>
  'session.interrupt': RpcMethod<SessionInterruptParams, SessionInterruptResult>
  'session.events': RpcMethod<SessionEventsParams, SessionEventsResult>
  'session.context.inspect': RpcMethod<SessionContextInspectParams, ContextInspection>
  'session.media.read': RpcMethod<SessionMediaReadParams, SessionMediaReadResult>
  'session.updateMetadata': RpcMethod<SessionUpdateMetadataParams, SessionUpdateMetadataResult>
}
