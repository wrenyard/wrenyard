import type { AcceptanceArtifactMeta, CiItem, DeliveryInput, SpecTestItem, TicketCiRun } from './ticket-types.ts'

export interface ProcessIdentity { pid: number; started_at: string }

export interface CiProgress {
  owner: ProcessIdentity
  phase: TicketCiRun['phase']
  index: number
  item: CiItem
  command_started_at?: string
  log_uri?: string
  completed?: TicketCiRun['items']
  target?: string
  started_at: string
}

export interface DeliveryIntent {
  key: string
  candidate: string
  target_branch: string
  target_before: string
  base?: string
  rebased?: string
  step: 'rebasing' | 'rebased' | 'verified' | 'applied'
  probe_retry_at?: number
  probe_retry_attempts?: number
  review_hash: string
  worktree_id: string
  branch: string
  input: DeliveryInput
  ci?: { run: TicketCiRun; specs: Pick<SpecTestItem, 'id' | 'status' | 'evidence'>[] }
  ci_progress?: CiProgress
}

export const RUNTIME_TODO_STATUSES = ['queued', 'in_progress', 'ready', 'verifying', 'awaiting_bot', 'done', 'blocked'] as const
export type RuntimeTodoStatus = typeof RUNTIME_TODO_STATUSES[number]

export type TransientGateStage = 'failed_spec_tests' | 'integration_ci_failed'
export type TransientFailureReason = 'board_locked' | 'timeout'

export interface TransientGateRetry {
  candidate_commit: string
  target_head: string
  gate_stage: TransientGateStage
  /** Number of automatic retries scheduled or consumed for this tuple (bounded at 1). */
  attempts: number
  /** True while a scheduled backoff retry has not yet started executing. */
  pending: boolean
  reason: TransientFailureReason
  /** ISO timestamp after which the scheduled retry may run. */
  retry_at: string
}

export interface LastRebaseConflict {
  head: string
  target: string
  branch: string
  behind: number
  ahead?: number
  conflicts: string[]
  detail?: string
}

export interface RuntimeTodoRecord {
  id: string
  ticket_key: string
  project: string
  status: RuntimeTodoStatus
  attempt: number
  worktree_id: string
  worktree_path: string | null
  branch: string
  base_sha: string
  candidate_commit: string | null
  verified_intent?: string
  verified_commit: string | null
  /** Queued dispatch can finish worktree preparation after a crash. */
  retained_worktree?: boolean
  pooled?: true
  /** The most recent Bot request admitted by the Router and its evidence round. */
  worker_round_id?: string
  worker_round?: number
  spec_retry?: { id: string; failureId: string; commit: string; intent: string }
  /** Router-owned deferral. The existing dispatch, verification or delivery remains resumable. */
  infra_retry?: { since: number; retry_at: number; attempts: number; code: string; detail: string }
  /** Bounded automatic retry state persisted across restarts for transient gate failures. */
  transient_gate_retry?: TransientGateRetry
  /** Unexpected pre-merge failures have a separate budget from failed gate commands. */
  router_retry?: { candidate_commit: string; review_hash: string; attempts: number; retry_at: string }
  /** Completion signature of resolved `blocked_by` blockers already processed for integration re-verification. */
  unblocked_reverify?: string
  /** Whether the Router already auto-bounced a dirty worktree once in the current worker round. */
  dirty_worktree_bounced?: boolean
  /** Persisted conflict summary for `(head, target)` to avoid repeating doomed auto-rebases. */
  last_rebase_conflict?: LastRebaseConflict
  failed_fact_pack?: number
  verified_evidence?: AcceptanceArtifactMeta[]
  /** Sequence of the fact pack produced with the verified acceptance results. */
  verified_fact_pack?: number
  verification_round?: number
  /** When the Router first saw this record stopped while its ticket stayed in progress; cleared once the two agree again. */
  ledger_stale_since?: string
  merged_commit: string | null
  delivery_intent?: DeliveryIntent
  ci_progress?: CiProgress
  /** Checkpoint of the interrupted stage, retained until it resumes. */
  paused?: RuntimePause
  worker: {
    host_pid?: number
    interrupted?: boolean
    pi_session_id?: string
    /** The durable Pi branch already contains the final answer of this interrupted run. */
    completed_run_id?: string
    run_id?: string
    client: 'pi'
    model: string
    reasoning_effort: string
    pid: number | null
    started_at: string | null
    finished_at: string | null
    exit_code: number | null
    /** Event copy of a run before transcripts read the session pi stores. New records leave it out. */
    events_log?: string
    result_file: string
    /** Number of relaunches in this attempt, including follow-ups and pauses. */
    resume_count?: number
    upstream_pauses?: number
    /** Worker run time of this attempt before the current run started. */
    elapsed_ms?: number
    /** How the current run continued after a pause. */
    resume_mode?: 'session' | 'session-truncated' | 'degraded'
    resume_from?: string
    resume_can_truncate?: boolean
    launch_pending?: boolean
  }
  error: string | null
  blocked_reason: string | null
  created_at: string
  updated_at: string
}

export interface UpstreamPause {
  reason: 'upstream_paused'
  pause_kind: 'upstream_quota' | 'upstream_unavailable'
  pause_detail: string
  paused_at: string
  resume_after: string
  count: number
}

export type RuntimePause = (UpstreamPause | { reason: 'cutover_paused' }) & {
  phase: 'worker' | 'acceptance' | 'review' | 'delivery'
  paused_at: string
  forced: boolean
  pi_session_id?: string
  /** Worker run time in the current round, accumulated across pauses. */
  elapsed_ms: number
  /** A session resume already failed once and the run continued without it. */
  degraded?: boolean
}

export interface SlotLease {
  /** Older slots predate generation fencing. */
  attempt?: number
  todo_id: string
  ticket_key: string
  project: string
  started_at: string
  /** A follow-up or repeat review. This never exempts a Pi launch from admission. */
  continuation?: boolean
  /** The lease stays reserved for a paused todo, but drain polling does not count it. */
  paused?: true
}

export interface RouterOptions {
  modelOverride?: string
  model: string
  reasoningEffort: string
  workerTimeoutMs: number
  drainMode?: 'turn' | 'instant'
  /** Longest wait for a turn boundary before a drain forces the pause. */
  pauseGraceMs?: number
  dryRun?: boolean
  project?: string
}

export interface TickResult {
  picked_up: string[]
  /** Why the tick did nothing: another tick holds the Router, Git is rebasing or merging the workspace, or the startup recovery barrier has not finished yet. */
  skipped?: 'locked' | 'git_operation' | 'recovery_pending'
  blocked?: string[]
  delivered?: string[]
}

interface CiChunk { t: number; s: 'out' | 'err'; d: string }
export interface CiLogPage { chunks: CiChunk[]; nextCursor: number | null; expired: boolean }
