// Source: Channel unread dots, D1–D2 (CUR_1a–CUR_1h).
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DecisionCardPayload, TicketCardPayload } from '@wrenyard/protocol/channel'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const bot = { authorId: 'design-bot', authorKind: 'bot' } as const
const user = { authorId: 'user', authorKind: 'user' } as const
const ticket: TicketCardPayload = { kind: 'ticket', ticketKey: 'TEST-1', title: 'Review the layout', status: 'todo', project: null, specSummary: { passed: 0, total: 1 } }
const decision: DecisionCardPayload = { kind: 'decision', decisionId: 'layout', prompt: 'Accept the layout?', options: [{ id: 'accept', label: 'Accept' }] }
let dir: string, store: ChannelStore, router: RpcRouter, path: string, now: Date

function open() {
  store = new ChannelStore({ stateRoot: dir, workspaceRoot: dir, now: () => now })
  router = new RpcRouter()
  registerChannelHandlers(router, store, new ChannelTicketBridge(dir, store, error => { throw error }))
  path = join(store.dir, 'read-state.json')
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'channel-read-state-'))
  now = new Date('2026-01-02T12:00:00Z')
  open()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const call = <M extends WrenyardMethod>(method: M, params?: MethodParams<M>, context?: { actor: string }) =>
  router.invoke(method, params, context) as Promise<MethodResult<M>>
const list = async (includeDecisions = false) => (await call('channel.list', { includeDecisions })).unreadChannelIds
const mark = (channelId: string) => call('channel.read.mark', { channelId })
const messageCursor = ({ id, createdAt }: { id: string; createdAt: string }) => ({ messageId: id, createdAt })
async function projectChannel() {
  await store.reconcileProjectChannels(['design'])
  return (await store.getChannelByRootProject('design'))!
}

it('CUR_1a baselines legacy channels through their latest root or thread message', async () => {
  const first = await projectChannel()
  const second = await store.createChannel({ name: 'planning', ownerBotId: bot.authorId })
  const parent = await store.postMessage({ channelId: first.id, ...bot, text: 'Old root' })
  const reply = await store.replyInThread({ channelId: first.id, threadRootId: parent.id, ...bot, text: 'Old reply' })
  const latest = await store.postMessage({ channelId: second.id, ...user, text: 'Old user message' })
  rmSync(path)
  open()

  expect(await list()).toEqual([])
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, cursors: {
    [first.id]: messageCursor(reply), [second.id]: messageCursor(latest),
  } })
})

it.each(['Bot root message', 'Bot thread reply', 'system ticket card', 'Owner Bot decision card'] as const)(
  'CUR_1b reports a new %s as unread with or without decisions', async kind => {
    const { id: channelId } = await projectChannel()
    const parent = await store.postMessage({ channelId, ...user, text: 'Review the layout' })
    await mark(channelId)
    switch (kind) {
      case 'Bot root message':
        await call('channel.message.post', { channelId, ...bot, text: 'The layout is ready' }); break
      case 'Bot thread reply':
        await call('channel.thread.reply', { channelId, threadRootId: parent.id, ...bot, text: 'The layout is ready' }); break
      case 'system ticket card':
        await call('channel.card.post', { channelId, authorId: 'ticket-board', authorKind: 'system', card: ticket }); break
      case 'Owner Bot decision card':
        await call('channel.card.post', { channelId, ...bot, card: decision }); break
    }
    expect(await list()).toEqual([channelId])
    expect(await list(true)).toEqual([channelId])
  },
)

it('CUR_1c leaves user roots and replies read, without clearing prior unread messages', async () => {
  const { id: channelId } = await projectChannel()
  const { message: parent } = await call('channel.message.post', { channelId, ...user, text: 'My message' })
  await call('channel.thread.reply', { channelId, threadRootId: parent.id, ...user, text: 'My reply' })
  expect(await list()).toEqual([])
  await call('channel.thread.reply', { channelId, threadRootId: parent.id, ...bot, text: 'Bot reply' })
  await call('channel.message.post', { channelId, ...user, text: 'Another user message' })
  expect(await list()).toEqual([channelId])
})

it('CUR_1d persists the cursor across restart and reports a later Bot message as unread', async () => {
  const { id: channelId } = await projectChannel()
  await call('channel.message.post', { channelId, ...bot, text: 'Bot message' })
  const { message } = await call('channel.message.post', { channelId, ...user, text: 'More context' })
  expect(await list()).toEqual([channelId])
  expect(await mark(channelId)).toEqual({ channelId, cursor: messageCursor(message) })
  expect(await list()).toEqual([])
  open()
  expect(await list()).toEqual([])
  await call('channel.message.post', { channelId, ...bot, text: 'Another Bot message' })
  expect(await list()).toEqual([channelId])
})

it('CUR_1e keeps a processed decision read, including after reloading the resolution event', async () => {
  const { id: channelId } = await projectChannel()
  const { message } = await call('channel.card.post', { channelId, ...bot, card: decision })
  await mark(channelId)
  const result = await call('channel.card.action', { channelId, messageId: message.id, action: 'resolve_decision', optionId: 'accept', reply: 'Approved' })
  expect(result.card).toMatchObject({ resolvedOptionId: 'accept' })
  expect(await list(true)).toEqual([])
  open()
  expect(await list(true)).toEqual([])
})

it('CUR_1f leaves disk untouched for duplicate reads and reports missing and empty channels', async () => {
  const { id: channelId } = await projectChannel()
  await expect(mark('missing')).rejects.toMatchObject({ data: { code: 'channel_not_found' } })
  expect(await mark(channelId)).toEqual({ channelId, cursor: null })
  expect(existsSync(path)).toBe(false)

  const { message } = await call('channel.message.post', { channelId, ...bot, text: 'Bot message' })
  const result = { channelId, cursor: messageCursor(message) }
  expect(await mark(channelId)).toEqual(result)
  utimesSync(path, 1000, 1000)
  const before = readFileSync(path, 'utf8')
  expect(await mark(channelId)).toEqual(result)
  expect(readFileSync(path, 'utf8')).toBe(before)
  expect(statSync(path).mtimeMs).toBe(1_000_000)
})

it('CUR_1f uses append order when the clock moves backward and preserves a missing cursor until a newer timestamp arrives', async () => {
  const { id: channelId } = await projectChannel()
  const { message: first } = await call('channel.message.post', { channelId, ...bot, text: 'First message' })
  await mark(channelId)
  now = new Date('2026-01-01T12:00:00Z')
  const { message: second } = await call('channel.message.post', { channelId, ...bot, text: 'Second message' })
  expect(await list()).toEqual([channelId])
  expect(await mark(channelId)).toEqual({ channelId, cursor: messageCursor(second) })
  now = new Date('2026-01-03T12:00:00Z')
  const { message: third } = await call('channel.message.post', { channelId, ...bot, text: 'Third message' })
  await mark(channelId)
  writeFileSync(join(store.dir, 'messages', `${channelId}.jsonl`), `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`)
  open()
  expect(await list()).toEqual([])
  expect(await mark(channelId)).toEqual({ channelId, cursor: messageCursor(third) })
  now = new Date('2026-01-04T12:00:00Z')
  await call('channel.message.post', { channelId, ...bot, text: 'New message after truncation' })
  expect(await list()).toEqual([channelId])
})

it('CUR_1g keeps a new channel’s first Bot message unread', async () => {
  expect(await list()).toEqual([])
  const { id: channelId } = await projectChannel()
  await call('channel.message.post', { channelId, ...bot, text: 'First Bot message' })
  expect(await list()).toEqual([channelId])
})

it('CUR_1g rebuilds corrupt state before accepting the first new message', async () => {
  const { id: channelId } = await projectChannel()
  const { message } = await call('channel.message.post', { channelId, ...bot, text: 'Old Bot message' })
  writeFileSync(path, '{broken json')
  open()
  await call('channel.message.post', { channelId, ...bot, text: 'New Bot message' })
  expect(await list()).toEqual([channelId])
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, cursors: { [channelId]: messageCursor(message) } })
})

it.each(['bot:design-bot', 'worker:example'])('CUR_1h rejects read marks from %s', async actor => {
  const { id: channelId } = await projectChannel()
  await call('channel.message.post', { channelId, ...bot, text: 'Unread message' })
  await expect(call('channel.read.mark', { channelId }, { actor })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
  expect(await list()).toEqual([channelId])
})
