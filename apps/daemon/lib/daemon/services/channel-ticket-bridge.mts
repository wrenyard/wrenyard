import { setTimeout as delay } from 'node:timers/promises'
import { canRequestHumanDecision, isRequestedTicketReview, TICKET_BOT_AUTHOR_PREFIX, type ProposalDecision } from '@wrenyard/protocol/channel'
import { canPlanTicket } from '@wrenyard/protocol/common'
import { resolveHostVisibleProjects } from '../../core/project/visibility.mts'
import { isTicketNotificationVisible } from '../../core/ticket/visibility.mts'
import type { ChannelCardActionParams, ChannelCardActionResult, ChannelMessage, ChannelRecord, RichCardPayload } from '@wrenyard/protocol/channel'
import { acknowledgeChannelEvents, pendingChannelEvents, ticketCard, type ChannelTicketEvent } from '../../core/ticket/channel-events.mts'
import { escalationEvent, type TicketCommentEvent, type TicketEventBus } from '../../core/ticket/event-bus.mts'
import type { BotAgentKernel } from './bot-agents/kernel.mts'
import { proposalCard } from '../../core/ticket/proposals.mts'
import type { TicketParams } from '../../protocol/methods/ticket.mts'
import { TicketBoard } from '../../core/ticket/store.mts'
import { TicketError, type SyncThread, type TicketHistoryEntry, type TicketSummary, type TicketView } from '../../core/ticket/types.mts'
import type { ThreadDecision } from '../../core/ticket/thread-feed.mts'
import { channelImageContext } from './bot-agents/channel-evidence.mts'
import { CHANNEL_MESSAGE_TEXT_MAX_LENGTH, ChannelStore, ChannelStoreError } from './channel-store.mts'

type TicketReplyReceiver = (key: string, id: string, text: string, attachments: string[], author: string, createdAt: string) => void | Promise<void>

export class ChannelTicketBridge {
  private pending = Promise.resolve()

  constructor(private readonly workspace: string, private readonly channels: ChannelStore, private readonly onError: (error: unknown) => void, private readonly events?: TicketEventBus) {}

  instruct?: (params: TicketParams['ticket.instruct'], decision: TicketHistoryEntry['decision']) => TicketView | Promise<TicketView>
  reopen?: (params: TicketParams['ticket.reopen']) => TicketView | Promise<TicketView>
  wakeEscalation?: (channel: ChannelRecord, message: ChannelMessage, event: ReturnType<typeof escalationEvent>) => Promise<boolean>

  /** Wakes the owner in the discussion containing a durable channel message. */
  wakeOwner?: BotAgentKernel['wakeOwner']
  wakeEnrichment?: BotAgentKernel['wakeEnrichment']
  /** Whether a bot is registered, enabled and runnable on this device. */
  botRunnable?: (botId: string) => boolean

  projectChannel(project: string | null) { return this.channels.getChannelByRootProject(project) }

  subscribeTicketReplies(receive: TicketReplyReceiver) {
    return this.channels.subscribeMessages((channel, message) => {
      if (!channel.rootProject || message.authorKind !== 'user' || !message.threadRootId || message.id.startsWith('decision_reply_')) return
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
    if (this.botRunnable && !this.botRunnable(channel.ownerBotId)) {
      throw new TicketError('bot_unavailable', `频道 #${channel.name} 的负责人未启用，无法接收消息。`)
    }
    return channel
  }

  /** Creates the discussion root that will be recorded on the board. */
  postSync(channel: ChannelRecord, target: TicketView, stories: string[], reason?: string, messageId?: string) {
    const label = target.type === 'epic' ? 'Epic' : 'Story'
    return this.channels.postMessage({ channelId: channel.id, authorKind: 'system', authorId: 'system',
      text: [`同步请求 · ${label} ${target.key}「${target.title}」`, reason && `用户意见：${reason}`,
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
        '用 ticket_comment 在单据讨论里回答用户的问题或补充说明，用一句话说清结果。需要人拍板时，按既有规则在根项目频道主消息流发决策卡。',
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

  /** Sends a person's reply about a ticket to the project bot, in the thread that already discusses it. */
  async replyToBot(ticket: TicketView, text: string, decision?: { message: ChannelMessage; escalationThreadRootId?: string; replyId: string }) {
    const channel = await this.syncChannel(ticket.project)
    const proposal = ticket.proposals?.find(p => p.status === 'pending')
    const card = !decision && canRequestHumanDecision(ticket) ? await this.channels.pendingDecision(channel, proposal ? undefined : ticket.meta?.escalation?.threadRootId, ticket.key, proposal?.decision_id, proposal ? undefined : ticket.meta?.review_summary?.channelMessageId) : undefined
    const threads = [decision?.escalationThreadRootId ?? ticket.meta?.escalation?.threadRootId,
      ticket.sync_thread?.channel_id === channel.id ? ticket.sync_thread.thread_root_id : undefined,
      decision?.message.threadRootId ?? decision?.message.id ?? card?.messageId]
    const message = await this.channels.replyToOwner(channel.id, `关于 ${ticket.key}「${ticket.title}」：${text.trim()}`, threads, decision?.replyId)
    return { botId: channel.ownerBotId, channelId: channel.id, threadRootId: message.threadRootId ?? message.id, messageId: message.id }
  }

  async resolveProposal(key: string, proposalId: string, decision: ProposalDecision, actor: string, isRegisteredBot?: (id: string) => boolean) {
    const ticket = await TicketBoard.mutateAsync(this.workspace, board => board.resolveProposal(key, proposalId, decision, actor), this.events, isRegisteredBot)
    await this.flushProposal(ticket.key)
    if (ticket.proposals?.find(p => p.id === proposalId)?.status === 'stale') throw new TicketError('proposal_stale', '需求已修改，提案已过期。')
    return ticket
  }

  async flushProposal(key: string) {
    await this.flush()
    const ticket = await TicketBoard.readLatest(this.workspace, board => board.view(key))
    if (!isTicketNotificationVisible(ticket, resolveHostVisibleProjects(this.workspace), this.channels.envName())) return
    if ((await pendingChannelEvents(this.workspace)).some(e => e.ticket.ticketKey === key && (e.proposalCard || e.proposalResult))) {
      throw new TicketError('channel_write_pending', '提案已保存，频道更新等待重试。')
    }
  }

  /** Decision cards raised for the ticket in its root project channel. */
  async ticketDecisions(ticket: Pick<TicketView, 'key' | 'project'>): Promise<ThreadDecision[]> {
    const channel = ticket.project ? await this.channels.getChannelByRootProject(ticket.project) : undefined
    return channel ? this.channels.ticketDecisions(channel, ticket.key) : []
  }

  async withDecision<T extends TicketSummary | TicketView>(ticket: T): Promise<T> {
    const proposal = ticket.proposals?.find(p => p.status === 'pending')
    if (!canRequestHumanDecision(ticket)) return ticket
    const thread = proposal ? undefined : ticket.meta?.escalation?.threadRootId
    const channel = await this.channels.getChannelByRootProject(ticket.project)
    const decisionCard = channel && await this.channels.pendingDecision(channel, thread, ticket.key, proposal?.decision_id, proposal ? undefined : ticket.meta?.review_summary?.channelMessageId)
    if (decisionCard) return { ...ticket, needsHumanDecision: true, decisionCard }
    if (proposal || ticket.meta?.review_summary?.channelMessageId) return ticket
    if (isRequestedTicketReview(ticket)) return { ...ticket, needsHumanDecision: true }
    const escalation = ticket.meta?.escalation
    if (escalation && escalation.reason !== 'review_requested' && !canPlanTicket(ticket.type) &&
      (ticket.status === 'in_review' || ticket.status === 'blocked')) {
      if (channel && await this.channels.hasResolvedEscalation(channel, escalation.threadRootId)) return ticket
      return { ...ticket, needsHumanDecision: true }
    }
    return ticket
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
      const reviews = await TicketBoard.readLatest(this.workspace, board => board.list({ status: ['in_review'] })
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
        if (!event.proposalCard && !event.proposalResult && event.ticket.status === 'in_review' && (event.ticket.ticketType ?? ticket.type) === 'story') {
          posted.add(event.id)
          continue
        }
        const root = event.escalation && await this.channels.getChannelByRootProject(event.ticket.project)
        const channelId = event.escalation ? root?.id : event.channelId
        if (!channelId) continue // Reconciliation may not have created the project channel yet.
        if (event.proposalResult) {
          const { decisionId, optionId } = event.proposalResult
          await this.channels.resolveDecision(channelId, decisionId, 0, optionId)
          await this.channels.replyInThread({ channelId, threadRootId: decisionId, authorKind: 'system', authorId: 'system',
            text: `${event.ticket.ticketKey}：${event.reason}` }, undefined, event.id)
          posted.add(event.id)
          continue
        }
        let card = event.proposalCard?.card
        if (card && event.reason !== undefined) {
          // Older queued events included the full rationale and used the ticket title as the prompt.
          const proposal = ticket.proposals?.find(item => item.decision_id === event.id)
          if (proposal) card = proposalCard(ticket, proposal)
        }
        const botReport = event.escalation
        const message = await this.channels.postCard({
          channelId, threadRootId: event.threadRootId,
          authorId: event.proposalCard?.author ?? (botReport ? `${TICKET_BOT_AUTHOR_PREFIX}${event.ticket.ticketKey}` : 'system'),
          authorKind: card || botReport ? 'bot' : 'system',
          card: card ?? (event.escalation ? { ...event.ticket, escalation: event.escalation } : eventCard(event)),
          text: card ? '' : event.reason?.slice(0, CHANNEL_MESSAGE_TEXT_MAX_LENGTH),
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
      const message = await this.channels.getMessage(channelId, messageId)
      const current = message.cards?.[cardIndex]
      if (current?.kind !== 'decision') throw new ChannelStoreError('card_invalid', 'Expected a decision card.')
      const action = current.options.find(option => option.id === params.optionId)?.action
      const reply = params.reply?.trim()
      const ticket = reply && current.ticketKey ? await TicketBoard.read(this.workspace, board => board.view(current.ticketKey!)) : undefined
      let card: typeof current
      if (action?.type === 'ticket.proposal.resolve') {
        await this.resolveProposal(current.ticketKey!, action.proposalId, action.decision, 'local')
        const posted = await this.channels.getCard(channelId, messageId, cardIndex)
        if (posted.kind !== 'decision') throw new ChannelStoreError('card_invalid', 'Expected a proposal decision.')
        card = posted
      } else {
        const resolve = () => this.channels.resolveDecision(channelId, messageId, cardIndex, params.optionId, async (decision, option, escalationThread) => {
          if (!decision.ticketKey || (!escalationThread && !decision.reviewMessageId && !decision.options.some(item => item.action))) return
          const key = decision.ticketKey
          const id = JSON.stringify([channelId, messageId, cardIndex])
          const snapshot = await TicketBoard.read(this.workspace, board => board.view(key))
          const prior = snapshot.history.find(entry => entry.decision?.id === id)?.decision
          if (prior) {
            if (prior.optionId !== option.id) throw new ChannelStoreError('card_invalid', 'A different option already executed.')
            return
          }
          if (snapshot.meta?.review_summary?.channelMessageId !== decision.reviewMessageId) {
            throw new ChannelStoreError('card_invalid', 'This ticket review is no longer active.')
          }
          if (snapshot.meta?.escalation?.threadRootId !== escalationThread) {
            throw new ChannelStoreError('card_invalid', 'This escalation is no longer active.')
          }
          const action = option.action
          if (!action || action.type === 'ticket.proposal.resolve') return
          if (!this.instruct) throw new TicketError('agent_unavailable', 'The ticket bot is unavailable.')
          const record = { id, optionId: option.id }
          if (action.type === 'ticket.instruct' || action.to === 'blocked') {
            // Older approval cards encoded the Owner Bot handoff as a temporary block.
            if (action.type === 'ticket.transition' && !action.reason?.includes('单据暂停，待 Owner Bot 恢复验收并触发合入')) {
              throw new ChannelStoreError('card_invalid', 'This decision option is no longer available.')
            }
            const instruction = action.type === 'ticket.instruct' ? action.text?.trim() : undefined
            await this.instruct({ key, kind: 'approve', optionId: option.id, text: [instruction || '批准交付', reply].filter(Boolean).join('\n') }, record)
            return
          }
          const { to, reason } = action
          const retry = ['todo', 'in_progress', 'backlog'].includes(to) && ['in_review', 'blocked', 'done'].includes(snapshot.status)
          const kind = to === 'done' ? 'approve' : retry ? 'rework' : 'option'
          await this.instruct({ key, kind, optionId: option.id, text: [reason?.trim() || option.label, reply].filter(Boolean).join('\n') }, record)
        })
        const deadline = performance.now() + 3000
        // Retry after releasing the channel lock so a board writer can finish its channel work.
        for (;;) {
          try {
            card = await resolve()
            break
          } catch (error) {
            if (!(error instanceof TicketError && error.code === 'board_locked') || performance.now() >= deadline) throw error
            await delay(15)
          }
        }
        if (action) await this.flush()
      }
      if (reply) {
        const replyId = `decision_reply_${messageId}_${cardIndex}`
        if (ticket?.project) await this.replyToBot(ticket, reply, { message, escalationThreadRootId: card.escalationThreadRootId, replyId })
        else await this.channels.replyToOwner(channelId, reply, [message.threadRootId ?? message.id], replyId)
      }
      return { card }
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
