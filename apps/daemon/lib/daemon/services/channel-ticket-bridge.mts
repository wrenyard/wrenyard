import { canRequestHumanDecision, isRequestedTicketReview, TICKET_BOT_AUTHOR_PREFIX } from '@wrenyard/protocol/channel'
import { canPlanTicket, isAwaitingDecision } from '@wrenyard/protocol/common'
import { resolveHostVisibleProjects } from '../../core/project/visibility.mts'
import { isTicketNotificationVisible } from '../../core/ticket/visibility.mts'
import type { ChannelCardActionParams, ChannelCardActionResult, ChannelMessage, ChannelRecord, RichCardPayload } from '@wrenyard/protocol/channel'
import { acknowledgeChannelEvents, pendingChannelEvents, ticketCard, type ChannelTicketEvent } from '../../core/ticket/channel-events.mts'
import { escalationEvent, type TicketCommentEvent, type TicketEventBus } from '../../core/ticket/event-bus.mts'
import type { BotAgentKernel } from './bot-agents/kernel.mts'
import type { TicketParams } from '../../protocol/methods/ticket.mts'
import { TicketBoard } from '../../core/ticket/store.mts'
import { TicketError, type SyncThread, type TicketSummary, type TicketView } from '../../core/ticket/types.mts'
import { channelImageContext } from './bot-agents/channel-evidence.mts'
import { CHANNEL_MESSAGE_TEXT_MAX_LENGTH, ChannelStore, ChannelStoreError } from './channel-store.mts'

type TicketReplyReceiver = (key: string, id: string, text: string, attachments: string[], author: string, createdAt: string) => void | Promise<void>

export class ChannelTicketBridge {
  private pending = Promise.resolve()

  constructor(private readonly workspace: string, private readonly channels: ChannelStore, private readonly onError: (error: unknown) => void, private readonly events?: TicketEventBus) {}

  reopen?: (params: TicketParams['ticket.reopen']) => TicketView | Promise<TicketView>
  wakeEscalation?: (channel: ChannelRecord, message: ChannelMessage, event: ReturnType<typeof escalationEvent>) => Promise<boolean>

  /** Wakes the owner in the discussion containing a durable channel message. */
  wakeOwner?: BotAgentKernel['wakeOwner']
  wakeEnrichment?: BotAgentKernel['wakeEnrichment']
  wakeStoryAcVerification?: BotAgentKernel['wakeStoryAcVerification']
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

  /** Creates the discussion root that will be recorded on the board. */
  postSync(channel: ChannelRecord, target: TicketView, stories: string[], reason?: string, messageId?: string) {
    const label = target.type === 'epic' ? 'Epic' : 'Story'
    return this.channels.postMessage({ channelId: channel.id, authorKind: 'system', authorId: 'system',
      text: [`开始拆单 · ${label} ${target.key}「${target.title}」`, reason && `用户意见：${reason}`,
        stories.length > 1 || target.type === 'epic' ? `涉及 Story：${stories.join('、') || '无'}` : undefined].filter(Boolean).join('\n') }, undefined, messageId)
  }

  postSyncSummary(thread: SyncThread, text: string, sessionId: string) {
    return this.channels.replyInThread({ channelId: thread.channel_id, threadRootId: thread.thread_root_id,
      authorKind: 'system', authorId: 'system', text }, undefined, `${sessionId}-summary`)
  }

  /** Delivers a saved comment to the root project owner without affecting the write. */
  async dispatchComment(event: TicketCommentEvent): Promise<boolean> {
    const { ticket, commentId, body } = event
    if (!isTicketNotificationVisible(ticket, resolveHostVisibleProjects(this.workspace), this.channels.envName())) return false
    try {
      const channel = await this.syncChannel(ticket.project)
      const key = `ticket.comment:${ticket.key}:${commentId}`
      const threads = [ticket.meta?.escalation?.threadRootId,
        ticket.sync_thread?.channel_id === channel.id ? ticket.sync_thread.thread_root_id : undefined]
      const preview = Array.from(body.trim()).slice(0, 80).join('') || '附图'
      const text = `评论 · ${ticket.key}「${ticket.title}」：${preview}，已交给频道 #${channel.name} 的负责人处理。`
      const message = await this.channels.postSystemNotice(channel.id, text.slice(0, CHANNEL_MESSAGE_TEXT_MAX_LENGTH), threads, key)
      if (!message) return true
      const prompt = [
        `用户在 ${ticket.key}「${ticket.title}」下发表评论 ${commentId}：${body || '附图'}`,
        '请阅读该评论与单据现状后处置。返工意见请用 ticket_reopen 退回 todo，把返工要点写入 reason，保留原 description。',
        '用 ticket_comment 在单据讨论里回答用户的问题或补充说明，用一句话说清结果。需要人拍板时，用 ask_question 提问并带上 ticketKey。',
      ].join('\n')
      if (!await this.wakeOwner?.(channel, message, prompt, { key, event })) {
        throw new TicketError('bot_unavailable', `频道 #${channel.name} 的负责人未能接收评论。`)
      }
      return true
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.onError(new Error(`Could not hand off comment ${commentId} on ${ticket.key} to the project owner: ${reason}`, { cause: error }))
      return false
    }
  }

  /** Wakes the root project owner to check the Story criteria of a completed execution ticket, without affecting the completion. */
  async verifyStoryAc(task: TicketView): Promise<boolean> {
    if (canPlanTicket(task.type) || task.status !== 'done' || task.resolution !== 'done' || !task.story_ac_ids?.length) return false
    const criteria = task.story_ac_ids
    const completion = task.history.findLast(entry => entry.action === 'transition' && entry.to_status === 'done' && entry.resolution === 'done')
    if (!completion) return false
    try {
      const story = await TicketBoard.readLatest(this.workspace, board => (board.view(task.key).ancestors ?? [])
        .map(key => board.view(key)).findLast(ticket => ticket.type === 'story'))
      if (!story?.project || story.status !== 'in_progress' || !story.story_fields) return false
      const channel = await this.projectChannel(story.project)
      if (!channel) return false
      return await this.wakeStoryAcVerification?.(channel, { storyKey: story.key, taskKey: task.key, completionId: completion.id, criteria,
        threadRootId: await this.storyThread(channel, story) }) ?? false
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.onError(new Error(`Could not hand off the acceptance check of ${task.key} to the project owner: ${reason}`, { cause: error }))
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
    const threadRootId = await this.channels.reportedThread(channel.id, ticket) ??
      await this.channels.existingThread(channel.id, [ticket.sourceChannelId === channel.id ? ticket.sourceThreadId : undefined,
        ...syncThreads.filter(thread => thread.channel_id === channel.id).map(thread => thread.thread_root_id)])
    return threadRootId ? { channelId: channel.id, threadRootId } : undefined
  }

  async withDecision<T extends TicketSummary | TicketView>(ticket: T): Promise<T> {
    if (ticket.status === 'done' || ticket.status === 'cancelled') return ticket
    const channel = await this.channels.getChannelByRootProject(ticket.project)
    const knownThreadRootId = channel && (ticket.meta?.escalation?.threadRootId ??
      (ticket.sync_thread?.channel_id === channel.id ? ticket.sync_thread.thread_root_id : undefined) ??
      (ticket.sourceChannelId === channel.id ? ticket.sourceThreadId : undefined))
    const projected = ticket.project ? { ...ticket, projectChannelAvailable: Boolean(channel),
      ...(channel && { projectChannelId: channel.id }), ...(knownThreadRootId && { projectThreadRootId: knownThreadRootId }) } : ticket
    const decisionCard = channel && await this.channels.pendingDecision(channel, ticket.key)
    if (decisionCard) return { ...projected, needsHumanDecision: true, decisionCard,
      projectChannelId: channel.id, projectThreadRootId: decisionCard.threadRootId }
    if (!canRequestHumanDecision(ticket)) return projected
    if (ticket.meta?.review_summary?.channelMessageId) return projected
    const topicProjection = async () => {
      if (!channel) return projected
      const threadRootId = knownThreadRootId ?? await this.channels.ticketMessageThread(channel.id, ticket as TicketView)
      return { ...projected, projectChannelId: channel.id, projectThreadRootId: threadRootId }
    }
    if (isRequestedTicketReview(ticket)) {
      const escalation = ticket.meta?.escalation
      if (channel && await this.channels.hasSettledDecision(channel, ticket.key, escalation?.escalatedAt ?? '')) {
        return { ...projected, needsHumanDecision: false }
      }
      return { ...(await topicProjection()), needsHumanDecision: true }
    }
    const escalation = ticket.meta?.escalation
    if (escalation && escalation.reason !== 'review_requested' && !canPlanTicket(ticket.type) &&
      (isAwaitingDecision(ticket) || ticket.status === 'blocked')) {
      if (channel && await this.channels.hasSettledDecision(channel, ticket.key, escalation.escalatedAt)) return projected
      return { ...(await topicProjection()), needsHumanDecision: true }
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
          if (ticket.project === review.project && ticket.meta?.escalation?.reason === 'review_requested') await this.postReview(channel, ticket)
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

  private async postReview(channel: ChannelRecord, ticket: TicketView): Promise<boolean> {
    const { threadRootId } = ticket.meta!.escalation!
    const event = escalationEvent(ticket)
    const { reason, summary, suggestedOptions } = event
    const message = await this.channels.postCard({ channelId: channel.id, authorId: `${TICKET_BOT_AUTHOR_PREFIX}${ticket.key}`, authorKind: 'bot',
      card: { ...ticketCard(ticket), escalation: { reason, summary, suggestedOptions } } }, undefined, threadRootId)
    return await this.wakeEscalation?.(channel, message, event) ?? false
  }

  private async postPending(): Promise<void> {
    const posted = new Set<string>()
    const failedTickets = new Set<string>()
    const projects = resolveHostVisibleProjects(this.workspace)
    const localEnv = this.channels.envName()
    for (const event of await pendingChannelEvents(this.workspace)) {
      if (failedTickets.has(event.ticket.ticketKey)) continue
      try {
        const ticket = await TicketBoard.readLatest(this.workspace, board => board.view(event.ticket.ticketKey))
        if (!isTicketNotificationVisible(ticket, projects, localEnv)) continue
        if (event.escalation?.reason === 'review_requested') {
          if (ticket.meta?.escalation?.threadRootId !== event.id || !isRequestedTicketReview(ticket)) {
            posted.add(event.id)
            continue
          }
          const channel = await this.projectChannel(ticket.project)
          if (channel && await this.postReview(channel, ticket)) posted.add(event.id)
          continue
        }
        if (event.proposalCard || event.proposalResult) {
          posted.add(event.id)
          continue
        }
        // Older versions queued a review card for a Story.
        if (event.ticket.status === 'in_review' && (event.ticket.ticketType ?? ticket.type) === 'story') {
          posted.add(event.id)
          continue
        }
        const root = event.escalation && await this.channels.getChannelByRootProject(event.ticket.project)
        const channelId = event.escalation ? root?.id : event.channelId
        if (!channelId) continue // Reconciliation may not have created the project channel yet.
        const botReport = event.escalation
        const message = await this.channels.postCard({
          channelId, threadRootId: event.threadRootId,
          authorId: botReport ? `${TICKET_BOT_AUTHOR_PREFIX}${event.ticket.ticketKey}` : 'system',
          authorKind: botReport ? 'bot' : 'system',
          card: event.escalation ? { ...event.ticket, escalation: event.escalation } : eventCard(event),
          text: event.reason?.slice(0, CHANNEL_MESSAGE_TEXT_MAX_LENGTH),
        }, undefined, event.id)
        if (root) {
          const current = await TicketBoard.readLatest(this.workspace, board => board.view(event.ticket.ticketKey))
          if (current.meta?.escalation?.threadRootId === event.id && !await this.wakeEscalation?.(root, message, escalationEvent(current))) continue
        }
        posted.add(event.id)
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

function eventCard({ ticket, evidence, reason }: ChannelTicketEvent): RichCardPayload {
  if (!evidence?.length) return ticket
  return {
    kind: 'evidence', ticketKey: ticket.ticketKey, summary: reason || `${ticket.title} (${ticket.status})`,
    artifacts: evidence.map(({ uri, kind }) => ({ uri, mediaType: kind === 'screenshot' ? 'image' : 'video' })),
  }
}
