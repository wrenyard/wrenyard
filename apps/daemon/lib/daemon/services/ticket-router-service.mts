import { randomUUID } from 'node:crypto'
import { statSync, watch } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { isReasoningEffort } from '@wrenyard/models'
import { rootProjectOf } from '@wrenyard/protocol/channel'
import { resolveRoleLaunchModel } from '../../config/endpoint.mts'
import { resolveEnvName } from '../../config/env-name.mts'
import type { WrenyardServiceConfig } from '../../config/types.mts'
import { DEFAULT_PAUSE_GRACE_MS, TicketRouter } from '../../core/router/engine.mts'
import { DEFAULT_BOT_TURN_TIMEOUT_MS, DEFAULT_PI_SESSION_TIMEOUT_MS } from '../../config/types.mts'
import type { ResourceBudgetManager } from '../../core/resources/budget-manager.mts'
import type { RouterOptions, TickResult } from '../../core/router/types.mts'
import { canPlanTicket, isAwaitingDecision, isRetiredTicketTarget, retiredTicketTargetMessage, verifiedTicketArtifacts } from '@wrenyard/protocol/common'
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
import { readTicketFile, ticketFiles } from '../../core/ticket/files.mts'
import { isHumanActor, isProjectBot } from '../../core/ticket/intent.mts'
import { assertSessionTarget, TicketError, type TicketHistoryEntry, type TicketInstruction, type TicketView } from '../../core/ticket/types.mts'
import type { TicketMethod, TicketParams, TicketResults } from '../../protocol/methods/ticket.mts'
import { commentEvent, type TicketEventBus } from '../../core/ticket/event-bus.mts'
import { getWrenyardEventBus, publishTicketBoardChanged, publishWrenyardEvent, ticketReadRevision } from '../../events/event-bus.mts'
import type { TicketChatService } from './ticket-chat-service.mts'
import type { ChannelTicketBridge } from './channel-ticket-bridge.mts'
import type { BotAgentKernel } from './bot-agents/kernel.mts'
import type { PiRuntimeService } from '../execution/pi-runtime-service.mts'
import type { TicketSessionService } from './ticket-session-service.mts'
import { ticketLiveStage, ticketRunState } from '../../core/router/live-stage.mts'
import { ownsAttempt } from '../../core/router/progression.mts'
import { hasActiveCi, readCiLog, ticketCiView } from '../../core/router/ci.mts'
import { join } from 'node:path'
import { TicketUploads } from './ticket-uploads.mts'
import { ActivityReadStateStore } from './activity-read-state.mts'
import { WorkspaceSync } from './workspace-sync.mts'
import { TicketSummaryQuery } from './ticket-summary-query.mts'

export interface SyncCaller { actor?: string; enrichment?: EnrichmentRequest; plannerSessionId?: string; syncProject?: string; channelHumanInput?: string; allowedProjects?: (project: string) => boolean }

type PlannerDispatchInput = { key: string; actor?: string; reason?: string; entry?: 'ui' | 'bot'; instruction?: string; doc_ids?: string[]; uploads?: (string | { name: string; data: string })[] }
type PlannerDispatch = { ticket: TicketView; stories: string[]; sessionId: string; channelId?: string; threadRootId?: string }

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

  constructor(readonly workspace: string, private readonly readConfig: () => WrenyardServiceConfig,
    private readonly budget: ResourceBudgetManager, runtime?: PiRuntimeService,
    readonly channelBridge?: ChannelTicketBridge, readonly events?: TicketEventBus, readonly isRegisteredBot?: (id: string) => boolean,
    log?: (level: 'info' | 'warn', message: string, meta?: unknown) => void) {
    this.engine = new TicketRouter(workspace, budget, runtime, channelBridge && (() => channelBridge.flush()), events, log,
      () => readConfig().router, () => resolveEnvName(readConfig()))
    this.engine.verifyStoryAc = async ticket => channelBridge?.verifyStoryAc(ticket)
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
    // Public write transactions enter here after any channel lookups have completed.
    const board = async <T,>(action: (store: TicketBoard) => T) => {
      const result = await TicketBoard.mutateAsync(workspace, action, events, isRegisteredBot, readConfig(), true)
      readCache.invalidateAll()
      return result
    }
    const latest = <T,>(action: (store: TicketBoard) => T) => TicketBoard.readLatest(workspace, action)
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
    type RuntimeTicket = Pick<TicketView, 'status' | 'meta' | 'key' | 'sessions' | 'project' | 'type' | 'upstream_paused' | 'decisionCard'>
    const readTodo = async (ticket: RuntimeTicket) => {
      const id = ticket.meta?.todo_id
      if (!id || ticket.status !== 'in_progress') return
      const todo = await state.readTodoIfPresent(id)
      return todo && ownsAttempt(ticket, todo) ? todo : undefined
    }
    type CurrentTodo = Awaited<ReturnType<typeof readTodo>>
    /** Progress is reported only by the device that owns the ticket. */
    const ownership = (b: TicketBoard, ticket: TicketView) => ({ owned: b.assignedTo(ticket, resolveEnvName(readConfig())),
      syncThreads: b.syncThreads(ticket) })
    const readLive = async (view: TicketView, todo: CurrentTodo, { owned, syncThreads }: ReturnType<typeof ownership>) => {
      const progress = todo ? todo.ci_progress : await state.readCiProgress(view.key)
      const [ci, slot] = await Promise.all([ticketCiView(workspace, view, progress), todo && state.readSlot(todo.id)])
      const topic = owned && view.status === 'in_progress' ? await channelBridge?.ticketTopic(view, syncThreads) : undefined
      // Everything below is read at one moment, so a turn that ends meanwhile cannot fall between two reads.
      const runtime = { todo, slot, ci, stage: state.currentStage(view.key), typingSince: this.chat?.typingSince(view.key), now: Date.now() }
      const live_stage = ticketLiveStage(view, runtime)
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
    const list = (p: TicketParams['ticket.summaries'], queue = false) => TicketBoard.read(workspace, b => {
      const workspaceScope = p.scope === 'workspace'
      const projects = b.visibleProjects()
      if (!workspaceScope && !isProjectVisible(p.project, projects)) return []
      const localEnv = resolveEnvName(readConfig())
      const keys = p.keys ? new Set(p.keys.map(key => key.trim().toUpperCase())) : undefined
      const rows = b.list(p, keys).filter(row => (workspaceScope || isProjectVisible(row.project, projects)) &&
        (!p.ownerOnly || (!canPlanTicket(row.type) && !!row.env && matchesTicketEnv(row.env, localEnv))))
      return Promise.all(rows.map(async row => withRuntime(isTicketNotificationVisible(row, projects, localEnv)
        ? await channelBridge?.withDecision(row) ?? row : { ...row, inboxVisible: false as const }, await readTodo(row), queue ? b : undefined)))
    })
    const summaries = new TicketSummaryQuery(filter => list(filter, true))
    this.operations = {
      'ticket.tree': (p, _signal, caller) => TicketBoard.read(workspace, b => b.tree(p.project, p.rootProject, p.scope === 'workspace' ? null : b.visibleProjects(),
        { includeArchived: p.includeArchived, allowedProjects: caller?.allowedProjects })),
      'ticket.syncPlanned': async (p, signal, caller) => {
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
      },
      'ticket.storyAc.mark': async p => publish(b => b.markStoryAc(p.key, p.id, p.status, p.note, p.actor ?? 'local')),
      'ticket.botReply': async p => {
        if (!channelBridge) throw new TicketError('channel_unavailable', '需要根项目频道才能回复项目 Bot。')
        return channelBridge.replyToBot(await latest(b => b.view(p.key)), p.text)
      },
      'ticket.instruct': p => this.instruct(p, isRegisteredBot),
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
      'ticket.list': p => list(p),
      'ticket.summaries': p => readCache.run('summaries', cacheParams(p), () => summaries.run(p)),
      'ticket.get': p => readCache.run('get', cacheParams(p), async () => {
        const { ticket, owner } = await TicketBoard.read(workspace, b => {
          const ticket = b.view(p.key, p.scope === 'workspace' ? null : b.visibleProjects())
          return { ticket, owner: ownership(b, ticket) }
        })
        const [todo, files, decided] = await Promise.all([readTodo(ticket), ticketFiles(workspace, ticket), channelBridge?.withDecision(ticket)])
        const view = await withRuntime(decided ?? ticket, todo)
        return { ...view, files, ...await readLive(view, todo, owner) }
      }, p.key, result => !result.live_stage || !['spec_tests', 'project_ci'].includes(result.live_stage.kind)),
      'ticket.evidence': async p => {
        const ticket = await TicketBoard.read(workspace, b => b.view(p.key, p.scope === 'workspace' ? null : b.visibleProjects()))
        const artifacts = await verifiedTicketArtifacts(ticket, async () => await readTodo(ticket) ?? { ticket_key: null })
        const { key, type, env, meta } = ticket
        return { key, type, env, meta: meta && { acceptance_evidence: artifacts, todo_id: meta.todo_id, candidate_commit: meta.candidate_commit } }
      },
      'ticket.file.read': p => TicketBoard.read(workspace, b => readTicketFile(workspace, b.view(p.key), p.id)),
      'ticket.ci.log': p => TicketBoard.read(workspace, b => readCiLog(b.view(p.key), p.uri, p.cursor, workspace)),
      'ticket.attachment.upload': p => this.uploads.stage(p),
      'ticket.create': async (p, _signal, caller) => {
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
      },
      'ticket.update': async (p, _signal, caller) => {
        const { actor = 'local', workspace: _workspace, uploads, ...args } = p
        const { before, ticket } = await this.uploads.use(uploads, files => board(b => ({ before: b.view(args.key), ticket: b.update(args.key, args, actor, caller?.enrichment, files) })))
        // Work on the completed ticket has not started, so there is no active ticket conversation to notify yet.
        if (caller?.enrichment && (ticket.status === 'todo' || ticket.status === 'backlog')) return ticket
        const changes: Record<string, unknown> = Object.fromEntries((['description', 'spec_paths', 'spec_tests'] as const)
          .filter(field => JSON.stringify(before[field]) !== JSON.stringify(ticket[field])).map(field => [field, ticket[field] ?? null]))
        if (before.deliver_to !== ticket.deliver_to) changes.deliver_to = ticket.deliver_to ?? null
        if (Object.keys(changes).length) await this.chat?.ticketChanged(ticket.key, `update-${ticket.history.at(-1)?.id}`, 'ticket.updated', changes)
        return before.human_input !== ticket.human_input ? enrich(ticket) : ticket
      },
      'ticket.transition': async ({ actor = 'local', workspace: _workspace, to, ...args }, signal, caller) => {
        if (isRetiredTicketTarget(to)) throw new TicketError('invalid_transition', retiredTicketTargetMessage(to))
        if (to === 'done') {
          const ticket = await latest(b => b.view(args.key))
          if (isAwaitingDecision(ticket) && isHumanActor(actor, isRegisteredBot) &&
            !(args.close && (args.resolution === 'wontfix' || args.resolution === 'duplicate'))) this.requireInstruction()
          if ((!args.resolution || args.resolution === 'done') && !canPlanTicket(ticket.type) && ticket.status === 'in_progress') {
            const delivered = await this.engine.delivery.deliver(args.key, { actor, evidence_summary: args.reason }, { allowManualCompletion: true, signal })
            await channelBridge?.verifyStoryAc(delivered)
            if (delivered.sourceChannelId) await channelBridge?.flush()
            return delivered
          }
        }
        let moved = false
        const ticket = await publish(b => {
          const current = b.view(args.key)
          if (to === 'in_progress' && current.type === 'story' && current.status === 'in_progress') return current
          moved = true
          return b.move(args.key, to, actor, args.reason, args.resolution, args.close)
        })
        if (to === 'done') await channelBridge?.verifyStoryAc(ticket)
        if (moved && to === 'in_progress') return this.dispatchPlannerAfterTransition(ticket, actor, args.reason, caller)
        if (ticket.meta?.close_cleanup_requested) {
          await this.engine.reclaimClosed(ticket)
          return latest(b => b.view(ticket.key))
        }
        return ticket
      },
      'ticket.reopen': async (p, _signal, caller) => {
        const actor = p.actor ?? 'local'
        const reason = p.reason?.trim()
        const current = await latest(b => b.view(p.key))
        // Epics and Stories resume in progress; execution tickets go back to the todo queue.
        const to = p.to ?? (canPlanTicket(current.type) ? 'in_progress' : 'todo')
        const { previousStatus, reopened } = await board(b => {
          const { type, project, status: previousStatus, meta } = b.view(p.key)
          if (!canPlanTicket(type) && isProjectBot(project, actor)) {
            if (!reason) throw new TicketError('invalid_argument', 'Supply a concrete rework reason when reopening as the project Bot.')
            if (to === 'todo' && meta?.awaiting_rework_details) {
              return { previousStatus, reopened: b.supplyReworkDetails(p.key, reason, actor) }
            }
          }
          return { previousStatus, reopened: b.reopen(p.key, to, actor, reason) }
        })
        if (previousStatus === 'done' && reopened.status !== 'done') {
          await this.chat?.ticketChanged(reopened.key, `reopen-${reopened.history.at(-1)?.id}`, 'ticket.reopened', { status: reopened.status, reason })
        }
        if (previousStatus !== 'in_progress' && to === 'in_progress') {
          return this.dispatchPlannerAfterTransition(reopened, actor, reason, caller)
        }
        return reopened
      },
      'ticket.retryDelivery': async ({ key, actor = 'local' }) => {
        if (!isHumanActor(actor, isRegisteredBot) && !isProjectBot(await latest(b => b.view(key).project), actor)) {
          throw new TicketError('forbidden_actor', 'Only a person or the project owner can retry delivery.')
        }
        return this.engine.retryDelivery(key, actor)
      },
      'ticket.deliver': async (p, signal) => {
        const ticket = await this.engine.delivery.deliver(p.key, { ...p, actor: p.actor ?? 'local' }, {
          signal,
          validate: current => {
            if (current.meta?.todo_id && isHumanActor(p.actor ?? 'local', isRegisteredBot) && !current.meta.pending_cleanup &&
              (current.meta.escalation || current.meta.pending_instruction || current.meta.review_required)) this.requireInstruction()
          },
        })
        await channelBridge?.verifyStoryAc(ticket)
        if (ticket.sourceChannelId) await channelBridge?.flush()
        return ticket
      },
      'ticket.comment': async p => {
        const author = p.author ?? 'local'
        const human = isHumanActor(author, isRegisteredBot)
        const chat = this.chat
        const { ticket, instruction, reworkReady } = await this.uploads.use(p.uploads, files => board<{
          ticket: TicketView; instruction?: TicketInstruction; reworkReady?: boolean
        }>(b => {
          const current = b.view(p.key)
          const waitingForDetails = current.status === 'todo' && current.meta?.awaiting_rework_details === true
          const clarifiesRework = waitingForDetails && p.body.trim().length > 0 && (human || isProjectBot(current.project, author))
          const local = human && chat && !canPlanTicket(current.type) && !current.story_key &&
            (waitingForDetails || current.meta?.todo_id || current.meta?.worktree_id)
          const ticket = b.comment(p.key, p.body, author, p.attachments, files, !local && !clarifiesRework)
          const comment = ticket.comments.at(-1)!
          if (clarifiesRework) {
            return { ticket: b.supplyReworkDetails(ticket.key, comment.body, author, comment.id), reworkReady: true }
          }
          if (!local) return { ticket }
          return b.instruct(ticket.key, { kind: 'follow_up', text: comment.body, attachments: comment.attachments }, author, comment.id)
        }))
        if (instruction) await chat?.acceptInstruction(ticket, instruction)
        else if (!reworkReady && human && ticket.project) await channelBridge?.dispatchComment(commentEvent(ticket, ticket.comments.at(-1)!))
        return ticket
      },
      'ticket.close': (p, signal) => this.operations['ticket.transition']({ ...p, to: 'done', close: true }, signal),
      'ticket.link': p => this.operations['ticket.links']({ ...p, remove: false }),
      'ticket.unlink': p => this.operations['ticket.links']({ ...p, remove: true }),
      'ticket.spec': p => p.specs === undefined ? this.operations['ticket.get'](p) : this.operations['ticket.update'](p),
      'ticket.links': p => board(b => b.links(p.key, p, !!p.remove, p.actor ?? 'local')),
      'ticket.session.add': p => board(b => {
        assertSessionTarget(b.view(p.key))
        if (p.kind === 'planner') throw new TicketError('forbidden_actor', 'Start planners by moving the Story to in_progress.')
        return b.addSession(p.key, p, p.actor ?? 'local')
      }),
      'ticket.session.update': p => board(b => {
        const target = b.view(p.key)
        assertSessionTarget(target)
        if (target.sessions?.some(ref => ref.sessionId === p.sessionId.trim() && ref.kind === 'planner')) throw new TicketError('forbidden_actor', 'Managed planner session.')
        return b.updateSession(p.key, p, p.actor ?? 'local')
      }),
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
      'ticket.runtime.list': async p => (await state.listTodosAsync()).filter(todo => (!p.project || p.project === todo.project) && (!p.status || p.status === todo.status)),
      'ticket.runtime.get': p => state.readTodo(p.id),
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

  private requireInstruction(): never {
    throw new TicketError('instruction_required', 'Use ticket.instruct with kind approve to deliver this managed ticket.')
  }

  private async instruct({ key, actor = 'local', workspace: _workspace, uploads, ...input }: TicketParams['ticket.instruct'],
    isRegisteredBot?: (id: string) => boolean) {
    const chat = this.chat
    if (!chat || this.engine.draining) throw new TicketError('agent_unavailable', 'The ticket bot is unavailable.')
    const { ticket, instruction, syncReason } = await this.uploads.use(uploads, files => TicketBoard.mutateAsync(this.workspace, board => {
      board.authorizeInstruction(key, input, actor)
      assertSessionTarget(board.view(key))
      const attachments = board.attach(key, files, actor, input.attachments)
      const request = board.instruct(key, { ...input, ...(attachments.length && { attachments }) }, actor)
      const syncReason = request.ticket.type === 'story' && request.ticket.project && request.instruction?.kind === 'rework' &&
        (request.instruction.text !== '打回返工' || attachments.length) ? request.instruction.text : undefined
      // A Story or Epic has no ticket Bot that could answer. The board change is discarded with this error.
      if (canPlanTicket(request.ticket.type) && !syncReason) {
        throw new TicketError('invalid_argument', `${key} 不是执行单，没有单据 Bot 处理该指令。请在项目频道讨论。`)
      }
      if (syncReason && request.instruction) board.finishInstruction(key, request.instruction.id)
      return { ...request, syncReason }
    }, this.events, isRegisteredBot, this.readConfig()))
    if (syncReason) return (await this.dispatchPlanner({ key, actor, reason: syncReason })).ticket
    if (instruction) await chat.acceptInstruction(ticket, instruction)
    return ticket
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
    return actor.startsWith('bot:') && caller?.actor === actor && !!caller.syncProject &&
      caller.syncProject === rootProjectOf(ticket.project) && !!this.channelBridge?.botRunnable?.(actor.slice(4))
  }

  /** Persist the planner request before any channel or model work. */
  private async dispatchPlanner({ key, actor = 'local', reason, entry = 'ui', instruction, doc_ids, uploads = [] }: PlannerDispatchInput,
    caller?: SyncCaller): Promise<PlannerDispatch> {
    const bot = actor.startsWith('bot:') && caller?.actor === actor && this.channelBridge?.botRunnable?.(actor.slice(4)) && caller.syncProject
    if (!bot && !isHumanActor(actor, this.isRegisteredBot)) throw new TicketError('forbidden_actor', '需要人类或有单据权限的频道 Bot。')
    const sessions = this.ticketSessions
    if (!sessions) throw new TicketError('agent_unavailable', 'Planner service unavailable.')
    const previous = await TicketBoard.readLatest(this.workspace, board => board.view(key))
    if (bot && bot !== rootProjectOf(previous.project)) throw new TicketError('forbidden_actor', '单据不在频道项目内。')
    const expired = previous.sessions?.find(ref => ref.planner && Date.parse(ref.planner.deadline) <= Date.now() && (ref.status === 'queued' || ref.status === 'running'))
    if (expired && isLocalPlanner(expired, resolveEnvName(this.readConfig()))) await sessions.planners.interrupt(previous.key, expired, 'timeout')
    const documents = doc_ids?.length && previous.project ? await sessions.planners.resolveDocuments(previous.project, doc_ids) : undefined
    const tokens = uploads.filter(upload => typeof upload === 'string')
    const inline = uploads.filter(upload => typeof upload !== 'string').map(prepareTicketUpload)
    const id = randomUUID()
    const dispatch: PlannerDispatch = await this.uploads.use(tokens, files => TicketBoard.mutateAsync(this.workspace, board => {
      const target = board.view(key)
      if (documents && target.project !== previous.project) throw new TicketError('invalid_argument', '单据所属项目已变化，请重新选择文档。')
      if (bot && bot !== rootProjectOf(target.project)) throw new TicketError('forbidden_actor', '单据不在频道项目内。')
      const active = target.sessions?.find(ref => ref.planner && (ref.status === 'running' || ref.status === 'queued'))
      if (active?.planner) {
        if (reason?.trim() || instruction?.trim() || documents || uploads.length) throw new TicketError('sync_running', '规划员正在拆解任务，请等待完成或中断后再提交意见。')
        return { ticket: target, stories: active.planner.stories, sessionId: active.sessionId,
          channelId: target.sync_thread?.channel_id, threadRootId: target.sync_thread?.thread_root_id }
      }
      const model = resolveRoleLaunchModel(this.readConfig(), 'planner').model
      const attachments = board.attach(key, [...files, ...inline], actor)
      return { ...board.sync(key, actor, reason, this.piSessionTimeoutMs, { sessionId: id, model, entry: bot ? 'bot' : entry,
        instruction, documents, attachments, allowedProjects: caller?.allowedProjects }), sessionId: id }
    }, this.events, this.isRegisteredBot, this.readConfig()))
    if (dispatch.sessionId !== id) return dispatch
    const { ticket, stories } = dispatch
    try {
      const channel = await this.channelBridge?.projectChannel(ticket.project)
      if (channel && this.channelBridge) {
        const message = await this.channelBridge.postSync(channel, ticket, stories, reason, id)
        dispatch.ticket = await TicketBoard.mutateAsync(this.workspace, board => {
          board.bindSyncThread([...new Set([ticket.key, ...stories])], channel.id, message.id)
          return board.view(ticket.key)
        })
        dispatch.channelId = channel.id
        dispatch.threadRootId = message.id
      }
    } catch (error) { console.warn('Could not publish sync request', error) }
    sessions.planners.schedule(ticket.key, id)
    return dispatch
  }

  async matchesWorkspace(expected?: string): Promise<boolean> {
    return expected === undefined || await canonical(expected) === await canonical(this.workspace)
  }

  /** The deadline of every external Pi session: coding Workers and read-only reviewers. */
  get piSessionTimeoutMs() { return this.readConfig().router?.workerTimeoutMs ?? DEFAULT_PI_SESSION_TIMEOUT_MS }

  /** One ticket channel Bot turn has its own limit. It never follows the two-hour external session budget. */
  get botTimeoutMs() { return this.readConfig().router?.botTimeoutMs ?? DEFAULT_BOT_TURN_TIMEOUT_MS }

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
    const deadline = Date.parse(requestedAt) + (this.readConfig().bots?.turnTimeoutMs ?? DEFAULT_BOT_TURN_TIMEOUT_MS)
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
    const primary = resolveRoleLaunchModel(config, 'worker', { model: overrides.model, reasoningEffort: overrides.reasoningEffort })
    const options = { workerTimeoutMs: this.piSessionTimeoutMs,
      drainMode: config.router?.drainMode ?? 'instant' as const,
      pauseGraceMs: config.router?.pauseGraceMs ?? DEFAULT_PAUSE_GRACE_MS, ...overrides,
      ...primary, modelOverride: overrides.model, backgroundDispatch }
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
