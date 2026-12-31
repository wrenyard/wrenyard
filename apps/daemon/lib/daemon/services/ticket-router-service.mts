import { randomUUID } from 'node:crypto'
import { statSync, watch } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { isReasoningEffort } from '@wrenyard/models'
import { resolveRoleLaunchChain, resolveRoleLaunchModel } from '../../config/endpoint.mts'
import { resolveEnvName } from '../../config/env-name.mts'
import type { WrenyardServiceConfig } from '../../config/types.mts'
import { DEFAULT_PAUSE_GRACE_MS, TicketRouter } from '../../core/router/engine.mts'
import type { WorktreeLeaseCoordinator } from '../../core/project/lease-coordinator.mts'
import type { WorktreeDiskPreflightDeps } from '../../core/router/worktree-disk-preflight.mts'
import { DEFAULT_PI_SESSION_TIMEOUT_MS } from '../../config/types.mts'
import type { ResourceBudgetManager } from '../../core/resources/budget-manager.mts'
import type { RouterOptions, TickResult } from '../../core/router/types.mts'
import { canPlanTicket, isRetiredTicketTarget, retiredTicketTargetMessage, verifiedTicketArtifacts } from '@wrenyard/protocol/common'
import { ticketQueueActivity } from '@wrenyard/protocol/workspace'
import type { BotAlertActivity } from '@wrenyard/protocol/daemon'
import { ticketActivity } from '../../core/ticket/activity.mts'
import { isProjectVisible } from '../../core/project/visibility.mts'
import { invalidateProjectCache, isProjectDefinitionFile } from '../../core/project/loader.mts'
import { isLocalPlanner, isTicketNotificationVisible, matchesTicketEnv } from '../../core/ticket/visibility.mts'
import { TicketBoard } from '../../core/ticket/store.mts'
import type { EnrichmentRequest } from '../../core/ticket/enrichment.mts'
import { prepareTicketUpload } from '../../core/ticket/attachments.mts'
import { prepareSyncFiles } from '../../core/ticket/sync-plan.mts'
import { viewTicketAttachment } from '../../core/router/evidence-view.mts'
import { readTicketFile, ticketFiles } from '../../core/ticket/files.mts'
import { hasUnpassedAC } from '../../core/ticket/ac.mts'
import { isAuthorizedBot, isHumanActor, requireHuman, type BotProjectScope } from '../../core/ticket/intent.mts'
import { assertSessionTarget, TicketError, type TicketHistoryEntry, type TicketSummary, type TicketView } from '../../core/ticket/types.mts'
import type { TicketMethod, TicketParams, TicketResults } from '../../protocol/methods/ticket.mts'
import { commentEvent, type TicketEventBus } from '../../core/ticket/event-bus.mts'
import { getWrenyardEventBus, publishTicketBoardChanged, publishWrenyardEvent, ticketReadRevision } from '../../events/event-bus.mts'
import type { TicketChatService } from './ticket-chat-service.mts'
import type { ChannelTicketBridge } from './channel-ticket-bridge.mts'
import type { BotAgentKernel } from './bot-agents/kernel.mts'
import type { AgentExecutor } from '../execution/index.mts'
import type { TicketSessionService } from './ticket-session-service.mts'
import { ticketLiveStage, ticketRunState } from '../../core/router/live-stage.mts'
import { ownsAttempt } from '../../core/router/progression.mts'
import { hasActiveCi, readCiLog, ticketCiView } from '../../core/router/ci.mts'
import { join } from 'node:path'
import { TicketUploads } from './ticket-uploads.mts'
import { ActivityReadStateStore } from './activity-read-state.mts'
import { WorkspaceSync } from './workspace-sync.mts'
import { TicketSummaryQuery } from './ticket-summary-query.mts'

export interface SyncCaller extends BotProjectScope { acceptsImages?: boolean; enrichment?: EnrichmentRequest; plannerSessionId?: string; channelHumanInput?: string }

type PlannerDispatchInput = { key: string; actor?: string; reason?: string; entry?: 'ui' | 'bot'; instruction?: string; doc_ids?: string[]; uploads?: (string | { name: string; data: string })[] }
type PlannerDispatch = { ticket: TicketView; stories: string[]; sessionId: string }

/** Read outside the board lock by `TicketChangesService`; the ticket handlers register them. */
export type TicketChangesMethod = 'ticket.changes' | 'ticket.diff'
export type TicketOperations = { [M in Exclude<TicketMethod, TicketChangesMethod>]: (params: TicketParams[M], signal?: AbortSignal, caller?: SyncCaller) => TicketResults[M] | Promise<TicketResults[M]> }

const REVIEW_SWEEP_INTERVAL_MS = 60_000
/** The event-stream kind of a changed activity read cursor; the Web App maps it to its activity refresh. */
const ACTIVITY_READ_EVENT = 'ticket.activity_read'
type TicketReadCacheDomain = 'summaries' | 'activity' | 'get'

interface TicketReadCacheEntry<T> {
  ticketKey?: string
  promise: Promise<T>
}

function serializeReadCacheKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(serializeReadCacheKey).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).filter(key => record[key] !== undefined).sort()
      .map(key => `${JSON.stringify(key)}:${serializeReadCacheKey(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Keeps the expensive read projections hot while preventing stale in-flight results from being retained. */
class TicketReadCache {
  private readonly entries = new Map<TicketReadCacheDomain, Map<string, TicketReadCacheEntry<unknown>>>(
    (['summaries', 'activity', 'get'] as const).map(domain => [domain, new Map()]),
  )

  run<T>(domain: TicketReadCacheDomain, params: unknown, read: () => Promise<T>, ticketKey?: string,
    retain: (value: T) => boolean = () => true): Promise<T> {
    const entries = this.entries.get(domain)!
    const key = serializeReadCacheKey(params)
    const current = entries.get(key) as TicketReadCacheEntry<T> | undefined
    if (current) return current.promise
    const entry = {} as TicketReadCacheEntry<T>
    entry.ticketKey = ticketKey
    entry.promise = Promise.resolve().then(read).then(value => {
      if (!retain(value) && entries.get(key) === entry) entries.delete(key)
      return value
    }).catch(error => {
      if (entries.get(key) === entry) entries.delete(key)
      throw error
    })
    entries.set(key, entry)
    return entry.promise
  }

  invalidate(domain: TicketReadCacheDomain): void {
    this.entries.get(domain)!.clear()
  }

  invalidateGet(ticketKey?: string): void {
    const entries = this.entries.get('get')!
    if (ticketKey === undefined) entries.clear()
    else for (const [key, entry] of entries) if (entry.ticketKey === ticketKey) entries.delete(key)
  }

  invalidateAll(): void {
    for (const entries of this.entries.values()) entries.clear()
  }
}

/** Resolve evidence owners on the same snapshot as the ticket, before deriving files or media URLs. */
function projectScope(board: TicketBoard, allowed: NonNullable<SyncCaller['allowedProjects']>) {
  const visible = (key: string) => {
    const project = board.ticketProject(key)
    return !!project && allowed(project)
  }
  function filterEvidence<T extends TicketView | TicketSummary>(ticket: T): T {
    const fields = ticket.story_fields
    if (!fields) return ticket
    const acceptance_criteria = fields.acceptance_criteria.map(ac => ({ ...ac,
      evidence: ac.evidence?.filter(item => visible(item.ticket_key) && item.uri.startsWith(`state://evidence/${item.ticket_key}/`)),
    }))
    return { ...ticket, story_fields: { ...fields, acceptance_criteria } }
  }
  const summaries = (rows: TicketSummary[]) => rows.filter(row => visible(row.key)).map(filterEvidence)
  const view = (ticket: TicketView) => {
    if (!visible(ticket.key)) throw new TicketError('ticket_not_found', `Ticket ${ticket.key} does not exist.`)
    return { ...filterEvidence(ticket), children: summaries(ticket.children), story_tasks: ticket.story_tasks?.filter(task => visible(task.key)) }
  }
  return { view, summaries, visible }
}

async function canonical(root: string) {
  try { return await realpath(root) } catch { return resolve(root) }
}

export class TicketRouterService {
  readonly engine: TicketRouter
  readonly operations: TicketOperations
  readonly uploads = new TicketUploads()
  readonly workspaceSync: WorkspaceSync
  /** The activity read cursor of this workspace, kept in this device's runtime state only. */
  readonly activityRead: ActivityReadStateStore
  botAlerts?: () => readonly BotAlertActivity[]
  chat?: TicketChatService
  backgroundTasks?: { drain(): Promise<void>; resume(): void }
  /** The project Bot turns, queued wakes and background tasks of a ticket or of its channel topic. */
  channelActivity?: BotAgentKernel['ticketActivity']
  /** The external Pi sessions of this workspace's tickets, settled once per tick after the Router's own pass. */
  ticketSessions?: TicketSessionService
  private timer?: NodeJS.Timeout
  private wakeTimer?: NodeJS.Timeout
  private stopWatchingBoard?: () => void
  private stopWatchingEvents?: () => void
  private reviewTimer?: NodeJS.Timeout
  private reviewSweep?: Promise<void>
  private pending?: Promise<TickResult>
  private freeze?: Promise<void>
  private stopPromise?: Promise<void>

  constructor(readonly workspace: string, readonly readConfig: () => WrenyardServiceConfig,
    private readonly budget: ResourceBudgetManager, runtime?: AgentExecutor,
    readonly channelBridge?: ChannelTicketBridge, readonly events?: TicketEventBus, readonly isRegisteredBot?: (id: string) => boolean,
    log?: (level: 'info' | 'warn', message: string, meta?: unknown) => void,
    diskPreflight?: WorktreeDiskPreflightDeps,
    leaseCoordinator?: WorktreeLeaseCoordinator) {
    this.engine = new TicketRouter(workspace, budget, runtime, channelBridge && (() => channelBridge.flush()), events, log,
      () => readConfig().router, () => resolveEnvName(readConfig()),
      (diskPreflight || leaseCoordinator) ? { ...(diskPreflight ? { diskPreflight } : {}), ...(leaseCoordinator ? { leaseCoordinator } : {}) } : undefined)
    this.workspaceSync = new WorkspaceSync(workspace, readConfig)
    this.activityRead = new ActivityReadStateStore({ stateRoot: resolveWrenyardStateRoot(), workspaceRoot: workspace })
    const readCache = new TicketReadCache()
    const snapshotRevision = TicketBoard.snapshotRevision(workspace)
    const cacheParams = (params: unknown) => [params, snapshotRevision(), this.engine.state.runtimeRevision, ticketReadRevision(workspace)]
    this.stopWatchingEvents = getWrenyardEventBus().subscribe({ handle: event => {
      if (event.data?.workspace !== workspace) return
      const key = typeof event.data.key === 'string' ? event.data.key : undefined
      if (event.kind === 'ticket.board_changed') {
        readCache.invalidate('summaries')
        readCache.invalidate('activity')
        readCache.invalidateGet(key)
      } else if (event.kind === 'ticket.decision_changed') {
        readCache.invalidate('summaries')
        readCache.invalidate('activity')
        readCache.invalidateGet(key)
      } else if (event.kind === ACTIVITY_READ_EVENT || event.kind === 'bot.alert') {
        readCache.invalidate('activity')
      }
    } })
    const board = async <T,>(action: (store: TicketBoard) => T | Promise<T>, botScope?: BotProjectScope) => {
      const { result, closedExecutions } = await TicketBoard.mutateAsync(workspace, async store => ({
        result: await action(store), closedExecutions: store.closedExecutions,
      }), events, isRegisteredBot, { envName: readConfig().envName, botScope }, true)
      readCache.invalidateAll()
      for (const key of closedExecutions) {
        const closed = await latest(b => b.view(key))
        if (closed.status === 'cancelled') {
          await this.engine.stopClosedWorker(closed)
          await this.ticketSessions?.stopClosedSessions(closed)
        }
        await this.chat?.cleanupClosed(key)
        if (closed.meta?.close_cleanup_requested) await this.engine.reclaimClosed(closed)
      }
      return result
    }
    const latest = <T,>(action: (store: TicketBoard) => T) => TicketBoard.readLatest(workspace, action)
    const verifyStoryAc = async (ticket: TicketView) => {
      if (channelBridge) return channelBridge.verifyStoryAc(ticket)
      if (ticket.status === 'done' && ticket.parent) await board(b => {
        const key = b.parentStory(ticket.key)
        if (key) return b.autoCloseStories(key)
      })
    }
    this.engine.verifyStoryAc = verifyStoryAc
    const notifyPipelineFixCompleted = async (ticket: TicketView) => {
      if (channelBridge) return channelBridge.notifyPipelineFixCompleted(ticket)
    }
    this.engine.notifyPipelineFixCompleted = notifyPipelineFixCompleted
    const publish = async (action: (store: TicketBoard) => TicketView) => {
      const result = await board(action)
      if (result.sourceChannelId) await channelBridge?.flush()
      return result
    }
    const enrich = async (ticket: TicketView) => {
      if (ticket.meta?.enrichment?.status !== 'pending') return ticket
      const env = ticket.type === 'subtask' ? await latest(b => b.executionEnv(ticket)) : ticket.env
      if (!matchesTicketEnv(env, resolveEnvName(readConfig()))) return ticket
      return await this.requestEnrichment(ticket) ?? ticket
    }
    if (channelBridge) {
      channelBridge.reopen = p => this.operations['ticket.reopen'](p)
    }
    const state = this.engine.state
    const drainStatus = async <T extends boolean>(draining: T) => {
      const slots = await state.listSlotsAsync()
      return { ok: true as const, draining, active: slots.filter(slot => !slot.paused).length, paused: slots.filter(slot => slot.paused).length }
    }
    // Join local checkpoints at read time. Session identity and workspace paths stay on this device.
    type RuntimeTicket = Pick<TicketView, 'status' | 'meta' | 'key' | 'sessions' | 'project' | 'type' | 'upstream_paused' | 'decisionCard' | 'waitingReason' | 'waitingDetail'>
    const readTodo = async (ticket: RuntimeTicket) => {
      const id = ticket.meta?.todo_id
      if (!id || ticket.status !== 'in_progress') return
      const todo = await state.readTodoIfPresent(id)
      return todo && ownsAttempt(ticket, todo) ? todo : undefined
    }
    const readView = (b: TicketBoard, p: TicketParams['ticket.get'], allowed?: SyncCaller['allowedProjects']) => {
      const ticket = b.view(p.key, p.scope === 'workspace' ? null : b.visibleProjects())
      return allowed ? projectScope(b, allowed).view(ticket) : ticket
    }
    const attachments = async (p: TicketParams['ticket.attachments.list'], allowedProjects?: SyncCaller['allowedProjects']) => {
      const ticket = await TicketBoard.read(workspace, b => readView(b, p, allowedProjects))
      const artifacts = await verifiedTicketArtifacts(ticket, async () => await readTodo(ticket) ?? { ticket_key: null })
      return { ticket, artifacts }
    }
    type CurrentTodo = Awaited<ReturnType<typeof readTodo>>
    /** Progress is reported only by the device that owns the ticket. */
    const ownership = (b: TicketBoard, ticket: TicketView) => ({ owned: b.assignedTo(ticket, resolveEnvName(readConfig())),
      syncThreads: b.syncThreads(ticket) })
    const readLive = async (view: TicketView, todo: CurrentTodo, { owned, syncThreads }: ReturnType<typeof ownership>, includePlan = false) => {
      const progress = todo ? todo.ci_progress : await state.readCiProgress(view.key)
      const [ci, slot] = await Promise.all([ticketCiView(workspace, view, progress), todo && state.readSlot(todo.id)])
      const topic = owned && view.status === 'in_progress' ? await channelBridge?.ticketTopic(view, syncThreads) : undefined
      // Everything below is read at one moment, so a turn that ends meanwhile cannot fall between two reads.
      const queued = owned && this.engine.isQueued(view.key)
      const draining = owned && this.engine.draining
      const runtime = { todo, slot, ci, stage: state.currentStage(view.key), typingSince: this.chat?.typingSince(view.key), queued, draining, now: Date.now() }
      let live_stage = ticketLiveStage(view, runtime)
      if (includePlan && live_stage?.inspect?.kind === 'session' && this.ticketSessions) {
        const plan = await this.ticketSessions.sessionPlan(view, live_stage.inspect.sessionId).catch(() => undefined)
        if (plan) live_stage = { ...live_stage, plan }
      }
      const bot = this.channelActivity?.(view.key, topic)
      const run_state = owned ? ticketRunState(view, runtime, { botActive: bot?.active, queued: this.engine.isQueued(view.key),
        draining: this.engine.draining, ended: [state.stageEndedAt(view.key), this.chat?.settledAt(view.key), bot?.endedAt], topic }) : undefined
      return { ci, ...(live_stage && { live_stage }), ...(run_state && { run_state }) }
    }
    const withRuntime = async <T extends RuntimeTicket>(ticket: T, todo: CurrentTodo, queueBoard?: TicketBoard) => {
      const working = ticket.status === 'in_progress'
      const planner = ticket.sessions?.find(ref => ref.status === 'running' && ref.planner?.pause && Date.now() < Date.parse(ref.planner.pause.resume_after))
      const pause = working && (todo?.ticket_key === ticket.key && todo.attempt === ticket.meta?.attempts && todo.paused?.reason === 'upstream_paused'
        ? todo.paused : (canPlanTicket(ticket.type) ? undefined : this.chat?.upstreamPause(ticket.key)) ?? planner?.planner?.pause)
      if (pause) {
        const { reason, pause_kind, pause_detail, paused_at, resume_after, count } = pause
        ticket = { ...ticket, upstream_paused: { reason, pause_kind, pause_detail, paused_at, resume_after, count } }
      }
      if (ticket.status === 'todo') {
        const diskWait = this.engine.diskSpaceWait(ticket.key)
        if (diskWait) {
          ticket = { ...ticket, waitingReason: diskWait.waitingReason, waitingDetail: { availableBytes: diskWait.availableBytes, requiredBytes: diskWait.requiredBytes } }
        }
      }
      // Keep idle rows cheap and project the same stage as ticket.get for live tickets.
      if (queueBoard && (working || state.currentStage(ticket.key) || hasActiveCi(workspace, ticket.key) ||
          this.chat?.isTyping(ticket.key) || ticket.sessions?.some(ref => ref.status === 'running' || ref.status === 'queued') ||
          ticket.meta?.pending_cleanup || ticket.meta?.close_cleanup_requested)) {
        const view = queueBoard.view(ticket.key)
        const { live_stage, run_state } = await readLive({ ...view, upstream_paused: ticket.upstream_paused, decisionCard: ticket.decisionCard }, todo, ownership(queueBoard, view))
        return { ...ticket, ...(live_stage && ticketQueueActivity(live_stage.kind)), ...(run_state && { run_state }) }
      }
      return ticket
    }
    const list = (p: TicketParams['ticket.summaries'], queue = false, allowed?: SyncCaller['allowedProjects']) => TicketBoard.read(workspace, b => {
      const workspaceScope = p.scope === 'workspace'
      const projects = b.visibleProjects()
      if (!workspaceScope && !isProjectVisible(p.project, projects)) return []
      const localEnv = resolveEnvName(readConfig())
      const keys = p.keys ? new Set(p.keys.map(key => key.trim().toUpperCase())) : undefined
      const rows = b.list(p, keys).filter(row => (workspaceScope || isProjectVisible(row.project, projects)) &&
        (!p.ownerOnly || (!canPlanTicket(row.type) && !!row.env && matchesTicketEnv(row.env, localEnv))))
      const visible = allowed ? projectScope(b, allowed).summaries(rows) : rows
      return Promise.all(visible.map(async row => withRuntime(isTicketNotificationVisible(row, projects, localEnv)
        ? await channelBridge?.withDecision(row) ?? row : { ...row, inboxVisible: false as const }, await readTodo(row), queue ? b : undefined)))
    })
    const get = async (p: TicketParams['ticket.get'], allowed?: SyncCaller['allowedProjects']) => {
      const { ticket, owner, open_descendant_count } = await TicketBoard.read(workspace, b => {
        const ticket = readView(b, p, allowed)
        return { ticket, owner: ownership(b, ticket), open_descendant_count: ticket.children.length ? b.openDescendants(ticket.key).length : 0 }
      })
      const [todo, files, decided] = await Promise.all([readTodo(ticket), ticketFiles(workspace, ticket), channelBridge?.withDecision(ticket)])
      const view = await withRuntime(decided ?? ticket, todo)
      return { ...view, files, open_descendant_count, ...await readLive(view, todo, owner, true) }
    }
    const summaries = new TicketSummaryQuery(filter => list(filter, true))
    // Mutations also return full views. Scope only the response, never the board used for decisions.
    type ViewOperation<P> = (params: P, signal?: AbortSignal, caller?: SyncCaller) => TicketView | Promise<TicketView>
    const scopedResult = <P,>(run: ViewOperation<P>): ViewOperation<P> => async (params, signal, caller) => {
      const ticket = await run(params, signal, caller)
      const allowed = caller?.allowedProjects
      return allowed ? TicketBoard.read(workspace, b => projectScope(b, allowed).view(ticket)) : ticket
    }
    const authorize = (ticket: TicketView, actor: string, caller?: SyncCaller, allowTicketBot = false) => {
      if (ticket.project && isAuthorizedBot(ticket.project, actor, caller, isRegisteredBot)) return ticket.project
      if (allowTicketBot && actor === 'ticket-bot' || isHumanActor(actor, isRegisteredBot)) return undefined
      throw new TicketError('forbidden_actor', 'The caller cannot change this ticket.')
    }
    this.operations = {
      'ticket.tree': (p, _signal, caller) => TicketBoard.read(workspace, b => b.tree(p.project, p.rootProject, p.scope === 'workspace' ? null : b.visibleProjects(),
        { includeArchived: p.includeArchived, allowedProjects: caller?.allowedProjects })),
      'ticket.syncPlanned': scopedResult(async (p, signal, caller) => {
        const actor = p.actor ?? 'local'
        if (!caller?.plannerSessionId || caller.actor !== actor) throw new TicketError('forbidden_actor', '只有本轮规划员可以提交同步计划。')
        const story = await latest(b => {
          b.requirePlanner(p.key, actor, caller.plannerSessionId, resolveEnvName(readConfig()))
          return b.view(p.key)
        })
        const files = await prepareSyncFiles(workspace, story, p.tasks ?? [])
        return publish(b => {
          signal?.throwIfAborted()
          return b.syncPlanned(p.key, p.summary, actor, p.tasks, caller.plannerSessionId, p.questions, files)
        })
      }),
      'ticket.ac.mark': scopedResult(async (p, _signal, caller) => {
        const { ticket, closed } = await board(async b => {
          const marked = b.markAc(p.key, p.id, p.status, p.note, p.actor)
          if (marked.type !== 'story') return { ticket: marked, closed: [] as TicketView[] }
          const closedKeys = await b.autoCloseStories(marked.key, channelBridge?.hasPendingDecision)
          return { ticket: b.view(marked.key), closed: closedKeys.map(key => b.view(key)) }
        }, caller)
        if (closed.length) await verifyStoryAc(closed.at(-1)!)
        if (ticket.sourceChannelId || ticket.status === 'done') await channelBridge?.flush()
        return ticket
      }),
      'ticket.botReply': async p => {
        if (!channelBridge) throw new TicketError('channel_unavailable', '需要根项目频道才能回复项目 Bot。')
        return channelBridge.replyToBot(await latest(b => b.view(p.key)), p.text)
      },
      'ticket.start': scopedResult(async ({ key, actor = 'local', reason }, _signal, caller) => {
        const ticket = await publish(b => {
          const current = b.view(key)
          authorize(current, actor, caller)
          if (current.status !== 'blocked' && !(current.type === 'story' && current.status === 'backlog')) {
            throw new TicketError('invalid_transition', 'Start a backlog Story or resume a blocked ticket.')
          }
          return b.move(key, 'in_progress', actor, reason)
        })
        return this.dispatchPlannerAfterTransition(ticket, actor, reason, caller)
      }),
      'ticket.activity': async p => readCache.run('activity', cacheParams(p), async () => {
        const localEnv = resolveEnvName(readConfig())
        const rows = await TicketBoard.read(workspace, b => {
          const projects = b.visibleProjects()
          return b.activityTickets().filter(({ ticket }) => isTicketNotificationVisible(ticket, projects, localEnv))
        })
        const tickets = channelBridge ? await Promise.all(rows.map(async ({ ticket, review }) => ({
          ticket, review: await channelBridge.withDecision(review),
        }))) : rows
        // The read cursor rides along with every list, so a browser merges it with the cursors of the other nodes.
        return { ...ticketActivity(tickets, p, Date.now(), this.botAlerts?.()), readState: await this.activityRead.read() }
      }),
      // A read mark is merged into this node's cursor and then announced on the event stream, so every browser
      // connected here drops its unread dots at once. A mark that adds nothing announces nothing.
      'ticket.activity.markRead': async p => {
        if (p.lastReadAt !== undefined && !Number.isFinite(Date.parse(p.lastReadAt))) {
          throw new TicketError('invalid_argument', 'Activity lastReadAt must be an ISO timestamp.')
        }
        const { state, changed } = await this.activityRead.merge(p)
        if (changed) {
          readCache.invalidate('activity')
          await publishWrenyardEvent({ id: randomUUID(), kind: ACTIVITY_READ_EVENT, source: 'activity', severity: 'info', refs: {},
            data: { workspace: this.workspace }, occurredAt: new Date().toISOString() })
        }
        return state
      },
      // `scope: 'workspace'` lists the tickets of every project in the workspace. The inbox decision is unchanged:
      // an execution ticket of another device stays `inboxVisible: false`, so only its own device notifies.
      'ticket.list': (p, _signal, caller) => list(p, false, caller?.allowedProjects),
      'ticket.summaries': p => readCache.run('summaries', cacheParams(p), () => summaries.run(p)),
      // A caller's project grants can change between identical requests.
      'ticket.get': (p, _signal, caller) => caller?.allowedProjects ? get(p, caller.allowedProjects)
        : readCache.run('get', cacheParams(p), () => get(p), p.key, result => !result.live_stage || !['spec_tests', 'project_ci'].includes(result.live_stage.kind)),
      'ticket.attachments.list': async (p, _signal, caller) => {
        const { ticket, artifacts } = await attachments(p, caller?.allowedProjects)
        const { key, type, env } = ticket
        return { key, type, env, attachments: await ticketFiles(workspace, ticket, artifacts) }
      },
      'ticket.attachments.view': async ({ key, id, frame, atSeconds }, signal, caller) => {
        const { ticket, artifacts } = await attachments({ key }, caller?.allowedProjects)
        return viewTicketAttachment(workspace, ticket, artifacts, { id, frame, atSeconds }, caller?.acceptsImages, signal)
      },
      'ticket.file.read': (p, _signal, caller) => TicketBoard.read(workspace, b => readTicketFile(workspace, readView(b, p, caller?.allowedProjects), p.id)),
      'ticket.ci.log': p => TicketBoard.read(workspace, b => readCiLog(b.view(p.key), p.uri, p.cursor, workspace)),
      'ticket.attachment.upload': p => this.uploads.stage(p),
      'ticket.create': scopedResult(async (p, _signal, caller) => {
        const { reporter, actor = reporter, workspace: _workspace, uploads, ...args } = p
        if (actor?.startsWith('bot:') && args.type === 'story') {
          if (args.story_fields === undefined) throw new TicketError('invalid_argument', 'Bot 建 Story 必须使用结构化字段 story_fields，包含用户价值描述与 Given / When / Then 验收标准。')
          if (caller?.channelHumanInput !== undefined) args.human_input = caller.channelHumanInput
          else if (args.human_input !== undefined) throw new TicketError('invalid_argument', 'Bot 不能自行填写 Story 的用户原话。')
        }
        if (p.sourceChannelId) await channelBridge?.validateSource(p.sourceChannelId.trim(), p.sourceThreadId?.trim())
        const ticket = await this.uploads.use(uploads, files => board(b => b.create({ ...args, reporter: reporter ?? actor }, files)))
        if (ticket.sourceChannelId) await channelBridge?.flush()
        return enrich(ticket)
      }),
      'ticket.update': scopedResult(async (p, _signal, caller) => {
        const { actor = 'local', workspace: _workspace, uploads, ...args } = p
        const requestedWorktreeId = args.worktree_id?.trim()
        if (requestedWorktreeId) {
          const wtMeta = await this.engine.projects.readWorktreeMetadataAsync(requestedWorktreeId)
          if (wtMeta?.lease?.branch_ownership === 'external') {
            throw new TicketError(
              'external_branch_protected',
              `Worktree ${requestedWorktreeId} checks out external branch '${wtMeta.lease.branch}' and cannot be bound to a ticket.`,
            )
          }
        }
        const { before, ticket } = await this.uploads.use(uploads, files => board(b => ({ before: b.view(args.key), ticket: b.update(args.key, args, actor, caller?.enrichment, files) }), caller))
        // Work on the completed ticket has not started, so there is no active ticket conversation to notify yet.
        if (caller?.enrichment && (ticket.status === 'todo' || ticket.status === 'backlog')) return ticket
        const changes: Record<string, unknown> = Object.fromEntries((['description', 'spec_paths', 'spec_tests'] as const)
          .filter(field => JSON.stringify(before[field]) !== JSON.stringify(ticket[field])).map(field => [field, ticket[field] ?? null]))
        if (before.deliver_to !== ticket.deliver_to) changes.deliver_to = ticket.deliver_to ?? null
        if (Object.keys(changes).length) await this.chat?.ticketChanged(ticket.key, `update-${ticket.history.at(-1)?.id}`, 'ticket.updated', changes)
        return before.human_input !== ticket.human_input ? enrich(ticket) : ticket
      }),
      'ticket.transition': scopedResult(async ({ actor = 'local', to, ...args }, signal, caller) => {
        if (isRetiredTicketTarget(to)) throw new TicketError('invalid_transition', retiredTicketTargetMessage(to))
        if (actor === 'ticket-bot') throw new TicketError('forbidden_actor', 'Use ticket.deliver or ticket.rework.')
        if (to === 'done' || to === 'cancelled' || args.close || args.recursive) {
          if (args.recursive && to !== 'done') throw new TicketError('invalid_argument', '仅标记完成时可一并完成子单。')
          return this.operations['ticket.close']({ ...args, actor, status: args.close ? undefined : to === 'done' ? 'done' : 'cancelled' }, signal, caller)
        }
        const ticket = await publish(b => {
          const current = b.view(args.key)
          if (actor.startsWith('bot:')) authorize(current, actor, caller)
          if (current.status === 'done' || current.status === 'cancelled') throw new TicketError('invalid_transition', 'Use ticket.reopen.')
          if (to === 'in_progress' && current.type === 'story' && current.status === 'in_progress') return current
          return b.move(args.key, to, actor, args.reason, args.resolution)
        })
        return to === 'in_progress' ? this.dispatchPlannerAfterTransition(ticket, actor, args.reason, caller) : ticket
      }),
      'ticket.reopen': scopedResult(async ({ key, actor = 'local', to, reason }, _signal, caller) => {
        const current = await latest(b => b.view(key))
        authorize(current, actor, caller)
        if (!canPlanTicket(current.type) && (current.status === 'done' || current.status === 'cancelled')) await this.chat?.cleanupClosed(current.key)
        const reopened = await board(b => b.reopen(key, to ?? (canPlanTicket(current.type) ? 'in_progress' : 'todo'), actor, reason), caller)
        if (!canPlanTicket(reopened.type)) {
          await this.chat?.ticketChanged(reopened.key, `reopen-${reopened.history.at(-1)?.id}`, 'ticket.reopened', { status: reopened.status, reason })
        }
        return reopened
      }),
      'ticket.rework': scopedResult(({ key, actor = 'local', text }, _signal, caller) => publish(b => {
        authorize(b.view(key), actor, caller, true)
        return b.queueRework(key, text, actor)
      })),
      'ticket.deliver': scopedResult(async ({ key, actor = 'local', workspace: _workspace, ...input }, signal, caller) => {
        const ticket = await latest(b => b.view(key))
        const authorizedProject = authorize(ticket, actor, caller, true)
        if (input.ignore_checks && !authorizedProject) throw new TicketError('forbidden_actor', 'Only a Bot authorized for this project may bypass checks.')
        if (canPlanTicket(ticket.type)) throw new TicketError('invalid_transition', 'Deliver a Task, Bug or Subtask.')
        if (actor === 'ticket-bot' && hasUnpassedAC(ticket)) throw new TicketError('delivery_gate_unmet', 'All acceptance criteria must be passed or skipped.')
        return this.engine.deliver(ticket.key, { ...input, actor, authorizedProject }, signal)
      }),
      'ticket.comment': scopedResult(async p => {
        const author = p.author ?? 'local'
        const human = isHumanActor(author, isRegisteredBot)
        const chat = this.chat
        const { ticket, local } = await this.uploads.use(p.uploads, files => board(b => {
          const current = b.view(p.key)
          const local = human && chat && !canPlanTicket(current.type) && !current.story_key && current.status !== 'done' && current.status !== 'cancelled' &&
            (current.meta?.todo_id || current.meta?.worktree_id)
          const ticket = b.comment(p.key, p.body, author, p.attachments, files, !local)
          return { ticket, local }
        }))
        if (local) {
          const comment = ticket.comments.at(-1)!
          await chat?.receiveHumanMessage(ticket.key, comment.id, comment.body, comment.attachments, undefined, comment.created_at)
        }
        else if (human && ticket.project) await channelBridge?.dispatchComment(commentEvent(ticket, ticket.comments.at(-1)!))
        return ticket
      }),
      'ticket.close': scopedResult(async ({ key, actor = 'local', status, reason, resolution, recursive }, _signal, caller) => {
        const ticket = await board(b => {
          const current = b.view(key)
          authorize(current, actor, caller)
          if (!canPlanTicket(current.type)) {
            if (status === 'done' || resolution === 'done' || recursive) throw new TicketError('invalid_transition', 'Use ticket.deliver to complete execution work.')
            return b.move(key, 'cancelled', actor, reason, resolution ?? 'wontfix', true)
          }
          if (current.type === 'epic') requireHuman(actor, isRegisteredBot)
          if (recursive) {
            if (status === 'cancelled' || resolution && resolution !== 'done') throw new TicketError('invalid_argument', '仅标记完成时可一并完成子单。')
            return b.completeBranch(key, actor, reason)
          }
          return b.move(key, status ?? 'done', actor, reason, resolution, true)
        }, caller)
        if (ticket.status === 'done') {
          await verifyStoryAc(ticket)
          await notifyPipelineFixCompleted(ticket)
        }
        if (ticket.sourceChannelId || recursive) await channelBridge?.flush()
        return canPlanTicket(ticket.type) ? ticket : latest(b => b.view(ticket.key))
      }),
      'ticket.link': (p, signal, caller) => this.operations['ticket.links']({ ...p, remove: false }, signal, caller),
      'ticket.unlink': (p, signal, caller) => this.operations['ticket.links']({ ...p, remove: true }, signal, caller),
      'ticket.spec': (p, signal, caller) => p.specs === undefined ? this.operations['ticket.get'](p, signal, caller) : this.operations['ticket.update'](p, signal, caller),
      'ticket.links': scopedResult(p => board(b => b.links(p.key, p, !!p.remove, p.actor ?? 'local'))),
      'ticket.session.add': scopedResult(p => board(b => {
        assertSessionTarget(b.view(p.key))
        if (p.kind === 'planner') throw new TicketError('forbidden_actor', 'Start planners by moving the Story to in_progress.')
        return b.addSession(p.key, p, p.actor ?? 'local')
      })),
      'ticket.session.update': scopedResult(p => board(b => {
        const target = b.view(p.key)
        assertSessionTarget(target)
        if (target.sessions?.some(ref => ref.sessionId === p.sessionId.trim() && ref.kind === 'planner')) throw new TicketError('forbidden_actor', 'Managed planner session.')
        return b.updateSession(p.key, p, p.actor ?? 'local')
      })),
      'router.tick': p => this.tick(p),
      'router.drain': async () => {
        await this.drain()
        return drainStatus(true)
      },
      'router.resume': async () => {
        await this.resume()
        return drainStatus(false)
      },
      'router.status': async () => {
        const [heartbeat, slots] = await Promise.all([state.readHeartbeat(), state.listSlotsAsync()])
        const resources = this.budget.snapshot()
        const controller = resources.controller
        const paused = slots.filter(slot => slot.paused).length
        return { draining: this.engine.draining, heartbeat: heartbeat?.heartbeat ?? null, active: this.budget.activePi, paused,
          limit: Math.max(controller.limit, this.budget.activePi), max: this.budget.maxPi, controller, resources, slots }
      },
      'ticket.runtime.list': async (p, _signal, caller) => {
        const todos = (await state.listTodosAsync()).filter(todo => (!p.project || p.project === todo.project) && (!p.status || p.status === todo.status))
        const allowed = caller?.allowedProjects
        if (!allowed) return todos
        return TicketBoard.read(workspace, b => {
          const scope = projectScope(b, allowed)
          return todos.filter(todo => scope.visible(todo.ticket_key))
        })
      },
      'ticket.runtime.get': async (p, _signal, caller) => {
        const todo = await state.readTodo(p.id)
        const allowed = caller?.allowedProjects
        if (allowed && !await TicketBoard.read(workspace, b => projectScope(b, allowed).visible(todo.ticket_key))) {
          throw new TicketError('ticket_not_found', 'Ticket does not exist.')
        }
        return todo
      },
    }
  }

  /**
   * Close admission and stop the running pi phases at the configured drain
   * boundary: at once in `instant` mode, at the next turn in `turn` mode. Every
   * paused phase persists its `cutover_paused` checkpoint and keeps its slot, so
   * resume() or the next daemon start continues it from that point.
   */
  async drain(): Promise<void> {
    this.engine.draining = true
    void publishTicketBoardChanged(this.workspace)
    await this.ticketSessions?.planners.pause()
    const { drainMode, pauseGraceMs } = this.readConfig().router ?? {}
    if (drainMode === 'turn') {
      await Promise.all([this.engine.pauseRunning({ pauseGraceMs }), this.backgroundTasks?.drain(),
        this.ticketSessions?.drain(pauseGraceMs ?? DEFAULT_PAUSE_GRACE_MS)])
      if (this.engine.draining) this.chat?.pauseBot(pauseGraceMs ?? DEFAULT_PAUSE_GRACE_MS)
    } else {
      this.freeze ??= (async () => {
        await Promise.all([this.engine.freeze(), this.chat?.freezeBot(), this.backgroundTasks?.drain(), this.ticketSessions?.drain()])
        await this.engine.freezeStageSlots()
      })().finally(() => { this.freeze = undefined })
      await this.freeze
    }
  }

  /** Reopen admission after a drain that did not end in a restart; the paused work resumes on the next tick. */
  async resume(): Promise<void> {
    await this.freeze
    if (!this.stopPromise) {
      this.engine.draining = false
      void publishTicketBoardChanged(this.workspace)
      this.engine.resumeStages()
      const pendingDelivery = await this.engine.reconcile({ deferDeliveries: true })
      if (this.engine.draining || this.stopPromise) return
      this.chat?.resumeBot()
      this.backgroundTasks?.resume()
      this.ticketSessions?.planners.resume()
      await this.ticketSessions?.reconcileLocal(resolveEnvName(this.readConfig()))
      if (pendingDelivery || (await this.engine.state.listSlotsAsync()).some(slot => slot.paused) || (await this.engine.state.listManualDeliveries()).length) {
        const resume = () => { if (!this.stopPromise && !this.engine.draining) void this.tick({}, true).catch(console.warn) }
        if (this.pending) void this.pending.then(resume, resume)
        else void Promise.resolve().then(resume)
      }
    }
  }

  private async dispatchPlannerAfterTransition(ticket: TicketView, actor: string, reason: string | undefined, caller?: SyncCaller): Promise<TicketView> {
    if (ticket.type !== 'story' || !ticket.project || !this.canAutoPlanStory(actor, ticket, caller)) return ticket
    const cleanReason = reason?.trim() || undefined
    try {
      return (await this.dispatchPlanner({ key: ticket.key, actor, reason: cleanReason, entry: actor.startsWith('bot:') ? 'bot' : 'ui' }, caller)).ticket
    } catch (error) {
      if (error instanceof TicketError && error.code === 'sync_running') return ticket
      console.warn(`Could not automatically dispatch planner for ${ticket.key}`, error)
      return ticket
    }
  }

  private canAutoPlanStory(actor: string, ticket: TicketView, caller?: SyncCaller): boolean {
    if (isHumanActor(actor, this.isRegisteredBot)) return true
    return caller?.actor === actor && isAuthorizedBot(ticket.project, actor, caller, this.isRegisteredBot) &&
      !!this.channelBridge?.botRunnable?.(actor.slice(4))
  }

  /** Persist the planner request before any channel or model work. */
  private async dispatchPlanner({ key, actor = 'local', reason, entry = 'ui', instruction, doc_ids, uploads = [] }: PlannerDispatchInput,
    caller?: SyncCaller): Promise<PlannerDispatch> {
    const bot = actor.startsWith('bot:')
    const sessions = this.ticketSessions
    if (!sessions) throw new TicketError('agent_unavailable', 'Planner service unavailable.')
    const previous = await TicketBoard.readLatest(this.workspace, board => board.view(key))
    if (!this.canAutoPlanStory(actor, previous, caller)) throw new TicketError('forbidden_actor', '需要人工或获项目授权的 Bot。')
    const expired = previous.sessions?.find(ref => ref.planner && Date.parse(ref.planner.deadline) <= Date.now() && (ref.status === 'queued' || ref.status === 'running'))
    if (expired && isLocalPlanner(expired, resolveEnvName(this.readConfig()))) await sessions.planners.interrupt(previous.key, expired, 'timeout')
    const documents = doc_ids?.length && previous.project ? await sessions.planners.resolveDocuments(previous.project, doc_ids) : undefined
    const tokens = uploads.filter(upload => typeof upload === 'string')
    const inline = uploads.filter(upload => typeof upload !== 'string').map(prepareTicketUpload)
    const id = randomUUID()
    const dispatch: PlannerDispatch = await this.uploads.use(tokens, files => TicketBoard.mutateAsync(this.workspace, board => {
      const target = board.view(key)
      if (documents && target.project !== previous.project) throw new TicketError('invalid_argument', '单据所属项目已变化，请重新选择文档。')
      if (!this.canAutoPlanStory(actor, target, caller)) throw new TicketError('forbidden_actor', '需要人工或获项目授权的 Bot。')
      const active = target.sessions?.find(ref => ref.planner && (ref.status === 'running' || ref.status === 'queued'))
      if (active?.planner) {
        if (reason?.trim() || instruction?.trim() || documents || uploads.length) throw new TicketError('sync_running', '规划员正在拆解任务，请等待完成或中断后再提交意见。')
        return { ticket: target, stories: active.planner.stories, sessionId: active.sessionId }
      }
      const model = resolveRoleLaunchModel(this.readConfig(), 'planner').model
      const attachments = board.attach(key, [...files, ...inline], actor)
      return { ...board.sync(key, actor, reason, this.piSessionTimeoutMs, { sessionId: id, model, entry: bot ? 'bot' : entry,
        instruction, documents, attachments, allowedProjects: caller?.allowedProjects }), sessionId: id }
    }, this.events, this.isRegisteredBot, this.readConfig()))
    if (dispatch.sessionId !== id) return dispatch
    sessions.planners.schedule(dispatch.ticket.key, id)
    return dispatch
  }

  async matchesWorkspace(expected?: string): Promise<boolean> {
    return expected === undefined || await canonical(expected) === await canonical(this.workspace)
  }

  /** The unified hard timeout of every agent run and session. */
  get piSessionTimeoutMs() { return this.readConfig().router?.workerTimeoutMs ?? DEFAULT_PI_SESSION_TIMEOUT_MS }

  get maxWorkerRounds() { return this.readConfig().router?.maxWorkerRounds ?? 3 }

  get ticking(): boolean { return !!this.pending || this.engine.dispatching || !!this.chat?.hasActiveStages || this.engine.delivery.active || this.workspaceSync.active }

  /** Ends once the tick in flight released the Router, successfully or not; undefined while no tick runs. */
  tickEnded(): Promise<void> | undefined {
    // `tick()` clears the tick in its own continuation of this promise: wait one turn behind it.
    const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve))
    return this.pending?.then(nextTurn, nextTurn)
  }

  /** Queue outside the board lock. A tick also recovers requests committed before a restart. */
  private async requestEnrichment(ticket: Pick<TicketView, 'key' | 'project' | 'meta'>): Promise<TicketView | undefined> {
    if (this.engine.draining || ticket.meta?.enrichment?.status !== 'pending') return
    const requestedAt = ticket.meta.enrichment.requested_at
    const deadline = Date.parse(requestedAt) + this.piSessionTimeoutMs
    const request = { key: ticket.key, requestedAt, deadline }
    let reason = '项目频道 Bot 不可用。'
    if (!ticket.project) reason = '单据未指定项目，已跳过补全。'
    else if (!(Date.now() < deadline)) reason = '频道 Bot 补全超时。'
    else if (this.channelBridge?.wakeEnrichment) {
      try {
        const channel = await this.channelBridge.syncChannel(ticket.project)
        if (await this.channelBridge.wakeEnrichment(channel, request)) return
      } catch (error) {
        reason = error instanceof TicketError ? error.message : '无法唤醒项目频道 Bot。'
      }
    }
    return TicketBoard.mutateAsync(this.workspace, board => {
      board.failEnrichment(request, reason)
      return board.view(ticket.key)
    }, this.events)
  }

  private async tick(overrides: Partial<RouterOptions>, backgroundDispatch = false): Promise<TickResult> {
    if (this.pending || this.stopPromise) return { picked_up: [], skipped: 'locked' }
    const config = this.readConfig()
    if (overrides.reasoningEffort !== undefined && !isReasoningEffort(overrides.reasoningEffort)) throw new TicketError('invalid_argument', 'Unknown reasoning effort.')
    const modelChain = resolveRoleLaunchChain(config, 'worker', { model: overrides.model, reasoningEffort: overrides.reasoningEffort })
    const primary = modelChain[0]!
    const options = { workerTimeoutMs: this.piSessionTimeoutMs,
      drainMode: config.router?.drainMode ?? 'instant' as const,
      pauseGraceMs: config.router?.pauseGraceMs ?? DEFAULT_PAUSE_GRACE_MS, ...overrides,
      ...primary, modelChain, modelOverride: overrides.model, backgroundDispatch }
    this.pending = (async () => {
      if (!overrides.dryRun && !this.engine.draining) {
        const pending = await TicketBoard.readLatest(this.workspace, board => {
          const projects = board.visibleProjects()
          const env = resolveEnvName(config)
          return board.pendingEnrichments().filter(ticket => canPlanTicket(ticket.type)
            ? isProjectVisible(ticket.project, projects) : board.assignedTo(ticket, env))
        })
        for (const ticket of pending) await this.requestEnrichment(ticket)
      }
      if (!overrides.dryRun) await this.chat?.reconcile()
      const result = await this.engine.tick(options)
      // External sessions settle once the Router lock is free and Git left the tickets alone; a drain keeps them as they are.
      if (!overrides.dryRun && !result.skipped && !this.engine.draining) await this.ticketSessions?.reconcileLocal(resolveEnvName(this.readConfig()))
      return result
    })()
    try { return await this.pending } finally { this.pending = undefined }
  }

  private watchBoard(onError: (error: unknown) => void) {
    const workspace = this.workspace
    const publish = (key?: string) => void publishTicketBoardChanged(this.workspace, key)
    const projectChanged = () => { invalidateProjectCache(); publish() }
    const tickets = trackDirectory('tickets', () => TicketBoard.watch(workspace, publish, onError), publish)
    const projects = trackDirectory('projects', path => {
      const watcher = watch(path, { persistent: false, recursive: true }, (event, name) => {
        if (event === 'rename' || name === null || isProjectDefinitionFile(name)) projectChanged()
      }).on('error', onError)
      return () => watcher.close()
    }, projectChanged)
    const root = watch(this.workspace, { persistent: false }, (_event, name) => {
      if (name === 'tickets' || name === null) tickets.refresh()
      if (name === 'projects' || name === null) projects.refresh()
    }).on('error', onError)
    tickets.refresh()
    projects.refresh()
    return () => { root.close(); tickets.close(); projects.close() }

    function trackDirectory(name: string, start: (path: string) => () => void, changed: () => void) {
      const path = join(workspace, name)
      let identity: string | undefined
      let stop: (() => void) | undefined
      return {
        refresh() {
          try {
            const stat = statSync(path, { throwIfNoEntry: false })
            const next = stat?.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined
            if (next === identity) return
            stop?.()
            stop = next ? start(path) : undefined
            identity = next
            changed()
          } catch (error) { onError(error) }
        },
        close() { stop?.() },
      }
    }
  }

  start(admitted: () => boolean, onError: (error: unknown) => void): void {
    if (this.timer) return
    const poll = () => {
      if (admitted() && !this.pending) void this.tick({}, true).catch(onError)
    }
    this.timer = setInterval(poll, this.readConfig().router?.intervalMs ?? 15000)
    this.timer.unref()
    this.wakeTimer = setInterval(() => {
      if (admitted() && !this.pending && !this.engine.draining && this.budget.takeWakeup()) poll()
    }, 1_000).unref()
    this.workspaceSync.start(admitted)
    try { this.stopWatchingBoard = this.watchBoard(onError) } catch (error) { onError(error) }
    const bridge = this.channelBridge
    if (bridge) {
      const sweep = () => {
        if (!admitted() || this.reviewSweep) return
        this.reviewSweep = bridge.reconcileReviews().catch(onError).finally(() => { this.reviewSweep = undefined })
      }
      // Verification can hold a router tick while an unrelated review needs attention.
      this.reviewTimer = setInterval(sweep, REVIEW_SWEEP_INTERVAL_MS).unref()
      sweep()
    }
    poll()
  }

  stop(): Promise<void> {
    this.stopPromise ??= (async () => {
      this.engine.draining = true
      clearInterval(this.timer)
      clearInterval(this.wakeTimer)
      this.stopWatchingBoard?.()
      this.stopWatchingEvents?.()
      clearInterval(this.reviewTimer)
      this.reviewTimer = undefined
      this.timer = undefined
      this.uploads.clear()
      await Promise.all([this.engine.freezeStages(), this.chat?.stop(), this.workspaceSync.stop()])
      await this.reviewSweep
      await this.pending?.catch(() => {})
      await this.engine.waitForBackground()
      await this.engine.delivery.wait()
      this.engine.dropSlotResources()
    })()
    return this.stopPromise
  }
}
