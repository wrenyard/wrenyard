import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ChannelMessage, ChannelRecord } from '../../packages/protocol/src/channel.ts'
import type { SessionEventsResult } from '../../packages/protocol/src/session/index.ts'
import { createJsonlPersistence } from '../../packages/session/session-jsonl/src/index.ts'
import { createBotDirectory } from '../../apps/daemon/lib/daemon/services/bot-agents/config.mts'
import type { TicketSessionRef } from '../../apps/daemon/lib/core/ticket/types.mts'
import { prepareLivePi } from './_live-pi.ts'
import { Sandbox } from './_sandbox.ts'

// V2 packaging spec. The live case uses a real Pi executable and an explicitly
// supplied Magpie models.json. All sessions, bot tools and IPC belong to the sandbox.
const liveModels = process.env.WRENYARD_V2_PI_MODELS
let box: Sandbox
afterEach(async () => { await box?.dispose() }, 50_000)

async function start(modelsFile?: string) {
  box = new Sandbox()
  const live = modelsFile && await prepareLivePi(modelsFile, box.env.PI_CODING_AGENT_DIR)
  const slot = { model: live ? live.model : 'unconfigured-test-model', reasoningEffort: 'low' }
  await box.init({ models: { default: slot }, ...(live ? { endpoint: live.endpoint } : {}) }, { realPi: Boolean(live) })
  await mkdir(join(box.workspace, 'bots'))
  await createBotDirectory(join(box.workspace, 'bots', 'owner'), { name: 'Owner', body: 'Respond directly to the user.' })
  await box.start()
  const { channel } = await box.rpc<{ channel: ChannelRecord }>('channel.create', { name: 'planning', ownerBotId: 'owner' })
  return channel.id
}

async function startTicketSession(channelId: string, threadRootId?: string) {
  const { key } = await box.json('ticket', 'create', '--title', 'Review the reference', '--source-channel', channelId,
    ...(threadRootId ? ['--source-thread', threadRootId] : []))
  const messages = threadRootId
    ? (await box.rpc<{ replies: ChannelMessage[] }>('channel.thread.list', { channelId, threadRootId })).replies
    : (await box.rpc<{ messages: ChannelMessage[] }>('channel.message.list', { channelId })).messages
  expect(messages).toContainEqual(expect.objectContaining({ cards: [expect.objectContaining({ kind: 'ticket', ticketKey: key })] }))
  await expect(box.rpc('ticket.session.start', { key, message: 'Start early' })).rejects.toThrow()
  await box.rpc('ticket.transition', { key, to: 'in_progress' })
  const { sessionId } = await box.rpc<TicketSessionRef>('ticket.session.start', { key, message: `Confirm ticket ${key} by including its key in your answer.` })
  return { key, sessionId }
}

function sessionList(key: string) { return box.rpc<TicketSessionRef[]>('ticket.session.list', { key }) }

it('records failed Pi turns on a linked ticket and channel when the configured provider is unavailable', async () => {
  const channelId = await start()
  const { key, sessionId } = await startTicketSession(channelId)
  await expect.poll(() => sessionList(key), { timeout: 30_000 }).toMatchObject([{ sessionId, status: 'failed' }])
  await box.rpc('channel.message.post', { channelId, authorId: 'user', authorKind: 'user', text: 'Review the export scope.' })
  await expect.poll(() => box.rpc('agent.list'), { timeout: 30_000 }).toMatchObject({ bots: [expect.objectContaining({ id: 'owner', error: expect.any(String) })] })
  await expect(box.rpc('ticket.session.events', { key, sessionId: randomUUID() })).rejects.toThrow()
  expect(execFileSync(process.execPath, ['tools/check-architecture.mjs'], { encoding: 'utf8' })).toContain('0 isolation violations')
}, 90_000)

// Missing-model acceptance includes existing ledgers with an automatic model choice.
it('requires current configuration for automatic model selection and accepts an explicit model', async () => {
  box = new Sandbox()
  await box.init({ models: {} })
  const sessionId = randomUUID()
  const chosen = { provider: 'codex', model: 'gpt-6.2-astra' }
  const ledger = createJsonlPersistence({ workspaceRoot: box.workspace, stateRoot: box.env.WRENYARD_STATE_HOME })
  try {
    const session = await ledger.create(sessionId, [
      { type: 'turn.started', turn: 1, id: 't1', text: 'Earlier turn', model: { ...chosen, autoSelected: true } },
      { type: 'turn.finished', turn: 1, id: 't1', status: 'completed' },
    ])
    await session.close()
  } finally { await ledger.close() }
  // A model-selection contract must have Pi capacity even when other suites saturate the host.
  await box.start(['--import', 'tsx', fileURLToPath(new URL('../../apps/daemon/tests/daemon-resource-fixture.mts', import.meta.url))])
  await expect(box.rpc('session.send', { sessionId, text: 'Use auto', model: { auto: true } })).rejects.toMatchObject({
    message: expect.stringContaining('Configure models.default.'), data: { code: 'model_not_configured' },
  })
  const { turn } = await box.rpc<{ turn: number }>('session.send', { sessionId, text: 'Use explicit model', model: chosen })
  await expect.poll(async () => (await box.rpc<SessionEventsResult>('session.events', { sessionId, afterSeq: 0 })).events)
    .toContainEqual(expect.objectContaining({ type: 'turn.finished', turn, status: 'completed' }))
  expect(box.piRecords()).toHaveLength(1)
  expect(box.piRecords()[0].argv).toContain('codex/gpt-6.2-astra')
}, 50_000)

it.runIf(liveModels)('delivers the owner reply and completes the linked ticket session through Pi over IPC', async () => {
  const channelId = await start(liveModels)
  const reference = randomUUID()
  const { message } = await box.rpc<{ message: ChannelMessage }>('channel.message.post', { channelId, authorId: 'user', authorKind: 'user',
    text: `Please acknowledge reference ${reference}. Include the full reference in your reply.` })
  const { key, sessionId } = await startTicketSession(channelId, message.id)
  await expect.poll(async () => (await box.rpc<{ messages: ChannelMessage[] }>('channel.message.list', { channelId })).messages,
    { timeout: 120_000, interval: 500 }).toContainEqual(expect.objectContaining({ authorKind: 'bot', authorId: 'owner', text: expect.stringContaining(reference) }))
  await expect.poll(() => sessionList(key), { timeout: 120_000, interval: 500 }).toMatchObject([{ sessionId, status: 'completed', piSessionId: expect.any(String) }])
  const { events } = await box.rpc<{ events: unknown[] }>('ticket.session.events', { key, sessionId })
  expect(events).toContainEqual(expect.objectContaining({ type: 'message_end', message: expect.objectContaining({ role: 'assistant',
    content: expect.arrayContaining([expect.objectContaining({ type: 'text', text: expect.stringContaining(key) })]) }) }))
}, 520_000)
