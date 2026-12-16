import type { WorkspaceSyncStatus } from '../daemon/types.ts'

// ── workspace.switch ──────────────────────────────────────────────────
// The daemon-owned idle-only workspace hot switch. Declared inline next to the
// workspace.doc.* / workspace.vcs.* entries because it is the one protocol
// method whose authority lives entirely in the daemon's own lifecycle.

export interface WorkspaceSwitchParams {
  /** Path of the workspace root to bind. Resolved and validated by the daemon. */
  root: string
}

/** Closed outcome of one workspace.switch call. */
export type WorkspaceSwitchOutcome =
  /** The daemon rebound every workspace-scoped service to the new root. */
  | 'switched'
  /** Refused: the daemon still has admitted work or an in-flight workspace operation. */
  | 'busy'
  /** Refused: the requested root is not an existing, resolvable directory. */
  | 'invalid'
  /** Refused: a shutdown was already requested. */
  | 'shutting_down'
  /** Refused: WRENYARD_WORKSPACE or --work-dir pins the root outside the config. */
  | 'pinned'
  /** Refused: this daemon exposes no switch implementation. */
  | 'unavailable'
  /** Failed unexpectedly; the previous root and config were kept. */
  | 'error'

export interface WorkspaceSwitchResult {
  ok: boolean
  outcome: WorkspaceSwitchOutcome
  /** Canonical workspace root now in effect; present only on a successful switch. */
  workspace_root?: string
  /** Human-readable reason for a non-success outcome. Never a credential or path leak beyond the requested root. */
  message?: string
}

// ── workspace.sync ────────────────────────────────────────────────────
// Runs one daemon workspace sync round now: commit the allowlisted official
// workspace paths, integrate origin while keeping other local files, and push.

export interface WorkspaceSyncParams {}

/** Status of the round that ran for this request (or of the follow-up round). */
export type WorkspaceSyncResult = WorkspaceSyncStatus
