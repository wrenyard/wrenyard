/**
 * Channel handler — server-side protocol adapter.
 *
 * Registers the `channel.*` RPC handlers over an injected channel store (the
 * daemon-owned ChannelStore). The store owns the storage directory, fixed at
 * construction, so no param ever selects a filesystem location. Params are
 * validated against the registry schemas before a handler runs; the store
 * re-validates every field, and its ChannelStoreError codes arrive as error
 * data `{ service: 'channel', code }`.
 */

import { projectChannelAuthor, type ChannelDecision, type ChannelReadCursor } from '@wrenyard/protocol/channel'
import { INVALID_PARAMS, ProtocolError } from '@wrenyard/protocol/common'
import type {
  ChannelAttachmentUploadParams,
  ChannelAttachmentUploadResult,
  ChannelBotActivity,
  ChannelCardActionParams,
  ChannelCardActionResult,
  ChannelCardPostParams,
  ChannelCreateParams,
  ChannelMessage,
  ChannelMessageListParams,
  ChannelMessageListResult,
  ChannelMessagePostParams,
  ChannelRecord,
  ChannelThreadListParams,
  ChannelThreadListResult,
  ChannelThreadReplyParams,
  ChannelUpdateParams,
} from '../../protocol/methods/channel.mts'
import type { RpcRouter } from '../rpc-router.mts'
import { mapServiceError } from './project.mts'

export interface ChannelHandlerService {
  createChannel(input: ChannelCreateParams): Promise<ChannelRecord>
  listStandaloneDecisions(channels: ChannelRecord[]): Promise<ChannelDecision[]>
  listChannels(): Promise<ChannelRecord[]>
  unreadChannelIds(): Promise<string[]>
  markRead(channelId: string): Promise<ChannelReadCursor | null>
  getChannel(channelId: string): Promise<ChannelRecord>
  updateChannel(input: ChannelUpdateParams): Promise<ChannelRecord>
  stageAttachment(input: ChannelAttachmentUploadParams): Promise<ChannelAttachmentUploadResult>
  postMessage(input: ChannelMessagePostParams): Promise<ChannelMessage>
  replyInThread(input: ChannelThreadReplyParams): Promise<ChannelMessage>
  postCard(input: ChannelCardPostParams, relayHops?: number, messageId?: string, sourceThreadRootId?: string): Promise<ChannelMessage>
  listMessages(params: ChannelMessageListParams): Promise<ChannelMessageListResult>
  listThread(params: ChannelThreadListParams): Promise<ChannelThreadListResult>
}

const CHANNEL_METHODS = [
  'channel.create',
  'channel.list',
  'channel.read.mark',
  'channel.get',
  'channel.update',
  'channel.attachment.upload',
  'channel.message.post',
  'channel.message.list',
  'channel.thread.reply',
  'channel.thread.list',
  'channel.card.action',
  'channel.card.post',
] as const

export function registerChannelHandlers(router: RpcRouter, service?: ChannelHandlerService,
  bridge?: { act(params: ChannelCardActionParams): Promise<ChannelCardActionResult> },
  channelActivity?: (channelId: string, threadRootId?: string) => ChannelBotActivity[],
): void {
  if (!service) {
    const unavailable = () => {
      throw new ProtocolError(
        { code: INVALID_PARAMS.code, message: 'channel service not available in this runtime' },
        { service: 'channel', code: 'channel_unavailable' },
      )
    }
    for (const method of CHANNEL_METHODS) router.register(method, unavailable)
    return
  }

  const call = async <T,>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation()
    } catch (error) {
      throw mapServiceError(error, 'channel', 'channel_error')
    }
  }

  router.register('channel.create', params => call(async () => ({ channel: await service.createChannel(params) })))
  router.register('channel.list', params => call(async () => {
    const channels = await service.listChannels()
    const unreadChannelIds = await service.unreadChannelIds()
    return {
      channels,
      unreadChannelIds,
      ...(params?.includeDecisions ? { decisions: await service.listStandaloneDecisions(channels) } : {}),
    }
  }))
  router.register('channel.read.mark', params => call(async () => ({ channelId: params.channelId, cursor: await service.markRead(params.channelId) })))
  router.register('channel.get', params => call(async () => ({ channel: await service.getChannel(params.channelId) })))
  router.register('channel.update', params => call(async () => ({ channel: await service.updateChannel(params) })))
  const displayAuthor = (channel: ChannelRecord, message: ChannelMessage): ChannelMessage => {
    const authorName = message.authorKind === 'bot' ? projectChannelAuthor(channel, message.authorId) : undefined
    return authorName ? { ...message, authorName } : message
  }
  router.register('channel.attachment.upload', params => call(() => service.stageAttachment(params)))
  router.register('channel.message.post', params => call(async () => ({ message: displayAuthor(await service.getChannel(params.channelId), await service.postMessage(params)) })))
  router.register('channel.message.list', params => call(async () => {
    const channel = await service.getChannel(params.channelId)
    const feed = await service.listMessages(params)
    return { ...feed, messages: feed.messages.map(message => displayAuthor(channel, message)), activeRuns: channelActivity?.(params.channelId) }
  }))
  router.register('channel.thread.reply', params => call(async () => ({ message: displayAuthor(await service.getChannel(params.channelId), await service.replyInThread(params)) })))
  router.register('channel.thread.list', params => call(async () => {
    const channel = await service.getChannel(params.channelId)
    const { root, replies, hasMore, totalReplies } = await service.listThread(params)
    return { root: displayAuthor(channel, root), replies: replies.map(message => displayAuthor(channel, message)), hasMore, totalReplies,
      activeRuns: channelActivity?.(params.channelId, params.threadRootId) }
  }))
  router.register('channel.card.action', params => call(async () => {
    if (!bridge) throw new ProtocolError(INVALID_PARAMS, { service: 'channel', code: 'channel_unavailable' })
    return bridge.act(params)
  }))
  router.register('channel.card.post', (params, _, context) => call(async () => {
    const source = context as { relayHops?: number; sourceThreadRootId?: string } | undefined
    return { message: displayAuthor(await service.getChannel(params.channelId), await service.postCard(params, source?.relayHops, undefined, source?.sourceThreadRootId)) }
  }))
}
