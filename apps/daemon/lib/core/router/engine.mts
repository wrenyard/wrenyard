import { isRequestedTicketReview } from '@wrenyard/protocol/channel'
import { canPlanTicket, isAwaitingDecision } from '@wrenyard/protocol/common'
import { ProjectManager, type PoolOccupant, type PoolSlot } from '../project/manager.mts'
import type { WorktreeRootConfig } from '../../config/worktree-roots.mts'
import { PiRuntimeError, type PiRuntimeService } from '../../daemon/execution/pi-runtime-service.mts'
import { ownerAlive, processIdentity, type RunRecord } from '../../daemon/execution/run-registry.mts'
import { sessionRefused } from '../../daemon/execution/session-repair.mts'
import { isStageInterrupted, stageInterrupted } from '../../daemon/execution/ticket-stage.mts'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { discoverProjectsAsync } from '../project/loader.mts'
import { join } from 'node:path'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { withRouterPhase } from '../diagnostics/stall-context.mts'
import { atomicWriteAsync } from '../ticket/persistence.mts'
import type { TicketEventBus } from '../ticket/event-bus.mts'
import { approvalMatches, reviewIntentHash } from '../ticket/intent-tree.mts'
import { instructionActor, isProjectBot } from '../ticket/intent.mts'
import { TicketBoard } from '../ticket/store.mts'
import { hasUnpassedE2E, needsE2EMedia, retainBoundEvidence } from '../ticket/e2e.mts'
import type { ReworkVerification, TicketFailure, TicketSessionRef, TicketView } from '../ticket/types.mts'
import { TICKET_PRIORITIES, TicketError, logicalSessionId, routerSessionAttempt, type AcceptanceArtifactMeta, type Ticket, type TicketInstruction, type TicketSummary } from '../ticket/types.mts'
import { projectCi } from './ci.mts'
import { captureAcceptance, type AcceptanceRun, type SpecResult } from './acceptance.mts'
import { currentRouterRetry, knownRouterError, nextRouterRetry, routerFailure } from './router-failure.mts'
import { infrastructureFault, INFRA_TIMEOUT_MS, nextInfrastructureRetry } from './infrastructure-retry.mts'
import { planUnblockedIntegrationReverify } from './gate-retry.mts'
import { RouterStateStore, pidIsAlive, todoFileName, workerFiles } from './state-store.mts'
import type { DeliveryIntent, RouterOptions, RuntimeTodoRecord, RuntimeTodoStatus, SlotLease, TickResult } from './types.mts'
import { collectFactPack, storeFactPack } from './ticket-fact-sources.mts'
import type { AcceptanceFact } from './ticket-fact-pack.mts'
import { clearWorkerMedia, evidenceArchivePath } from './worker-context.mts'
import { publishTicketBoardChanged } from '../../events/event-bus.mts'
import { savedUpstreamPause } from '../../daemon/execution/upstream-pause.mts'
import { interruptedRunMs, isPauseResult, resultRunMs, runResult, startWorker, stopWorker, workerEvidenceDir, workerFinished, workerRunId, workerRunResult, type WorkerResume } from './worker-runner.mts'
import { assertCandidate, assertCleanWorktree, autoRebaseWorktree, commitIsMerged, isPatchEquivalentRebase, prepareWorktree, preflightWorktree, inspectHandoff, RebaseConflict, resolveProjectAsync, worktreeHead, worktreeRebaseAbortEvent, worktreeRebaseEvent,
  type WorktreeRebaseOutcome } from '../project/worktree-driver.mts'
import { isAdvancing, nextStep, ownsAttempt, sameExecution, type Step } from './progression.mts'
import { WorktreeRecovery } from './worktree-recovery.mts'
import { localBranchAsync, MissingTargetBranch, requireLocalBranchAsync } from '../project/local-branch.mts'
import { GitCommandError } from '../project/git-failure.mts'
import { portableTicketText } from '../ticket/portable-text.mts'
import { IntegrationGateError, SpecGateError, TicketDelivery } from '../ticket/delivery.mts'
import { type Lease, type ResourceBudgetManager } from '../resources/budget-manager.mts'
import { assertCommitHygiene, commitHygiene, type CommitMessageRules } from '../project/commit-hygiene.mts'
import { runGit } from '../vcs/git.mts'
import { gitOperationInProgressAsync } from '../vcs/worktree-state.mts'
import { resolveEnvName } from '../../config/env-name.mts'

export const DEFAULT_PAUSE_GRACE_MS = 600_000
/** How long an execution record and its ticket must disagree before the Router acts on it. */
const LEDGER_GRACE_MS = 120_000
/** The Router's reason for returning a ticket to todo for a stopped record; a later round reads the same text back from the history. */
const STALLED_RECORD_REASON = '本机执行记录已停止但单据仍在进行中，已自动退回待办续做，保留工作树。'
const UNMOVED_RECORD_REASON = '本机执行记录已停止，退回待办后仍未产出新候选，单据转为受阻。'

function eligible(board: TicketBoard, envName: string, project?: string): TicketSummary[] {
  const done = new Set(board.list({ status: ['done', 'cancelled'] }).map(ticket => ticket.key))
  // Subtasks that run with their parent hold the same Worker until their details are ready.
  const waiting = new Set(board.pendingEnrichments().filter(ticket => ticket.status === 'todo').map(ticket => board.executionUnit(ticket)))
  return board.list({ project, status: ['todo'] })
    .filter(ticket => ticket.project !== null && !canPlanTicket(ticket.type) && !ticket.meta?.awaiting_rework_details &&
      !ticket.meta?.pending_instruction && board.executionUnit(ticket) === ticket.key &&
      !waiting.has(ticket.key) &&
      board.assignedTo(ticket, envName) && ticket.blocked_by.every(key => done.has(key)))
    .sort(comparePriority)
}

function comparePriority(a: TicketSummary, b: TicketSummary): number {
  return TICKET_PRIORITIES.indexOf(a.priority) - TICKET_PRIORITIES.indexOf(b.priority) || a.key.localeCompare(b.key, 'en', { numeric: true })
}

function projectOf(ticket: Pick<Ticket, 'key' | 'project'>): string {
  if (ticket.project === null) throw new TicketError('worktree_requires_project', `Bind ${ticket.key} to a project before dispatch.`)
  return ticket.project
}

/** A delivery, or its cleanup, that the Router can continue now. Backoff and pending decisions do not hold back other work. */
function canExit(ticket: TicketSummary, todo: RuntimeTodoRecord, now: number): boolean {
  const { meta } = ticket
  if (!meta || ticket.status !== 'in_progress' || !ownsAttempt(ticket, todo) ||
    ticket.sessions?.some(ref => ref.kind === 'worker' && ref.status === 'running') ||
    todo.infra_retry && todo.infra_retry.retry_at > now) return false
  if (meta.pending_cleanup) return true
  const intent = todo.delivery_intent
  return !!intent && !(intent.probe_retry_at && intent.probe_retry_at > now) &&
    !(todo.router_retry && Date.parse(todo.router_retry.retry_at) > now) &&
    !todo.spec_retry && !meta.last_failure && !meta.escalation &&
    (meta.pending_instruction ? meta.pending_instruction.kind === 'approve' : !isAwaitingDecision(ticket))
}

/** An interrupted delivery without an execution record. The delivery itself repeats every gate and approval check. */
function canRecover(ticket: TicketSummary, intent: DeliveryIntent, now: number): boolean {
  return ticket.status === 'in_progress' && !ticket.meta?.pending_instruction &&
    !(intent.probe_retry_at && intent.probe_retry_at > now)
}

function clearVerification(todo: RuntimeTodoRecord): void {
  delete todo.router_retry
  todo.verified_commit = null
  delete todo.verified_intent
  delete todo.verified_evidence
  delete todo.verified_fact_pack
}

/** A transient deferral of an approved delivery: the approval stays in effect and a later poll retries the delivery. */
function deferredDelivery(error: unknown) {
  if (!(error instanceof TicketError) || !['delivery_deferred', 'acceptance_busy', 'board_locked'].includes(error.code)) return undefined
  return { status: 'delivery_deferred', code: error.code, reason: portableTicketText(error.message), auto_retry: true,
    note: 'The approval is in effect and the router retries the delivery on its later polls. Report the reason; nobody has to approve again.' }
}

function failedToOpenSession(result: Record<string, unknown>): boolean {
  if (result.output_started !== false || result.cancelled === true || result.timed_out === true ||
    (result.exit_code === 0 && !result.error && !result.signal)) return false
  // The final model can fail transiently after the primary confirmed a session refusal.
  return sessionRefused(result.error) || (Array.isArray(result.attempts) &&
    result.attempts.some(attempt => attempt?.output_started === false && sessionRefused(attempt.error)))
}

/** An active registration protects its group until recovery confirms it is safe to retire. */
function registeredActive(record: RunRecord | undefined): record is RunRecord & { state: 'starting' | 'running' } {
  return record?.state === 'starting' || record?.state === 'running'
}

/** How a stopped run ended, as its result file says; a cancelled run, or one that left no result, is an interruption. */
function runEnding(result: Record<string, unknown> | undefined): 'completed' | 'failed' | 'interrupted' {
  if (!result || result.cancelled || isPauseResult(result)) return 'interrupted'
  return result.exit_code !== 0 || result.error || result.timed_out ? 'failed' : 'completed'
}

/** Whether the Router already returned this ticket to todo for a stopped record and no candidate commit followed. */
function returnedWithoutCandidate(ticket: TicketView): boolean {
  const last = ticket.history.findLastIndex(entry => entry.action === 'transition' && entry.to_status === 'todo' && entry.reason === STALLED_RECORD_REASON)
  return last >= 0 && ticket.history.slice(last + 1).every(entry => entry.field !== 'candidate_commit')
}

const testPath = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec|e2e)\.[^/]+$/i

async function* previousVisualEvidence(todo: RuntimeTodoRecord, currentRound: number, candidate: string): AsyncIterable<string> {
  if (!todo.worktree_path) return
  const root = workerEvidenceDir(todo)
  for (let round = currentRound - 1; round >= 0; round--) {
    const previous = todo.visual_candidates?.[round]
    if (!previous) return
    // Treat renames as a deletion and an addition, so both paths must be test files.
    const diff = await runGit(todo.worktree_path, ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', previous, candidate, '--'], { work: 'git' })
    if (diff.code !== 0 || diff.stdout.split('\0').some(path => path && !testPath.test(path))) return
    const archive = evidenceArchivePath(root, todo.attempt, round)
    yield archive
    // Before fixed inboxes, round zero lived at the root or in an attempt-only directory.
    if (!round && !existsSync(archive)) yield todo.attempt === 1 ? root : join(root, `attempt-${todo.attempt}`)
    candidate = previous
  }
}

export interface VerifiedTicketCandidate {
  todoId: string
  attempt: number
  commit: string
  intent: string
  factPack: number
  verificationRound: number
}

type SpecRetry = NonNullable<RuntimeTodoRecord['spec_retry']>
type ValidateHandoff = (ticket: TicketView) => void

export function isRetryableGateFailure(code: string | undefined): boolean {
  return code === 'failed_spec_tests' || code === 'integration_ci_failed'
}

export function canQueueSpecRetry(todo: Pick<RuntimeTodoRecord, 'status' | 'spec_retry'>): boolean {
  return !todo.spec_retry && todo.status === 'awaiting_bot'
}

export function specRetryRejection(input: {
  ticket: TicketView
  todo: Pick<RuntimeTodoRecord, 'id' | 'ticket_key' | 'attempt' | 'worktree_id' | 'worktree_path' | 'worker_round_id' | 'candidate_commit'>
  retry: SpecRetry
  hasProjectCi: boolean
  hasWorktreeGit: boolean
  allowInstructionId?: string
}): { code: string; message: string } | undefined {
  const { ticket, todo, retry, hasProjectCi, hasWorktreeGit, allowInstructionId } = input
  const meta = ticket.meta
  if (!meta) return { code: 'missing_worktree', message: 'The failed candidate’s worktree is unavailable.' }
  const failureCode = meta.last_failure?.code
  if (!isRetryableGateFailure(failureCode) || !retry.failureId ||
    ticket.history.findLast(entry => entry.field === 'last_failure')?.id !== retry.failureId) {
    return { code: 'stale_gate_failure', message: 'The requested spec-test failure is no longer current.' }
  }
  const blockingInstruction = Boolean(meta.pending_instruction &&
    !(allowInstructionId && meta.pending_instruction.id === allowInstructionId && meta.pending_instruction.kind === 'rework'))
  if (ticket.status !== 'in_progress' || meta.pending_cleanup || meta.escalation || blockingInstruction ||
    meta.review_summary || meta.worker_request && meta.worker_request.id !== todo.worker_round_id) {
    return { code: 'worker_unavailable', message: 'The ticket needs an active Router review with no other disposition.' }
  }
  if (ticket.key !== todo.ticket_key || meta.todo_id !== todo.id || meta.attempts !== todo.attempt || meta.worktree_id !== todo.worktree_id ||
    !todo.worktree_path || !hasWorktreeGit) {
    return { code: 'missing_worktree', message: 'The failed candidate’s worktree is unavailable.' }
  }
  if (!retry.commit || todo.candidate_commit !== retry.commit) {
    return { code: 'candidate_changed', message: 'The Router no longer holds the original failed candidate commit.' }
  }
  const hasExecutableGate = ticket.spec_tests.some(test => test.command?.trim()) ||
    (failureCode === 'integration_ci_failed' && hasProjectCi)
  if (reviewIntentHash(ticket) !== retry.intent || !hasExecutableGate) {
    return { code: 'stale_gate_failure', message: 'The ticket’s acceptance requirements have changed.' }
  }
  return undefined
}

export interface TicketBotAgent {
  gateFailed(ticket: TicketView, id: string, factPack?: number, completeDuringDrain?: boolean): void | Promise<void>
  workerFinished(ticket: TicketView, candidate: VerifiedTicketCandidate, completeDuringDrain?: boolean): void | Promise<void>
  /** Sends again the wake of a verified candidate that the ticket Bot has not advanced, after a cooling that grows with each re-wake. */
  wakeStalledCandidate(ticket: TicketView, candidate: VerifiedTicketCandidate): void | Promise<void>
  isActive(key: string): boolean
  activeTickets?(): Iterable<string>
  acceptInstruction(ticket: TicketView, instruction: TicketInstruction): void | Promise<void>
  instructionProgress(key: string, text: string): void | Promise<unknown>
  instructionDelivered(ticket: TicketView, id: string): void | Promise<unknown>
}

type TickOptions = RouterOptions & { backgroundDispatch?: boolean }

export class TicketRouter {
  draining = false
  ticketBot?: TicketBotAgent
  /** Hands the acceptance check of a completed execution ticket to its project channel. Repeated calls are harmless. */
  verifyStoryAc?: (ticket: TicketView) => Promise<unknown>
  private readonly workspace: string
  readonly state: RouterStateStore

  readonly projects: ProjectManager
  readonly delivery: TicketDelivery
  private readonly worktrees: WorktreeRecovery
  private readonly slotResources = new Map<string, Lease>()
  private readonly activeDispatches = new Map<string, { todo: RuntimeTodoRecord; task: Promise<void> }>()
  private readonly retiringSlots = new Map<string, Promise<void>>()
  /** Tickets whose review or delivery the poll handed to its project chain. Until it ends, only the chain advances them. */
  private readonly reviewing = new Map<string, { todoId?: string | null }>()
  private readonly reviewChains = new Map<string, Promise<void>>()
  /** Tickets whose last request for machine capacity was refused. */
  private readonly capacityWaits = new Set<string>()
  /** Tickets behind another review or delivery of their project. */
  private readonly chainWaits = new Set<string>()
  private reclaiming?: Promise<void>
  /** The project of each ticket whose delivery can run now. */
  private readonly exits = new Map<string, string>()
  /** Manual deliveries whose last recovery failed. The poll still retries them, but they hold back no other work. */
  private readonly failedRecoveries = new Set<string>()
  /** The Router gates and deliveries in flight; a freeze waits for them. */
  private readonly runningStages = new Set<Promise<unknown>>()
  private stagePause = new AbortController()
  private readonly now: () => number

  constructor(workspace: string, readonly budget: ResourceBudgetManager, private readonly runtime?: PiRuntimeService,
    private readonly publishChannelEvents?: () => Promise<void>, private readonly events?: TicketEventBus,
    private readonly log: (level: 'info' | 'warn', message: string, meta?: unknown) => void = (level, message, meta) => console[level](message, meta),
    readWorktreeConfig?: () => WorktreeRootConfig | undefined,
    private readonly envName = () => resolveEnvName({}),
    clock: { now?: () => number; transientRetryBackoffMs?: number } = {}) {
    this.now = () => clock.now?.() ?? Date.now()
    this.projects = new ProjectManager({ workspaceRoot: workspace, readWorktreeConfig, isRetiring: id => this.retiringSlots.has(id) })
    this.workspace = workspace
    this.state = new RouterStateStore(workspace)
    this.delivery = new TicketDelivery(workspace, this.projects, this.state, events, budget, async ticket => {
      const id = ticket.meta?.todo_id
      const todo = id ? await this.state.readTodoIfPresent(id) : undefined
      if (todo) await this.settleGateFailure(todo, ticket)
      else await this.triggerGateFailure(ticket)
    }, clock)
    this.worktrees = new WorktreeRecovery(this.projects, this.state,
      (key, todo) => !!(this.ticketBot?.isActive(key) || todo?.worker.run_id && this.runtime?.has(todo.worker.run_id)), log, envName,
      id => this.busyWorktree(id), project => this.reviewChains.has(project) && [...this.exits.values()].includes(project), () => this.draining)
  }

  private busyWorktree(id: string): boolean {
    return this.retiringSlots.has(id) || this.worktrees.isRemoving(id) || [...this.activeDispatches.values()].some(({ todo }) => todo.worktree_id === id)
  }

  /** Records that a background dispatch, review or delivery owns. */
  private activeTodos(): Set<string> {
    const ids = new Set(this.activeDispatches.keys())
    for (const { todoId } of this.reviewing.values()) if (todoId) ids.add(todoId)
    return ids
  }

  get dispatching(): boolean {
    return this.activeDispatches.size > 0 || this.retiringSlots.size > 0 || this.reviewing.size > 0 || !!this.reclaiming
  }

  async waitForDispatches(): Promise<void> {
    await Promise.all([...this.activeDispatches.values()].map(({ task }) => task).concat([...this.retiringSlots.values()]))
  }

  /** Ends once every dispatch, review, delivery and reclaim that outlived its tick has settled. */
  async waitForBackground(): Promise<void> {
    await Promise.all([this.waitForDispatches(), ...this.reviewChains.values(), this.reclaiming])
  }

  private setExits(exits: Iterable<[key: string, project: string]>): void {
    this.exits.clear()
    for (const [key, project] of exits) this.exits.set(key, project)
    this.budget.setExiting(this.exits.keys())
  }

  /** A delivery that found its command lane taken goes ahead of new work on the next free place. */
  private holdExit(key: string, project: string): void {
    this.exits.set(key, project)
    this.budget.setExiting(this.exits.keys())
  }

  private endExit(key: string): void {
    if (this.exits.delete(key)) this.budget.setExiting(this.exits.keys())
  }

  /** Whether the next step of a ticket waits for machine capacity or for an earlier delivery of its project. */
  isQueued(key: string): boolean { return this.capacityWaits.has(key) || this.chainWaits.has(key) }

  private setWaiting(waits: Set<string>, key: string, waiting: boolean): void {
    if (waits.has(key) === waiting) return
    if (waiting) waits.add(key)
    else waits.delete(key)
    void publishTicketBoardChanged(this.workspace, key)
  }

  async reclaimClosed(ticket: TicketView): Promise<void> {
    const release = await this.state.tryRouterLock()
    if (!release) return
    try {
      const env = await TicketBoard.readLatest(this.workspace, board => board.executionEnv(ticket))
      await this.worktrees.reclaimClosed(ticket, env)
    } finally { await release() }
  }

  private mutateBoard<T>(action: (board: TicketBoard) => T | Promise<T>, events?: TicketEventBus): Promise<T> {
    // A tick and a ticket Bot can commit different tickets concurrently. Wait only at transaction entry.
    return TicketBoard.mutateAsync(this.workspace, action, events, undefined, undefined, true)
  }

  private async commitMessageRules(ticket: TicketView, todoId: string): Promise<CommitMessageRules> {
    const rules = await TicketBoard.readLatest(this.workspace, board => board.commitMessageRules(ticket, todoId))
    return { ...rules, privateRoots: this.projects.privateWorktreeRoots() }
  }

  /** A storage cleanup round asks for one worktree sweep; the next tick that is not draining runs it. */
  requestWorktreeSweep(): void { this.worktrees.requestSweep() }

  async restoreResources(): Promise<void> {
    await this.budget.useWorkspace(this.state.routerDir, async limit => {
      const running = this.budget.activePi
      const backlog = !this.draining && running >= limit && await TicketBoard.read(this.workspace, board => eligible(board, this.envName()).length > 0)
      return { running, backlog }
    })
    await this.reconcileSlots()
  }

  /** Startup and resume defer long-running CI to the first admitted poll. Return whether it is needed. */
  async reconcile({ deferDeliveries = false } = {}): Promise<boolean> {
    const release = await this.state.tryRouterLock()
    if (!release) return false
    try {
      const todos = await this.reconcileDispatches()
      const slots = await this.state.listSlotsAsync()
      const leased = new Set(slots.map(slot => slot.todo_id))
      await TicketBoard.readLatest(this.workspace, async board => {
        for (const todo of todos) {
          if (todo.status !== 'in_progress' || !leased.has(todo.id)) continue
          const ticket = board.findView(todo.ticket_key)
          if (!ticket || !isAdvancing(ticket) || ticket.meta?.todo_id !== todo.id) continue
          if (!todo.worker.run_id || !this.runtime?.has(todo.worker.run_id)) await this.checkpointWorker(todo)
        }
      })
      const deliveries = todos.filter(todo => todo.status === 'ready' && todo.delivery_intent)
      if (!deliveries.length) return false
      if (deferDeliveries || await gitOperationInProgressAsync(this.workspace)) return true
      for (const todo of deliveries) {
        if (this.draining || this.stagePause.signal.aborted) return true
        const ticket = await TicketBoard.readLatest(this.workspace, board => board.findView(todo.ticket_key))
        if (ticket?.status !== 'in_progress' || this.reviewing.has(ticket.key)) continue
        await this.processReview(todo, ticket, leased.has(todo.id), {}, { picked_up: [] })
      }
      return false
    } finally { await release() }
  }

  localWork(board: TicketBoard, ids: ReadonlySet<string>): (ticket: TicketSummary) => boolean {
    const envName = this.envName()
    // Finish work already admitted here even if its assignment changed in the meantime.
    return ticket => board.assignedTo(ticket, envName) ||
      (!!ticket.meta?.todo_id && ids.has(ticket.meta.todo_id))
  }

  private async reconcileDispatches(): Promise<RuntimeTodoRecord[]> {
    // Snapshot before I/O. Background work may finish while its record is being read.
    const active = this.activeTodos()
    const [records, slots] = await Promise.all([this.state.listTodosAsync(), this.state.listSlotsAsync()])
    const todos = new Map(records.filter(todo => !active.has(todo.id)).map(todo => [todo.id, todo]))
    const allTodos = new Map(records.map(todo => [todo.id, todo]))
    const leases = new Map(slots.filter(slot => !active.has(slot.todo_id)).map(slot => [slot.todo_id, slot]))
    const allLeases = new Map(slots.map(slot => [slot.todo_id, slot]))
    await this.mutateBoard(board => this.reconcileDispatchesOnBoard(board, todos, leases, active), this.events)
    for (const id of leases.keys()) if (!todos.has(id)) await this.releaseSlot(id)
    await this.reconcileProgress(allTodos, allLeases)
    return [...allTodos.values()]
  }

  /** Recompute from the union of local receipts and board intent on both startup and tick. */
  private async reconcileProgress(todos: Map<string, RuntimeTodoRecord>, leases: Map<string, SlotLease>) {
    const now = this.now()
    const manual = new Map<string, DeliveryIntent>()
    for (const key of await this.state.listManualDeliveries()) {
      // Recovery reports an unreadable intent.
      const intent = await this.state.readManualDeliveryAsync(key).catch(() => undefined)
      if (intent) manual.set(key, intent)
    }
    for (const key of this.failedRecoveries) if (!manual.has(key)) this.failedRecoveries.delete(key)
    const items = await TicketBoard.readLatest(this.workspace, board => {
      const all = board.list()
      const done = new Set(all.filter(ticket => ['done', 'cancelled'].includes(ticket.status)).map(ticket => ticket.key))
      return all.filter(ticket => !done.has(ticket.key) || ticket.meta?.close_cleanup_requested || ticket.meta?.todo_id && todos.has(ticket.meta.todo_id))
        .map(ticket => ({ ticket, assigned: board.assignedTo(ticket, this.envName()), dependencies: ticket.blocked_by.filter(key => !done.has(key)) }))
    })
    const steps = new Map<string, { generation: string; step: Step; next_check_at?: number }>()
    const exits: [string, string][] = []
    for (const { ticket, assigned, dependencies } of items) {
      const id = ticket.meta?.todo_id
      const todo = id ? todos.get(id) : undefined
      const runId = todo?.worker.run_id
      const run = runId && this.runtime?.has(runId) ? runId : ticket.sessions?.find(ref => ref.status === 'running' && ref.kind !== 'router-worker')?.sessionId
      const step = nextStep(ticket, todo, { assigned, dependencies, now, run, bot: !!this.ticketBot?.isActive(ticket.key) })
      const generation = [id, ticket.meta?.attempts, ticket.meta?.worktree_id, ticket.meta?.candidate_commit, todo?.worker_round_id, todo?.verification_round].join(':')
      steps.set(ticket.key, { generation, step, ...(step.kind !== 'terminal' && { next_check_at: now + 15_000 }) })
      const intent = todo ? undefined : manual.get(ticket.key)
      if (todo && canExit(ticket, todo, now)) exits.push([ticket.key, todo.project])
      else if (intent && canRecover(ticket, intent, now) && !this.failedRecoveries.has(ticket.key)) exits.push([ticket.key, ticket.project ?? ''])
      if (!assigned || !todo || !ownsAttempt(ticket, todo) || this.draining || this.reviewing.has(ticket.key)) continue
      const slot = leases.get(todo.id)
      const valid = slot && slot.ticket_key === ticket.key && slot.project === todo.project && (slot.attempt === undefined || slot.attempt === todo.attempt)
      if (slot && !valid) await this.releaseSlot(todo.id)
      if (step.kind === 'run' && step.action === 'delivery' && ticket.meta?.candidate_commit === todo.delivery_intent?.candidate && todo.status !== 'ready') {
        await this.save(todo, 'ready')
      }
      if (!valid && isAdvancing(ticket) && ['in_progress', 'verifying'].includes(todo.status) &&
          (todo.worker.run_id || todo.paused || todo.worker.launch_pending) && !ticket.meta?.last_failure) {
        await this.state.writeSlotAsync({ todo_id: todo.id, ticket_key: ticket.key, attempt: todo.attempt, project: todo.project,
          started_at: todo.created_at, continuation: !!todo.worker_round_id, ...(todo.paused && { paused: true }) })
      }
    }
    this.setExits(exits)
    if (!this.reviewChains.size) this.worktrees.resumeSweep()
    for (const todo of todos.values()) if (!steps.has(todo.ticket_key)) {
      steps.set(todo.ticket_key, { generation: `${todo.id}:${todo.attempt}`, step: { kind: 'terminal', receipt: 'removed' } })
    }
    await atomicWriteAsync(join(this.state.routerDir, 'progression.json'), JSON.stringify(Object.fromEntries(steps)))
  }

  private async reconcileDispatchesOnBoard(board: TicketBoard, todos: Map<string, RuntimeTodoRecord>, leases: Map<string, SlotLease>, active: ReadonlySet<string>): Promise<void> {
    const envName = this.envName()
    for (const todo of todos.values()) {
      if (todo.status !== 'queued') continue
      const ticket = board.findView(todo.ticket_key)
      const claimed = ticket?.meta?.todo_id === todo.id && ticket.meta.attempts === todo.attempt
      if (!ticket || ticket.status === 'done') continue
      // A dispatch can fail before its Worker starts. Keep its todo for gate recovery.
      if (claimed && ticket.status === 'in_progress' && (ticket.meta?.last_failure || isAwaitingDecision(ticket))) continue
      if (claimed && ticket.status === 'in_progress') {
        if (!leases.has(todo.id)) {
          await this.state.writeSlotAsync({ todo_id: todo.id, ticket_key: todo.ticket_key, attempt: todo.attempt, project: todo.project, started_at: todo.created_at, continuation: false })
        }
        continue
      }
      if (todo.pooled && ticket.meta?.worktree_id !== todo.worktree_id) {
        await this.projects.rollbackUnclaimedPoolSlot(todo.worktree_id, this.poolOccupant(todo))
      }
      await this.state.removeTodo(todo.id)
      await this.releaseSlot(todo.id)
      todos.delete(todo.id)
    }
    for (const ticket of board.list({ status: ['in_progress'] })) {
      const id = ticket.meta?.todo_id
      if (id && !isAwaitingDecision(ticket) && !active.has(id) && todos.get(id)?.ticket_key !== ticket.key && board.assignedTo(ticket, envName)) {
        board.recoverMissingDispatch(ticket.key, id)
        await this.releaseSlot(id)
      }
    }
  }

  /** After the grace period, verify finished deliveries and retry stopped work once. */
  private async reconcileLedger(board: TicketBoard): Promise<void> {
    const now = Date.now()
    const active = this.activeTodos()
    const leased = new Set((await this.state.listSlotsAsync()).map(slot => slot.todo_id))
    for (const item of board.list({ status: ['in_progress'] })) {
      const id = item.meta?.todo_id
      if (!id || active.has(id) || canPlanTicket(item.type) || !board.assignedTo(item, this.envName())) continue
      const todo = await this.state.readTodoIfPresent(id)
      if (!todo) continue
      if (!await this.recordStalled(todo, item, leased)) {
        if (todo.ledger_stale_since) await this.state.writeTodoAsync({ ...todo, ledger_stale_since: undefined })
        continue
      }
      // The first sight of the stall only starts the clock, so a transient ticket version settles by itself.
      if (!todo.ledger_stale_since) {
        todo.ledger_stale_since = new Date(now).toISOString()
        await this.state.writeTodoAsync(todo)
      }
      if (now - Date.parse(todo.ledger_stale_since) < LEDGER_GRACE_MS) continue
      delete todo.ledger_stale_since
      await this.state.writeTodoAsync(todo)
      if (todo.status === 'done') await this.reconcileFinished(board, item, todo)
      else if (returnedWithoutCandidate(board.view(item.key))) {
        board.comment(item.key, UNMOVED_RECORD_REASON, 'router')
        board.block(item.key, todo.blocked_reason || UNMOVED_RECORD_REASON)
      } else {
        board.move(item.key, 'todo', 'router', STALLED_RECORD_REASON)
        board.comment(item.key, STALLED_RECORD_REASON, 'router')
      }
    }
  }

  private async reconcileFinished(board: TicketBoard, ticket: TicketSummary, todo: RuntimeTodoRecord): Promise<void> {
    const commit = todo.merged_commit
    const branch = ticket.delivery_target?.branch
    if (!commit || !/^[a-f0-9]{7,64}$/i.test(commit) || !branch) {
      board.block(ticket.key, '本机执行记录已结束，但缺少有效的合入提交或目标分支，需人工确认交付。')
      return
    }
    let merged: boolean
    try {
      const { checkout } = await resolveProjectAsync(this.workspace, todo.project)
      merged = await commitIsMerged(checkout, branch, commit)
    } catch {
      board.block(ticket.key, `无法核验目标分支 ${branch} 是否包含提交 ${commit}，需人工确认交付。`)
      return
    }
    if (!merged) {
      board.block(ticket.key, `目标分支 ${branch} 未包含提交 ${commit}，需人工确认交付。`)
      return
    }
    board.completeDelivery(ticket.key, { evidence_summary: '台账对账已核实目标分支包含合入提交，自动恢复交付状态。' }, {
      commit, candidate: null, mergedBranch: branch, pushed: false, released: !todo.worktree_path,
      evidence: ticket.meta?.acceptance_evidence ?? [],
    })
  }

  /** Whether an execution record stopped while its ticket remained active. */
  private async recordStalled(todo: RuntimeTodoRecord, ticket: TicketSummary, leased: ReadonlySet<string>): Promise<boolean> {
    const meta = ticket.meta
    if (todo.infra_retry || !['blocked', 'done', 'ready', 'awaiting_bot'].includes(todo.status) || todo.delivery_intent) return false
    if (leased.has(todo.id) && todo.paused) return false
    const runId = todo.worker.run_id
    if (runId && (this.runtime?.has(runId) || registeredActive(await this.runtime?.runRecord(this.workspace, runId)))) return false
    if (!meta || meta.pending_instruction || meta.worker_request && meta.worker_request.id !== todo.worker_round_id || meta.last_failure ||
        meta.pending_cleanup || todo.spec_retry || !ownsAttempt(ticket, todo)) return false
    // A snapshot from before delivery can still show the candidate and its review request.
    if (todo.status === 'done') return true
    return isAdvancing(ticket) && !meta.candidate_commit && !meta.escalation
  }

  private async reconcileSlots(): Promise<void> {
    const active = this.activeTodos()
    const slots = await this.state.listSlotsAsync()
    // A paused slot keeps a reservation only while background work is resuming it.
    const working = this.activeTodos()
    const holders = new Set(slots.filter(slot => !slot.paused || active.has(slot.todo_id) || working.has(slot.todo_id)).map(slot => slot.todo_id))
    for (const [id, lease] of this.slotResources) {
      if (this.activeDispatches.has(id) || holders.has(id) && lease.active) continue
      lease.release()
      this.slotResources.delete(id)
    }
    for (const slot of slots) {
      if (active.has(slot.todo_id) || this.slotResources.has(slot.todo_id)) continue
      const todo = await this.state.readTodoIfPresent(slot.todo_id)
      if (!todo) continue
      if (todo.status === 'awaiting_bot') {
        await this.releaseSlot(todo.id)
        continue
      }
      if (slot.continuation === undefined) {
        // Older slots predate the distinction between initial dispatch and a continuation.
        await this.state.writeSlotAsync({ ...slot, continuation: todo.status === 'ready' || !!todo.verified_commit })
      }
      if (slot.paused || todo.worker.finished_at || !todo.worker.pid) continue
      const { worker } = todo
      if (worker.run_id && this.runtime?.has(worker.run_id) || await workerRunResult(todo)) continue
      const record = worker.run_id && await this.runtime?.runRecord(this.workspace, worker.run_id)
      if (this.runtime && (!record || !registeredActive(record) || record.pgid !== worker.pid || record.owner.kind !== 'worker' ||
        record.owner.ref !== todo.id || !await ownerAlive(record) || record.group_started_at &&
        (await processIdentity(todo.worker.pid)).started_at !== record.group_started_at)) continue
      const lease = this.budget.observeWorker({ class: 'worker', todoId: todo.id, ticketKey: todo.ticket_key }, todo.worker.pid)
      if (lease) this.slotResources.set(todo.id, lease)
    }
  }

  dropSlotResources(): void {
    for (const lease of this.slotResources.values()) lease.release()
    this.slotResources.clear()
    this.setExits([])
  }

  private reserveWorker(todo: RuntimeTodoRecord, priority?: Ticket['priority']): Lease | undefined {
    const held = this.slotResources.get(todo.id)
    if (held?.active) return held
    const lease = this.budget.tryAcquire('pi-worker', { class: 'worker', todoId: todo.id, ticketKey: todo.ticket_key, priority })
    this.setWaiting(this.capacityWaits, todo.ticket_key, !lease)
    if (lease) this.slotResources.set(todo.id, lease)
    return lease
  }

  private async occupySlot(todo: RuntimeTodoRecord, startedAt: string, lease?: Lease): Promise<void> {
    const slot = { todo_id: todo.id, ticket_key: todo.ticket_key, attempt: todo.attempt, project: todo.project, started_at: startedAt, continuation: !lease }
    await this.state.writeSlotAsync(slot)
    if (lease) this.slotResources.set(todo.id, lease)
  }

  private releaseWorker(id: string): void {
    this.slotResources.get(id)?.release()
    this.slotResources.delete(id)
  }

  private async releaseSlot(id: string): Promise<void> {
    await this.state.removeSlot(id)
    this.releaseWorker(id)
  }

  private async save(todo: RuntimeTodoRecord, status: RuntimeTodoStatus): Promise<void> {
    todo.status = status
    todo.error = status === 'blocked' ? todo.blocked_reason : null
    todo.updated_at = new Date().toISOString()
    await this.state.writeTodoAsync(todo)
  }

  private finishSession(board: TicketBoard, todo: RuntimeTodoRecord, status: 'completed' | 'failed' | 'interrupted'): void {
    const runId = todo.worker.run_id
    if (!runId) return
    // Every run of an attempt settles the one session it belongs to, a continuation included.
    const id = logicalSessionId(runId)
    const ref = board.view(todo.ticket_key).sessions?.find(entry => logicalSessionId(entry.sessionId) === id)
    // Interrupt publishes the Pi identity before returning. A running ref with
    // that identity may already be a follow-up when the router reaps its worker.
    if (ref?.status === 'running' && !(todo.worker.interrupted && ref.piSessionId && ref.piSessionId === todo.worker.pi_session_id)) {
      board.updateSession(todo.ticket_key, { sessionId: id, status: todo.worker.interrupted ? 'interrupted' : status,
        model: todo.worker.model, piSessionId: todo.worker.pi_session_id }, 'router')
    }
  }

  /**
   * Settle the Router Worker sessions of this device's tickets whose runs all stopped. Only facts keep
   * a session running: a run this process holds, a run registered to a live daemon, a launch in
   * progress, or a todo whose slot the Router still holds, because its reap then resumes or finishes
   * the run and settles the session with its own verdict, a durable pause included. Any other session
   * ends as its last run's result file says, or as interrupted when that run left none. A session
   * without a trace on this device belongs to another device and stays as it is.
   */
  private async settleSessions(board: TicketBoard, key?: string): Promise<void> {
    const local = this.localWork(board, await this.state.localTodoIds())
    const leased = new Set((await this.state.listSlotsAsync()).map(slot => slot.todo_id))
    const tickets = key ? board.list().filter(ticket => ticket.key === key) : board.list()
    for (const ticket of tickets) {
      if (!local(ticket)) continue
      for (const ref of ticket.sessions ?? []) {
        const ended = ref.kind === 'router-worker' && ref.status === 'running' ? await this.stoppedSession(ticket.key, ref, leased) : undefined
        if (ended) board.updateSession(ticket.key, { sessionId: ref.sessionId, ...ended }, 'router')
      }
    }
  }

  /** How a Router Worker session ended once none of its runs is alive; undefined while one is, or while another device owns the session. */
  private async stoppedSession(key: string, ref: TicketSessionRef, leased: ReadonlySet<string>) {
    const sessionId = logicalSessionId(ref.sessionId)
    const attempt = routerSessionAttempt(sessionId)
    if (!attempt) return undefined
    const files = (resume: number) => workerFiles(key, attempt.todoId, attempt.attempt, resume)
    // The runs of the session, oldest first: its first run and every resumed run that left a result or is on record.
    const runs = [sessionId]
    const records = [await this.runtime?.runRecord(this.workspace, sessionId)]
    for (let resume = 1; ; resume++) {
      const runId = `${sessionId}-r${resume}`
      const record = await this.runtime?.runRecord(this.workspace, runId)
      if (!record && !ref.continuations?.some(run => run.runId === runId) && !await access(files(resume).result_file).then(() => true, () => false)) break
      runs.push(runId)
      records.push(record)
    }
    const todo = await this.state.readTodoIfPresent(attempt.todoId)
    const current = todo?.worker.run_id && logicalSessionId(todo.worker.run_id) === sessionId ? todo : undefined
    if (!await access(files(0).result_file).then(() => true, () => false) && !records.some(Boolean) && !current) return undefined
    if (current && (leased.has(attempt.todoId) || current.worker.launch_pending)) return undefined
    // A detached Worker without a runtime is alive while one of its processes is and it has no result yet.
    if (!this.runtime && current && !await access(current.worker.result_file).then(() => true, () => false) &&
        [current.worker.pid, current.worker.host_pid].some(pid => typeof pid === 'number' && pidIsAlive(pid))) return undefined
    if (runs.some((runId, index) => this.runtime?.has(runId) || registeredActive(records[index]))) return undefined
    const lastRun = runs.at(-1)!
    const result = await runResult(files(runs.length - 1).result_file, lastRun)
    const piSessionId = typeof result?.pi_session_id === 'string' ? result.pi_session_id : records.at(-1)?.session.id
    return { status: runEnding(result), ...(piSessionId && { piSessionId }) }
  }

  private async markSlot(todo: RuntimeTodoRecord, paused: boolean, continuation?: true): Promise<void> {
    // A paused slot never holds a Worker reservation, even when the record already says paused. Resuming reserves again.
    if (paused) this.releaseWorker(todo.id)
    const slot = await this.state.readSlot(todo.id)
    if (!slot || (!!slot.paused === paused && (!continuation || slot.continuation))) return
    const next: SlotLease = { ...slot, ...(continuation && { continuation }) }
    if (paused) next.paused = true
    else delete next.paused
    await this.state.writeSlotAsync(next)
  }

  /**
   * While draining, ask every running pi phase to stop at its next turn
   * boundary. The pause is recorded before the request so a reap never treats
   * the stopped run as a failure. Non-pi phases finish their current step.
   */
  async pauseRunning(options: Pick<RouterOptions, 'project' | 'pauseGraceMs'>): Promise<void> {
    await this.waitForDispatches()
    const runtime = this.runtime
    if (!runtime) return
    const grace = options.pauseGraceMs ?? DEFAULT_PAUSE_GRACE_MS
    await TicketBoard.readLatest(this.workspace, async board => {
      if (!this.draining) return
      const leased = new Set((await this.state.listSlotsAsync()).map(slot => slot.todo_id))
      for (const todo of await this.state.listTodosAsync()) {
        if (!leased.has(todo.id) || todo.status !== 'in_progress' || todo.paused) continue
        if (options.project && todo.project !== options.project) continue
        if (!isAdvancing(board.view(todo.ticket_key))) continue
        const runId = todo.worker.run_id
        if (!runId || !runtime.get(runId)) continue
        todo.paused = { reason: 'cutover_paused', phase: 'worker', paused_at: new Date().toISOString(), forced: false, elapsed_ms: todo.worker.elapsed_ms ?? 0 }
        await this.state.writeTodoAsync(todo)
        runtime.pause(runId, grace)
      }
    })
  }

  private async trackStage<T>(stage: Promise<T>): Promise<T> {
    this.runningStages.add(stage)
    try { return await stage } finally { this.runningStages.delete(stage) }
  }

  async freezeStages(): Promise<void> {
    this.stagePause.abort(stageInterrupted())
    await Promise.all([this.delivery.freeze(), Promise.allSettled(this.runningStages.keys()), this.waitForBackground()])
  }

  resumeStages(): void {
    if (this.stagePause.signal.aborted) this.stagePause = new AbortController()
  }

  /** Freeze each admitted stage even when the active tick holds the Router lock. */
  async freeze(): Promise<void> {
    if (!this.stagePause.signal.aborted) await this.freezeStages()
    else await this.waitForBackground()
    const leased = new Set((await this.state.listSlotsAsync()).map(slot => slot.todo_id))
    const todos = (await this.state.listTodosAsync()).filter(todo => leased.has(todo.id) && ['queued', 'in_progress'].includes(todo.status))
    if (!todos.length) return
    const active = await TicketBoard.readLatest(this.workspace, board => todos.filter(todo => isAdvancing(board.view(todo.ticket_key))))
    await Promise.all(active.map(async todo => {
      if (todo.status === 'queued') {
        await this.markSlot(todo, true)
      } else if (todo.worker.run_id && this.runtime?.has(todo.worker.run_id)) {
        await this.runtime.interrupt(todo.worker.run_id)
        const current = this.state.readTodo(todo.id)
        if (current.status === 'in_progress' && current.worker.run_id === todo.worker.run_id) await this.checkpointWorker(current)
      }
    }))
  }

  async freezeStageSlots(): Promise<void> {
    await TicketBoard.readLatest(this.workspace, async board => {
      const leased = new Set((await this.state.listSlotsAsync()).map(slot => slot.todo_id))
      for (const todo of await this.state.listTodosAsync()) {
        if (!leased.has(todo.id)) continue
        const ticket = board.view(todo.ticket_key)
        const workerResult = todo.status === 'in_progress' && !ticket.meta?.last_failure ? await workerRunResult(todo) : undefined
        if (isAwaitingDecision(ticket) || todo.status === 'ready' || todo.status === 'verifying' || ticket.status === 'in_progress' &&
          (todo.paused?.phase === 'acceptance' || workerResult && !isPauseResult(workerResult))) {
          await this.checkpointStage(todo)
        }
      }
    })
  }

  private async checkpointStage(todo: RuntimeTodoRecord): Promise<void> {
    const current = this.state.readTodo(todo.id)
    const phase = current.paused?.phase ?? (current.delivery_intent ? 'delivery' : 'acceptance')
    current.paused = { reason: 'cutover_paused', phase, paused_at: current.paused?.paused_at ?? new Date().toISOString(), forced: true, elapsed_ms: 0 }
    await this.save(current, current.status === 'verifying' ? 'in_progress' : current.status)
    await this.markSlot(current, true)
  }

  private async clearStagePause(todo: RuntimeTodoRecord): Promise<void> {
    if (todo.paused && ['acceptance', 'review', 'delivery'].includes(todo.paused.phase)) {
      delete todo.paused
      await this.state.writeTodoAsync(todo)
      await this.markSlot(todo, false)
    }
  }

  private async acknowledgeWorker(todo: RuntimeTodoRecord): Promise<void> {
    for (const id of new Set([todo.worker.run_id, todo.worker.resume_from])) {
      if (id) await this.runtime?.acknowledge(this.workspace, id)
    }
  }

  private async checkpointWorker(todo: RuntimeTodoRecord, result?: Awaited<ReturnType<typeof workerRunResult>>): Promise<boolean> {
    const { worker } = todo
    if (worker.run_id && worker.completed_run_id === worker.run_id) return false
    result ??= await workerRunResult(todo)
    const record = worker.run_id ? await this.runtime?.runRecord(this.workspace, worker.run_id) : undefined
    const interrupted = !result && (record ? record.state === 'interrupted' : worker.launch_pending)
    if (!isPauseResult(result) && !interrupted) return false
    if (!todo.paused || !worker.interrupted || worker.finished_at === null) {
      const sessionId = (typeof result?.pi_session_id === 'string' ? result.pi_session_id : undefined) ||
        (record ? record.session.id : undefined) || worker.pi_session_id
      const elapsed = result ? resultRunMs(result)
        : await interruptedRunMs(worker.result_file, record, todo.worktree_path ?? undefined, (record ? record.started_at : undefined) ?? worker.started_at)
      const now = new Date().toISOString()
      const upstream = savedUpstreamPause(result, worker.upstream_pauses)
      if (upstream) worker.upstream_pauses = upstream.count
      todo.paused = { ...upstream ?? { reason: 'cutover_paused', paused_at: todo.paused?.paused_at ?? now }, phase: 'worker',
        forced: !result || result.pause_forced === true || result.cancel_reason === 'shutdown',
        elapsed_ms: (worker.elapsed_ms ?? 0) + elapsed, ...(sessionId && { pi_session_id: sessionId }) }
      worker.pi_session_id = sessionId
      worker.interrupted = true
      worker.finished_at = typeof result?.finished_at === 'string' ? result.finished_at : now
      // The logical session stays in progress until the resumed run settles it.
      await this.save(todo, 'in_progress')
      if (upstream) void publishTicketBoardChanged(this.workspace, todo.ticket_key)
    }
    await this.markSlot(todo, true)
    return true
  }

  private async resumePausedWorker(todo: RuntimeTodoRecord, ticket: TicketView, options: RouterOptions): Promise<boolean> {
    const { worker } = todo
    if (worker.run_id && this.runtime?.has(worker.run_id)) return true
    const result = await workerRunResult(todo)
    if (await this.checkpointWorker(todo, result)) {
      if (todo.paused?.reason === 'upstream_paused' && Date.now() < Date.parse(todo.paused.resume_after)) return true
      const session = worker.run_id && await this.runtime?.runRecord(this.workspace, worker.run_id)
      const started = session && session.started_at || worker.started_at
      if (worker.run_id && started && todo.worktree_path && todo.paused?.pi_session_id &&
          (await this.runtime?.finishedWorkerTurn(todo.worktree_path, { id: todo.paused.pi_session_id, dir: session ? session.session.dir : undefined }, started))) {
        // A cutover after Pi flushed its answer only owes the formal handoff.
        worker.completed_run_id = worker.run_id
        delete todo.paused
        await this.save(todo, 'verifying')
        await this.markSlot(todo, false)
        return false
      }
      if (!this.draining) await this.resumeWorker(todo, ticket, options, todo.paused?.pi_session_id)
      return true
    }
    if (result && (worker.resume_mode === 'session' || worker.resume_mode === 'session-truncated') && failedToOpenSession(result)) {
      if (this.draining) {
        await this.markSlot(todo, true)
        return true
      }
      if (!this.budget.canStartWorker(this.slotResources.get(todo.id))) {
        this.setWaiting(this.capacityWaits, todo.ticket_key, true)
        return true
      }
      // The session opener failed. Continue the attempt at the next recovery level.
      const truncate = worker.resume_mode === 'session' && worker.resume_can_truncate === true
      todo.paused = { reason: 'cutover_paused', phase: 'worker', paused_at: new Date().toISOString(), forced: false,
        elapsed_ms: (worker.elapsed_ms ?? 0) + resultRunMs(result) }
      await this.mutateBoard(board => this.finishSession(board, todo, 'failed'))
      await this.resumeWorker(todo, ticket, options, truncate ? worker.pi_session_id : undefined, truncate)
      return true
    }
    if (todo.paused) {
      delete todo.paused
      await this.markSlot(todo, false)
      await this.save(todo, 'in_progress')
    }
    return false
  }

  private async resumeWorker(todo: RuntimeTodoRecord, ticket: TicketView, options: RouterOptions, sessionId?: string, truncate = false, nextRound = false): Promise<void> {
    if (todo.candidate_commit) await this.preflight(todo, todo.candidate_commit, true)
    if (nextRound) await this.targetBranch(ticket, todo)
    if (!this.reserveWorker(todo, ticket.priority)) return
    const previousTodo = structuredClone(todo)
    const elapsed = nextRound ? 0 : todo.paused!.elapsed_ms
    const { worker, worktree_path: worktree } = todo
    if (!worktree || !await access(worktree).then(() => true, () => false)) {
      delete todo.paused
      throw new TicketError('worker_crashed', 'The paused worker lost its worktree.')
    }
    const remaining = options.workerTimeoutMs - elapsed
    if (remaining <= 0) {
      delete todo.paused
      throw new TicketError('worker_timeout', 'Worker exceeded its time limit.')
    }
    const previous = worker.run_id
    const from = truncate ? worker.resume_from ?? previous : previous
    const record = previous ? await this.runtime?.runRecord(this.workspace, previous) : undefined
    const binding = { id: sessionId, dir: record?.session.dir }
    let repaired: Awaited<ReturnType<PiRuntimeService['repairSession']>>
    if (sessionId && from) {
      try { repaired = await this.runtime?.repairSession(this.workspace, from, worktree, binding, truncate) }
      catch (error) {
        const unavailable = error instanceof Error && ((error as NodeJS.ErrnoException).code === 'ENOENT' || sessionRefused(error.message) ||
          truncate && error.message === 'The backup has no interrupted assistant message')
        if (!(error instanceof SyntaxError) && !unavailable) throw error
      }
    }
    const session = repaired || !this.runtime && nextRound ? sessionId : undefined
    const request = ticket.meta?.worker_request
    const marker = request ? `[worker-round ${request.id}]` : ''
    const message = request && (!session || nextRound || !await this.runtime?.hasSessionPrompt(worktree, binding, marker))
      ? `${marker}\n${request.text}` : undefined
    const resume: WorkerResume = { sessionId: session, sessionDir: binding.dir, message,
      ...(truncate && repaired && { notes: repaired.notes }) }
    const rebase = await this.trackStage(this.syncWorktree(ticket, todo))
    if (nextRound) {
      await clearWorkerMedia(ticket.key, todo.id)
      await this.occupySlot(todo, todo.created_at)
      delete worker.upstream_pauses
      todo.worker_round_id = request!.id
      todo.worker_round = (todo.worker_round ?? 0) + 1
      todo.candidate_commit = null
      clearVerification(todo)
      delete todo.failed_fact_pack
      delete todo.delivery_intent
      delete todo.transient_gate_retry
      delete todo.unblocked_reverify
    }
    const count = (worker.resume_count ?? 0) + 1
    const older = worker.resume_from
    Object.assign(worker, workerFiles(todo.ticket_key, todo.id, todo.attempt, count), {
      resume_count: count, elapsed_ms: elapsed, resume_mode: session ? (truncate ? 'session-truncated' : 'session') : 'degraded',
      resume_from: session && !truncate ? from : undefined, resume_can_truncate: !truncate && repaired?.canTruncate,
      pi_session_id: session, finished_at: null, exit_code: null, interrupted: false, pid: null,
    })
    delete worker.host_pid
    delete todo.paused
    await this.markSlot(todo, false)
    let deferred = false
    try {
      deferred = !await this.launchWorker(ticket, todo, { ...options, workerTimeoutMs: remaining }, rebase, resume)
      if (deferred) {
        // Keep a deferred continuation eligible and preserve its prior session and round.
        previousTodo.base_sha = todo.base_sha
        await this.state.writeTodoAsync(previousTodo)
        if (nextRound) await this.releaseSlot(todo.id)
        else await this.markSlot(todo, !!previousTodo.paused)
      } else if (!session && (!nextRound || sessionId)) {
        await this.mutateBoard(board => board.comment(ticket.key,
          '无法续跑原 pi 会话，已在原工作树新开会话续跑，保留已有改动。', 'router'))
      }
    } catch (error) {
      if (worker.pid === null && infrastructureFault(error)) {
        deferred = true
        previousTodo.base_sha = todo.base_sha
        await this.state.writeTodoAsync(previousTodo)
        Object.assign(todo, previousTodo, { worker_round_id: previousTodo.worker_round_id })
      }
      throw error
    } finally {
      if (!deferred) {
        for (const id of new Set([previous, older])) if (id && id !== worker.resume_from) await this.runtime?.acknowledge(this.workspace, id)
      }
    }
  }

  /** Settle one failure after all tools in the turn have returned. A queued action owns the next step. */
  async decideFailure(key: string, failureId: string, reason: string): Promise<boolean> {
    return this.mutateBoard(async board => {
      const ticket = board.view(key)
      const meta = ticket.meta
      if (!meta?.last_failure || ticket.history.findLast(entry => entry.field === 'last_failure')?.id !== failureId) return false
      if (ticket.status !== 'in_progress') {
        const transition = ticket.history.findLast(entry => entry.action === 'transition')
        return transition?.actor === 'ticket-bot' && transition.reason === reason && ticket.status === 'blocked'
      }
      const held = meta.awaiting_decision
      if (held) return held.actor === 'ticket-bot' && held.reason === reason
      if (meta.pending_instruction || meta.escalation || meta.pending_cleanup) return false
      if (meta.todo_id) {
        const todo = await this.state.readTodoIfPresent(meta.todo_id)
        if (!todo || todo.ticket_key !== key || todo.attempt !== meta.attempts || todo.spec_retry ||
          meta.worker_request && meta.worker_request.id !== todo.worker_round_id) return false
        board.handOffFailure(key, reason)
      } else board.block(key, reason)
      return true
    }, this.events)
  }

  requestWorkerRound(key: string, id: string, text: string, limit: number, candidate?: VerifiedTicketCandidate, failureId?: string, verification?: ReworkVerification, turnId?: string) {
    if (this.draining) throw new TicketError('agent_unavailable', 'The Router is draining.')
    return this.mutateBoard(board => {
      const ticket = board.view(key)
      const meta = ticket.meta
      if (meta?.worker_request?.id === id) return { id, status: 'queued' }
      if (!meta?.todo_id || canPlanTicket(ticket.type)) throw new TicketError('worker_unavailable', 'This ticket has no main Worker.')
      const todo = this.state.readTodo(meta.todo_id)
      if (todo.ticket_key !== key || todo.attempt !== meta.attempts || candidate && candidate.attempt !== todo.attempt) {
        throw new TicketError('worker_unavailable', 'The Worker attempt was superseded.')
      }
      if (todo.infra_retry) throw new TicketError('worker_unavailable', 'The Router is retrying an environment failure.')
      if (todo.spec_retry) throw new TicketError('worker_unavailable', 'A spec-test retry is already queued.')
      const currentFailure = ticket.history.findLast(entry => entry.field === 'last_failure')?.id
      const matches = meta.last_failure ? !!failureId && failureId === currentFailure
        : candidate?.todoId === todo.id && candidate.verificationRound === (todo.verification_round ?? 0) &&
          candidate.commit === meta.candidate_commit && candidate.intent === reviewIntentHash(ticket)
      if (!matches || !todo.base_sha || !todo.worktree_path || !existsSync(todo.worktree_path)) {
        throw new TicketError('worker_unavailable', 'A current gate failure or verified candidate with an available worktree is required.')
      }
      board.requestWorkerRound(key, { id, text, ...(turnId && { turnId }) }, limit, verification)
      return { id, status: 'queued' }
    }, this.events)
  }

  private async syncCandidateCommit(
    todo: RuntimeTodoRecord,
    ticket: TicketView,
    targetBranch: string,
    options: { allowContentChange?: boolean } = {},
  ): Promise<{ todo: RuntimeTodoRecord; ticket: TicketView; head: string; rebasedCleanly: boolean }> {
    const head = await assertCleanWorktree(todo.worktree_path!, todo.branch)
    const previous = ticket.meta?.candidate_commit ?? todo.candidate_commit
    if (previous && head === previous) {
      if (todo.candidate_commit !== head) {
        todo.candidate_commit = head
        await this.state.writeTodoAsync(todo)
      }
      return { todo, ticket, head, rebasedCleanly: false }
    }
    const rebasedCleanly = Boolean(previous && await isPatchEquivalentRebase(todo.worktree_path!, previous, head, targetBranch))
    if (!rebasedCleanly && !options.allowContentChange) {
      throw new TicketError('candidate_changed', 'Worktree changed beyond a clean rebase of the reviewed candidate.')
    }
    let nextTodo = todo
    const nextTicket = await this.mutateBoard(async board => {
      const current = board.view(ticket.key)
      const latest = this.state.readTodo(todo.id)
      if (!ownsAttempt(current, latest) || !sameExecution(latest, todo) || reviewIntentHash(current) !== reviewIntentHash(ticket)) {
        throw stageInterrupted()
      }
      const hash = reviewIntentHash(current)
      latest.candidate_commit = head
      if (rebasedCleanly) {
        if (latest.verified_commit === previous && latest.verified_intent === hash) latest.verified_commit = head
      } else {
        clearVerification(latest)
      }
      await this.state.writeTodoAsync(latest)
      nextTodo = latest
      return board.updateCandidateCommit(ticket.key, previous, head, rebasedCleanly)
    }, this.events)
    return { todo: nextTodo, ticket: nextTicket, head, rebasedCleanly }
  }

  async retryDelivery(key: string, actor: string, instructionId?: string): Promise<TicketView> {
    if (this.draining) throw new TicketError('agent_unavailable', 'The Router is draining.')
    const ticket = await TicketBoard.readLatest(this.workspace, board => board.view(key))
    const id = ticket.meta?.todo_id
    const todo = id && await this.state.readTodoIfPresent(id)
    // A gate failure can clear the board handoff while the attempt still owns its candidate.
    if (!todo || !ownsAttempt(ticket, todo) || !todo.worktree_path || canPlanTicket(ticket.type) ||
        !(todo.candidate_commit || ticket.meta?.candidate_commit || ticket.meta?.last_failure || ticket.meta?.integration_failure)) {
      throw new TicketError('delivery_gate_unmet', 'Retry requires a bound Task, Bug or Subtask candidate.')
    }
    const previousCandidate = ticket.meta?.candidate_commit ?? todo.candidate_commit
    const candidate = await assertCleanWorktree(todo.worktree_path, todo.branch)
    const targetBranch = ticket.delivery_target?.branch
    const rebasedCleanly = Boolean(previousCandidate && candidate !== previousCandidate && targetBranch &&
      await isPatchEquivalentRebase(todo.worktree_path, previousCandidate, candidate, targetBranch))
    const queued = await this.mutateBoard(async board => {
      const current = board.view(key)
      const latest = this.state.readTodo(todo.id)
      if (!ownsAttempt(current, latest) || !sameExecution(latest, todo) ||
          reviewIntentHash(current) !== reviewIntentHash(ticket)) throw new TicketError('candidate_changed', 'The candidate changed before retry.')
      if (!['ready', 'awaiting_bot', 'blocked'].includes(latest.status) || latest.delivery_intent || latest.spec_retry ||
          current.meta?.worker_request && current.meta.worker_request.id !== latest.worker_round_id ||
          current.sessions?.some(ref => ref.kind === 'worker' && ref.status === 'running')) {
        throw new TicketError('worker_unavailable', 'The Router is already processing this ticket.')
      }
      if (candidate !== latest.candidate_commit) {
        latest.candidate_commit = candidate
        const hash = reviewIntentHash(current)
        if (rebasedCleanly && latest.verified_commit === previousCandidate && latest.verified_intent === hash) {
          latest.verified_commit = candidate
        } else {
          clearVerification(latest)
        }
        await this.state.writeTodoAsync(latest)
      }
      return board.retryDelivery(key, candidate, actor, instructionId)
    }, this.events)
    // Start only this review. A busy Router picks up the durable request on its normal pass.
    const release = await this.state.tryRouterLock()
    if (!release) return queued
    try {
      const current = await TicketBoard.readLatest(this.workspace, board => board.view(key))
      if (current.meta?.delivery_retry && !this.draining && !this.reviewing.has(key)) {
        await this.processReview(this.state.readTodo(todo.id), current, !!await this.state.readSlot(todo.id), {}, { picked_up: [] })
      }
      return await TicketBoard.readLatest(this.workspace, board => board.view(key))
    } finally { await release() }
  }

  async requestSpecRetry(key: string, id: string, failureId?: string, instruction?: { id: string; comment: string }) {
    if (this.draining) throw new TicketError('agent_unavailable', 'The Router is draining.')
    const ticket = await TicketBoard.readLatest(this.workspace, board => board.view(key))
    const todoId = ticket.meta?.todo_id
    const todo = todoId ? await this.state.readTodoIfPresent(todoId) : undefined
    if (!todo) throw new TicketError('missing_worktree', 'The failed candidate’s worktree is unavailable.')
    const queued = todo.spec_retry?.id === id ? todo.spec_retry : undefined
    let retry = queued ?? { id, failureId: failureId ?? '', commit: todo.candidate_commit ?? '', intent: reviewIntentHash(ticket) }
    this.validateSpecRetry(ticket, todo, retry, instruction?.id)
    if (queued) return { id, status: 'queued' }
    if (!canQueueSpecRetry(todo)) {
      throw new TicketError('worker_unavailable', 'The Router is already processing this ticket.')
    }
    let head: string | undefined
    try {
      await this.preflight(todo, undefined)
      head = await assertCleanWorktree(todo.worktree_path!, todo.branch)
    } catch (error) {
      // Queue the requested verification even if the Router must wait for Git to recover.
      if (!infrastructureFault(error)) throw error
    }
    if (head && head !== retry.commit) retry = { ...retry, commit: head }
    // The retry is queued in one transaction that rechecks the ticket, the record and the candidate.
    return this.mutateBoard(async board => {
      const current = board.view(key)
      const latest = await this.state.readTodoIfPresent(todo.id)
      if (!latest) throw new TicketError('missing_worktree', 'The failed candidate’s worktree is unavailable.')
      if (head && head !== latest.candidate_commit) {
        latest.candidate_commit = head
        clearVerification(latest)
      }
      this.validateSpecRetry(current, latest, retry, instruction?.id)
      if (latest.spec_retry?.id === id) return { id, status: 'queued' }
      if (!canQueueSpecRetry(latest)) {
        throw new TicketError('worker_unavailable', 'The Router is already processing this ticket.')
      }
      if (instruction && current.meta?.pending_instruction?.id === instruction.id) {
        board.finishInstruction(key, instruction.id)
        board.comment(key, instruction.comment, 'ticket-bot')
      }
      latest.spec_retry = retry
      await this.state.writeTodoAsync(latest)
      return { id, status: 'queued' }
    }, this.events)
  }

  private validateSpecRetry(ticket: TicketView, todo: RuntimeTodoRecord, retry: SpecRetry, allowInstructionId?: string): void {
    const rejection = specRetryRejection({
      ticket, todo, retry,
      hasProjectCi: projectCi(this.workspace, ticket.project).length > 0,
      hasWorktreeGit: Boolean(todo.worktree_path && (existsSync(join(todo.worktree_path, '.git')) ||
        todo.candidate_commit && this.projects.recordedWorktreePath(todo.project, todo.worktree_id))),
      allowInstructionId,
    })
    if (rejection) throw new TicketError(rejection.code, rejection.message)
  }

  private async retrySpecTests(todo: RuntimeTodoRecord, ticket: TicketView, initialRetry: SpecRetry, options: RouterOptions): Promise<void> {
    let retry = initialRetry
    // If the handoff was committed before a restart, its verified receipt is already durable.
    if (!ticket.meta?.last_failure && ticket.meta?.candidate_commit === retry.commit &&
      todo.verified_commit === retry.commit && todo.verified_intent === retry.intent && reviewIntentHash(ticket) === retry.intent) {
      delete todo.spec_retry
      delete todo.infra_retry
      await this.state.writeTodoAsync(todo)
      return
    }
    const validate = (current: TicketView) => this.validateSpecRetry(current, this.state.readTodo(todo.id), retry)
    try {
      validate(ticket)
      await this.preflight(todo, undefined)
      const head = await assertCleanWorktree(todo.worktree_path!, todo.branch)
      if (head !== retry.commit) {
        todo.candidate_commit = head
        clearVerification(todo)
        retry = { ...retry, commit: head }
        todo.spec_retry = retry
        await this.state.writeTodoAsync(todo)
      }
      await this.clearStagePause(todo)
      const rules = await this.commitMessageRules(ticket, todo.id)
      let artifacts: AcceptanceArtifactMeta[] | undefined
      try {
        const targetBranch = await this.targetBranch(ticket, todo)
        if (ticket.meta?.last_failure?.code === 'integration_ci_failed') {
          // The rebase rewrites the project's branch, so it takes its turn at the project delivery lock.
          using activity = this.state.enterStage(ticket.key, 'waiting_lock', '等待交付锁', targetBranch)
          const lock = await this.state.acquireDeliveryLock(todo.project, this.stagePause.signal)
          try {
            activity.move('rebase', '正在变基', targetBranch)
            validate(await TicketBoard.readLatest(this.workspace, board => board.view(ticket.key)))
            const rebase = await autoRebaseWorktree(todo.worktree_path!, targetBranch,
              () => TicketBoard.readLatest(this.workspace, board => { validate(board.view(ticket.key)) }), lock.holdProcess, todo.branch)
            if (rebase.status === 'conflict') {
              throw new RebaseConflict(`Worktree could not be rebased onto '${targetBranch}'.`, rebase.conflicts)
            }
            if (rebase.status === 'rebased') {
              todo.base_sha = rebase.target
              todo.candidate_commit = rebase.head
              retry = { ...retry, commit: rebase.head }
              todo.spec_retry = retry
              await this.state.writeTodoAsync(todo)
              await this.mutateBoard(board => board.comment(ticket.key, worktreeRebaseEvent(rebase), 'router'), this.events)
            }
            const handoff = await inspectHandoff(todo.worktree_path!, todo.base_sha, targetBranch, rules)
            if (!handoff.ok) throw new TicketError(handoff.code, handoff.detail)
          } finally { await lock.release() }
        }
        artifacts = await this.review(todo, ticket, retry.commit, targetBranch, rules, validate)
      } catch (error) {
        if (isStageInterrupted(error)) throw error
        await this.handleFailure(todo, error, 'spec_retry', options, validate)
        return
      }
      if (artifacts) await this.completeHandoff(todo, ticket, retry.commit, artifacts, options, validate)
    } catch (error) {
      if (!todo.spec_retry) throw error
      if (isStageInterrupted(error)) {
        await this.checkpointStage(todo)
        return
      }
      if (await this.deferInfrastructure(todo, error)) return
      if (!(error instanceof TicketError)) throw error
      if (error.code === 'board_locked') throw error
      const reason = `Spec-test retry rejected (${error.code}). ${error.message}`
      await this.mutateBoard(board => board.comment(ticket.key, reason, 'router'), this.events)
      delete todo.spec_retry
      delete todo.infra_retry
      delete todo.paused
      clearVerification(todo)
      await this.save(todo, 'awaiting_bot')
    }
  }

  private async discardStaleApproval(ticket: TicketView): Promise<void> {
    const approval = ticket.meta?.human_approval
    if (!approval || approvalMatches(ticket, approval)) return
    const discarded = await this.mutateBoard(board => board.finishInstruction(ticket.key, approval.instruction_id, true), this.events)
    if (discarded) await this.ticketBot?.instructionProgress(ticket.key, '批准后需求或交付目标已修改，本次批准失效，单据未交付。请重新验收。')
  }

  private async settleGateFailure(todo: RuntimeTodoRecord, ticket: TicketView, completeDuringDrain = false, finishedRetry = false): Promise<void> {
    // The ticket commits the failure first. A later tick can finish the todo before
    // enqueueing the Trigger with the same history ID on every replay.
    // A gate failure stays in progress: the ticket Bot decides the next Worker round or an escalation.
    const status = 'awaiting_bot'
    if (todo.infra_retry || todo.status !== status || todo.verified_commit !== null || todo.verified_intent !== undefined || todo.ci_progress ||
      todo.verified_evidence !== undefined || todo.verified_fact_pack !== undefined || todo.paused || todo.delivery_intent || finishedRetry) {
      if (finishedRetry) delete todo.spec_retry
      delete todo.infra_retry
      clearVerification(todo)
      delete todo.delivery_intent
      delete todo.ci_progress
      delete todo.paused
      await this.save(todo, status)
    }
    await this.releaseSlot(todo.id)
    await this.triggerGateFailure(ticket, todo.failed_fact_pack, completeDuringDrain)
  }

  private triggerGateFailure(ticket: TicketView, factPack?: number, completeDuringDrain = false) {
    const id = ticket.history.findLast(entry => entry.field === 'last_failure')?.id
    if (id) return this.ticketBot?.gateFailed(ticket, id, factPack, completeDuringDrain)
  }

  private async preflight(todo: RuntimeTodoRecord, candidate = todo.candidate_commit, beforeSync = false): Promise<void> {
    using activity = this.state.enterStage(todo.ticket_key, 'waiting_lock', '等待工作树锁', todo.project)
    await this.projects.withWorktreeLock(todo.project, this.stagePause.signal, async () => {
      activity.move('preflight', '正在预检工作树', todo.branch)
      const current = await TicketBoard.readLatest(this.workspace, board => board.view(todo.ticket_key))
      if (!ownsAttempt(current, todo) || current.status !== 'in_progress' || current.meta?.branch !== todo.branch ||
          !sameExecution(this.state.readTodo(todo.id), todo)) throw stageInterrupted()
      await preflightWorktree(this.projects, todo, candidate, beforeSync)
    })
  }

  private async deferInfrastructure(todo: RuntimeTodoRecord, error: unknown, instructionId?: string) {
    const fault = infrastructureFault(error)
    if (!fault) return
    // Delivery and launch checkpoints may have advanced on disk. Retain the latest receipt.
    const current = await this.state.readTodoIfPresent(todo.id)
    if (!current || !sameExecution(current, todo)) return fault
    const now = this.now()
    const retry = nextInfrastructureRetry(current.infra_retry, fault, now, instructionId)
    if (now - retry.since >= INFRA_TIMEOUT_MS) {
      const reason = `环境阻塞，Router 持续重试 15 分钟仍未恢复（${fault.code}）。${fault.detail}`
      const blocked = await this.mutateBoard(board => {
        const ticket = board.view(todo.ticket_key)
        if (!ownsAttempt(ticket, current) || ticket.status !== 'in_progress') return
        this.finishSession(board, current, current.worker.exit_code === 0 ? 'completed' : 'interrupted')
        return board.environmentBlocked(ticket.key, reason)
      }, this.events)
      if (blocked?.status === 'blocked') {
        current.blocked_reason = reason
        delete current.infra_retry
        await this.save(current, 'blocked')
        await this.releaseSlot(todo.id)
        await this.publishChannelEvents?.()
        return fault
      }
      if (!blocked) return fault
      retry.retry_at = now + 120_000
    }
    await this.state.updateTodo(current, record => { record.infra_retry = retry })
    void publishTicketBoardChanged(this.workspace, todo.ticket_key)
    if (current.status === 'ready' || current.status === 'awaiting_bot') await this.releaseSlot(todo.id)
    else {
      this.slotResources.get(todo.id)?.release()
      this.slotResources.delete(todo.id)
      await this.markSlot(current, true)
    }
    this.log('info', 'Router deferred an infrastructure failure', { key: todo.ticket_key, ...retry })
    return fault
  }

  private async handleFailure(todo: RuntimeTodoRecord, error: unknown, stage: string, options: Pick<RouterOptions, 'drainMode'> = {},
    validate?: ValidateHandoff): Promise<ReturnType<typeof deferredDelivery>> {
    if (error instanceof IntegrationGateError) return
    // Delivery has cleared its intent and may have consumed a persisted retry.
    if (error instanceof SpecGateError) todo = this.state.readTodo(todo.id)
    if (isStageInterrupted(error)) {
      await this.checkpointStage(todo)
      return
    }
    if (await this.deferInfrastructure(todo, error)) return
    delete todo.infra_retry
    const key = todo.ticket_key
    let failure: TicketFailure
    if (knownRouterError(error)) {
      failure = { code: error.code, detail: error.message, ...(error instanceof RebaseConflict && { conflicts: error.conflicts }) }
    } else {
      const report = routerFailure(stage, error)
      failure = report.failure
      this.log('warn', 'Router operation failed', { key, ...failure, diagnostic: report.diagnostic, retries: todo.router_retry?.attempts ?? 0 })
    }
    const previous = await TicketBoard.readLatest(this.workspace, board => board.view(key))
    if (error instanceof MissingTargetBranch && previous.meta?.todo_id === todo.id && previous.meta.attempts === todo.attempt && !previous.meta.pending_cleanup) {
      if (previous.status === 'in_progress') {
        await this.mutateBoard(board => {
          const current = board.view(key)
          validate?.(current)
          if (current.status !== previous.status || current.meta?.todo_id !== todo.id || current.meta.attempts !== todo.attempt) return
          this.finishSession(board, todo, todo.worker.exit_code === 0 ? 'completed' : 'interrupted')
          board.block(key, error)
        }, this.events)
      }
      todo.blocked_reason = error.message
      delete todo.delivery_intent
      delete todo.spec_retry
      delete todo.paused
      await this.save(todo, 'blocked')
      await this.releaseSlot(todo.id)
      await this.acknowledgeWorker(todo)
      return
    }
    validate?.(previous)
    if (previous.meta?.pending_cleanup || previous.meta?.todo_id !== todo.id || previous.status !== 'in_progress') {
      await this.releaseSlot(todo.id)
      return
    }
    if (failure.code === 'router_failed' && ownsAttempt(previous, todo)) {
      const retry = nextRouterRetry(todo, previous, stage, error, this.now())
      if (retry) {
        await this.state.updateTodo(todo, record => {
          record.router_retry = retry
          delete record.infra_retry
          delete record.ci_progress
        })
        void publishTicketBoardChanged(this.workspace, todo.ticket_key)
        await this.releaseSlot(todo.id)
        return deferredDelivery(new TicketError('delivery_deferred', `Router delivery retry scheduled for ${retry.retry_at}.`))
      }
    }
    delete todo.router_retry
    await this.discardStaleApproval(previous)
    const signal = this.stagePause.signal
    if (!todo.failed_fact_pack && todo.base_sha && todo.worktree_path && existsSync(todo.worktree_path) && !signal.aborted) {
      // A failing Git probe must not prevent publication of the original Router error.
      const head = await runGit(todo.worktree_path, ['rev-parse', 'HEAD']).catch(probeError => {
        if (failure.code !== 'router_failed') throw probeError
        return undefined
      })
      const targetBranch = previous.delivery_target?.branch
      if (head?.code === 0 && targetBranch) {
        const rules = await this.commitMessageRules(previous, todo.id)
        todo.failed_fact_pack = await this.recordFactPack(todo, previous, head.stdout.trim(), targetBranch, rules,
          error instanceof SpecGateError ? error.results : previous.spec_tests, { status: 'failed', detail: failure.detail }, [], signal).catch(error => {
          if (!signal.aborted) throw error
          return undefined
        })
      }
    }
    const previousWorkerRequestId = previous.meta?.worker_request?.id
    const workerRequestId = stage === 'worker_resume' && previousWorkerRequestId !== todo.worker_round_id
      ? previousWorkerRequestId : undefined
    await this.state.writeTodoAsync(todo)
    const ticket = await this.mutateBoard(board => {
      const current = board.view(key)
      validate?.(current)
      if (current.status !== 'in_progress' || current.meta?.todo_id !== todo.id || current.meta.pending_cleanup ||
          current.meta.attempts !== todo.attempt || current.meta.worktree_id !== todo.worktree_id ||
          reviewIntentHash(current) !== reviewIntentHash(previous)) return current
      if (!validate) this.finishSession(board, todo, 'failed')
      if (error instanceof RebaseConflict && todo.delivery_intent?.instruction_id) {
        board.finishInstruction(key, todo.delivery_intent.instruction_id, true)
      }
      return board.recordGateFailure(key, failure, workerRequestId)
    }, this.events)
    if (!ticket.meta?.last_failure || ticket.status !== 'in_progress' || ticket.meta.todo_id !== todo.id) {
      await this.releaseSlot(todo.id)
      return
    }
    if (ticket.meta.human_approval) await this.ticketBot?.instructionProgress(key, `交付检查未通过，单据 Bot 将处理。${failure.detail}`)
    await this.settleGateFailure(todo, ticket, options.drainMode === 'turn', !!validate)
  }

  private async reap(options: TickOptions, result: TickResult): Promise<void> {
    const active = this.activeTodos()
    const leased = new Set((await this.state.listSlotsAsync()).map(slot => slot.todo_id))
    // Reconcile tickets completed outside the scheduling tick.
    const priorities = await TicketBoard.readLatest(this.workspace, board => new Map(board.list().sort(comparePriority).map((ticket, i) => [ticket.key, i])))
    const todos = await this.state.listTodosAsync()
    for (const todo of todos.sort((a, b) => (priorities.get(a.ticket_key) ?? Infinity) - (priorities.get(b.ticket_key) ?? Infinity))) {
      if (active.has(todo.id) || this.retiringSlots.has(todo.worktree_id) || options.project && todo.project !== options.project) continue
      if (!leased.has(todo.id) && !todo.delivery_intent && !['ready', 'verifying', 'in_progress', 'awaiting_bot'].includes(todo.status)) continue
      let registered = todo.status !== 'awaiting_bot' && todo.worker.run_id ? await this.runtime?.runRecord(this.workspace, todo.worker.run_id) : undefined
      if (registeredActive(registered) && !this.runtime?.has(registered.run_id) && !await ownerAlive(registered)) {
        await this.runtime?.recoverOrphans()
        registered = await this.runtime?.runRecord(this.workspace, registered.run_id)
      }
      const externallyRegistered = registeredActive(registered) && !this.runtime?.has(registered.run_id)
      const ticket = await TicketBoard.readLatest(this.workspace, board => board.findView(todo.ticket_key))
      if (!ticket) {
        if (todo.status === 'in_progress' && !externallyRegistered) await stopWorker(this.workspace, todo, this.runtime, 'system')
        await this.save(todo, 'done')
        await this.releaseSlot(todo.id)
        continue
      }
      if (ticket.type === 'epic' || ticket.type === 'story') {
        // A todo left by the retired Story execution model: release it, the project bot plans Story work now.
        if (todo.status === 'in_progress' && !externallyRegistered) await stopWorker(this.workspace, todo, this.runtime, 'system')
        todo.blocked_reason = 'Stories no longer run workers; sync the Story instead.'
        await this.save(todo, 'blocked')
        await this.releaseSlot(todo.id)
        continue
      }
      if (ticket.status !== 'in_progress' || ticket.meta?.todo_id !== todo.id || ticket.meta.attempts !== todo.attempt) {
        if (todo.status === 'in_progress') {
          if (!registered || registered.state === 'finished' || this.runtime?.has(registered.run_id)) await stopWorker(this.workspace, todo, this.runtime, 'system')
          await this.mutateBoard(board => this.finishSession(board, todo, 'interrupted'))
          if (!externallyRegistered) await this.acknowledgeWorker(todo)
        }
        if (ticket.status === 'done' && ticket.meta?.merged_branch) todo.merged_commit = ticket.meta.commit
        if (ticket.status === 'done' && !ticket.meta?.worktree_id) todo.worktree_path = null
        delete todo.infra_retry
        delete todo.spec_retry
        delete todo.paused
        delete todo.delivery_intent
        delete todo.router_retry
        if (ticket.status === 'done' || ticket.status === 'cancelled') {
          delete todo.transient_gate_retry
          delete todo.unblocked_reverify
        }
        todo.blocked_reason = ticket.blocked_reason
        await this.save(todo, ticket.status === 'done' ? 'done' : 'blocked')
        await this.releaseSlot(todo.id)
        continue
      }
      // A live or unverified registration still fences new work on this ticket.
      if (externallyRegistered) continue
      // An inline tick would wait for the project lock that a background delivery can hold through its whole gate.
      if (!options.backgroundDispatch && !this.draining && this.reviewChains.has(todo.project)) continue
      await this.advanceAttempt(todo, ticket, leased.has(todo.id), options, result)
    }
  }

  /**
   * Continue an attempt from its records. A step that waits for the project lock, runs acceptance or hands off leaves the poll:
   * it joins the chain of its project and starts again there from fresh records.
   */
  private async advanceAttempt(todo: RuntimeTodoRecord, ticket: TicketView, leased: boolean, options: TickOptions, result: TickResult, chained = false): Promise<void> {
    const { meta } = ticket
    if (!meta || !ownsAttempt(ticket, todo) || ticket.status !== 'in_progress') return
    if (ticket.sessions?.some(ref => ref.kind === 'worker' && ref.status === 'running')) return
    if (todo.infra_retry && this.now() < todo.infra_retry.retry_at) return
    const defer = async () => {
      if (!options.backgroundDispatch || chained) return false
      await this.advance(ticket.key, todo.id, todo.project, options, () => this.advanceChained(todo.id, options, result))
      return true
    }
    const specRetry = todo.spec_retry
    if (specRetry) {
      if (!this.draining && !await defer()) await this.trackStage(withRouterPhase('review', () => this.retrySpecTests(todo, ticket, specRetry, options)))
      return
    }
    if (!isAdvancing(ticket) || meta.delivery_retry) return
    const request = meta.worker_request
    if (request && request.id !== todo.worker_round_id) {
      if (this.draining || await defer()) return
      try {
        await this.resumeWorker(todo, ticket, options, todo.worker.pi_session_id, false, true)
      } catch (error) { await this.handleFailure(todo, error, 'worker_resume', options) }
      return
    }
    // A failure the board committed leaves the ticket in progress with the ticket Bot: settle the todo instead of recording it again.
    if (meta.last_failure) {
      await this.settleGateFailure(todo, ticket, options.drainMode === 'turn')
      return
    }
    // A ready todo holds a verified candidate for the ticket Bot and the review loop of the tick; reap never re-runs its handoff.
    if (todo.status === 'ready' || todo.delivery_intent) return
    if (todo.status === 'awaiting_bot') return
    if (!leased) {
      if (!request) return
      await this.occupySlot(todo, todo.created_at)
    }
    if (this.stagePause.signal.aborted && todo.paused && ['acceptance', 'review', 'delivery'].includes(todo.paused.phase)) return
    if (!this.draining) await this.clearStagePause(todo)
    if (todo.status === 'queued') {
      if (this.draining) await this.markSlot(todo, true)
      else if (options.backgroundDispatch) this.startDispatch(ticket, todo, options)
      else await withRouterPhase('dispatch', () => this.runDispatch(ticket, todo, options, result))
      return
    }
    const runId = todo.worker.run_id
    const followUp = runId && (await workerRunResult(todo))?.cancel_reason === 'user' &&
      ticket.sessions?.some(ref => logicalSessionId(ref.sessionId) === logicalSessionId(runId) && ref.status === 'running' && ref.piSessionId)
    if (followUp || runId && this.runtime?.has(runId) || await defer()) return
    let stage = 'worker_resume'
    try {
      if (await this.resumePausedWorker(todo, ticket, options)) {
        return
      } else if (!(runId && todo.worker.completed_run_id === runId) && !await workerFinished(this.workspace, todo, options.workerTimeoutMs, this.runtime)) return
      this.slotResources.get(todo.id)?.release()
      this.slotResources.delete(todo.id)
      stage = 'handoff'
      const targetBranch = ticket.delivery_target!.branch
      const rules = await this.commitMessageRules(ticket, todo.id)
      const allowUnchanged = Boolean(todo.worker_round) && (hasUnpassedE2E(ticket) || ticket.spec_tests.some(test => test.command?.trim()))
      if (!todo.worktree_path) throw new TicketError('missing_worktree', 'Handoff requires the worker’s worktree.')
      await this.preflight(todo)
      const handoff = await inspectHandoff(todo.worktree_path, todo.base_sha, targetBranch, rules, allowUnchanged)
      if (!handoff.ok) throw new TicketError(handoff.code, handoff.detail)
      // The item stays in progress through its acceptance gates, the ticket Bot review and delivery.
      todo.candidate_commit = handoff.head
      stage = 'acceptance'
      const artifacts = await this.trackStage(withRouterPhase('review', () => this.review(todo, ticket, handoff.head, targetBranch, rules)))
      if (!artifacts) return
      stage = 'handoff'
      await this.completeHandoff(todo, ticket, handoff.head, artifacts, options)
    } catch (error) {
      await this.handleFailure(todo, error, stage, options)
    }
  }

  private async advanceChained(id: string, options: TickOptions, result: TickResult): Promise<void> {
    if (this.stagePause.signal.aborted) return
    const todo = await this.state.readTodoIfPresent(id)
    const ticket = todo && await TicketBoard.readLatest(this.workspace, board => board.findView(todo.ticket_key))
    if (!ticket) return
    const run = todo.worker.run_id
    if (run && !this.runtime?.has(run) && registeredActive(await this.runtime?.runRecord(this.workspace, run))) return
    await this.advanceAttempt(todo, ticket, !!await this.state.readSlot(id), options, result, true)
  }

  private async completeHandoff(todo: RuntimeTodoRecord, ticket: TicketView, commit: string, artifacts: AcceptanceArtifactMeta[],
    options: RouterOptions, validate?: ValidateHandoff): Promise<void> {
    const intent = reviewIntentHash(ticket)
    const reviewed = await this.mutateBoard(async board => {
      const latest = board.view(ticket.key)
      if (!ownsAttempt(latest, todo) || !sameExecution(this.state.readTodo(todo.id), todo)) throw stageInterrupted()
      await assertCandidate(todo.worktree_path!, commit, todo.branch)
      if (validate) {
        validate(latest)
        board.resumeAutomation(ticket.key)
      } else {
        if (!isAdvancing(latest) || latest.meta?.todo_id !== todo.id || latest.meta.attempts !== todo.attempt ||
          latest.meta.worktree_id !== todo.worktree_id || reviewIntentHash(latest) !== intent) throw stageInterrupted()
        this.finishSession(board, todo, 'completed')
      }
      todo.verified_intent = intent
      todo.verified_commit = commit
      todo.verified_evidence = artifacts
      if (validate) await this.save(todo, 'ready')
      return board.handoff(ticket.key, commit, artifacts)
    }, this.events)
    delete todo.infra_retry
    delete todo.spec_retry
    await this.save(todo, 'ready')
    if (!validate) await this.acknowledgeWorker(todo)
    await this.markSlot(todo, false, true)
    if (todo.verified_fact_pack && this.ticketBot) {
      if (!this.draining) await this.releaseSlot(todo.id)
      await this.ticketBot.workerFinished(reviewed, { todoId: todo.id, attempt: todo.attempt, commit,
        intent, factPack: todo.verified_fact_pack, verificationRound: todo.verification_round ?? 0 }, options.drainMode === 'turn')
    }
    if (reviewed.meta?.human_approval && reviewed.meta.pending_instruction) {
      await this.releaseSlot(todo.id)
      await this.ticketBot?.acceptInstruction(reviewed, reviewed.meta.pending_instruction)
    }
    if (ticket.sourceChannelId) await this.publishChannelEvents?.()
  }

  private async prepareReviewSpecs(todo: RuntimeTodoRecord, ticket: TicketView, validate?: ValidateHandoff): Promise<TicketView> {
    if (ticket.meta?.delivery_retry && ticket.meta.delivery_retry === reviewIntentHash(ticket)) return ticket
    // An earlier candidate's results cannot describe the new candidate under review.
    const stale = ticket.spec_tests.filter(test => test.command?.trim() && (test.status !== 'pending' || test.evidence) &&
      !(todo.spec_retry && test.status === 'passed' && ticket.meta?.ci_runs?.at(-1)?.commit === todo.candidate_commit))
    if (!stale.length) return ticket
    return this.mutateBoard(board => {
      const current = board.view(ticket.key)
      validate?.(current)
      if (!sameExecution(this.state.readTodo(todo.id), todo) || current.status !== ticket.status || current.meta?.todo_id !== todo.id || current.meta.attempts !== todo.attempt ||
          current.meta.worktree_id !== todo.worktree_id || reviewIntentHash(current) !== reviewIntentHash(ticket)) throw stageInterrupted()
      return board.recordSpecResults(ticket.key, stale.map(({ id }) => ({ id, status: 'pending', evidence: undefined })))
    })
  }

  async rebuildFactPack(ticket: TicketView, candidate: string) {
    const id = ticket.meta?.todo_id
    const todo = id && await this.state.readTodoIfPresent(id)
    if (!todo || todo.ticket_key !== ticket.key || todo.attempt !== ticket.meta?.attempts || !ticket.delivery_target) return
    const rules = await this.commitMessageRules(ticket, todo.id)
    return collectFactPack(this.workspace, ticket, todo, candidate, ticket.delivery_target.branch, rules, ticket.spec_tests,
      ticket.meta.last_failure ? { status: 'failed', detail: ticket.meta.last_failure.detail } : { status: 'passed' }, todo.verified_evidence ?? [])
  }

  private async recordFactPack(todo: RuntimeTodoRecord, ticket: TicketView, candidate: string, defaultBranch: string,
    rules: CommitMessageRules, tests: SpecResult[], acceptance: AcceptanceFact, artifacts: AcceptanceArtifactMeta[], signal: AbortSignal) {
    try {
      const pack = await collectFactPack(this.workspace, ticket, todo, candidate, defaultBranch, rules, tests, acceptance, artifacts)
      signal.throwIfAborted()
      return storeFactPack(this.workspace, ticket.key, pack)
    } catch (error) {
      signal.throwIfAborted()
      console.warn(`Could not record the fact pack for ${ticket.key}`, error)
    }
  }

  private async review(todo: RuntimeTodoRecord, ticket: TicketView, candidate: string, defaultBranch: string,
    rules: CommitMessageRules, validate?: ValidateHandoff): Promise<AcceptanceArtifactMeta[] | undefined> {
    const signal = this.stagePause.signal
    signal.throwIfAborted()
    const worktree = todo.worktree_path
    if (!worktree) throw new TicketError('missing_worktree', 'Verification requires the worker’s worktree.')
    const executes = !!ticket.acceptance?.command?.trim()
    const lease = executes ? this.budget.tryAcquire('bash', { class: 'router', priority: ticket.priority, ticketKey: ticket.key, todoId: todo.id }) : undefined
    if (executes) this.setWaiting(this.capacityWaits, ticket.key, !lease)
    if (executes && !lease) return undefined
    using _activity = this.state.enterStage(ticket.key, 'acceptance', '正在验收', ticket.acceptance?.command || '核对验收证据')
    const previous = structuredClone(todo)
    try {
      await assertCandidate(worktree, candidate, todo.branch)
      delete todo.verified_fact_pack
      delete todo.failed_fact_pack
      const round = todo.worker_round ?? 0
      const visual = ticket.labels.includes('review:screenshot')
      if (visual) (todo.visual_candidates ??= {})[round] = candidate
      await this.save(todo, 'verifying')
      const run: AcceptanceRun = { workspace: this.workspace, ref: `${todo.id}:${candidate}`, signal }
      const updated = await this.prepareReviewSpecs(todo, ticket, validate)
      if (updated.spec_tests.some(test => !test.command?.trim() && test.status === 'pending')) {
        throw new TicketError('pending_spec_tests', 'One or more spec tests are pending.')
      }
      if (updated.spec_tests.some(test => !test.command?.trim() && test.status === 'failed')) {
        throw new TicketError('failed_spec_tests', 'One or more spec tests failed.')
      }
      const freshMediaRequired = needsE2EMedia(ticket)
      const capture = await captureAcceptance({ ticket, todoId: todo.id, worktree, freshMediaRequired,
        attempt: todo.attempt, round,
        visualFallback: visual && !freshMediaRequired ? previousVisualEvidence(todo, round, candidate) : undefined, lease, run })
      signal.throwIfAborted()
      if (await worktreeHead(worktree) !== candidate) throw new TicketError('candidate_changed', 'The worktree changed during verification.')
      const artifacts = Array.isArray(capture) ? capture : []
      const acceptance: AcceptanceFact = Array.isArray(capture) ? { status: 'passed' } : { status: 'failed', detail: capture.detail }
      todo.failed_fact_pack = await this.recordFactPack(todo, updated, candidate, defaultBranch, rules, updated.spec_tests, acceptance, artifacts, signal)
      if (!Array.isArray(capture)) throw new TicketError(capture.code, capture.detail)
      todo.verified_fact_pack = todo.failed_fact_pack
      delete todo.failed_fact_pack
      todo.verification_round = (todo.verification_round ?? 0) + 1
      return artifacts
    } catch (error) {
      if (lease && error instanceof TicketError && error.code === 'acceptance_busy') {
        this.setWaiting(this.capacityWaits, ticket.key, true)
        await this.state.writeTodoAsync(previous)
        return undefined
      }
      throw error
    } finally { lease?.release() }
  }

  private async processReview(todo: RuntimeTodoRecord, ticket: TicketView, leased: boolean,
    options: Pick<RouterOptions, 'drainMode'>, result: TickResult): Promise<void> {
    const meta = ticket.meta
    if (todo.spec_retry || !meta?.delivery_retry && todo.infra_retry && this.now() < todo.infra_retry.retry_at) return
    if (canPlanTicket(ticket.type) || !meta || !ownsAttempt(ticket, todo) || isAdvancing(ticket) && todo.status !== 'ready' && !meta.delivery_retry) return
    // Preserve the finished receipt while ledger reconciliation waits out its grace period.
    if (todo.status === 'done' && !meta.pending_cleanup) return
    // An external Worker session that still runs owns the worktree.
    if (ticket.sessions?.some(ref => ref.kind === 'worker' && ref.status === 'running')) return
    if (meta.last_failure) {
      await this.settleGateFailure(todo, ticket, options.drainMode === 'turn')
      return
    }
    const retry = currentRouterRetry(todo, ticket)
    if (retry && !meta.pending_cleanup && Date.parse(retry.retry_at) > this.now()) return
    if (meta.pending_instruction) {
      // The instruction turn owns any live approval. An interrupted approval can also outlive its turn.
      const instructionId = todo.delivery_intent?.instruction_id ?? todo.infra_retry?.instruction_id ?? retry?.instruction_id
      if (meta.pending_instruction.kind === 'approve' && instructionId === meta.pending_instruction.id &&
          meta.human_approval?.instruction_id === meta.pending_instruction.id && !this.ticketBot?.isActive(ticket.key) &&
          (meta.pending_cleanup || approvalMatches(ticket, meta.human_approval))) {
        const delivered = await this.deliverInstruction(ticket.key, meta.pending_instruction.id, this.stagePause.signal)
        if (delivered.status === 'done') result.delivered?.push(ticket.key)
      }
      return
    }
    if (!meta.delivery_retry && !todo.delivery_intent && !meta.pending_cleanup && todo.verified_fact_pack && todo.verified_commit === meta.candidate_commit &&
        todo.verified_intent === reviewIntentHash(ticket) && this.ticketBot?.isActive(ticket.key)) return
    // A queued Worker round or a pending decision still owns the ticket. Without a current approval, handled above,
    // not even an interrupted delivery resumes.
    const held = isAwaitingDecision(ticket) && !meta.review_required
    if (!meta.pending_cleanup && (!meta.candidate_commit || meta.escalation || held)) {
      await this.releaseSlot(todo.id)
      return
    }
    if (!this.draining) await this.clearStagePause(todo)
    // Keep retried reviews visible to drain polling.
    if (!leased) await this.occupySlot(todo, todo.created_at)
    const operation = { stage: meta.pending_cleanup ? 'cleanup' : 'preflight' }
    try {
      if (meta.pending_cleanup) {
        const delivered = await this.trackStage(
          this.delivery.deliver(ticket.key, {}, { allowActiveDelivery: true, signal: this.stagePause.signal }))
        await this.markDelivered(todo, delivered, result)
      } else {
        if (todo.status !== 'ready') await this.save(todo, 'ready')
        const current = isAdvancing(ticket) ? ticket : await this.mutateBoard(
          board => board.resumeAutomation(ticket.key), this.events)
        await withRouterPhase('review', () => this.finishReview(todo, current, options, result, operation))
      }
    } catch (error) {
      if (error instanceof TicketError && ['instruction_pending', 'delivery_deferred', 'acceptance_busy'].includes(error.code)) {
        if (error.code === 'acceptance_busy') {
          this.holdExit(ticket.key, todo.project)
          this.setWaiting(this.capacityWaits, ticket.key, true)
        }
        await this.releaseSlot(todo.id)
      }
      else await this.handleFailure(todo, error, operation.stage, options)
    }
  }

  private async finishReview(todo: RuntimeTodoRecord, ticket: TicketView, options: Pick<RouterOptions, 'drainMode'>, result: TickResult,
    operation: { stage: string }): Promise<void> {
    if (ticket.meta?.escalation || isRequestedTicketReview(ticket)) {
      await this.releaseSlot(todo.id)
      return
    }
    const candidate = ticket.meta?.candidate_commit
    if (!candidate && !todo.worktree_path) throw new TicketError('candidate_changed', 'Review requires a candidate commit.')
    const hash = reviewIntentHash(ticket)
    const signal = this.stagePause.signal
    const validate = (current: TicketView) => {
      if (current.meta?.pending_instruction) throw new TicketError('instruction_pending', 'The ticket bot is processing an instruction.')
      if (current.meta?.escalation || isRequestedTicketReview(current)) throw stageInterrupted()
    }
    if (todo.delivery_intent) {
      const delivered = await this.deliverCandidate(ticket, todo, todo.verified_evidence ?? ticket.meta?.acceptance_evidence ?? [],
        candidate ? { candidate, reviewHash: hash } : undefined, validate, operation, signal, true)
      await this.markDelivered(todo, delivered, result)
      return
    }
    if (!todo.worktree_path) throw new TicketError('missing_worktree', 'Review requires the worker’s worktree.')
    const worktreePath = todo.worktree_path
    await this.preflight(todo, undefined)
    const targetBranch = await this.targetBranch(ticket, todo)
    const synced = await this.syncCandidateCommit(todo, ticket, targetBranch, { allowContentChange: !ticket.meta?.human_approval })
    todo = synced.todo
    ticket = synced.ticket
    const resolvedCandidate = synced.head
    const summary = ticket.meta?.review_summary
    const rules = await this.commitMessageRules(ticket, todo.id)
    const hygiene = await commitHygiene(worktreePath, resolvedCandidate, targetBranch, rules)
    assertCommitHygiene(hygiene)
    const verifiedEvidence = todo.verified_commit === resolvedCandidate && todo.verified_intent === hash ? todo.verified_evidence : undefined
    const cached = verifiedEvidence
    if (!cached) operation.stage = 'acceptance'
    const artifacts = cached ?? await this.trackStage(this.review(todo, ticket, resolvedCandidate, targetBranch, rules))
    if (!artifacts) {
      await this.releaseSlot(todo.id)
      return
    }
    await assertCandidate(worktreePath, resolvedCandidate, todo.branch)
    if (!cached) {
      todo.verified_intent = hash
      todo.verified_commit = resolvedCandidate
      todo.verified_evidence = artifacts
      await this.save(todo, 'ready')
    }
    const retry = ticket.meta?.delivery_retry === hash && !hasUnpassedE2E(ticket)
    if (!retry && this.ticketBot && (!cached || ticket.meta?.review_required || summary?.candidate_commit !== resolvedCandidate || summary.intent_hash !== hash)) {
      operation.stage = 'bot_review'
      if (todo.infra_retry) {
        delete todo.infra_retry
        await this.state.writeTodoAsync(todo)
      }
      if (options.drainMode !== 'turn' || !this.draining) await this.releaseSlot(todo.id)
      const { current, assigned } = await TicketBoard.readLatest(this.workspace, board => {
        const current = board.view(ticket.key)
        return { current, assigned: board.assignedTo(current, this.envName()) }
      })
      if (isAdvancing(current) && !current.meta?.pending_instruction && current.meta?.candidate_commit === resolvedCandidate && reviewIntentHash(current) === hash) {
        if (!todo.verified_fact_pack) {
          todo.verified_fact_pack = await this.recordFactPack(todo, current, resolvedCandidate, targetBranch, rules, current.spec_tests, { status: 'passed' }, artifacts, signal)
          await this.save(todo, 'ready')
        }
        if (todo.verified_fact_pack) {
          const verified = { todoId: todo.id, attempt: todo.attempt, commit: resolvedCandidate, intent: hash, factPack: todo.verified_fact_pack,
            verificationRound: todo.verification_round ?? 0 }
          await this.ticketBot.workerFinished(current, verified, options.drainMode === 'turn')
          // A wake that was lost or ended in a model error is sent again while the candidate stays stalled, on the tickets of this device only.
          if (assigned) await this.ticketBot.wakeStalledCandidate(current, verified)
        }
      }
      if (options.drainMode === 'turn' && this.draining && !this.ticketBot.isActive(ticket.key)) await this.releaseSlot(todo.id)
      return
    }
    const delivered = await this.deliverCandidate(ticket, todo, artifacts, { candidate: resolvedCandidate, reviewHash: hash }, validate, operation, signal)
    await this.markDelivered(todo, delivered, result)
  }

  private deliverCandidate(ticket: TicketView, todo: RuntimeTodoRecord, artifacts: AcceptanceArtifactMeta[],
    verified: { candidate: string; reviewHash: string } | undefined, validate: (current: TicketView) => void,
    operation: { stage: string }, signal?: AbortSignal, recoverOnly = false) {
    operation.stage = 'preflight'
    const combined = retainBoundEvidence(ticket, artifacts)
    const evidence = combined.map(artifact => join(resolveWrenyardStateRoot(), artifact.uri.slice('state://'.length)))
    const delivery = this.delivery.deliver(ticket.key, { todo_id: todo.id, evidence: evidence.length ? evidence : undefined,
      ...(ticket.meta?.human_approval && { actor: 'ticket-bot' }) }, {
      allowActiveDelivery: true, verified, expectedEvidence: combined, signal, recoverOnly, validate, operation,
    })
    return this.trackStage(delivery)
  }

  deliveryIntent(ticket: TicketView) {
    const id = ticket.meta?.todo_id
    return id ? this.state.readTodo(id).delivery_intent : this.state.readManualDelivery(ticket.key)
  }

  /** Delivers under a human approval. A transient deferral keeps the approval in effect for a later poll instead of failing the instruction. */
  async deliverInstruction(key: string, id: string, signal?: AbortSignal) {
    try { return await this.instructedDelivery(key, id, signal) }
    catch (error) {
      const deferred = deferredDelivery(error)
      if (deferred?.code === 'acceptance_busy') this.setWaiting(this.capacityWaits, key, true)
      if (deferred) return deferred
      if (error instanceof MissingTargetBranch) return { status: 'blocked', failure: { code: error.code, detail: error.message } }
      throw error
    }
  }

  private async instructedDelivery(key: string, id: string, signal?: AbortSignal) {
    const validate = (ticket: TicketView) => {
      const approval = ticket.meta?.human_approval
      if (ticket.status !== 'in_progress' || ticket.meta?.last_failure || ticket.meta?.pending_instruction?.kind !== 'approve' ||
        approval?.instruction_id !== id || ticket.meta.pending_instruction.id !== id) throw new TicketError('approval_required', 'Delivery requires an active human approval instruction.')
      if (!ticket.meta.pending_cleanup && !approvalMatches(ticket, approval)) {
        throw new TicketError('approval_stale', 'The requirements or delivery target changed after approval.')
      }
    }
    // An approval returns the ticket to automation: it delivers while showing in progress.
    const ticket = await this.mutateBoard(board => {
      const current = board.view(key)
      validate(current)
      return current.meta?.pending_cleanup ? current : board.resumeAutomation(key)
    }, this.events)
    if (!ticket.meta?.todo_id) {
      try {
        const delivered = await this.trackStage(
          this.delivery.deliver(key, { actor: 'ticket-bot', evidence_summary: `${isProjectBot(ticket.project, instructionActor(ticket, id) ?? '') ? 'Project channel Bot' : 'Human'} approved delivery` }, { allowActiveDelivery: true, validate, signal }))
        await this.verifyStoryAc?.(delivered)
        if (!delivered.meta?.merged_branch) await this.ticketBot?.instructionDelivered(delivered, id)
        if (delivered.sourceChannelId) await this.publishChannelEvents?.()
        return { status: delivered.status }
      } catch (error) {
        if (error instanceof IntegrationGateError) return { status: 'in_progress', failure: error.failure }
        throw error
      }
    }
    let todo = this.state.readTodo(ticket.meta.todo_id)
    if (todo.infra_retry && this.now() < todo.infra_retry.retry_at) throw new TicketError('delivery_deferred', todo.infra_retry.detail)
    let activeTicket = ticket
    const hash = reviewIntentHash(ticket)
    const retry = currentRouterRetry(todo, ticket)
    if (retry && !ticket.meta.pending_cleanup && Date.parse(retry.retry_at) > this.now()) {
      throw new TicketError('delivery_deferred', `Router delivery retry scheduled for ${retry.retry_at}.`)
    }
    const operation = { stage: 'preflight' }
    const result = { picked_up: [] }
    try {
      if (!activeTicket.meta!.pending_cleanup && !todo.delivery_intent && todo.worktree_path && activeTicket.delivery_target?.branch &&
          (todo.candidate_commit || activeTicket.meta!.candidate_commit)) {
        const synced = await this.syncCandidateCommit(todo, activeTicket, activeTicket.delivery_target.branch, { allowContentChange: false })
        todo = synced.todo
        activeTicket = synced.ticket
      }
      const candidate = activeTicket.meta!.candidate_commit
      const verified = candidate && todo.verified_commit === candidate && todo.verified_intent === hash ? { candidate, reviewHash: hash } : undefined
      const delivered = await this.deliverCandidate(activeTicket, todo, todo.verified_evidence ?? activeTicket.meta!.acceptance_evidence, verified, validate, operation, signal)
      await this.markDelivered(todo, delivered, result, id)
      return { status: delivered.status, branch: delivered.meta?.merged_branch, commit: delivered.meta?.commit }
    } catch (error) {
      if (error instanceof IntegrationGateError) return { status: 'in_progress', failure: error.failure }
      if (error instanceof TicketError && error.code === 'delivery_deferred') throw error
      const fault = await this.deferInfrastructure(todo, error, id)
      if (fault) {
        const next = await TicketBoard.readLatest(this.workspace, board => board.view(key))
        if (next.status === 'blocked') return { status: 'blocked', failure: fault }
        if (deferredDelivery(error)) throw error
        throw new TicketError('delivery_deferred', fault.detail)
      }
      const current = await TicketBoard.readLatest(this.workspace, board => board.view(key))
      if (current.meta?.pending_cleanup) return { status: 'cleanup_pending' }
      if (error instanceof MissingTargetBranch) {
        await this.handleFailure(todo, error, operation.stage)
        throw error
      }
      if (isStageInterrupted(error)) throw error
      validate(current)
      if (knownRouterError(error) && !['recovery_required', 'rebase_conflict', 'failed_spec_tests', 'checkout_not_ready', 'candidate_changed', 'dirty_worktree', 'commit_hygiene', 'git_failed'].includes(error.code)) throw error
      const deferred = await this.handleFailure(todo, error, operation.stage)
      if (deferred) return deferred
      const next = await TicketBoard.readLatest(this.workspace, board => board.view(key))
      return { status: next.status, failure: next.meta?.last_failure }
    }
  }

  private async markDelivered(todo: RuntimeTodoRecord, ticket: TicketView, result: TickResult, instructionId?: string) {
    todo.merged_commit = ticket.meta?.merged_branch ? ticket.meta.commit : null
    if (!ticket.meta?.worktree_id) todo.worktree_path = null
    delete todo.delivery_intent
    delete todo.ci_progress
    delete todo.paused
    delete todo.router_retry
    delete todo.infra_retry
    delete todo.transient_gate_retry
    delete todo.unblocked_reverify
    await this.save(todo, 'done')
    await this.releaseSlot(todo.id)
    this.endExit(ticket.key)
    result.delivered?.push(ticket.key)
    await this.verifyStoryAc?.(ticket)
    if (instructionId && !ticket.meta?.merged_branch) await this.ticketBot?.instructionDelivered(ticket, instructionId)
    if (ticket.sourceChannelId) await this.publishChannelEvents?.()
  }

  private async targetBranch(ticket: TicketView, todo: RuntimeTodoRecord): Promise<string> {
    const branch = ticket.delivery_target!.branch
    await requireLocalBranchAsync(todo.worktree_path ?? this.projects.getProject(todo.project).path, branch)
    return branch
  }

  /** Brings the worktree onto the target tip before a Worker runs; its uncommitted changes always stay. */
  private async syncWorktree(ticket: TicketView, todo: RuntimeTodoRecord): Promise<WorktreeRebaseOutcome | undefined> {
    const path = todo.worktree_path
    if (!path || !todo.branch.startsWith('wrenyard/') || !await access(path).then(() => true, () => false)) return undefined
    const signal = this.stagePause.signal
    using activity = this.state.enterStage(ticket.key, 'waiting_lock', '等待交付锁', todo.project)
    const lock = await this.state.acquireDeliveryLock(todo.project, signal)
    activity.move('rebase', '正在变基', ticket.delivery_target?.branch)
    const intent = reviewIntentHash(ticket)
    const verify = (current: TicketView) => {
      signal.throwIfAborted()
      if (!isAdvancing(current) || current.project !== todo.project || current.meta?.todo_id !== todo.id ||
          current.meta.attempts !== todo.attempt || current.meta.worktree_id !== todo.worktree_id || current.meta.branch !== todo.branch ||
          reviewIntentHash(current) !== intent) throw stageInterrupted()
    }
    try {
      const validate = () => TicketBoard.readLatest(this.workspace, board => verify(board.view(ticket.key)))
      await validate()
      if (await this.projects.resolveWorktreePath(todo.worktree_id, todo.project) !== path) throw stageInterrupted()
      const rebase = await autoRebaseWorktree(path, ticket.delivery_target!.branch, validate, lock.holdProcess, todo.branch)
      if (rebase.status === 'rebased') {
        todo.base_sha = rebase.target
        await this.state.writeTodoAsync(todo)
      }
      if (rebase.aborted || rebase.status !== 'current') {
        await this.mutateBoard(board => {
          verify(board.view(ticket.key))
          if (rebase.aborted) board.comment(ticket.key, worktreeRebaseAbortEvent(rebase), 'router')
          if (rebase.status !== 'current') board.comment(ticket.key, worktreeRebaseEvent(rebase), 'router')
        }, this.events)
      } else await validate()
      return rebase
    } finally { await lock.release() }
  }

  /** Returns false when capacity changes before the Worker can spawn. */
  private async launchWorker(ticket: TicketView, todo: RuntimeTodoRecord, options: RouterOptions, rebase?: WorktreeRebaseOutcome, resume?: WorkerResume): Promise<boolean> {
    todo.worker.started_at = new Date().toISOString()
    todo.worker.run_id = workerRunId(todo)
    if (this.runtime) {
      todo.worker.launch_pending = true
      await this.save(todo, 'in_progress')
    }
    if (this.draining && this.runtime) {
      await this.checkpointWorker(todo)
      return true
    }
    const reservation = this.slotResources.get(todo.id)
    if (!reservation?.active) return false
    try {
      todo.worker.pid = await startWorker(this.workspace, ticket, todo, this.runtime, options.workerTimeoutMs, options.modelOverride, resume, event => {
        if (event.type === 'attempt.started') {
          // The runtime owns the reservation. Record the process group for recovery.
          todo.worker.pid = event.pid
          void this.state.writeWorkerPid(todo.id, todo.worker.run_id!, event.pid).catch(error => this.log('warn', 'Could not record the Worker PID', error))
        }
      }, rebase, async () => {
        const current = await TicketBoard.readLatest(this.workspace, board => board.view(ticket.key))
        if (!ownsAttempt(current, todo) || this.runtime && !sameExecution(this.state.readTodo(todo.id), todo) || !isAdvancing(current) || current.meta?.worker_request?.id !== ticket.meta?.worker_request?.id ||
            reviewIntentHash(current) !== reviewIntentHash(ticket)) throw stageInterrupted()
        if (!reservation.active || !this.budget.canStartWorker(reservation)) {
          throw new TicketError('worker_admission_deferred', 'Worker capacity is temporarily unavailable.')
        }
      }, reservation)
      if (this.runtime) this.slotResources.delete(todo.id)
    } catch (error) {
      reservation.release()
      if (error instanceof TicketError && error.code === 'worker_admission_deferred') {
        this.setWaiting(this.capacityWaits, ticket.key, true)
        return false
      }
      if (!(error instanceof PiRuntimeError) || (error.code !== 'pi_run_interrupted' && error.code !== 'pi_runtime_closed')) throw error
      await this.checkpointWorker(this.state.readTodo(todo.id))
      return true
    }
    if (!this.runtime) this.slotResources.get(todo.id)?.attach(todo.worker.pid)
    const runId = todo.worker.run_id
    // A continued run rejoins its session: the board holds one entry per logical Pi session, never one per resume.
    const sessionId = logicalSessionId(runId)
    const model = this.runtime?.get(runId)?.model ?? todo.worker.model
    const request = ticket.meta?.worker_request
    const turnId = request?.id === todo.worker_round_id ? request?.turnId : undefined
    const continuation = runId !== sessionId && turnId ? {
      runId, createdAt: todo.worker.started_at, origin: { by: 'ticket-bot' as const, turns: [turnId] },
    } : undefined
    await this.mutateBoard(async board => {
      // A stopped earlier round of this ticket must not show beside the session that starts now.
      await this.settleSessions(board, ticket.key)
      if (board.view(ticket.key).sessions?.some(entry => logicalSessionId(entry.sessionId) === sessionId))
        board.updateSession(ticket.key, { sessionId, status: 'running', model, continuation }, 'router')
      else board.addSession(ticket.key, { sessionId, kind: 'router-worker', model, origin: { by: 'router' }, continuation }, 'router')
    })
    const current = this.runtime ? await this.state.readTodoIfPresent(todo.id) ?? todo : todo
    delete current.infra_retry
    if (!resume) current.candidate_commit = null
    delete current.worker.launch_pending
    await this.save(current, 'in_progress')
    return true
  }

  private startDispatch(ticket: TicketView, todo: RuntimeTodoRecord, options: RouterOptions): void {
    const task = this.runDispatch(ticket, todo, options)
      .catch(error => this.log('warn', `Could not dispatch ${ticket.key}`, error))
      .finally(() => this.activeDispatches.delete(todo.id))
    this.activeDispatches.set(todo.id, { todo, task })
  }

  private retireSlot(slot: PoolSlot): void {
    if (this.draining || this.busyWorktree(slot.id)) return
    const task = this.projects.destroyPoolSlot(slot, undefined, this.stagePause.signal)
      .catch(error => {
        if (!isStageInterrupted(error)) this.log('warn', `Could not retire pool slot ${slot.id}`, error)
      })
      .finally(() => this.retiringSlots.delete(slot.id))
    this.retiringSlots.set(slot.id, task)
  }

  private async runDispatch(ticket: TicketView, todo: RuntimeTodoRecord, options: RouterOptions, result?: TickResult): Promise<void> {
    if (!this.reserveWorker(todo, ticket.priority)) return
    let launched = false
    // Every exit that did not hand the reservation to a Worker gives it back.
    using _reservation = { [Symbol.dispose]: () => { if (!launched) this.releaseWorker(todo.id) } }
    await this.markSlot(todo, false)
    let stage = 'worktree_prepare'
    try {
      if (!todo.base_sha) {
        using _activity = this.state.enterStage(ticket.key, 'preflight', '正在准备工作树', ticket.delivery_target?.branch)
        const reuse = todo.retained_worktree ?? Boolean(todo.worktree_path && existsSync(todo.worktree_path))
        const occupant = todo.pooled ? this.poolOccupant(todo) : undefined
        if (reuse && this.projects.recordedWorktreePath(todo.project, todo.worktree_id)) await this.preflight(todo, todo.candidate_commit, true)
        const worktree = await prepareWorktree(this.projects, todo.project, todo.worktree_id, todo.branch, reuse, !reuse, occupant, ticket.delivery_target!.branch)
        todo.base_sha = worktree.base_sha
        todo.worktree_path = worktree.path
        todo.branch = worktree.branch
        if (worktree.created) await this.mutateBoard(board => board.recordWorktreeCreated(ticket.key, worktree.branch), this.events)
        await this.save(todo, 'queued')
      }
      const current = await TicketBoard.readLatest(this.workspace, board => board.view(ticket.key))
      if (!isAdvancing(current) || current.meta?.todo_id !== todo.id || current.meta.attempts !== todo.attempt) return
      if (this.draining) {
        await this.markSlot(todo, true)
        return
      }
      // Clear before launch_pending is persisted. A restart resumes that same inbox.
      await clearWorkerMedia(current.key, todo.id)
      const rebase = await this.trackStage(this.syncWorktree(current, todo))
      stage = 'worker_launch'
      launched = await this.launchWorker(current, todo, options, rebase)
      if (launched) result?.picked_up.push(ticket.key)
      else {
        delete todo.worker.launch_pending
        delete todo.worker.run_id
        todo.worker.started_at = null
        await this.save(todo, 'queued')
      }
    } catch (error) {
      if (todo.worker.run_id && todo.worker.pid === null && infrastructureFault(error)) {
        delete todo.worker.launch_pending
        delete todo.worker.run_id
        todo.worker.started_at = null
        await this.save(todo, 'queued')
      } else await stopWorker(this.workspace, todo, this.runtime, 'system')
      await this.handleFailure(todo, error, stage, options)
    }
  }

  private poolOccupant(todo: RuntimeTodoRecord): PoolOccupant {
    return { ticket: todo.ticket_key, todo_id: todo.id, branch: todo.branch, since: todo.created_at }
  }

  private async dispatch(item: TicketSummary, options: TickOptions, result: TickResult, fullPools: Set<string>,
    startPooledDispatch: (task: Promise<void>) => void): Promise<boolean> {
    const roots = await this.projects.managedWorktreeRootsAsync()
    const id = item.meta?.todo_id ?? await this.state.newTodoId(roots)
    todoFileName(id)
    const project = projectOf(item)
    const entry = this.projects.findProject(project, await discoverProjectsAsync(this.workspace))
    const boundId = item.meta?.worktree_id
    if (this.activeDispatches.has(id) || boundId && this.busyWorktree(boundId)) return true
    const boundSlot = boundId ? await this.projects.readPoolSlotAsync(boundId) : undefined
    const priorTodo = boundId && item.meta?.todo_id ? await this.state.readTodoIfPresent(id) : undefined
    const missingPoolBinding = boundId && item.meta?.todo_id && boundId !== id && item.meta.branch === `wrenyard/${id}`
    const pooled = Boolean(boundSlot || priorTodo?.pooled || entry?.worktreePool && (!boundId || missingPoolBinding))
    const limit = pooled && !boundSlot ? entry?.worktreePool : undefined
    const slots = limit ? await this.projects.listPoolSlotsAsync(project) : []
    const registrations = entry && slots.some(slot => !slot.occupied_by) ? await this.projects.registeredWorktrees(entry.path) : []
    const occupied = slots.filter(slot => slot.occupied_by)
    const available = slots.filter(slot => !slot.occupied_by && this.projects.poolSlotAvailable(slot, registrations))
    const inCurrentRoot = available.filter(slot => this.projects.poolSlotInCurrentRoot(slot))
    const boundSlots = available.length ? await TicketBoard.readLatest(this.workspace, board => new Set(board.list().map(ticket => ticket.meta?.worktree_id))) : new Set()
    const selected = inCurrentRoot.filter(slot => !boundSlots.has(slot.id))
      .sort((a, b) => (b.released_at ?? '').localeCompare(a.released_at ?? ''))[0]
    const retire = !selected && available.filter(slot => !boundSlots.has(slot.id) && !inCurrentRoot.includes(slot))
      .sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))[0]
    if (limit && (occupied.length >= limit || !selected && occupied.length + available.length - (retire ? 1 : 0) >= limit)) {
      if (!fullPools.has(project)) this.log('info', `Worktree pool is full for ${project}`)
      fullPools.add(project)
      return true
    }
    let worktreeId = boundId ?? selected?.id ?? id
    if (pooled && !boundId && !selected) {
      do { worktreeId = await this.state.newTodoId(roots) } while (worktreeId === id)
    }
    const now = new Date().toISOString()
    const attempt = (item.meta?.attempts ?? 0) + 1
    const todo: RuntimeTodoRecord = {
      id, ticket_key: item.key, project, status: 'queued', attempt, retained_worktree: Boolean(boundId),
      ...(pooled && { pooled: true }),
      branch: item.meta?.branch ?? `wrenyard/${id}`, worktree_id: worktreeId, worktree_path: this.projects.worktreePath(worktreeId, project), base_sha: '', candidate_commit: item.meta?.candidate_commit ?? null, verified_commit: null, merged_commit: null,
      worker: { client: 'pi', model: options.model, reasoning_effort: options.reasoningEffort,
        pid: null, started_at: null,
        finished_at: null, exit_code: null, ...workerFiles(item.key, id, attempt) },
      error: null, blocked_reason: null, created_at: now, updated_at: now,
    }
    const lease = this.budget.tryAcquire('pi-worker', { class: 'worker', flow: 'intake', priority: item.priority, ticketKey: item.key, todoId: id })
    if (!lease) return false
    let rollback: (() => Promise<void>) | undefined
    let claimed = false
    try {
      if (retire && !options.backgroundDispatch) await this.projects.withWorktreeLock(project, this.stagePause.signal, () => this.projects.destroyPoolSlot(retire))
      const boundBranch = boundId && !item.meta?.todo_id ? await this.projects.worktreeBranch(project, worktreeId) : null
      const target = item.delivery_target!.branch
      let missingTarget: MissingTargetBranch | undefined
      if (entry && await access(entry.path).then(() => true, () => false)) {
        try { await requireLocalBranchAsync(entry.path, target) }
        catch (error) {
          if (error instanceof MissingTargetBranch) missingTarget = error
          // A broken checkout goes through the existing worktree preparation failure path.
          else if (!(error instanceof GitCommandError)) throw error
        }
      }
      const ticket = await this.mutateBoard(async board => {
        const current = eligible(board, this.envName(), options.project).find(candidate => candidate.key === item.key)
        if (!current || current.project !== item.project || current.delivery_target?.branch !== target ||
          current.meta?.todo_id !== item.meta?.todo_id || current.meta?.worktree_id !== item.meta?.worktree_id ||
          (current.meta?.attempts ?? 0) + 1 !== attempt) return null
        if (missingTarget) {
          board.block(item.key, missingTarget)
          result.blocked?.push(item.key)
          return null
        }
        const branch = target
        if (priorTodo?.status === 'blocked' && priorTodo.blocked_reason === new MissingTargetBranch(branch).message &&
            priorTodo.attempt === current.meta?.attempts && priorTodo.worktree_id === boundId && priorTodo.worktree_path && existsSync(priorTodo.worktree_path)) {
          const candidate = current.meta.candidate_commit
          const ready = candidate && priorTodo.candidate_commit === candidate
          const finished = !candidate && priorTodo.worker.exit_code === 0 && existsSync(priorTodo.worker.result_file)
          if (ready || finished) {
            board.move(item.key, 'in_progress', 'router')
            priorTodo.blocked_reason = null
            await this.save(priorTodo, ready ? 'ready' : 'in_progress')
            if (finished) {
              await this.occupySlot(priorTodo, priorTodo.created_at, lease)
              claimed = true
            }
            return null
          }
        }
        if (boundId && !item.meta?.todo_id) {
          todo.branch = boundBranch ?? item.meta?.branch ?? `wrenyard/${worktreeId}`
        }
        const slot = pooled ? await this.projects.readPoolSlotAsync(worktreeId) : undefined
        if (selected && (!slot || slot.occupied_by || !this.projects.poolSlotAvailable(slot, registrations)) ||
            slot && (slot.project !== project || slot.occupied_by && slot.occupied_by.ticket !== item.key)) return null
        // Write the queued record first so reconciliation can undo a reservation whose claim never committed.
        await this.save(todo, 'queued')
        await this.occupySlot(todo, now, lease)
        if (pooled && (!slot?.occupied_by || slot.occupied_by.todo_id !== id)) {
          rollback = await this.projects.reservePoolSlot(project, worktreeId, this.poolOccupant(todo), slot)
        }
        const ticket = board.claim(item.key, { todo_id: id, worktree_id: worktreeId, branch: todo.branch })
        claimed = Boolean(ticket)
        return ticket
      }, this.events)
      if (!ticket) {
        if (item.sourceChannelId) await this.publishChannelEvents?.()
        return true
      }
      if (this.draining) await this.markSlot(todo, true)
      else if (options.backgroundDispatch) {
        if (retire) this.retireSlot(retire)
        this.startDispatch(ticket, todo, options)
      } else {
        const dispatch = this.runDispatch(ticket, todo, options, result)
        if (pooled) startPooledDispatch(dispatch)
        else await dispatch
      }
      return true
    } finally {
      if (!claimed) {
        await rollback?.()
        if (this.slotResources.get(id) === lease) {
          if (priorTodo) await this.state.writeTodoAsync(priorTodo)
          else await this.state.removeTodo(id)
          await this.releaseSlot(id)
        }
      }
      if (!claimed) lease.release()
    }
  }

  private async worktreeIntact(todo: RuntimeTodoRecord, targetBranch: string): Promise<string | undefined> {
    const worktree = todo.worktree_path
    if (!worktree || !existsSync(join(worktree, '.git')) || await gitOperationInProgressAsync(worktree)) return undefined
    try {
      const target = await localBranchAsync(worktree, targetBranch)
      if (!target) return undefined
      const [branch, head, status] = await Promise.all([
        runGit(worktree, ['branch', '--show-current'], { work: 'git' }),
        runGit(worktree, ['rev-parse', 'HEAD'], { work: 'git' }),
        runGit(worktree, ['--no-optional-locks', 'status', '--porcelain', '-unormal'], { work: 'git' }),
      ])
      if (branch.code !== 0 || head.code !== 0 || status.code !== 0) return undefined
      const currentBranch = branch.stdout.trim()
      const currentHead = head.stdout.trim()
      if (!currentBranch.startsWith('wrenyard/') || currentBranch !== todo.branch || !currentHead) return undefined
      return status.stdout === '' ? currentHead : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Re-enters clean rebase + formal gate re-verification for tickets previously blocked or
   * suspended by `integration_ci_failed` once every `blocked_by` ticket reaches `done` and
   * the candidate worktree is intact.
   */
  private async requeueUnblockedIntegration(options: RouterOptions): Promise<void> {
    const ids = await this.state.localTodoIds()
    const candidates = await TicketBoard.readLatest(this.workspace, board => {
      const local = this.localWork(board, ids)
      return board.list({ project: options.project, status: ['blocked', 'in_progress'] })
        .filter(item => !canPlanTicket(item.type) && item.project !== null && item.blocked_by.length > 0 &&
          !!item.meta?.todo_id && item.meta.last_failure?.code === 'integration_ci_failed' && local(item))
        .map(item => ({
          ticket: board.view(item.key),
          blockers: Object.fromEntries(item.blocked_by.map(key => [key, board.findView(key)])),
        }))
    })
    for (const { ticket, blockers } of candidates) {
      if (this.stagePause.signal.aborted || this.draining) break
      if (this.reviewing.has(ticket.key)) continue
      const todo = ticket.meta?.todo_id ? await this.state.readTodoIfPresent(ticket.meta.todo_id) : undefined
      if (!todo) continue
      const targetBranch = ticket.delivery_target?.branch
      if (!targetBranch) continue
      const hasProjectCi = projectCi(this.workspace, ticket.project).length > 0
      const quickPlan = planUnblockedIntegrationReverify({
        ticket, todo, lookupBlocker: key => blockers[key], hasProjectCi, worktreeIntact: true,
      })
      if (!quickPlan) continue
      const head = await this.worktreeIntact(todo, targetBranch)
      if (!head) continue
      const reason = `前置阻塞单据（${ticket.blocked_by.join('、')}）已全部完成，自动重新变基并复验门禁。`
      const committed = await this.mutateBoard(board => {
        const current = board.view(ticket.key)
        const latestTodo = this.state.readTodo(todo.id)
        const plan = planUnblockedIntegrationReverify({
          ticket: current, todo: latestTodo, lookupBlocker: key => board.findView(key), hasProjectCi, worktreeIntact: true,
        })
        if (!plan) return undefined
        if (plan.needsUnblock) board.resumeUnblockedIntegration(ticket.key, reason)
        else board.comment(ticket.key, reason, 'router')
        return plan
      }, this.events)
      if (!committed) continue
      const latestTodo = this.state.readTodo(todo.id)
      const retryId = `unblocked-${committed.failureId}-${createHash('sha256').update(committed.blockerSignature).digest('hex').slice(0, 12)}`
      if (head !== latestTodo.candidate_commit) {
        latestTodo.candidate_commit = head
        clearVerification(latestTodo)
      }
      latestTodo.unblocked_reverify = committed.blockerSignature
      latestTodo.spec_retry = { id: retryId, failureId: committed.failureId, commit: head, intent: committed.intent }
      latestTodo.blocked_reason = null
      await this.save(latestTodo, 'awaiting_bot')
    }
  }

  /**
   * The poll moves each review and delivery onto the chain of its project, so a long gate or merge holds back neither
   * another project nor the next tick. Without background work the tick runs them itself.
   */
  private async advance(key: string, todoId: string | null | undefined, project: string, options: TickOptions, action: () => Promise<void>): Promise<void> {
    if (this.reviewing.has(key)) return
    if (!options.backgroundDispatch) return action()
    this.reviewing.set(key, { todoId })
    const previous = this.reviewChains.get(project)
    if (previous) this.setWaiting(this.chainWaits, key, true)
    const chain = (previous ?? Promise.resolve()).then(() => {
      this.setWaiting(this.chainWaits, key, false)
      return action()
    })
      .catch(error => { if (!isStageInterrupted(error)) this.log('warn', `Could not advance ${key}`, error) })
      .finally(() => {
        this.reviewing.delete(key)
        if (this.reviewChains.get(project) === chain) this.reviewChains.delete(project)
      })
    this.reviewChains.set(project, chain)
  }

  private async advanceReviews(items: TicketSummary[], manual: ReadonlySet<string>, visited: Set<string>, options: TickOptions, result: TickResult): Promise<void> {
    for (const item of items) {
      if (visited.has(item.key) || canPlanTicket(item.type)) continue
      visited.add(item.key)
      await this.advance(item.key, item.meta?.todo_id, item.project ?? '', options, () => manual.has(item.key)
        ? this.recoverManualDelivery(item.key, options, result) : this.advanceReview(item, options, result))
    }
  }

  private async advanceReview(item: TicketSummary, options: TickOptions, result: TickResult): Promise<void> {
    if (this.stagePause.signal.aborted) return
    if (!item.meta?.todo_id) {
      if (item.meta?.pending_cleanup && !item.meta.pending_instruction) {
        try {
          const delivered = await this.delivery.deliver(item.key, {}, { signal: this.stagePause.signal })
          result.delivered?.push(delivered.key)
          await this.verifyStoryAc?.(delivered)
          if (delivered.sourceChannelId) await this.publishChannelEvents?.()
        } catch (error) {
          if (!isStageInterrupted(error)) console.warn(`Could not finish worktree cleanup for ${item.key}`, error)
        }
      }
      return
    }
    if (this.activeDispatches.has(item.meta.todo_id)) return
    const leased = !!await this.state.readSlot(item.meta.todo_id)
    if (!leased && this.draining) return
    const todo = await this.state.readTodoIfPresent(item.meta.todo_id)
    if (!todo) return
    const ticket = await TicketBoard.readLatest(this.workspace, board => board.view(item.key))
    if (ticket.status === item.status) await this.processReview(todo, ticket, leased, options, result)
  }

  private async recoverManualDelivery(key: string, options: TickOptions, result: TickResult): Promise<void> {
    if (this.stagePause.signal.aborted) return
    const ticket = await TicketBoard.readLatest(this.workspace, board => board.view(key))
    if (options.project && ticket.project !== options.project || ticket.meta?.pending_instruction) return
    try {
      const delivered = await this.delivery.deliver(key, {}, { recoverOnly: true, signal: this.stagePause.signal })
      this.failedRecoveries.delete(key)
      this.endExit(key)
      result.delivered?.push(delivered.key)
      await this.verifyStoryAc?.(delivered)
      if (delivered.sourceChannelId) await this.publishChannelEvents?.()
    } catch (error) {
      if (isStageInterrupted(error)) return
      if (error instanceof TicketError && ['delivery_deferred', 'acceptance_busy', 'board_locked'].includes(error.code)) {
        if (error.code === 'acceptance_busy') {
          this.failedRecoveries.delete(key)
          this.holdExit(key, ticket.project ?? '')
          this.setWaiting(this.capacityWaits, key, true)
        }
        return
      }
      this.failedRecoveries.add(key)
      this.endExit(key)
      console.warn(`Could not complete interrupted ticket delivery for ${key}`, error)
    }
  }

  /** Reclaim finished worktrees. The poll starts one run at a time and does not wait for it. */
  private async reclaim(options: TickOptions): Promise<void> {
    if (this.reclaiming || this.draining) return
    const run = withRouterPhase('reclaim', async () => {
      const envName = this.envName()
      const closures = await TicketBoard.readLatest(this.workspace, board => board.list({ status: ['done', 'cancelled'] })
        .filter(ticket => ticket.meta?.close_cleanup_requested && board.assignedTo(ticket, envName))
        .map(ticket => ({ ticket, env: board.executionEnv(ticket) })))
      for (const { ticket, env } of closures) {
        if (this.draining) return
        await this.worktrees.reclaimClosed(ticket, env)
      }
      if (!this.draining) await this.worktrees.sweep(options.backgroundDispatch ? slot => this.retireSlot(slot) : undefined)
    })
    if (!options.backgroundDispatch) return run
    this.reclaiming = run.catch(error => this.log('warn', 'Could not reclaim worktrees', error)).finally(() => { this.reclaiming = undefined })
  }

  async tick(options: TickOptions): Promise<TickResult> {
    // A rebase or a merge rewrites the ticket files commit by commit. One that reads them then would
    // stop live workers whose tickets only look like they left in progress, so the tick waits for Git.
    if (await gitOperationInProgressAsync(this.workspace)) return { picked_up: [], skipped: 'git_operation' }
    const release = await this.state.tryRouterLock()
    if (!release) return { picked_up: [], skipped: 'locked' }
    const result: TickResult = { picked_up: [], blocked: [], delivered: [] }
    try {
      if (!options.dryRun) {
        const todos = await this.reconcileDispatches()
        const deliveries = new Set(todos.filter(todo => todo.status === 'ready' && todo.delivery_intent).map(todo => todo.id))
        await this.restoreResources()
        if (this.draining) {
          if (options.drainMode === 'turn') await this.pauseRunning(options)
          else await this.freeze()
        } else this.resumeStages()
        await this.publishChannelEvents?.()
        if (!this.draining) await withRouterPhase('reap', () => this.requeueUnblockedIntegration(options))
        // Tickets that await a decision, and tickets whose verified candidate awaits the ticket Bot or its delivery.
        const ids = new Set(todos.map(todo => todo.id))
        // An interrupted manual delivery belongs to this device. It has an intent but no execution record.
        const manual = new Set(await this.state.listManualDeliveries())
        const reviews = await TicketBoard.readLatest(this.workspace, board => {
          const local = this.localWork(board, ids)
          return board.list({ project: options.project, status: ['in_progress'] }).filter(item => {
            if (item.meta?.todo_id && ids.has(item.meta.todo_id)) manual.delete(item.key)
            return manual.has(item.key) || local(item) && !canPlanTicket(item.type) && (!item.meta?.todo_id ? !!item.meta?.pending_cleanup :
              isAwaitingDecision(item) || !!item.meta.candidate_commit || deliveries.has(item.meta.todo_id))
          })
        })
        // Work that frees resources goes first. Reclaiming and new work follow it.
        reviews.sort(comparePriority)
        const visited = new Set<string>()
        await this.advanceReviews(reviews.filter(item => this.exits.has(item.key)), manual, visited, options, result)
        await withRouterPhase('reap', () => this.reap(options, result))
        // What the reap's own paths left running or disagreeing is settled here, once they had their turn.
        if (!this.draining) {
          await this.mutateBoard(board => this.settleSessions(board))
          await this.mutateBoard(board => this.reconcileLedger(board), this.events)
        }
        await this.advanceReviews(reviews, manual, visited, options, result)
        if (!this.stagePause.signal.aborted) {
          // What remains belongs to a ticket that left delivery. Its recovery clears the intent.
          for (const key of await this.state.listManualDeliveries()) {
            if (visited.has(key)) continue
            const ticket = await TicketBoard.readLatest(this.workspace, board => board.findView(key))
            if (ticket) await this.advance(key, undefined, ticket.project ?? '', options, () => this.recoverManualDelivery(key, options, result))
          }
        }
        await this.reclaim(options)
      }
      const candidates = this.draining ? [] : await TicketBoard.readLatest(this.workspace, board => eligible(board, this.envName(), options.project))
      // A process can exit after reap inspected it. Its slot owns the imminent handoff until the next reap.
      const finishing = candidates.length ? (await this.state.listSlotsAsync()).filter(slot => !slot.paused).map(slot => slot.ticket_key) : []
      const handoffs = () => [...finishing, ...this.ticketBot?.activeTickets?.() ?? []]
      if (options.dryRun) {
        const free = this.budget.dispatchCapacity(handoffs())
        result.picked_up = candidates.slice(0, free).map(ticket => ticket.key)
        return result
      }
      const fullPools = new Set<string>()
      const dispatches: Promise<void>[] = []
      const failures: unknown[] = []
      const trackDispatch = (dispatch: Promise<void>) => {
        dispatches.push(dispatch.catch(error => { failures.push(error) }))
      }
      if (candidates.length) await withRouterPhase('dispatch', async () => {
        try {
          for (const item of candidates) {
            if (this.draining || !this.budget.canDispatch(handoffs())) break
            if (!await this.dispatch(item, options, result, fullPools, trackDispatch)) break
          }
        } finally {
          if (dispatches.length) await Promise.all(dispatches)
        }
      })
      if (failures.length) throw failures[0]
      await this.state.writeHeartbeat(Math.max(this.budget.admission().limit, this.budget.activePi), this.budget.activePi)
      return result
    } finally { await release() }
  }
}
