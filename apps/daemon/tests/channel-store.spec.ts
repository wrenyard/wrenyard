// Source: Spec 03 Feature 7 (project-agnostic channels, mandatory Owner Bot,
// threads and the five typed rich card payloads).
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceHash } from '@wrenyard/paths'
import { channelAttachmentUrl, type ChannelMessage, type DecisionCardPayload, type RichCardPayload } from '@wrenyard/protocol/channel'
import { createVerifiedEvidenceHandler } from '@wrenyard/paths/evidence'
import { renderTerminalPng } from '../lib/core/router/acceptance.mts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHANNEL_MESSAGE_LIST_DEFAULT_LIMIT, ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let stateRoot: string
let workspaceRoot: string
let store: ChannelStore
let router: RpcRouter

beforeEach(() => {
  stateRoot = mkdtempSync(join(tmpdir(), 'wrenyard-channel-state-'))
  workspaceRoot = mkdtempSync(join(tmpdir(), 'wrenyard-channel-ws-'))
  store = new ChannelStore({ stateRoot, workspaceRoot })
  router = new RpcRouter()
  registerChannelHandlers(router, store)
})
afterEach(() => {
  rmSync(stateRoot, { recursive: true, force: true })
  rmSync(workspaceRoot, { recursive: true, force: true })
})

const reopen = () => new ChannelStore({ stateRoot, workspaceRoot })
const user = { authorId: 'user', authorKind: 'user' as const }

/** The error data a rejected router.invoke carries. */
async function rejection(promise: Promise<unknown>): Promise<{ code?: string; service?: string; message: string }> {
  try {
    await promise
  } catch (error) {
    const data = (error as { data?: { code?: string; service?: string } }).data ?? {}
    return { ...data, message: (error as Error).message }
  }
  throw new Error('expected the call to be rejected')
}

const CARDS: Record<RichCardPayload['kind'], RichCardPayload> = {
  ticket: { kind: 'ticket', ticketKey: 'WY-1', title: 'Add channels', status: 'in_progress', project: null, specSummary: { passed: 1, total: 2 } },
  evidence: { kind: 'evidence', ticketKey: 'WY-1', summary: 'Screens', artifacts: [{ uri: 'evidence://shot.png', mediaType: 'image' }, { uri: 'evidence://run.mp4', mediaType: 'video' }] },
  'live-run': { kind: 'live-run', runId: 'run-1', ticketKey: 'WY-1', actor: 'worker', model: 'example/model', fallbackUsed: true, status: 'running', summary: 'Editing' },
  decision: { kind: 'decision', decisionId: 'd-1', ticketKey: 'WY-1', prompt: 'Start?', options: [{ id: 'go', label: 'Go' }, { id: 'wait', label: 'Wait' }], resolvedOptionId: 'go' },
  diff: { kind: 'diff', ticketKey: 'WY-1', commitCount: 3, summary: 'Three commits pending review' },
}

// Source: Channel image uploads, persistence acceptance.
it('restores a thread image and serves its verified bytes after reopening the store', async () => {
  const { id: channelId } = await store.createChannel({ name: 'design', ownerBotId: 'owner' })
  const root = await store.postMessage({ ...user, channelId, text: 'Previous message' })
  const image = await renderTerminalPng(['Feedback'])
  const { token } = await store.stageAttachment({ channelId, name: 'capture.png', data: image.toString('base64') })
  const reply = await store.replyInThread({ ...user, channelId, threadRootId: root.id, uploads: [token] })
  const restored = reopen()
  expect(await restored.listThread({ channelId, threadRootId: root.id })).toEqual({ root, replies: [reply], hasMore: false, totalReplies: 1 })
  const sha256 = reply.attachments![0].sha256
  const serve = createVerifiedEvidenceHandler(async () => {
    const media = await restored.resolveAttachment(channelId, reply.id, sha256)
    return media && { ...media, isCurrent: () => true }
  })
  const result = await serve(new Request(`http://localhost${channelAttachmentUrl(channelId, reply.id, sha256)}`))
  expect(result.status).toBe(200)
  expect(Buffer.from(await result.arrayBuffer())).toEqual(image)
})

it('serves channel HTML only as a sandboxed download, including byte ranges', async () => {
  const { id: channelId } = await store.createChannel({ name: 'design', ownerBotId: 'owner' })
  const data = Buffer.from('<script>void 0</script>').toString('base64')
  const { token } = await store.stageAttachment({ channelId, name: 'preview.htm', data })
  const message = await store.postMessage({ ...user, channelId, text: 'Prototype', uploads: [token] })
  const { sha256 } = message.attachments![0]
  const serve = createVerifiedEvidenceHandler(async () => {
    const media = await store.resolveAttachment(channelId, message.id, sha256)
    return media && { ...media, isCurrent: () => true }
  })
  const response = await serve(new Request(`http://localhost${channelAttachmentUrl(channelId, message.id, sha256)}`, { headers: { Range: 'bytes=0-7' } }))
  expect(response.status).toBe(206)
  expect(response.headers.get('content-type')).toBe('text/html')
  expect(response.headers.get('content-disposition')).toMatch(/^attachment;/)
  expect(response.headers.get('content-security-policy')).toMatch(/^sandbox(?:;|$)/)
  expect(await response.text()).toBe('<script>')
})

describe('channel CRUD', () => {
  it('creates a channel that persists under the workspace-hashed channels directory', async () => {
    const channel = await store.createChannel({ name: 'general', topic: 'Everything', ownerBotId: 'coordinator', memberBotIds: ['worker'] })
    expect(channel).toMatchObject({ name: 'general', topic: 'Everything', ownerBotId: 'coordinator', memberBotIds: ['coordinator', 'worker'] })
    expect(store.dir).toBe(join(stateRoot, 'channels', workspaceHash(workspaceRoot)))
    expect(existsSync(join(store.dir, 'channels.json'))).toBe(true)
    expect(await reopen().getChannel(channel.id)).toEqual(channel)
  })

  it('lists, reads and updates channels through the protocol', async () => {
    const { channel } = await router.invoke('channel.create', { name: 'design', ownerBotId: 'designer' }) as { channel: { id: string } }
    await router.invoke('channel.create', { name: 'general', ownerBotId: 'coordinator' })
    const updated = await router.invoke('channel.update', { channelId: channel.id, name: 'boss-design', topic: 'Visuals', ownerBotId: 'lead', memberBotIds: ['designer'] })
    expect(updated).toMatchObject({ channel: { id: channel.id, name: 'boss-design', topic: 'Visuals', ownerBotId: 'lead', memberBotIds: ['lead', 'designer'] } })
    expect((updated as { channel: { updatedAt?: string } }).channel.updatedAt).toEqual(expect.any(String))
    expect(await router.invoke('channel.get', { channelId: channel.id })).toEqual(updated)
    const cleared = await router.invoke('channel.update', { channelId: channel.id, topic: null }) as { channel: Record<string, unknown> }
    expect(cleared.channel).not.toHaveProperty('topic')
    const { channels } = await reopen().listChannels().then(channels => ({ channels }))
    expect(channels.map(row => row.name)).toEqual(['boss-design', 'general'])
  })

  it('refuses a second channel with the same name regardless of case', async () => {
    await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    expect(await rejection(router.invoke('channel.create', { name: 'General', ownerBotId: 'other' }))).toMatchObject({ service: 'channel', code: 'channel_name_taken' })
  })

  it('reports channel_not_found for an unknown channel id', async () => {
    expect(await rejection(router.invoke('channel.get', { channelId: 'ch_missing' }))).toMatchObject({ code: 'channel_not_found' })
  })
})

describe('mandatory Owner Bot', () => {
  it.each([
    ['an absent ownerBotId', {}],
    ['an empty ownerBotId', { ownerBotId: '' }],
    ['a blank ownerBotId', { ownerBotId: '   ' }],
  ])('refuses channel creation with %s at the protocol boundary', async (_label, owner) => {
    await expect(router.invoke('channel.create', { name: 'general', ...owner })).rejects.toThrow()
    expect(await store.listChannels()).toEqual([])
  })

  it.each([
    ['an absent ownerBotId', {}],
    ['an empty ownerBotId', { ownerBotId: '' }],
    ['a blank ownerBotId', { ownerBotId: '  ' }],
    ['a non-string ownerBotId', { ownerBotId: 42 }],
  ])('refuses channel creation with %s in the store', async (_label, owner) => {
    await expect(store.createChannel({ name: 'general', ...owner } as never)).rejects.toMatchObject({ code: 'channel_owner_required' })
    expect(existsSync(join(store.dir, 'channels.json'))).toBe(false)
  })

  it.each([
    ['an empty ownerBotId', ''],
    ['a blank ownerBotId', '  '],
    ['a null ownerBotId', null],
  ])('refuses an update to %s and keeps the current owner', async (_label, ownerBotId) => {
    const channel = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    await expect(store.updateChannel({ channelId: channel.id, ownerBotId } as never)).rejects.toMatchObject({ code: 'channel_owner_required' })
    await expect(router.invoke('channel.update', { channelId: channel.id, ownerBotId })).rejects.toThrow()
    expect(await reopen().getChannel(channel.id)).toMatchObject({ ownerBotId: 'coordinator' })
  })

  it('keeps the owner a member when the member list omits it', async () => {
    const channel = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    expect(await store.updateChannel({ channelId: channel.id, memberBotIds: ['worker'] })).toMatchObject({ memberBotIds: ['coordinator', 'worker'] })
  })
})

describe('project-agnostic channels', () => {
  it('refuses a project binding at the protocol boundary', async () => {
    await expect(router.invoke('channel.create', { name: 'general', ownerBotId: 'coordinator', project: 'wrenyard' })).rejects.toThrow()
  })

  it('refuses a project binding in the store on create and update', async () => {
    await expect(store.createChannel({ name: 'general', ownerBotId: 'coordinator', project: 'wrenyard' } as never)).rejects.toMatchObject({ code: 'channel_field_invalid' })
    const channel = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    await expect(store.updateChannel({ channelId: channel.id, project: 'wrenyard' } as never)).rejects.toMatchObject({ code: 'channel_field_invalid' })
    const stored = JSON.parse(readFileSync(join(store.dir, 'channels.json'), 'utf8')) as { channels: Record<string, unknown>[] }
    expect(stored.channels).toHaveLength(1)
    expect(stored.channels[0]).not.toHaveProperty('project')
  })
})

describe('threads', () => {
  it('keeps thread replies out of the main feed and in their own thread', async () => {
    const channel = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    const first = await store.postMessage({ channelId: channel.id, ...user, text: 'first' })
    const second = await store.postMessage({ channelId: channel.id, ...user, text: 'second' })
    const reply = await router.invoke('channel.thread.reply', { channelId: channel.id, threadRootId: first.id, authorId: 'coordinator', authorKind: 'bot', text: 'in thread' }) as { message: { id: string; threadRootId?: string } }
    expect(reply.message.threadRootId).toBe(first.id)
    await store.replyInThread({ channelId: channel.id, threadRootId: second.id, ...user, text: 'other thread' })

    for (const reader of [store, reopen()]) {
      const feed = await reader.listMessages({ channelId: channel.id })
      expect(feed.messages.map(message => message.text)).toEqual(['first', 'second'])
      expect(feed.threads).toEqual([
        { threadRootId: first.id, replyCount: 1, lastReplyAt: expect.any(String) },
        { threadRootId: second.id, replyCount: 1, lastReplyAt: expect.any(String) },
      ])
      const thread = await reader.listThread({ channelId: channel.id, threadRootId: first.id })
      expect(thread.root.id).toBe(first.id)
      expect(thread.replies.map(message => message.text)).toEqual(['in thread'])
    }
  })

  it('pages back through thread replies and reports the total reply count', async () => {
    const channel = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    const root = await store.postMessage({ channelId: channel.id, ...user, text: 'root' })
    const posted: ChannelMessage[] = []
    for (let index = 1; index <= 120; index++) posted.push(await store.replyInThread({ channelId: channel.id, threadRootId: root.id, ...user, text: `r${index}` }))
    const list = (params: object = {}) => router.invoke('channel.thread.list', { channelId: channel.id, threadRootId: root.id, ...params }) as Promise<{
      root: ChannelMessage; replies: ChannelMessage[]; hasMore: boolean; totalReplies: number
    }>
    const newest = await list()
    expect(newest).toMatchObject({ root, replies: posted.slice(-50), hasMore: true, totalReplies: 120 })
    const middle = await list({ before: newest.replies[0].id })
    expect(middle).toMatchObject({ replies: posted.slice(20, 70), hasMore: true, totalReplies: 120 })
    const first = await list({ before: middle.replies[0].id })
    expect(first).toMatchObject({ replies: posted.slice(0, 20), hasMore: false, totalReplies: 120 })
    expect(await list({ before: posted[0].id })).toMatchObject({ replies: [], hasMore: false, totalReplies: 120 })
    await expect(router.invoke('channel.thread.list', { channelId: channel.id, threadRootId: root.id, limit: 201 })).rejects.toThrow()
  })

  it('refuses a reply to a reply because threads do not nest', async () => {
    const channel = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    const root = await store.postMessage({ channelId: channel.id, ...user, text: 'root' })
    const reply = await store.replyInThread({ channelId: channel.id, threadRootId: root.id, ...user, text: 'reply' })
    expect(await rejection(router.invoke('channel.thread.reply', { channelId: channel.id, threadRootId: reply.id, ...user, text: 'nested' }))).toMatchObject({ code: 'thread_root_invalid' })
  })

  it('refuses a reply whose root belongs to another channel', async () => {
    const general = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    const design = await store.createChannel({ name: 'design', ownerBotId: 'designer' })
    const root = await store.postMessage({ channelId: general.id, ...user, text: 'root' })
    expect(await rejection(router.invoke('channel.thread.reply', { channelId: design.id, threadRootId: root.id, ...user, text: 'cross' }))).toMatchObject({ code: 'thread_root_not_found' })
    expect((await store.listMessages({ channelId: design.id })).messages).toEqual([])
  })

  it('keeps only the newest main-feed messages within the limit', async () => {
    const channel = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    for (const text of ['a', 'b', 'c']) await store.postMessage({ channelId: channel.id, ...user, text })
    expect((await router.invoke('channel.message.list', { channelId: channel.id, limit: 2 }) as { messages: { text: string }[] }).messages.map(message => message.text)).toEqual(['b', 'c'])
  })

  // Source: channel feed lazy paging. Entering a channel reads the newest page; scrolling up reads the page before the oldest message shown.
  it('pages back through the main feed with before and reports whether earlier messages remain', async () => {
    const channel = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    const page = CHANNEL_MESSAGE_LIST_DEFAULT_LIMIT
    const posted: ChannelMessage[] = []
    for (let index = 1; index <= page * 2 + 20; index++) posted.push(await store.postMessage({ channelId: channel.id, ...user, text: `m${index}` }))
    await store.replyInThread({ channelId: channel.id, threadRootId: posted[0].id, ...user, text: 'reply' })
    const list = (params: object = {}) => router.invoke('channel.message.list', { channelId: channel.id, ...params }) as Promise<{ messages: ChannelMessage[]; hasMore: boolean; threads: unknown[] }>
    const newest = await list()
    expect(newest.messages).toEqual(posted.slice(-page))
    expect(newest).toMatchObject({ hasMore: true, threads: [] })
    const middle = await list({ before: newest.messages[0].id })
    expect(middle).toMatchObject({ messages: posted.slice(20, 70), hasMore: true })
    const first = await list({ before: middle.messages[0].id })
    expect(first).toMatchObject({ messages: posted.slice(0, 20), hasMore: false, threads: [{ threadRootId: posted[0].id, replyCount: 1, lastReplyAt: expect.any(String) }] })
    expect(await list({ before: posted[100].id, limit: 7 })).toMatchObject({ messages: posted.slice(93, 100), hasMore: true })
    // The first message and a cursor naming no message of this channel leave an empty page, which ends the paging.
    expect(await list({ before: posted[0].id })).toMatchObject({ messages: [], hasMore: false })
    expect(await list({ before: 'msg_missing' })).toMatchObject({ messages: [], hasMore: false })
    await expect(router.invoke('channel.message.list', { channelId: channel.id, before: 42 })).rejects.toThrow()
    await expect(store.listMessages({ channelId: channel.id, before: 42 } as never)).rejects.toMatchObject({ code: 'channel_field_invalid' })
  })
})

describe('rich cards', () => {
  async function projectChannel() {
    await store.reconcileProjectChannels(['reports'])
    return (await store.getChannelByRootProject('reports'))!
  }
  it.each(Object.entries(CARDS))('round-trips a %s card through the protocol and the file', async (_kind, card) => {
    const channel = await projectChannel()
    const posted = await router.invoke('channel.card.post', { channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot', card }) as { message: { id: string; cards?: unknown[] } }
    expect(posted.message.cards).toEqual([card])
    const { authorName, ...stored } = posted.message as typeof posted.message & { authorName?: string }
    expect(authorName).toBe('#reports')
    const feed = await reopen().listMessages({ channelId: channel.id })
    expect(feed.messages).toEqual([stored])
  })

  it('carries all five card kinds in one message and inside a thread', async () => {
    const channel = await projectChannel()
    const root = await store.postMessage({ channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot', text: 'status?', cards: Object.values(CARDS) })
    await store.postCard({ channelId: channel.id, threadRootId: root.id, authorId: channel.ownerBotId, authorKind: 'bot', card: CARDS.decision })
    const thread = await reopen().listThread({ channelId: channel.id, threadRootId: root.id })
    expect(thread.root.cards?.map(card => card.kind)).toEqual(['ticket', 'evidence', 'live-run', 'decision', 'diff'])
    expect(thread.replies.map(reply => reply.cards)).toEqual([[CARDS.decision]])
  })

  it('maps historical diff-tbd cards from channel logs to formal diff cards on read', async () => {
    const channel = await projectChannel()
    await store.postMessage({ channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot', text: 'seed' })
    const legacy = {
      id: 'msg_legacy_diff',
      channelId: channel.id,
      authorId: channel.ownerBotId,
      authorKind: 'bot',
      text: 'Legacy diff summary',
      cards: [{ kind: 'diff-tbd', ticketKey: 'WY-1', commitCount: 2, summary: 'Two commits pending review' }],
      createdAt: '2026-12-20T00:00:00.000Z',
    }
    appendFileSync(join(store.dir, 'messages', `${channel.id}.jsonl`), `${JSON.stringify(legacy)}\n`, 'utf8')
    const reopened = reopen()
    const feed = await reopened.listMessages({ channelId: channel.id })
    const restored = feed.messages.find(message => message.id === 'msg_legacy_diff')
    expect(restored?.cards).toEqual([{ kind: 'diff', ticketKey: 'WY-1', commitCount: 2, summary: 'Two commits pending review' }])
    const localRouter = new RpcRouter()
    registerChannelHandlers(localRouter, reopened)
    const rpcFeed = await localRouter.invoke('channel.message.list', { channelId: channel.id }) as { messages: ChannelMessage[] }
    expect(rpcFeed.messages.find(message => message.id === 'msg_legacy_diff')?.cards).toEqual([{
      kind: 'diff', ticketKey: 'WY-1', commitCount: 2, summary: 'Two commits pending review',
    }])
  })

  it.each([
    ['an unknown kind', { kind: 'chart', ticketKey: 'WY-1' }],
    ['a ticket card without project', { kind: 'ticket', ticketKey: 'WY-1', title: 'T', status: 'todo', specSummary: { passed: 0, total: 0 } }],
    ['an evidence artifact with an unknown media type', { ...CARDS.evidence, artifacts: [{ uri: 'evidence://a.pdf', mediaType: 'pdf' }] }],
    ['a live-run card with an unknown status', { ...CARDS['live-run'], status: 'paused' }],
    ['a decision card without options', { ...CARDS.decision, options: [] }],
    ['a diff card with a negative commit count', { ...CARDS.diff, commitCount: -1 }],
    ['a card with an extra field', { ...CARDS.diff, diff: '+++' }],
  ])('refuses %s at the protocol boundary and in the store', async (_label, card) => {
    const channel = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    await expect(router.invoke('channel.card.post', { channelId: channel.id, ...user, card })).rejects.toThrow()
    await expect(store.postCard({ channelId: channel.id, ...user, card: card as never })).rejects.toMatchObject({ code: 'card_invalid' })
    expect((await store.listMessages({ channelId: channel.id })).messages).toEqual([])
  })

  // Source: Compact inline channel decision card spec, ST-1.
  it('validates compact decision copy on new posts and reloads earlier messages with longer copy', async () => {
    const channel = await projectChannel()
    const address = { channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot' as const }
    const card = { kind: 'decision' as const, decisionId: 'lengths', prompt: '🗂'.repeat(120), summary: '格'.repeat(200),
      options: [{ id: 'go', label: '格'.repeat(16) }, { id: 'wait', label: 'Wait' }] }
    const posted = await store.postCard({ ...address, card })
    const long = { ...card, prompt: `${card.prompt}？`, summary: `${card.summary}。`, options: [{ id: 'go', label: '格'.repeat(17) }, { id: 'wait', label: 'Wait' }] }
    for (const [overlong, error] of [
      [{ ...card, prompt: long.prompt }, /prompt.*120 characters/],
      [{ ...card, summary: long.summary }, /summary.*200 characters/],
      [{ ...card, options: long.options }, /options\[0\]\.label.*16 characters/],
    ] as const) {
      await expect(router.invoke('channel.card.post', { ...address, card: overlong })).rejects.toThrow(error)
      await expect(store.postMessage({ ...address, cards: [overlong] })).rejects.toThrow(error)
      await expect(store.replyInThread({ ...address, threadRootId: posted.id, cards: [overlong] })).rejects.toThrow(error)
    }
    const legacy = { ...posted, id: 'old-message', cards: [long] }
    appendFileSync(join(store.dir, 'messages', `${channel.id}.jsonl`), `${JSON.stringify(legacy)}\n`)
    registerChannelHandlers(router, reopen())
    expect(await router.invoke('channel.message.list', { channelId: channel.id })).toMatchObject({ messages: [posted, legacy] })
  })

  it('refuses a decision card resolved to an option it does not offer', async () => {
    const channel = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    expect(await rejection(router.invoke('channel.card.post', { channelId: channel.id, ...user, card: { ...CARDS.decision, resolvedOptionId: 'later' } }))).toMatchObject({ code: 'card_invalid' })
  })
})

// Source: Channel ask_question and tiered Bot authority spec, sections 3.2 and 3.7.
describe('提问收口', () => {
  const options = [{ id: 'csv', label: 'CSV' }, { id: 'json', label: 'JSON' }]
  async function setup() {
    await store.reconcileProjectChannels(['reports'])
    const channel = (await store.getChannelByRootProject('reports'))!
    const address = { channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot' as const }
    const ask = (decisionId: string, threadRootId?: string) => store.postCard({ ...address, ...(threadRootId && { threadRootId }),
      card: { kind: 'decision', decisionId, prompt: `${decisionId}?`, options } })
    const state = async (target: ChannelStore, id: string) => (await target.getCard(channel.id, id, 0) as DecisionCardPayload).resolvedOptionId
    const open = async (target: ChannelStore) => (await target.listStandaloneDecisions([channel])).map(row => row.messageId)
    return { channel, address, ask, state, open }
  }

  it('ST-5 点选、文字回复和新提问取代的收口状态在重启后保持', async () => {
    const { channel, ask, state, open } = await setup()
    const answered = await ask('answered'), replied = await ask('replied')
    const topic = await store.postMessage({ channelId: channel.id, ...user, text: 'Another topic' })
    const replaced = await ask('replaced', topic.id)
    expect(await open(store)).toEqual([answered.id, replied.id, replaced.id])
    // The main feed holds other conversations: neither a message nor a question there touches a thread.
    await store.postMessage({ channelId: channel.id, ...user, text: 'Unrelated news' })
    await store.replyInThread({ channelId: channel.id, threadRootId: replied.id, authorId: channel.ownerBotId, authorKind: 'bot', text: 'A Bot reply answers nothing' })
    expect(await open(store)).toEqual([answered.id, replied.id, replaced.id])

    await store.answerDecision(channel.id, answered.id, 0, 'json')
    await store.replyInThread({ channelId: channel.id, threadRootId: replied.id, ...user, text: 'Neither, use XML' })
    const current = await ask('current', topic.id)
    for (const reader of [store, reopen()]) {
      expect(await Promise.all([answered, replied, replaced, current].map(message => state(reader, message.id)))).toEqual(['json', 'stale', 'stale', undefined])
      expect(await open(reader)).toEqual([current.id])
    }
  })

  it('ST-6 旧决策卡可读且点选后只唤醒频道 Bot', async () => {
    const { channel, address, open } = await setup()
    const key = TicketBoard.run(workspaceRoot, false, board => board.create({ title: 'Export reports', project: 'reports', status: 'todo' }).key)
    const createdAt = '2026-12-01T00:00:00.000Z'
    const card = { kind: 'decision', decisionId: 'legacy', ticketKey: key, prompt: 'Deliver?', options: [
      { id: 'go', label: 'Deliver', action: { type: 'ticket.instruct', kind: 'approve', text: 'Deliver it' } },
      { id: 'back', label: 'Rework', action: { type: 'ticket.transition', to: 'todo', reason: 'Fix it' } },
      { id: 'hold', label: 'Hold', action: { type: 'ticket.transition', to: 'blocked' } },
    ], reviewMessageId: 'review-of-an-older-round', escalationThreadRootId: 'ticket_expired' }
    const lines = [{ ...address, id: 'legacy', text: 'Please decide', createdAt, cards: [card] },
      { ...user, channelId: channel.id, id: 'legacy-reply', threadRootId: 'legacy', text: 'Let me think', createdAt }]
    mkdirSync(join(store.dir, 'messages'), { recursive: true })
    appendFileSync(join(store.dir, 'messages', `${channel.id}.jsonl`), lines.map(line => `${JSON.stringify(line)}\n`).join(''))
    store = reopen()
    const plain = { kind: 'decision', decisionId: 'legacy', ticketKey: key, prompt: 'Deliver?', options: card.options.map(({ id, label }) => ({ id, label })) }
    expect(await store.listThread({ channelId: channel.id, threadRootId: 'legacy' })).toMatchObject({ totalReplies: 1, replies: [{ id: 'legacy-reply', text: 'Let me think' }] })
    expect((await store.getMessage(channel.id, 'legacy')).cards).toEqual([plain])
    expect(await store.pendingDecision(channel, key)).toMatchObject({ messageId: 'legacy', threadRootId: 'legacy' })
    expect(await open(store)).toEqual([])

    const woken: [string, boolean | undefined][] = []
    store.subscribeMessages((_channel, message, _hops, ownerOnly) => { woken.push([message.text, ownerOnly]) })
    const ticketReplies = vi.fn()
    const ticketFile = () => readFileSync(join(workspaceRoot, 'tickets', `${key}.json`), 'utf8')
    const before = ticketFile()
    const bridge = new ChannelTicketBridge(workspaceRoot, store, error => { throw error })
    const answer = { channelId: channel.id, messageId: 'legacy', action: 'resolve_decision' as const, optionId: 'hold' }
    expect(await bridge.act(answer)).toEqual({ card: { ...plain, resolvedOptionId: 'hold' } })
    await bridge.act(answer)
    await store.flushTicketReplies(ticketReplies)
    expect(woken).toEqual([['已决定：Hold', true]])
    expect(ticketReplies).not.toHaveBeenCalled()
    expect(ticketFile()).toBe(before)
    expect(await reopen().pendingDecision(channel, key)).toBeUndefined()
  })
})

describe('channel IPC validation', () => {
  it('refuses a message with neither text nor cards', async () => {
    const channel = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    expect(await rejection(router.invoke('channel.message.post', { channelId: channel.id, ...user, text: '  ' }))).toMatchObject({ service: 'channel', code: 'message_empty' })
  })

  it.each([
    ['an unknown author kind', { authorId: 'user', authorKind: 'robot', text: 'hi' }],
    ['a missing author id', { authorKind: 'user', text: 'hi' }],
    ['an unknown field', { authorId: 'user', authorKind: 'user', text: 'hi', project: 'wrenyard' }],
  ])('refuses a post with %s', async (_label, fields) => {
    const channel = await store.createChannel({ name: 'general', ownerBotId: 'coordinator' })
    await expect(router.invoke('channel.message.post', { channelId: channel.id, ...fields })).rejects.toThrow()
    expect((await store.listMessages({ channelId: channel.id })).messages).toEqual([])
  })

  it('refuses a post to an unknown channel', async () => {
    expect(await rejection(router.invoke('channel.message.post', { channelId: 'ch_missing', ...user, text: 'hi' }))).toMatchObject({ code: 'channel_not_found' })
  })

  it('reports channel_unavailable when no store is attached', async () => {
    const bare = new RpcRouter()
    registerChannelHandlers(bare)
    expect(await rejection(bare.invoke('channel.list', {}))).toMatchObject({ code: 'channel_unavailable' })
  })
})
