import type { DecisionCardPayload, EvidenceCardPayload } from '../channel.ts'
import type { AwaitingDecision, RecordedTicketStatus, SessionPlanSummary, TicketAttachment, TicketCreationStatus, TicketDeliveryTarget, TicketAcDecision, TicketAcStatus, TicketACInput, TicketACItem, TicketReviewFocusSelection, TicketStatus, TicketType } from '../common/index.ts'

export const TICKET_PRIORITIES = ['urgent', 'highest', 'high', 'medium', 'low', 'lowest'] as const
export const TICKET_RESOLUTIONS = ['done', 'wontfix', 'duplicate'] as const
export const SPEC_TEST_STATUSES = ['pending', 'passed', 'failed', 'skipped'] as const
/** Every session a ticket records. `router-worker`, `worker` and `reviewer` are external Pi sessions; a reviewer is read-only. */
export const TICKET_SESSION_KINDS = ['router-worker', 'manual', 'worker', 'story-bot', 'reviewer', 'planner'] as const
export const TICKET_SESSION_STATUSES = ['running', 'completed', 'failed', 'interrupted', 'queued'] as const
/** Whether a channel Bot still has to fill in the details a ticket lacks. */
export const TICKET_ENRICHMENT_STATUSES = ['pending', 'done', 'failed'] as const
export type TicketEnrichmentStatus = typeof TICKET_ENRICHMENT_STATUSES[number]
/** The state of the channel Bot round that completes a ticket raised from a person's own words. */
export interface TicketEnrichment {
  status: TicketEnrichmentStatus
  requested_at: string
  updated_at?: string
  bot_id?: string
  error?: string
}
/** The role an external Pi session plays for a ticket: a person's working session, a coding Worker or a read-only reviewer. */
export const EXTERNAL_SESSION_ROLES = ['manual', 'worker', 'reviewer'] as const
export type ExternalSessionRole = typeof EXTERNAL_SESSION_ROLES[number]
export type TicketSessionKind = typeof TICKET_SESSION_KINDS[number]
export const REOPEN_TARGETS = ['todo', 'backlog', 'in_progress'] as const

export const SYNC_WORK_TYPES = ['task', 'bug'] as const
export interface SyncWorkInput {
  ref?: string
  project?: string
  env?: string | null
  priority?: TicketPriority
  spec_paths?: string[]
  ac?: TicketACInput[]
  story_ac_ids?: string[]
  blocked_by?: string[]
  attachments?: string[]
  spec_tests?: ProposalSpec[]
  title: string
  description?: string
  type?: typeof SYNC_WORK_TYPES[number]
  status?: TicketCreationStatus
  parent?: string
}
export type TicketPriority = typeof TICKET_PRIORITIES[number]
export type TicketResolution = typeof TICKET_RESOLUTIONS[number]
export type SpecTestStatus = typeof SPEC_TEST_STATUSES[number]
export interface TicketFile {
  id: string
  kind: 'spec' | 'upload' | 'evidence'
  name: string
  uri: string
  mime: string
  bytes?: number
  sha256?: string
  width?: number
  height?: number
  duration_ms?: number
  description?: string
  ac_id?: string
  added_by: string
  added_at: string
  expired?: boolean
}
export type TicketSessionStatus = typeof TICKET_SESSION_STATUSES[number]
export type ReopenTarget = typeof REOPEN_TARGETS[number]

export interface SpecTestItem {
  id: string
  feature: string
  rule: string
  rule_description?: string
  example: string
  kind: 'example' | 'property'
  status: SpecTestStatus
  command?: string
  spec_path?: string
  evidence?: string
  updated_at: string
}
export interface SpecSummary extends Record<SpecTestStatus, number> { total: number }
export interface SyncTaskLists {
  created_tasks: string[]
  covered_tasks: string[]
}
export interface TicketComment extends Partial<SyncTaskLists> {
  id: string
  author: string
  body: string
  created_at: string
  attachments?: string[]
  evidence?: AcceptanceArtifactMeta[]
}
export interface TicketHistoryEntry extends Partial<SyncTaskLists> {
  id: string
  timestamp: string
  actor: string
  action: 'created' | 'updated' | 'transition' | 'commented' | 'linked' | 'unlinked' | 'spec_updated' | 'session_added' | 'session_updated'
  summary: string
  field?: string
  from?: unknown
  to?: unknown
  from_status?: RecordedTicketStatus
  decision?: { id: string; optionId: string }
  comment_id?: string
  to_status?: RecordedTicketStatus
  resolution?: TicketResolution | null
  reason?: string
}
export const ACCEPTANCE_MODES = ['cli-render', 'custom'] as const
export interface TicketAcceptanceSpec {
  mode: typeof ACCEPTANCE_MODES[number]
  command?: string
  expect_output: string[]
}
export interface AcceptanceArtifactMeta {
  kind: 'screenshot' | 'video'
  uri: string
  sha256: string
  bytes: number
  width?: number
  height?: number
}
export interface TicketFailure {
  code: string
  detail: string
  conflicts?: string[]
  stage?: string
  error_type?: string
  error_code?: string
  exit_code?: number
}

export interface IntegrationFailure {
  code: 'integration_conflict' | 'integration_ci_failed'
  /** A matching failure reproduced on the isolated target commit. */
  baseline?: { commit: string; fingerprint: string }
  target: string
  conflicts?: string[]
  command?: string
  exit?: number | 'timeout'
  log_uri?: string
  at: string
}

export type CiPhase = 'handoff' | 'integration'
export interface CiItem {
  source: 'ticket' | 'project'
  command: string
  name?: string
}
export interface TicketCiResult extends CiItem {
  status: 'passed' | 'failed' | 'timeout' | 'skipped'
  exit?: number
  duration_ms: number
  log_uri: string
}
export interface TicketCiRun {
  seq: number
  phase: CiPhase
  commit: string
  target?: string
  started_at: string
  items: TicketCiResult[]
}
export const TICKET_SEVERITIES = ['warning', 'error'] as const
export type TicketSeverity = typeof TICKET_SEVERITIES[number]

export const TICKET_BLOCKED_KINDS = [
  'dirty_target',
  'disk_space',
  'agent_unavailable',
  'conflict',
  'worktree_damaged',
  'system_error',
  'gate_failed',
] as const
export type TicketBlockedKind = typeof TICKET_BLOCKED_KINDS[number]

export const TICKET_BLOCKED_SEVERITY: Record<TicketBlockedKind, TicketSeverity> = {
  dirty_target: 'warning',
  disk_space: 'warning',
  agent_unavailable: 'warning',
  conflict: 'warning',
  worktree_damaged: 'error',
  system_error: 'error',
  gate_failed: 'error',
}

export interface TicketAutoResume {
  kind: 'checkout_ready'
  branch: string
  paths: string[]
}

export const TICKET_LIVE_STAGE_KINDS = ['worker', 'reviewer', 'planner', 'ticket_bot', 'preflight', 'rebase', 'acceptance',
  'spec_tests', 'project_ci', 'merge', 'cleanup', 'waiting_backoff', 'waiting_lock'] as const
export interface TicketLiveStage {
  kind: typeof TICKET_LIVE_STAGE_KINDS[number]
  phase?: import('./ticket-phase.ts').TicketRunPhase
  label: string
  detail?: string
  plan?: SessionPlanSummary
  started_at?: string
  retry_at?: string
  attempts?: number
  inspect?: { kind: 'session'; sessionId: string } | { kind: 'ci'; index: number; log_uri?: string } | { kind: 'discussion' }
}
export interface TicketCiView {
  items: (CiItem & {
    state: TicketCiResult['status'] | 'not_run' | 'running'
    phase?: CiPhase
    started_at?: string
    exit?: number
    duration_ms?: number
    log_uri?: string
  })[]
  last?: Pick<TicketCiRun, 'phase' | 'target' | 'started_at'>
  passed: number
  total: number
}
export interface EscalationInput { reason: string; summary: string; suggestedOptions?: string[] }
export interface TicketEscalation extends EscalationInput {
  threadRootId: string
  escalatedBy: 'router' | 'ticket-bot' | `story-bot:${string}`
  escalatedAt: string
}
export interface TicketReviewOption {
  id: string
  label: string
  kind: 'approve' | 'rework' | 'option'
}
export interface TicketReviewSummary {
  channelMessageId?: string
  headline?: string
  question?: string
  options?: TicketReviewOption[]
  whatChanged: string
  whatVerified: string
  decisionNeeded: boolean
  reason: string
}
export type ReworkVerification = 'media' | 'spec_tests'
/** Failed automation pipeline linked to a fix ticket so completion wakes the project Owner Bot. */
export interface TicketPipelineFailureLink {
  pipelineKey: string
  runId: string
}
export interface TicketDeliveryMeta {
  /** The Router neither dispatches a Worker nor delivers while this is set. */
  awaiting_decision?: AwaitingDecision
  review_required?: true
  review_reply?: string
  /** Legacy rework hint retained optional for reading older ticket records; live decisions derive from `ac`. */
  rework?: { verification?: ReworkVerification }
  review_summary?: TicketReviewSummary & { candidate_commit: string; intent_hash: string }
  worker_rounds?: number
  worker_request?: { id: string; text: string; turnId?: string }
  /** Absent until a ticket raised from a person's own words asks a channel Bot to complete it. */
  enrichment?: TicketEnrichment
  /** Linked failed automation pipeline for post-fix rerun verification. */
  pipeline_failure?: TicketPipelineFailureLink
  last_failure?: TicketFailure
  integration_failure?: IntegrationFailure
  ci_runs?: TicketCiRun[]
  escalation?: TicketEscalation
  todo_id: string | null
  worktree_id: string | null
  branch: string | null
  candidate_commit: string | null
  commit: string | null
  /** The delivery branch tip recorded at delivery; absent on tickets delivered before it was recorded. */
  delivery_base?: string | null
  /** A retained worktree from an older manual integration. */
  worktree_retained?: boolean
  pending_cleanup?: PendingDeliveryCleanup
  close_cleanup_requested?: true
  merged_branch: string | null
  merged_at: string | null
  attempts: number
  /** Verified candidate awaiting a human review decision. */
  reviewed_story?: { intent_hash: string; artifacts: AcceptanceArtifactMeta[] }
  acceptance_evidence: AcceptanceArtifactMeta[]
}
export interface DeliveryInput {
  ignore_checks?: boolean
  whatChanged?: string
  whatVerified?: string
  reason?: string
  evidence?: string[]
  evidence_summary?: string
  actor?: string
}

export interface DeliveryResult {
  commit: string | null
  candidate: string | null
  /** The delivery branch tip right before the fast-forward; `delivery_base..commit` is then exactly the delivered work. */
  base?: string | null
  mergedBranch?: string
  released: boolean
  evidence: AcceptanceArtifactMeta[]
  decision?: TicketHistoryEntry['decision']
}

export interface PendingDeliveryCleanup {
  branch: string
  head?: string
  result: DeliveryResult
  completion: Omit<DeliveryInput, 'evidence'>
}

export type TicketSessionOrigin = { by: 'router' } | { by: 'ticket-bot'; turns: string[] } | { by: 'user' } | { by: 'bot'; id: string }

export interface PlannerState {
  /** Only the initiating device can resume a planner. Older sessions have no owner. */
  env?: string
  request: {
    actor: string
    entry: 'ui' | 'cli' | 'bot'
    reason?: string
    instruction?: string
    documents?: { id: string; title: string; path: string }[]
    attachments?: string[]
  }
  stories: string[]
  deadline: string
  reminded?: boolean
  specs: { path: string; change: 'created' | 'updated' }[]
  plans: Record<string, { tasks: string[]; covered: string[]; questions: string[] }>
  /** Set while the planner waits for an upstream model outage; the round resumes by itself. */
  pause?: import('./ticket-router.ts').UpstreamPause
}

/** A rework run links back to the same logical Worker session and transcript. */
export interface TicketSessionContinuation {
  readonly runId: string
  readonly createdAt: string
  /** Last status update timestamp of this continuation run; its end time once settled. */
  readonly updatedAt?: string
  /** Lifecycle status of this continuation run, frozen once settled or superseded. */
  readonly status?: TicketSessionStatus
  /** Model used by this continuation run. */
  readonly model?: string
  readonly origin?: Extract<TicketSessionOrigin, { by: 'ticket-bot' }>
}

/** A work session opened inside a ticket. */
export interface TicketSessionRef {
  readonly sessionId: string
  readonly kind: TicketSessionKind
  readonly planner?: PlannerState
  readonly piSessionId?: string
  readonly model: string
  readonly status: TicketSessionStatus
  readonly interrupt_reason?: 'daemon_restart'
  /** Automatic continuations of the current request, independent of the Worker budget. */
  readonly restart_count?: number
  /** What a reviewer session checks. */
  readonly focus?: TicketReviewFocusSelection
  readonly origin?: TicketSessionOrigin
  /** The initial run predates recorded origins, even though later Bot turns are known. */
  readonly legacyStart?: true
  readonly continuations?: TicketSessionContinuation[]
  /** Terminal status of the initial run, frozen once a continuation starts. */
  readonly initialStatus?: TicketSessionStatus
  /** End timestamp of the initial run, frozen once a continuation starts. */
  readonly initialUpdatedAt?: string
  /** Model of the initial run, frozen once a continuation starts. */
  readonly initialModel?: string
  readonly createdAt: string
  readonly updatedAt: string
}
export interface TicketSessionInput {
  sessionId: string
  kind?: typeof TICKET_SESSION_KINDS[number]
  planner?: PlannerState
  focus?: TicketReviewFocusSelection
  piSessionId?: string
  model?: string
  status?: TicketSessionStatus
  origin?: TicketSessionOrigin
  continuation?: TicketSessionContinuation
}

export interface StoryAcEvidence {
  ticket_key: string
  kind: 'screenshot' | 'video'
  uri: string
  sha256: string
  bytes: number
  width?: number
  height?: number
  ac_id?: string
  captured_at?: string
}

export interface StoryAcceptanceCriterionInput {
  given: string
  when: string
  then: string
}

export interface StoryAcceptanceCriterion {
  id: string
  given: string
  when: string
  then: string
  status: TicketAcStatus
  checked_by?: string
  checked_at?: string
  note?: string
  evidence?: StoryAcEvidence[]
}

export interface EpicFields {
  background: string
  goals: string
  in_scope: string
  out_of_scope: string
  milestones: string
}

export interface StoryFieldsInput {
  user_value: string
  acceptance_criteria: StoryAcceptanceCriterionInput[]
  notes?: string
}

export interface StoryFields {
  user_value: string
  acceptance_criteria: StoryAcceptanceCriterion[]
  notes?: string
}

export interface StoryFieldsPatch {
  user_value?: string
  acceptance_criteria?: StoryAcceptanceCriterionInput[]
  notes?: string | null
}

export interface TicketAcMarkInput {
  key: string
  id: string
  status: TicketAcDecision
  note: string
  actor?: string
}

export type ProposalSpec = Omit<SpecInput, 'status' | 'evidence'> & { status?: 'pending' }
export interface IntentChanges { title?: string; description?: string; spec_tests?: ProposalSpec[]; epic_fields?: Partial<EpicFields>; story_fields?: StoryFieldsPatch }
/** A stored Story proposal from an older version. It stays readable and is never applied. */
export interface IntentChangeProposal {
  id: string
  author: string
  created_at: string
  base_intent_hash: string
  base_parent: string | null
  base_type: TicketType
  original: IntentChanges
  changes: IntentChanges
  summary?: string
  impact?: string[]
  reason: string
  status: 'pending' | 'accepted' | 'rejected' | 'stale'
  resolved_at?: string
  resolved_by?: string
  resolution?: 'accept' | 'reject'
  decision_id: string
  channel_id: string
}

export type SyncIssue = 'failed' | 'timed_out'
export type StorySyncState = 'syncing' | SyncIssue
export type SyncThread = { channel_id: string; thread_root_id: string }

export interface TicketSyncRound {
  env?: string
  requested_at: string
  requested_by: string
  deadline_at?: string
  failure?: SyncIssue
  planner_session_id?: string
  questions?: string[]
  planned_at?: string
  summary?: string
}

export interface TicketExternalSource {
  platform: string
  submitter: string
}

export interface Ticket {
  proposals?: IntentChangeProposal[]
  sync_requested?: boolean
  /** A round ends when the planner submits the plan. */
  sync_round?: TicketSyncRound | null
  /** Optional project channel thread of the latest sync round. */
  sync_thread?: SyncThread
  /** Projected from a review request, escalation, or unresolved root-channel decision. */
  needsHumanDecision?: boolean
  /** Whether this ticket's project has a local channel Bot that can ask questions. */
  projectChannelAvailable?: boolean
  /** The project channel and topic to open while its Bot is preparing a question. */
  projectChannelId?: string
  projectThreadRootId?: string
  /** The unresolved decision in the ticket's root project channel, when present. */
  decisionCard?: { channelId: string; threadRootId: string; messageId: string; text?: string; cardIndex: number; card: DecisionCardPayload; evidence?: EvidenceCardPayload[] }
  acceptance: TicketAcceptanceSpec | null
  meta: TicketDeliveryMeta | null
  key: string
  /** Null for a ticket that is not bound to any registered project. */
  project: string | null
  type: TicketType
  env?: string
  deliver_to?: string
  title: string
  description: string
  /** The person's own plain-text words, kept verbatim and separate from AI-supplied detail. Absent on older records. */
  human_input?: string
  /** Optional structured fields for Epic records. */
  epic_fields?: EpicFields
  /** Optional structured fields for Story records. */
  story_fields?: StoryFields
  /** The Story this Story replaces. */
  supersedes?: string
  status: TicketStatus
  priority: TicketPriority
  labels: string[]
  assignee: string | null
  reporter: string
  parent: string | null
  blocks: string[]
  blocked_by: string[]
  blocked_reason: string | null
  blocked_kind?: TicketBlockedKind | null
  blocked_severity?: TicketSeverity | null
  auto_resume?: TicketAutoResume | null
  resolution: TicketResolution | null
  spec_paths: string[]
  spec_tests: SpecTestItem[]
  /** Absent in records written before AC acceptance existed; the store normalizes it to []. */
  ac?: TicketACItem[]
  /** Acceptance criteria this execution ticket is responsible for. */
  story_ac_ids?: string[]
  /** Why an Epic or Story was cancelled; null once it leaves cancelled. */
  cancelled_reason?: string | null
  /** Absent in records written before sessions existed; the store normalizes it to []. */
  sessions?: TicketSessionRef[]
  /** Channel bridge: the channel and thread a ticket was raised from, when any. */
  sourceChannelId?: string
  sourceThreadId?: string
  /** External connector provenance when raised by an external member: platform and display name only. */
  external_source?: TicketExternalSource
  attachments?: TicketAttachment[]
  comments: TicketComment[]
  history: TicketHistoryEntry[]
  created_at: string
  updated_at: string
}
export const TICKET_WAITING_REASONS = ['disk_space'] as const
export type TicketWaitingReason = typeof TICKET_WAITING_REASONS[number]
export interface TicketWaitingDetail {
  availableBytes: number
  requiredBytes: number
}

export interface TicketSummary extends Omit<Ticket, 'description' | 'reporter' | 'spec_tests' | 'history' | 'comments' | 'created_at'> {
  delivery_target: TicketDeliveryTarget | null
  spec_summary: SpecSummary
  syncState?: StorySyncState
  comment_count: number
  upstream_paused?: import('./ticket-router.ts').UpstreamPause
  run_state?: import('./ticket-phase.ts').TicketRunState
  waitingReason?: TicketWaitingReason
  waitingDetail?: TicketWaitingDetail
  /** False when this device should omit the ticket from its inbox. */
  inboxVisible?: false
  /** When a done ticket last entered done, from its history. Absent for every other status and on devices on older versions. */
  completed_at?: string
}
export interface TicketView extends Ticket {
  readonly superseded_by?: string[]
  readonly live_stage?: TicketLiveStage
  upstream_paused?: TicketSummary['upstream_paused']
  run_state?: TicketSummary['run_state']
  waitingReason?: TicketSummary['waitingReason']
  waitingDetail?: TicketSummary['waitingDetail']
  delivery_target: TicketDeliveryTarget | null
  /** Root through direct parent. Older daemons only provide parent. */
  ancestors?: readonly string[]
  children: TicketSummary[]
  spec_summary: SpecSummary
  syncState?: StorySyncState
  story_key?: string
  story_tasks?: Pick<Ticket, 'key' | 'parent' | 'type' | 'title' | 'description' | 'status' | 'story_ac_ids'>[]
  /** Objective progress of an Epic or Story over its execution tickets. */
  progress?: IntentProgress
}

export interface TicketFilter {
  /** The retired `in_review` still selects tickets in progress. */
  status?: RecordedTicketStatus[]
  type?: TicketType[]
  priority?: TicketPriority[]
  /** A project ID, or null for project-less tickets. Undefined matches every ticket. */
  project?: string | null
  labels?: string[]
  parent?: string | null
  assignee?: string | null
  search?: string
  /** Pass false to hide archived Epics and Stories. Lists include them by default. */
  includeArchived?: boolean
}
export const TICKET_ACTIVE_KINDS = ['agent', 'bot', 'ci', 'preparing', 'system_wait'] as const
export const TICKET_SYSTEM_STAGES = ['preflight', 'rebase', 'merge', 'cleanup', 'waiting_lock', 'waiting_backoff'] as const
export interface TicketQueueRow extends Pick<TicketSummary, 'key' | 'title' | 'project' | 'type' | 'status' | 'priority' | 'env' |
  'updated_at' | 'completed_at' | 'labels' | 'syncState' | 'inboxVisible' | 'upstream_paused' | 'run_state' | 'waitingReason' | 'waitingDetail' |
  'blocked_kind' | 'blocked_severity' | 'auto_resume'> {
  /** Direct parent used to associate execution tickets with an Epic or Story preview. */
  parent?: TicketSummary['parent']
  activeSessions: number
  activeKind?: typeof TICKET_ACTIVE_KINDS[number]
  activeStage?: typeof TICKET_SYSTEM_STAGES[number]
  automation?: true
  gateFailed?: true
  /** The recorded failure is a conflict with the target branch. Set together with `gateFailed`. */
  mergeConflict?: true
  reviewNeeded?: true
  decision?: { channelId: string; threadRootId: string; messageId: string; cardIndex: number; prompt?: string }
  projectChannelId?: string
  projectThreadRootId?: string
  attentionSince?: string
  blockedBy?: string[]
  blockedReason?: string
  cancelledReason?: string
}

export interface TicketSummaryFilter extends TicketFilter {
  keys?: string[]
  ownerOnly?: boolean
  attentionOnly?: boolean
  quickSearch?: string
}

/** A snapshot omits `removed`. A delta contains only the rows and removals since the requested revision. */
export type TicketSummaryResult = { revision: string } & (
  { rows?: never; removed?: never } | { rows: TicketQueueRow[]; removed?: string[] }
)

export type SpecInput = Omit<SpecTestItem, 'id' | 'updated_at'> & { id?: string }
export interface SpecEdits {
  add?: SpecInput[]
  replace?: boolean
  changes?: { id: string; status?: SpecTestStatus; evidence?: string }[]
  remove?: string[]
}
export interface TicketLinks { parent?: string | null; blocks?: string[]; blocked_by?: string[] }
export interface CreateInput extends TicketLinks {
  env?: string | null
  deliver_to?: string | null
  acceptance?: Partial<TicketAcceptanceSpec>
  /** Omitted only when `human_input` supplies the words a placeholder title is derived from. */
  title?: string
  description?: string
  /** The person's own plain-text words; stored verbatim, never rendered as Markdown. */
  human_input?: string
  /** Ask a channel Bot to complete the ticket even when a description is supplied; false skips the round. */
  enrich?: boolean
  /** Optional structured fields for Epic records. */
  epic_fields?: EpicFields
  /** Optional structured fields for Story records. */
  story_fields?: StoryFieldsInput
  /** The Story this Story replaces. */
  supersedes?: string
  project?: string | null
  prefix?: string
  sourceChannelId?: string
  sourceThreadId?: string
  external_source?: TicketExternalSource
  /** Optional failed automation pipeline linked to this fix ticket (`pipelineKey` and `runId`). */
  pipeline_failure?: TicketPipelineFailureLink
  type?: TicketType
  status?: TicketStatus
  priority?: TicketPriority
  reporter?: string
  assignee?: string
  labels?: string[]
  spec_paths?: string[]
  spec_tests?: SpecInput[]
  ac?: TicketACInput[]
  story_ac_ids?: string[]
}
export interface UpdateInput {
  env?: string | null
  deliver_to?: string | null
  acceptance?: Partial<TicketAcceptanceSpec>
  title?: string
  description?: string
  /** Only a person may replace the words a ticket already holds. */
  human_input?: string
  /** Marks a pending enrichment round as finished. */
  enrichment_done?: boolean
  /** Optional structured fields for an Epic. Updates merge individual fields. */
  epic_fields?: Partial<EpicFields>
  /** Optional structured fields for a Story. Updates merge individual fields. */
  story_fields?: StoryFieldsPatch
  /** The Story this Story replaces. Pass null to clear the relation. */
  supersedes?: string | null
  type?: TicketType
  priority?: TicketPriority
  assignee?: string | null
  parent?: string | null
  /** Bind an exclusive worktree, or null to release it. */
  worktree_id?: string | null
  labels?: string[]
  addLabels?: string[]
  removeLabels?: string[]
  addPaths?: string[]
  removePaths?: string[]
  specs?: SpecEdits
  /** Replace all AC declarations before the ticket first enters review. */
  ac?: TicketACInput[]
  /** Acceptance criteria this execution ticket is responsible for. */
  story_ac_ids?: string[]
}

export interface TicketFileRead {
  id: string
  kind: TicketFile['kind']
  name: string
  mime: string
  text?: string
  truncated?: boolean
  url?: string
}

/** Execution tickets in the subtree, excluding cancelled tickets and cancelled planning branches. */
export interface IntentProgress {
  completed: number
  total: number
}

/** Acceptance criteria summary for a Story or rolled up across non-cancelled descendant Stories. */
export interface IntentAcProgress {
  passed: number
  total: number
}

export interface IntentNode extends Pick<Ticket, 'key' | 'title' | 'type' | 'status' | 'cancelled_reason'> {
  children: IntentNode[]
  /** The planner is checking the Story or all Stories under the Epic. */
  syncing?: boolean
  syncIssue?: SyncIssue
  syncState?: StorySyncState
  progress?: IntentProgress
  ac?: IntentAcProgress
}

interface Bug extends Pick<Ticket, 'key' | 'title' | 'status'> { affects: string[] }
export interface IntentTree { roots: IntentNode[]; bugs: Bug[] }

export interface TicketUpload { name: string; data: string }
export interface TicketUploadRefs { uploads?: string[] }
export interface TicketMessageAttachments extends TicketUploadRefs { attachments?: string[] }
