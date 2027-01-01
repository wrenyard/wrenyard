import { realpath } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { resolveWrenyardEvidenceDir, resolveWrenyardStateRoot } from '@wrenyard/paths'
import { canPlanTicket, isAwaitingDecision } from '@wrenyard/protocol/common'
import { withRouterPhase } from '../diagnostics/stall-context.mts'
import { atomicWriteAsync } from './persistence.mts'
import { retainBoundEvidence } from './ac.mts'
import { TicketBoard } from './store.mts'
import { reviewIntentHash } from './intent-tree.mts'
import { portableTicketText } from './portable-text.mts'
import { TicketError, type AcceptanceArtifactMeta, type DeliveryInput, type DeliveryResult, type IntegrationFailure, type TicketHistoryEntry, type TicketView } from './types.mts'
import type { TicketEventBus } from './event-bus.mts'
import { CiExecution, ciCommandKey, deliveryChecks, readCiLogTail } from '../router/ci.mts'
import { acceptanceBusy, CI_COMMAND_TIMEOUT_MS, runSpecTests, type SpecResult } from '../router/acceptance.mts'
import { classifyTransientGateRun, DEFAULT_TRANSIENT_RETRY_BACKOFF_MS, doneBlockersSignature, evaluateTransientRetryWait, planTransientGateRetry, sameTransientGateTuple } from '../router/gate-retry.mts'
import type { Lease, ResourceBudgetManager } from '../resources/budget-manager.mts'
import { ownsAttempt, sameExecution } from '../router/progression.mts'
import { nextRouterRetry } from '../router/router-failure.mts'
import { GitProcessUnavailable, reserveWorktree, RouterStateStore } from '../router/state-store.mts'
import { infrastructureFault, INTERNAL_RETRY_DELAYS_MS } from '../router/infrastructure-retry.mts'
import { invalidEvidence, verifyAcceptanceArtifact } from '../router/acceptance-artifact.mts'
import { ensureEvidenceDirectoryAsync } from '../router/worker-context.mts'
import type { ProjectManager } from '../project/manager.mts'
import { assertCommitHygiene, commitHygiene } from '../project/commit-hygiene.mts'
import { GitCommandError } from '../project/git-failure.mts'
import { MissingTargetBranch, requireLocalBranchAsync } from '../project/local-branch.mts'
import { assertCandidate, CheckoutNotReadyError, cleanupWorktree, commitDistance, deliveryHead, inspectPatchPrivacy, managedBranch, openIntegration, preflightWorktree, RebaseConflict, worktreeHead } from '../project/worktree-driver.mts'
import type { DeliveryIntent } from '../router/types.mts'
import { isStageInterrupted, stageInterrupted } from '../../daemon/services/ticket-stage.mts'
import { publishGitBranchUpdated } from '../../events/event-bus.mts'

interface DeliveryOptions {
  /** Per-call progress for the Router's failure report. */
  operation?: { stage: string }
  /** Lets the Router deliver a ticket in progress whose completed review needs no human decision. */
  allowActiveDelivery?: boolean
  verified?: { candidate: string; reviewHash: string }
  recoverOnly?: boolean
  /** Wait in the resource budget queue when capacity is temporarily full (active deliveries, not Router ticks). */
  waitForBudget?: boolean
  signal?: AbortSignal
  validate?: (ticket: TicketView) => void
  /** The artifacts a completed review verified; a delivery must find them unchanged. */
  expectedEvidence?: AcceptanceArtifactMeta[]
  decision?: TicketHistoryEntry['decision']
}

function binding(ticket: TicketView) {
  return JSON.stringify([ticket.meta?.todo_id, ticket.meta?.worktree_id, ticket.meta?.branch, ticket.meta?.candidate_commit, ticket.meta?.attempts])
}

async function deliveryEvidence(ticket: TicketView, files: string[] | undefined, options: DeliveryOptions): Promise<AcceptanceArtifactMeta[] | undefined> {
  if (files === undefined && !options.expectedEvidence?.length) return undefined
  const { key } = ticket
  const todoId = ticket.meta?.todo_id ?? null
  if (!files?.length || (todoId !== null && !/^[0-9a-f]{8}$/.test(todoId))) {
    invalidEvidence('Supply evidence from the ticket and todo evidence directory.')
  }
  try {
    const root = await realpath(resolveWrenyardStateRoot())
    const dir = join(resolveWrenyardEvidenceDir(), key, todoId ?? '')
    const directory = join(root, 'evidence', key, todoId ?? '')
    if (await realpath(dir) !== directory) {
      invalidEvidence('Evidence directory resolves outside its designated location.')
    }
    const evidence: AcceptanceArtifactMeta[] = []
    for (const file of files) {
      const path = await realpath(file)
      const verified = await verifyAcceptanceArtifact(file, dir, { directory, path, signal: options.signal })
      evidence.push({ ...verified, uri: `state://${relative(root, path).split(sep).join('/')}` })
    }
    if (options.expectedEvidence?.some(expected => !evidence.some(item => item.uri === expected.uri && item.sha256 === expected.sha256))) {
      invalidEvidence('Reviewed acceptance evidence has changed.')
    }
    return evidence
  } catch (error) {
    options.signal?.throwIfAborted()
    if (error instanceof TicketError) throw error
    return invalidEvidence('Cannot resolve the acceptance evidence.')
  }
}

export class SpecGateError extends TicketError {
  constructor(readonly results: SpecResult[]) { super('failed_spec_tests', 'One or more spec tests failed.') }
}

export class IntegrationGateError extends TicketError {
  constructor(readonly failure: IntegrationFailure, detail: string) { super(failure.code, detail) }
}

export class TicketDelivery {
  private readonly pending = new Map<Promise<TicketView>, AbortController>()
  private readonly now: () => number
  private readonly transientRetryBackoffMs: number

  constructor(private readonly workspace: string, private readonly projects: ProjectManager,
    private readonly state: RouterStateStore, private readonly events?: TicketEventBus, private readonly budget?: ResourceBudgetManager,
    private readonly gateFailed?: (ticket: TicketView) => void | Promise<void>,
    clock: { now?: () => number; transientRetryBackoffMs?: number; onPoolSlotReleased?: (project: string, worktreeId: string) => Promise<unknown> | void } = {}) {
    this.now = () => clock.now?.() ?? Date.now()
    this.transientRetryBackoffMs = clock.transientRetryBackoffMs ?? DEFAULT_TRANSIENT_RETRY_BACKOFF_MS
    this.onPoolSlotReleased = clock.onPoolSlotReleased
  }

  private readonly onPoolSlotReleased?: (project: string, worktreeId: string) => Promise<unknown> | void

  get active() { return this.pending.size > 0 }

  async wait() { await Promise.allSettled(this.pending.keys()) }

  async freeze() {
    for (const controller of this.pending.values()) controller.abort(stageInterrupted())
    await this.wait()
  }

  async deliver(key: string, input: DeliveryInput, options: DeliveryOptions = {}): Promise<TicketView> {
    const controller = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
    const delivery = withRouterPhase('deliver', () => this.performDelivery(key, input, { ...options, signal }))
    this.pending.set(delivery, controller)
    try { return await delivery } finally { this.pending.delete(delivery) }
  }

  private mutateBoard<T>(action: (board: TicketBoard) => T | Promise<T>, events?: TicketEventBus, reservationToken?: symbol): Promise<T> {
    // Each delivery checkpoint opens its own transaction while the project delivery lock serializes Git.
    return TicketBoard.mutateAsync(this.workspace, action, events, undefined, undefined, true, reservationToken)
  }

  private async performDelivery(inputKey: string, input: DeliveryInput, options: DeliveryOptions): Promise<TicketView> {
    const operation = options.operation ?? { stage: 'preflight' }
    const waitForBudget = options.waitForBudget ?? (!options.recoverOnly && !!input.actor)
    const { key, project, type } = await TicketBoard.readLatest(this.workspace, board => board.view(inputKey))
    if (canPlanTicket(type)) throw new TicketError('invalid_transition', 'Delivery requires a Task, Bug or Subtask.')
    using activity = this.state.enterStage(key, 'waiting_lock', '等待交付通道', project ?? undefined, 'merging')
    const lock = await this.state.acquireDeliveryLock(project ?? '', options.signal)
    activity.move('preflight', '正在预检交付', project ?? undefined, 'merging')
    let gitFailure: GitCommandError | undefined
    let deliveryTicket: TicketView | undefined
    let recoverMissingTarget: (() => Promise<void>) | undefined
    try {
      options.signal?.throwIfAborted()
      let ticket = await TicketBoard.readLatest(this.workspace, board => board.deliverySnapshot(key))
      const readDelivery = (board: TicketBoard, beforeCi = false) =>
        board.delivery(key, input, beforeCi, ticket)
      // Evidence is read and hashed outside the board transaction.
      const verifyEvidence = (current: TicketView) => deliveryEvidence(current, input.evidence, options)
      if (ticket.project !== project) throw stageInterrupted()
      deliveryTicket = ticket
      const target = ticket.delivery_target
      const todoId = ticket.meta?.todo_id
      const id = ticket.meta?.worktree_id
      const todo = todoId ? await this.state.readTodoIfPresent(todoId) : undefined
      // Bound Workers and independent reviewers take this lock during admission.
      const assertIdle = (current: TicketView) => {
        if (current.sessions?.some(ref => ref.status === 'running' && ref.kind !== 'planner')) {
          throw new TicketError('session_running', 'Wait for the active session to finish or interrupt it before delivery.')
        }
      }
      assertIdle(ticket)
      if (todo?.worker.launch_pending) throw new TicketError('session_running', 'Wait for the Worker to finish before delivery.')
      const writeIntent = (value?: DeliveryIntent) => {
        return todo ? this.state.writeDeliveryIntent(todo, value) : this.state.writeManualDelivery(key, value)
      }
      let intent = todo ? todo.delivery_intent : await this.state.readManualDeliveryAsync(key)
      if (intent && (ticket.status !== 'in_progress' || intent.worktree_id !== id)) {
        await writeIntent()
        throw stageInterrupted()
      }
      if (options.recoverOnly && intent) input = intent.input
      if (ticket.meta?.pending_cleanup) {
        operation.stage = 'cleanup'
        activity.move('cleanup', '正在清理工作树', target?.branch, 'merging')
        const delivered = await this.finishCleanup(ticket, readDelivery, verifyEvidence, options)
        if (intent) await writeIntent()
        return delivered
      }
      if (intent?.probe_retry_at && this.now() < intent.probe_retry_at) {
        throw new TicketError('delivery_deferred', 'Waiting to retry the Git process identity check.')
      }
      if (!intent && options.recoverOnly) throw new TicketError('delivery_deferred', 'Delivery can restart on the next tick.')
      if (ticket.status !== 'in_progress' && !(ticket.status === 'blocked' && ticket.meta?.last_failure && input.actor)) {
        throw new TicketError('invalid_transition', 'Delivery requires an active execution ticket.')
      }
      if (!id || !project || !target) throw new TicketError('missing_worktree', 'Delivery requires the ticket’s bound worktree.')
      const boundMeta = await this.projects.readWorktreeMetadataAsync(id)
      if (boundMeta?.lease?.branch_ownership === 'external') {
        throw new TicketError('external_branch_protected', `Worktree ${id} checks out external branch '${boundMeta.lease.branch}' and cannot be delivered or deleted automatically.`)
      }
      if (todo) {
        if (!ownsAttempt(ticket, todo) || ticket.meta?.branch !== todo.branch) throw stageInterrupted()
        if (!input.actor && todo.infra_retry && this.now() < todo.infra_retry.retry_at) throw new TicketError('delivery_deferred', todo.infra_retry.detail)
        await preflightWorktree(this.projects, todo, intent?.rebased ?? ticket.meta?.candidate_commit)
      }
      const worktree = await this.projects.resolveWorktreePath(id, project)
      const assertPrivatePathsAbsent = async (base: string, candidate: string) => {
        const leak = await inspectPatchPrivacy(worktree, `${base}..${candidate}`, this.projects.privateWorktreeRoots())
        if (leak) throw new TicketError(leak.code, leak.detail)
      }
      let head = await worktreeHead(worktree)
      if (!intent) {
        const { head: base } = await requireLocalBranchAsync(worktree, target.branch, options.signal)
        const checkedHead = await deliveryHead(worktree, target.branch, ticket.meta?.branch ?? undefined)
        if (head !== checkedHead) throw new TicketError('candidate_changed', 'The worktree changed during preflight.')
        await assertPrivatePathsAbsent(base, head)
        if (input.actor) {
          ticket = await this.mutateBoard(async board => {
            const current = board.view(key)
            assertIdle(current)
            if (binding(current) !== binding(ticket) || reviewIntentHash(current) !== reviewIntentHash(ticket)) {
              throw new TicketError('candidate_changed', 'The ticket changed during preflight.')
            }
            const prepared = board.prepareDelivery(key, head, input)
            if (todo) await this.state.updateTodo(todo, record => {
              record.candidate_commit = head
              delete record.infra_retry
              delete record.router_retry
              delete record.transient_gate_retry
              delete record.spec_retry
            })
            return prepared
          }, this.events)
          deliveryTicket = ticket
        } else await this.mutateBoard(board => readDelivery(board, true))
        await verifyEvidence(ticket)
      }
      const commands = input.ignore_checks ? [] : deliveryChecks(this.workspace, project)
      const reviewHash = reviewIntentHash(ticket)
      const candidate = ticket.meta?.candidate_commit ?? null
      const checkSnapshot = (current: TicketView) => {
        assertIdle(current)
        options.validate?.(current)
        if (current.project !== project || current.status !== ticket.status || isAwaitingDecision(current) !== isAwaitingDecision(ticket) ||
            JSON.stringify(current.delivery_target) !== JSON.stringify(target) ||
            binding(current) !== binding(ticket) || reviewIntentHash(current) !== reviewHash) {
          throw new TicketError('candidate_changed', 'The ticket changed during delivery.')
        }
      }
      const integration = await openIntegration(this.workspace, project, worktree, lock.holdProcess, options.signal, target.branch)
      recoverMissingTarget = async () => {
        if (intent && integration && await integration.restore(intent.candidate, intent.branch, false, intent.rebased ?? null)) await writeIntent()
      }
      let alreadyApplied = false
      if (intent && integration) {
        const sameDelivery = intent.key === `deliver:${key}:${candidate ?? intent.candidate}` &&
          intent.target_branch === integration.targetBranch
        // An applied local delivery has a receipt even if the target was deleted after Git completed.
        alreadyApplied = sameDelivery && (intent.step === 'applied' || (!!intent.rebased && await integration.contains(intent.rebased)))
        const targetHead = alreadyApplied ? intent.target_before : await integration.targetHead()
        const targetMoved = targetHead !== intent.target_before
        const receiptPending = alreadyApplied && (intent.step === 'applied' || intent.rebased !== intent.target_before)
        const sameReview = sameDelivery && (intent.review_hash === reviewHash || receiptPending)
        // Clean interrupted CI output in place when resuming verification or recording an existing merge.
        const resumeAt = sameReview && !targetMoved && head === intent.rebased ? intent.rebased : undefined
        if (!resumeAt || !await integration.matches(resumeAt, intent.branch)) {
          if (alreadyApplied && !resumeAt) {
            throw new TicketError('recovery_required', 'The integrated commit awaits its receipt, but its delivery no longer matches the ticket or worktree. Inspect it before retrying.')
          }
          // A gate the restart cut off leaves generated or edited files behind in a managed worktree, like a failed gate;
          // they are discarded. A direct delivery's worktree is a person's checkout, so its changes are never discarded.
          // The restore still refuses another branch or an unexpected HEAD.
          const discardCiOutput = !!todo && sameReview && !!intent.rebased
          if (!await integration.restore(resumeAt ?? intent.candidate, intent.branch, discardCiOutput, intent.rebased ?? null)) {
            throw new TicketError('recovery_required', 'The interrupted worktree could not be safely restored. Inspect the retained changes before retrying.')
          }
          if (!sameReview) {
            await writeIntent()
            throw new TicketError('delivery_deferred', 'The interrupted delivery will restart when its worktree is ready.')
          }
        }
        // An interrupted delivery may have been prepared before the patch privacy check was enforced.
        if (!alreadyApplied) await assertPrivatePathsAbsent(targetHead, intent.candidate)
        head = intent.candidate
        // Keep the request durable until the replacement rebase checkpoint supersedes it.
        if (!resumeAt) intent = undefined
      }
      if (options.verified && (candidate !== options.verified.candidate || reviewHash !== options.verified.reviewHash)) {
        throw new TicketError('candidate_changed', 'The ticket changed during review.')
      }
      checkSnapshot(ticket)
      if (intent && options.expectedEvidence?.length) await verifyEvidence(ticket)
      const branch = await managedBranch(worktree)
      {
        // A stale candidate must not commit or delete a branch the dispatch no longer owns.
        const bound = intent?.branch ?? (ticket.meta?.branch?.startsWith('wrenyard/') ? ticket.meta.branch : undefined) ?? todo?.branch
        if (bound !== undefined && bound !== branch) {
          throw new TicketError('candidate_changed', 'The worktree no longer has its bound branch.')
        }
        if (!intent) await assertCandidate(worktree, options.verified ? options.verified.candidate : head, branch)
      }
      const withCiLease = async <T,>(run: (acquire: () => Promise<Lease | undefined>) => Promise<T>): Promise<T> => {
        let lease: Lease | undefined
        const owner = { class: 'router' as const, flow: 'exit' as const, priority: ticket.priority, ticketKey: key, todoId: todoId ?? undefined }
        try {
          return await run(async () => {
            options.signal?.throwIfAborted()
            if (!lease && this.budget) {
              if (waitForBudget) {
                let queued = false
                lease = await this.budget.acquire('bash', owner, {
                  signal: options.signal,
                  onQueued: () => {
                    queued = true
                    activity.move('waiting_lock', '等待交付并发配额', intent?.target_branch ?? target.branch, 'merging')
                  },
                })
                options.signal?.throwIfAborted()
                if (queued) {
                  activity.move(operation.stage === 'spec_tests' ? 'spec_tests' : 'project_ci', '正在运行交付校验', intent?.target_branch ?? target.branch, 'merging')
                  checkSnapshot(await TicketBoard.readLatest(this.workspace, board => board.view(key)))
                }
              } else {
                lease = this.budget.tryAcquire('bash', owner)
                if (!lease) throw acceptanceBusy()
              }
            }
            return lease
          })
        } finally { lease?.release() }
      }
      const tests = input.ignore_checks ? [] : ticket.spec_tests.filter(test => test.command?.trim())
      const newCi = async (path: string, sha: string, atTarget?: string) => {
        const current = await TicketBoard.readLatest(this.workspace, board => board.view(key))
        return new CiExecution(current, todoId ?? id!, 'integration', sha, path,
          { workspace: this.workspace, ref: `${todoId ?? key}:${sha}`, signal: options.signal }, progress => {
            if (todo) return this.state.writeCiProgress(todo, progress)
            else if (intent) {
              intent.ci_progress = progress
              return writeIntent(intent)
            }
          }, atTarget)
      }
      const projectCommands = new Set(commands.map(({ command }) => ciCommandKey(command)))
      const matchesCandidate = (sha: string) => integration && branch ? integration.matches(sha, branch) : Promise.resolve(false)
      const runSpecs = async (path: string, sha: string, ci: CiExecution, acquire: () => Promise<Lease | undefined>) => {
        const run = { workspace: this.workspace, ref: `${todoId ?? key}:${sha}`, signal: options.signal }
        const results: SpecResult[] = []
        for (const test of tests) {
          const reusable = !input.actor && sha === candidate && test.status === 'passed'
          const log = reusable && ci.reuseSpec(test.command!)
          if (log) results.push({ id: test.id, status: 'passed', evidence: test.evidence ?? log })
          else {
            const lease = await acquire()
            const execute = (command: string, timeout: number) => ci.execute({ source: 'ticket', command }, timeout, lease,
              projectCommands.has(ciCommandKey(command)) ? matchesCandidate : undefined)
            results.push(...await runSpecTests(path, [test], lease, run, execute))
          }
        }
        return results
      }
      const recordChecks = async (run: CiExecution['run'], results: SpecResult[]) => {
        options.signal?.throwIfAborted()
        await this.mutateBoard(board => {
          checkSnapshot(board.view(key))
          board.recordCiRun(key, run)
          if (results.length) board.recordSpecResults(key, results)
        })
        if (todoId) {
          const dir = await ensureEvidenceDirectoryAsync(join(resolveWrenyardEvidenceDir(), key, todoId))
          await atomicWriteAsync(join(dir, 'spec-tests-report.json'), `${JSON.stringify({ commit: run.commit, results }, null, 2)}\n`)
        }
      }
      const verifyTarget = async () => {
        if (!intent || !integration || alreadyApplied) return
        if (await integration.targetHead() === intent.target_before) return
        // The target advanced during verification. The next delivery uses its new base, so the
        // managed worktree must be back at the candidate even if a CI command left files behind.
        // An unrestorable worktree is an explicit failure, not another deferred round.
        if (!await integration.restore(intent.candidate, intent.branch, !!intent.ci, intent.rebased ?? null)) {
          throw new TicketError('worktree_damaged', 'Could not restore the delivery candidate after the target branch advanced.')
        }
        // A Router todo can be restarted without its old intent. A direct delivery has no other
        // durable request, so retain the manual intent (including its input) for the next tick.
        if (todo) await writeIntent()
        throw new TicketError('delivery_deferred', 'The target branch advanced during verification.')
      }
      let outcome: TicketView
      let verifiedEvidence: AcceptanceArtifactMeta[] | undefined
      try {
        if (!intent) {
          let prefetchedHead: string | undefined
          if (todo?.transient_gate_retry?.pending && todo.transient_gate_retry.gate_stage === 'integration_ci_failed' &&
              todo.transient_gate_retry.candidate_commit === head) {
            prefetchedHead = await integration.targetHead()
            const tuple = { candidate_commit: head, target_head: prefetchedHead, gate_stage: 'integration_ci_failed' as const }
            const wait = evaluateTransientRetryWait(todo.transient_gate_retry, tuple, this.now())
            if (wait.action === 'wait') {
              throw new TicketError('delivery_deferred', 'Waiting for transient integration CI retry backoff.')
            }
            if (wait.consumePending) {
              await this.state.updateTodo(todo, record => {
                if (record.transient_gate_retry) record.transient_gate_retry = { ...record.transient_gate_retry, pending: false }
              })
            }
          }
          const rules = await this.mutateBoard(board => {
            checkSnapshot(board.view(key))
            board.clearIntegrationFailure(key)
            return board.commitMessageRules(ticket)
          })
          const before = prefetchedHead ?? await integration.targetHead()
          assertCommitHygiene(await commitHygiene(worktree, head, integration.targetBranch, {
            ...rules, privateRoots: this.projects.privateWorktreeRoots(),
          }))
          operation.stage = 'delivery_rebase'
          activity.move('rebase', '正在同步目标分支到工作树', integration.targetBranch, 'merging')
          intent = { key: `deliver:${key}:${head}`, candidate: head, target_branch: integration.targetBranch,
            target_before: before, base: before, step: 'rebasing', review_hash: reviewHash,
            worktree_id: id, branch, input }
          await writeIntent(intent)
          intent.rebased = await integration.rebase(head, before, branch,
            () => TicketBoard.readLatest(this.workspace, board => checkSnapshot(board.view(key))))
          intent.step = 'rebased'
          await writeIntent(intent)
        }
        const receipt = intent
        const commit = intent.rebased ?? head
        const needsCi = intent?.step === 'rebased' || intent?.step === 'verified' && !intent.ci && !alreadyApplied && (tests.length > 0 || commands.length > 0)
        if (!input.ignore_checks && needsCi) {
          operation.stage = tests.length ? 'spec_tests' : 'project_ci'
          activity.move(tests.length ? 'spec_tests' : 'project_ci', '正在运行交付校验', intent.target_branch, 'merging')
          const atTarget = `${intent.target_branch}@${(intent.base ?? intent.target_before).slice(0, 7)}`
          let ciOutputs: ReadonlyMap<string, string> | undefined
          if (!intent.ci) {
            const ci = await newCi(worktree, commit, atTarget)
            const results = await withCiLease(async acquire => {
              const specs = await runSpecs(worktree, commit, ci, acquire)
              for (const command of commands) {
                operation.stage = 'project_ci'
                const item = { source: 'project' as const, name: command.name, command: command.command }
                if (ci.run.items.some(result => result.status === 'failed' || result.status === 'timeout')) {
                  await ci.skip(item)
                  continue
                }
                await ci.execute(item, CI_COMMAND_TIMEOUT_MS, await acquire(), matchesCandidate)
              }
              return specs
            })
            options.signal?.throwIfAborted()
            ciOutputs = ci.outputs
            intent.ci = { run: ci.run, specs: results }
            await writeIntent(intent)
          }
          const { run, specs } = intent.ci
          const failed = run.items.find(item => item.status === 'failed' || item.status === 'timeout')
          if (failed) {
            operation.stage = failed.source === 'ticket' ? 'spec_tests' : 'project_ci'
            await verifyTarget()
            if (todo && integration) {
              const failedItems = run.items.filter(item => item.status === 'failed' || item.status === 'timeout')
              const evidence = await Promise.all(failedItems.map(async item => ({
                status: item.status,
                exit: item.status === 'timeout' ? 'timeout' : item.exit,
                output: ciOutputs?.get(item.log_uri) ?? await readCiLogTail(key, item.log_uri),
              })))
              const reason = classifyTransientGateRun(evidence)
              const tuple = {
                candidate_commit: intent.candidate,
                target_head: intent.base ?? intent.target_before,
                gate_stage: 'integration_ci_failed' as const,
              }
              const latestTodo = this.state.readTodo(todo.id)
              const decision = planTransientGateRetry({
                existing: latestTodo.transient_gate_retry,
                tuple,
                reason,
                nowMs: this.now(),
                backoffMs: this.transientRetryBackoffMs,
              })
              if (decision.action === 'retry') {
                if (!await integration.restore(intent.candidate, intent.branch, true)) {
                  throw new TicketError('worktree_damaged', 'Could not restore the delivery candidate.')
                }
                await this.state.updateTodo(todo, record => {
                  delete record.delivery_intent
                  delete record.ci_progress
                  record.transient_gate_retry = decision.next
                })
                throw new TicketError('delivery_deferred', 'Transient integration CI failure; scheduled automatic retry after backoff.')
              }
              if (decision.next !== latestTodo.transient_gate_retry) {
                await this.state.updateTodo(todo, record => {
                  if (decision.next) record.transient_gate_retry = decision.next
                  else delete record.transient_gate_retry
                })
              }
            }
          }
          await recordChecks(run, specs)
          if (failed) {
            await verifyTarget()
            // A failure on the original candidate goes back to its Worker. Rebased failures need integration context.
            if (failed.source === 'ticket' && commit === head) throw new SpecGateError(specs)
            const exit = failed.status === 'timeout' ? 'timeout' : failed.exit
            const detail = exit === 'timeout' ? '超时' : exit === undefined ? '执行失败' : `退出 ${exit}`
            throw new IntegrationGateError({ code: 'integration_ci_failed', target: atTarget, command: failed.command,
              exit, log_uri: failed.log_uri, at: new Date(this.now()).toISOString() },
            `合入 ${intent.target_branch} 前 CI 未通过：\`${failed.command}\` ${detail}。`)
          }
          if (todo) {
            const tuple = {
              candidate_commit: intent.candidate,
              target_head: intent.base ?? intent.target_before,
              gate_stage: 'integration_ci_failed' as const,
            }
            await this.state.updateTodo(todo, record => {
              if (sameTransientGateTuple(record.transient_gate_retry, tuple)) delete record.transient_gate_retry
            })
          }
          intent.step = 'verified'
          await writeIntent(intent)
        }
        operation.stage = alreadyApplied ? 'delivery_receipt' : 'merge_ff'
        activity.move('merge', alreadyApplied ? '正在确认合入结果' : '正在合入', target?.branch, 'merging')
        options.signal?.throwIfAborted()
        await verifyTarget()
        const verified = await verifyEvidence(ticket)
        options.signal?.throwIfAborted()
        const checkDelivery = (board: TicketBoard) => {
          options.signal?.throwIfAborted()
          const current = readDelivery(board)
          checkSnapshot(current)
          if (integration && todo && !sameExecution(this.state.readTodo(todo.id), todo)) throw stageInterrupted()
          return current
        }
        // Keep the verified intent recoverable until Git succeeds. Only an applied commit can enter cleanup.
        await using reservation = integration && id ? await reserveWorktree(this.workspace, id) : undefined
        const reservationToken = reservation?.token
        if (intent) {
          await this.mutateBoard(checkDelivery, undefined, reservationToken)
          options.signal?.throwIfAborted()
          if (!alreadyApplied) {
            await integration.apply(commit, intent.target_before, intent.branch)
            void publishGitBranchUpdated({
              workspace: this.workspace,
              project,
              branch: integration.targetBranch,
              beforeSha: intent.target_before,
              afterSha: commit,
              ticketKey: key,
            }, 'router')
          }
          operation.stage = 'delivery_receipt'
          intent.step = 'applied'
          await writeIntent(intent)
        }
        outcome = await this.mutateBoard(board => {
          const current = checkDelivery(board)
          const evidence = retainBoundEvidence(current, verified ?? current.meta?.acceptance_evidence ?? [])
          verifiedEvidence = evidence
          const result: DeliveryResult = { commit, candidate: candidate ?? head, base: receipt.base ?? receipt.target_before,
            mergedBranch: integration.targetBranch, released: true, evidence, decision: options.decision }
          const { evidence: _files, ...completion } = input
          board.stageDeliveryCleanup(key, { branch, head: commit, result, completion })
          return board.view(key)
        }, this.events, reservationToken)
      } catch (error) {
        options.signal?.throwIfAborted()
        if (error instanceof GitProcessUnavailable && intent) {
          const used = intent.probe_retry_attempts ?? 0
          const delay = INTERNAL_RETRY_DELAYS_MS[used]
          if (delay !== undefined) {
            await writeIntent({ ...intent, probe_retry_attempts: used + 1, probe_retry_at: this.now() + delay })
          } else {
            const { probe_retry_at: _, ...rest } = intent
            await writeIntent({ ...rest, probe_retry_attempts: used })
          }
        }
        if (error instanceof GitCommandError) gitFailure = error
        if (isStageInterrupted(error) || error instanceof MissingTargetBranch || error instanceof CheckoutNotReadyError || error instanceof TicketError && ['delivery_deferred', 'acceptance_busy', 'board_locked'].includes(error.code)) throw error
        // Preserve the last durable checkpoint, including a verified rebase awaiting fast-forward.
        if (todo && infrastructureFault(error)) throw error
        if (intent && integration) {
          // An error after publishing the commit must go back through receipt recovery.
          if (intent.step === 'applied' || intent.rebased && intent.rebased !== intent.target_before && await integration.contains(intent.rebased)) {
            throw new TicketError('delivery_deferred', 'The integrated commit is awaiting its receipt.')
          }
          if (error instanceof SpecGateError) {
            if (!await integration.restore(intent.candidate, intent.branch, !!todo, intent.rebased ?? null)) {
              throw new TicketError('worktree_damaged', 'Could not restore the delivery candidate.')
            }
            await writeIntent()
            throw error
          }
          if (error instanceof IntegrationGateError || error instanceof RebaseConflict) {
            const paths = error instanceof RebaseConflict ? error.conflicts : []
            const targetSha = intent.base ?? intent.target_before
            const failure = error instanceof IntegrationGateError ? error : new IntegrationGateError({ code: 'integration_conflict',
              target: `${intent.target_branch}@${targetSha.slice(0, 7)}`, conflicts: paths.map(path => portableTicketText(path)), at: new Date(this.now()).toISOString() },
            `合入 ${intent.target_branch} 时变基冲突：${paths.length > 1 ? `\`${paths[0]}\` 等 ${paths.length} 个文件` : `\`${paths[0]}\``}。`)
            if (!await integration.restore(intent.candidate, intent.branch, error instanceof IntegrationGateError, intent.rebased ?? null)) {
              throw new TicketError('worktree_damaged', 'Could not restore the delivery candidate.')
            }
            const conflictMemory = error instanceof RebaseConflict && todo ? {
              head: intent.candidate,
              target: targetSha,
              branch: intent.target_branch,
              behind: Math.max(1, await commitDistance(worktree, intent.candidate, targetSha)),
              ahead: await commitDistance(worktree, targetSha, intent.candidate),
              conflicts: [...new Set(paths)].sort(),
            } : undefined
            // A conflict while replaying a Router candidate goes through the Worker's rebase failure path.
            if (error instanceof RebaseConflict && todo?.delivery_intent && options.allowActiveDelivery) {
              if (conflictMemory) {
                todo.last_rebase_conflict = conflictMemory
                await this.state.updateTodo(todo, record => { record.last_rebase_conflict = conflictMemory })
              }
              throw error
            }
            const { waiting, blockerSignature } = await this.mutateBoard(board => {
              checkSnapshot(board.view(key))
              const waiting = board.recordIntegrationFailure(key, failure.failure, failure.message, input.actor)
              const blockerSignature = failure.failure.code === 'integration_ci_failed'
                ? doneBlockersSignature(waiting.blocked_by, blockerKey => board.findView(blockerKey))
                : undefined
              return { waiting, blockerSignature }
            }, this.events)
            if (todo) {
              await this.state.updateTodo(todo, record => {
                delete record.delivery_intent
                if (conflictMemory) record.last_rebase_conflict = conflictMemory
                if (failure.failure.code === 'integration_ci_failed') {
                  if (blockerSignature) record.unblocked_reverify = blockerSignature
                  else delete record.unblocked_reverify
                }
              })
            } else {
              await writeIntent()
            }
            if (!input.actor) await this.gateFailed?.(waiting)
            throw failure
          }
          // Keep the checkpoint for a bounded retry, including any checks already verified before a failed fast-forward.
          if (options.operation && todo && nextRouterRetry(todo, ticket, operation.stage, error, this.now())) throw error
          try { await integration.restore(intent.candidate, intent.branch, false, intent.rebased ?? null) } catch { /* Preserve the actual delivery failure. */ }
          await writeIntent()
        }
        throw error
      }
      operation.stage = 'cleanup'
      if (outcome.meta?.pending_cleanup) {
        activity.move('cleanup', '正在清理工作树', target?.branch, 'merging')
        options.signal?.throwIfAborted()
        outcome = await this.finishCleanup(outcome, readDelivery, verifyEvidence, options, verifiedEvidence)
      }
      if (intent) await writeIntent()
      return outcome
    } catch (error) {
      if (error instanceof MissingTargetBranch && deliveryTicket && !options.signal?.aborted) {
        const snapshot = deliveryTicket
        try { await recoverMissingTarget?.() } catch { /* Keep the candidate and report the missing branch. */ }
        await this.mutateBoard(board => {
          const current = board.view(key)
          if (current.status === 'in_progress' && !current.meta?.pending_cleanup &&
              binding(current) === binding(snapshot) && current.delivery_target?.branch === snapshot.delivery_target?.branch) board.block(key, error)
        }, this.events)
      }
      const failure = gitFailure ?? (error instanceof GitCommandError ? error : undefined)
      if (failure && !options.signal?.aborted) {
        try {
          await this.mutateBoard(board => board.recordDeliveryFailure(key, `${failure.code}: ${failure.message}`))
        } catch (recordError) {
          console.warn('Could not record the Git delivery failure.', recordError)
        }
      }
      throw error
    } finally { await lock.release() }
  }

  private async finishCleanup(ticket: TicketView, readDelivery: (board: TicketBoard) => TicketView,
    verifyEvidence: (ticket: TicketView) => Promise<AcceptanceArtifactMeta[] | undefined>, options: DeliveryOptions,
    verifiedEvidence?: AcceptanceArtifactMeta[]) {
    const id = ticket.meta?.worktree_id
    const pending = ticket.meta?.pending_cleanup
    const project = ticket.project
    if (!id || !project || !pending) throw new TicketError('missing_worktree', 'Delivery cleanup requires the ticket’s worktree binding.')
    let verified = verifiedEvidence
    if (verified === undefined) {
      options.validate?.(ticket)
      verified = await verifyEvidence(ticket)
      options.signal?.throwIfAborted()
    }
    await using reservation = await reserveWorktree(this.workspace, id)
    const checkCleanup = (board: TicketBoard) => {
      const current = readDelivery(board)
      options.validate?.(current)
      if (current.project !== project || binding(current) !== binding(ticket) ||
          current.status !== ticket.status || JSON.stringify(current.meta?.pending_cleanup) !== JSON.stringify(pending)) {
        throw new TicketError('candidate_changed', 'The ticket changed during worktree cleanup.')
      }
      return current
    }
    await this.mutateBoard(checkCleanup, undefined, reservation.token)
    options.signal?.throwIfAborted()
    const retained = await cleanupWorktree(this.projects, project, id, { branch: pending.branch,
      head: pending.head ?? pending.result.commit ?? undefined, mergedBranch: pending.result.mergedBranch })
    await this.state.clearWorktreePath(ticket.meta?.todo_id, id)
    const completed = await this.mutateBoard(board => {
      const current = checkCleanup(board)
      if (retained && !pending.result.mergedBranch) board.recordRetainedBranch(ticket.key, retained)
      const evidence = verified !== undefined ? retainBoundEvidence(current, verified) : pending.result.evidence
      return board.completeDelivery(ticket.key, pending.completion, { ...pending.result, evidence })
    }, this.events, reservation.token)
    await this.onPoolSlotReleased?.(project, id)
    return completed
  }
}
