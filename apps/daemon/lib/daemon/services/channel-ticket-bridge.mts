import { canRequestHumanDecision, isRequestedTicketReview } from '@wrenyard/protocol/channel'
import { canPlanTicket, isAwaitingDecision } from '@wrenyard/protocol/common'
import { parsePipelineKey } from '@wrenyard/protocol/pipeline'
import { resolveHostVisibleProjects } from '../../core/project/visibility.mts'
import { isTicketNotificationVisible } from '../../core/ticket/visibility.mts'
import type { ChannelCardActionParams, ChannelCardActionResult, ChannelRecord } from '@wrenyard/protocol/channel'
import { acknowledgeChannelEvents, pendingChannelEvents, ticketCard } from '../../core/ticket/channel-events.mts'
import { escalationEvent, type TicketCommentEvent, type TicketEventBus } from '../../core/ticket/event-bus.mts'
import type { BotAgentKernel } from './bot-agents/kernel.mts'
import type { TicketParams } from '../../protocol/methods/ticket.mts'
import { TicketBoard } from '../../core/ticket/store.mts'
import { TicketError, type SyncThread, type TicketSummary, type TicketView } from '../../core/ticket/types.mts'
import { channelImageContext } from './bot-agents/channel-evidence.mts'
import { ChannelStore, ChannelStoreError } from './channel-store.mts'

type TicketReplyReceiver = (key: string, id: string, text: string, attachments: string[], author: string, createdAt: string) => void | Promise<void>

export class ChannelTicketBridge {
  private pending = Promise.resolve()

  constructor(private readonly workspace: string, private readonly channels: ChannelStore, private readonly onError: (error: unknown) => void, private readonly events?: TicketEventBus) {}

  reopen?: (params: TicketParams['ticket.reopen']) => TicketView | Promise<TicketView>
  wakeEscalation?: BotAgentKernel['wakeEscalation']

  /** Wakes the project channel owner silently to handle a ticket comment. */
  wakeOwner?: BotAgentKernel['wakeOwner']
  wakeEnrichment?: BotAgentKernel['wakeEnrichment']
  wakeStoryAcVerification?: BotAgentKernel['wakeStoryAcVerification']
  wakePipelineFixCompleted?: BotAgentKernel['wakePipelineFixCompleted']
  /** Whether a bot is registered, enabled and runnable on this device. */
  botRunnable?: (botId: string) => boolean

  projectChannel(project: string | null) { return this.channels.getChannelByRootProject(project) }

  subscribeTicketReplies(receive: TicketReplyReceiver) {
    return this.channels.subscribeMessages((channel, message) => {
      if (!channel.rootProject || message.authorKind !== 'user' || !message.threadRootId) return
      void this.flushTicketReplies(receive).catch(this.onError)
    })
  }

  flushTicketReplies(receive: TicketReplyReceiver) {
    return this.channels.flushTicketReplies((key, message) => receive(key, `channel-${message.id}`, message.text,
      channelImageContext(message)?.map(image => image.id) ?? [], message.authorId, message.createdAt))
  }

  /** Comments and direct replies require a runnable owner. */
  async syncChannel(project: string | null): Promise<ChannelRecord> {
    const channel = await this.channels.getChannelByRootProject(project)
    if (!channel) throw new TicketError('channel_unavailable', '找不到根项目频道，无法联系项目 Bot。')
    this.requireOwner(channel)
    return channel
  }

  private requireOwner(channel: ChannelRecord): void {
    if (this.botRunnable && !this.botRunnable(channel.ownerBotId)) {
      throw new TicketError('bot_unavailable', `频道 #${channel.name} 的负责人未启用，无法接收消息。`)
    }
  }

  /** Delivers a saved comment silently to the root project owner without affecting the write. */
  async dispatchComment(event: TicketCommentEvent): Promise<boolean> {
    const { ticket, commentId, body } = event
    if (!isTicketNotificationVisible(ticket, resolveHostVisibleProjects(this.workspace), this.channels.envName())) return false
    try {
      const channel = await this.syncChannel(ticket.project)
      const key = `ticket.comment:${ticket.key}:${commentId}`
      const prompt = [
        `用户在 ${ticket.key}「${ticket.title}」下发表评论 ${commentId}：${body || '附图'}`,
        '请阅读该评论与单据现状后在后台静默处置。未关闭执行单用 ticket_rework 提交具体返工要求 text，已关闭执行单用 ticket_reopen 重开并填写 reason，保留原 description。',
        '本次处置在后台静默执行，不会自动发到项目频道。请用 ticket_comment 在单据讨论里回答用户的问题、补充说明或写清处置结果，不要用 message 向频道回显常规评论处理结果；仅在需要人类拍板时，用 message 附带 decision 卡片（带上 ticketKey）向用户提问。',
      ].join('\n')
      if (!await this.wakeOwner?.(channel, prompt, { key, event })) {
        throw new TicketError('bot_unavailable', `频道 #${channel.name} 的负责人未能接收评论。`)
      }
      return true
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.onError(new Error(`Could not hand off comment ${commentId} on ${ticket.key} to the project owner: ${reason}`, { cause: error }))
      return false
    }
  }

  readonly hasPendingDecision = async (project: string | null, key: string) => {
    const channel = await this.projectChannel(project)
    return !!channel && !!await this.channels.pendingDecision(channel, key)
  }

  /** Settle eligible Stories before asking the owner to check any remaining linked or unbound criteria. */
  async verifyStoryAc(task: TicketView): Promise<boolean> {
    if (task.status !== 'done' || !task.parent) return false
    try {
      const outcome = await TicketBoard.mutateAsync(this.workspace, async board => {
        const key = board.parentStory(task.key)
        if (!key) return
        const closed = await board.autoCloseStories(key, this.hasPendingDecision)
        let trigger = task
        let story = board.view(key)
        if (closed.length) {
          const highestClosed = closed.at(-1)!
          const ancestorKey = board.parentStory(highestClosed)
          if (ancestorKey) {
            trigger = board.view(highestClosed)
            story = board.view(ancestorKey)
          }
        }
        const criteria = board.verifiableStoryAc(story.key, trigger)
        return { shouldFlush: closed.length > 0 || story.status === 'done', story, trigger, criteria }
      }, this.events)
      if (outcome?.shouldFlush) await this.flush()
      if (!outcome?.story.project || !outcome.criteria.length) return false
      const { story, trigger, criteria } = outcome
      const completion = trigger.history.findLast(entry => entry.action === 'transition' && entry.to_status === 'done' && entry.resolution === 'done')
      if (!completion) return false
      const channel = await this.projectChannel(story.project)
      if (!channel) return false
      return await this.wakeStoryAcVerification?.(channel, { storyKey: story.key, taskKey: trigger.key, completionId: completion.id, criteria,
        threadRootId: await this.storyThread(channel, story) }) ?? false
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.onError(new Error(`Could not hand off the acceptance check of ${task.key} to the project owner: ${reason}`, { cause: error }))
      return false
    }
  }

  /** Wakes the root project Owner Bot once when a fix ticket linked to a failed pipeline completes (`done`). */
  async notifyPipelineFixCompleted(ticket: TicketView): Promise<boolean> {
    if (ticket.status !== 'done' || ticket.resolution !== 'done') return false
    const link = ticket.meta?.pipeline_failure
    if (!link?.pipelineKey || !link?.runId) return false
    const parsed = parsePipelineKey(link.pipelineKey)
    if (!parsed) return false
    const targetProject = ticket.project ?? parsed.project
    try {
      const channel = await this.projectChannel(targetProject)
      if (!channel) return false
      return await this.wakePipelineFixCompleted?.(channel, {
        ticketKey: ticket.key,
        ticketTitle: ticket.title,
        project: targetProject,
        pipelineKey: `${parsed.project}:${parsed.pipelineId}`,
        pipelineProject: parsed.project,
        pipelineId: parsed.pipelineId,
        failedRunId: link.runId,
        ...(ticket.meta?.commit !== undefined ? { commit: ticket.meta.commit } : {}),
        ...(ticket.meta?.merged_branch !== undefined ? { mergedBranch: ticket.meta.merged_branch } : {}),
      }) ?? false
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.onError(new Error(`Could not hand off pipeline fix completion of ${ticket.key} to the project owner: ${reason}`, { cause: error }))
      return false
    }
  }

  /** The planning thread of a Story, else the thread it came from. A thread recorded on another device may be missing here. */
  private async storyThread(channel: ChannelRecord, story: TicketView): Promise<string | undefined> {
    for (const threadRootId of [story.sync_thread?.channel_id === channel.id ? story.sync_thread.thread_root_id : undefined,
      story.sourceChannelId === channel.id ? story.sourceThreadId : undefined]) {
      if (!threadRootId) continue
      const thread = await this.channels.listThread({ channelId: channel.id, threadRootId, limit: 1 }).catch(() => undefined)
      if (thread) return thread.root.id
    }
  }

  /** Sends a person's reply about a ticket to the project bot, in the thread of its open question or the one that already discusses it. */
  async replyToBot(ticket: TicketView, text: string) {
    const channel = await this.syncChannel(ticket.project)
    const question = await this.channels.pendingDecision(channel, ticket.key)
    const threads = [question?.threadRootId, ticket.meta?.escalation?.threadRootId,
      ticket.sync_thread?.channel_id === channel.id ? ticket.sync_thread.thread_root_id : undefined]
    const message = await this.channels.replyToOwner(channel.id, `关于 ${ticket.key}「${ticket.title}」：${text.trim()}`, threads)
    return { botId: channel.ownerBotId, channelId: channel.id, threadRootId: message.threadRootId ?? message.id, messageId: message.id }
  }

  /** The channel topic that handles a ticket: the one it reported to or was raised from, else the one its plan was synced in. */
  async ticketTopic(ticket: TicketView, syncThreads: readonly SyncThread[]): Promise<{ channelId: string; threadRootId: string } | undefined> {
    const channel = await this.channels.getChannelByRootProject(ticket.project)
    if (!channel) return
    const threadRootId = (await this.channels.pendingDecision(channel, ticket.key))?.threadRootId ??
      await this.channels.existingTicketThread(channel.id, ticket) ??
      await this.channels.existingThread(channel.id, syncThreads.filter(thread => thread.channel_id === channel.id).map(thread => thread.thread_root_id))
    return threadRootId ? { channelId: channel.id, threadRootId } : undefined
  }

  async withDecision<T extends TicketSummary | TicketView>(ticket: T): Promise<T> {
    if (ticket.status === 'done' || ticket.status === 'cancelled') return ticket
    const channel = await this.channels.getChannelByRootProject(ticket.project)
    const decisionCard = channel && await this.channels.pendingDecision(channel, ticket.key)
    const knownThreadRootId = channel && (decisionCard?.threadRootId ?? await this.channels.existingTicketThread(channel.id, ticket))
    const projected = ticket.project ? { ...ticket, projectChannelAvailable: Boolean(channel),
      ...(channel && { projectChannelId: channel.id }), ...(knownThreadRootId && { projectThreadRootId: knownThreadRootId }) } : ticket
    if (decisionCard) return { ...projected, needsHumanDecision: true, decisionCard }
    if (!canRequestHumanDecision(ticket)) return projected
    if (ticket.meta?.review_summary?.channelMessageId) return projected
    const escalation = ticket.meta?.escalation
    if (isRequestedTicketReview(ticket)) {
      if (channel && await this.channels.hasSettledDecision(channel, ticket.key, escalation?.escalatedAt ?? '')) {
        return { ...projected, needsHumanDecision: false }
      }
      return { ...projected, needsHumanDecision: true }
    }
    if (escalation && escalation.reason !== 'review_requested' && !canPlanTicket(ticket.type) &&
      (isAwaitingDecision(ticket) || ticket.status === 'blocked')) {
      if (channel && await this.channels.hasSettledDecision(channel, ticket.key, escalation.escalatedAt)) return projected
      return { ...projected, needsHumanDecision: true }
    }
    return projected
  }

  async validateSource(channelId: string, threadRootId?: string): Promise<void> {
    if (threadRootId !== undefined) await this.channels.listThread({ channelId, threadRootId })
    else await this.channels.getChannel(channelId)
  }

  /** A failed notification stays pending. Its ticket mutation is already committed. */
  flush(): Promise<void> {
    return this.serialize(() => this.postPending())
  }

  /** Revisit durable verdicts even after their initial channel events were acknowledged. */
  reconcileReviews(): Promise<void> {
    return this.serialize(async () => {
      const projects = resolveHostVisibleProjects(this.workspace)
      const localEnv = this.channels.envName()
      const reviews = await TicketBoard.readLatest(this.workspace, board => board.list({ status: ['in_progress'] })
        .filter(ticket => ticket.project && isTicketNotificationVisible(ticket, projects, localEnv) && !canPlanTicket(ticket.type) &&
          isRequestedTicketReview(ticket) && !ticket.meta?.review_summary?.channelMessageId &&
          (!ticket.meta?.escalation || ticket.meta.escalation.reason === 'review_requested'))
        .map(ticket => board.view(ticket.key)))
      for (const review of reviews) {
        try {
          const channel = await this.projectChannel(review.project)
          if (!channel) continue
          let ticket = review
          if (!ticket.meta?.escalation) {
            if (await this.channels.hasReviewResponse(channel, ticket)) continue
            ticket = await TicketBoard.mutateAsync(this.workspace, board => board.restoreReviewEscalation(review.key),
              this.events, undefined, undefined, true)
          }
          if (ticket.project === review.project && ticket.meta?.escalation?.reason === 'review_requested') await this.wakeEscalation?.(channel, escalationEvent(ticket))
        } catch (error) {
          this.onError(error)
        }
      }
    })
  }

  private serialize(action: () => Promise<void>): Promise<void> {
    this.pending = this.pending.catch(() => {}).then(action).catch(this.onError)
    return this.pending
  }

  private async postPending(): Promise<void> {
    const posted = new Set<string>()
    const failedTickets = new Set<string>()
    const projects = resolveHostVisibleProjects(this.workspace)
    const localEnv = this.channels.envName()
    for (const event of await pendingChannelEvents(this.workspace)) {
      // Retire old status, evidence and proposal events even if the ticket no longer exists.
      if (!event.escalation) {
        posted.add(event.id)
        continue
      }
      if (failedTickets.has(event.ticket.ticketKey)) continue
      try {
        const ticket = await TicketBoard.readLatest(this.workspace, board => board.findView(event.ticket.ticketKey))
        if (!ticket || ticket.meta?.escalation?.threadRootId !== event.id ||
            (ticket.meta.escalation.reason === 'review_requested' && !isRequestedTicketReview(ticket))) {
          posted.add(event.id)
          continue
        }
        if (!isTicketNotificationVisible(ticket, projects, localEnv)) continue
        const channel = await this.projectChannel(ticket.project)
        if (channel && await this.wakeEscalation?.(channel, escalationEvent(ticket))) posted.add(event.id)
      } catch (error) {
        failedTickets.add(event.ticket.ticketKey)
        this.onError(error)
      }
    }
    if (posted.size) await acknowledgeChannelEvents(this.workspace, posted)
  }

  async act(params: ChannelCardActionParams): Promise<ChannelCardActionResult> {
    const { channelId, messageId, cardIndex = 0 } = params
    if (params.action === 'resolve_decision') {
      const current = await this.channels.getCard(channelId, messageId, cardIndex)
      if (current.kind !== 'decision') throw new ChannelStoreError('card_invalid', 'Expected a decision card.')
      // The owner acts on the answer, so the question stays open while nobody can receive it.
      if (current.resolvedOptionId === undefined) this.requireOwner(await this.channels.getChannel(channelId))
      return { card: await this.channels.answerDecision(channelId, messageId, cardIndex, params.optionId, params.reply) }
    }
    const card = await this.channels.getCard(channelId, messageId, cardIndex)
    if (card.kind !== 'ticket' && !(params.action === 'reopen' && card.kind === 'evidence')) {
      throw new ChannelStoreError('card_invalid', `Cannot ${params.action} on a ${card.kind} card`)
    }
    if (params.action === 'reopen' && this.reopen) return { card: ticketCard(await this.reopen({ key: card.ticketKey })) }
    return TicketBoard.mutateAsync(this.workspace, board => {
      const ticket = board.view(card.ticketKey)
      const to = canPlanTicket(ticket.type) ? 'in_progress' : 'todo'
      if (params.action === 'reopen') return { card: ticketCard(board.reopen(ticket.key, to, 'local')) }
      if (ticket.status !== 'backlog') throw new TicketError('invalid_transition', 'Only a backlog ticket can be approved.')
      return { card: ticketCard(board.move(ticket.key, to, 'local')) }
    }, this.events, undefined, undefined, true)
  }
}
