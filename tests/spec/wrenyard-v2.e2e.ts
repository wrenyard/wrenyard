import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ChannelRecord } from '../../packages/protocol/src/channel.ts'
import type { SessionEventsResult } from '../../packages/protocol/src/session/index.ts'
import { createJsonlPersistence } from '../../packages/session/session-jsonl/src/index.ts'
import { createBotDirectory } from '../../apps/daemon/lib/daemon/services/bot-agents/config.mts'
import type { TicketSessionRef } from '../../apps/daemon/lib/core/ticket/types.mts'
import { Sandbox, closeServer, listen } from './_sandbox.ts'

let box: Sandbox
const daemon = ['--import', 'tsx', fileURLToPath(new URL('../../apps/daemon/tests/daemon-resource-fixture.mts', import.meta.url))]
afterEach(async () => { await box?.dispose() }, 50_000)

async function start(model: string, extra = {}) {
  box = new Sandbox()
  await box.init({ models: { default: { model, reasoningEffort: 'low' } }, ...extra })
  await mkdir(join(box.workspace, 'bots'))
  await createBotDirectory(join(box.workspace, 'bots', 'owner'), { name: 'Owner', body: 'Respond directly to the user.' })
  await box.start(daemon)
  const { channel } = await box.rpc<{ channel: ChannelRecord }>('channel.create', { name: 'planning', ownerBotId: 'owner' })
  return channel.id
}

async function startTicketSession(channelId: string) {
  const { key } = await box.json('ticket', 'create', '--title', 'Review the reference', '--source-channel', channelId)
  expect(await box.rpc('ticket.get', { key })).toMatchObject({ sourceChannelId: channelId })
  await expect(box.rpc('ticket.session.start', { key, message: 'Start early' })).rejects.toThrow()
  await box.rpc('ticket.transition', { key, to: 'in_progress' })
  const { sessionId } = await box.rpc<TicketSessionRef>('ticket.session.start', { key, message: `Confirm ticket ${key}.` })
  return { key, sessionId }
}

function sessionList(key: string) { return box.rpc<TicketSessionRef[]>('ticket.session.list', { key }) }

it('records failed Pi turns on a linked ticket and channel when the configured provider is unavailable', async () => {
  const channelId = await start('fail-early/unavailable')
  const { key, sessionId } = await startTicketSession(channelId)
  await expect.poll(() => sessionList(key), { timeout: 10_000 }).toMatchObject([{ sessionId, status: 'failed' }])
  await box.rpc('channel.message.post', { channelId, authorId: 'user', authorKind: 'user', text: 'Review the export scope.' })
  await expect.poll(() => box.rpc('agent.list'), { timeout: 10_000 }).toMatchObject({ bots: [expect.objectContaining({ id: 'owner', error: expect.any(String) })] })
  await expect(box.rpc('ticket.session.events', { key, sessionId: randomUUID() })).rejects.toThrow()
}, 30_000)

it('uses the local Pi default for auto and admits explicit provider-local group IDs over IPC', async () => {
  box = new Sandbox()
  await box.init({ models: {} })
  await mkdir(box.env.PI_CODING_AGENT_DIR, { recursive: true })
  await writeFile(join(box.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({ defaultProvider: 'openai-codex', defaultModel: 'gpt-6.2-sol' }))
  const sessionId = randomUUID()
  const chosen = { provider: 'magpie', model: 'group/worker' }
  const ledger = createJsonlPersistence({ workspaceRoot: box.workspace, stateRoot: box.env.WRENYARD_STATE_HOME })
  try {
    const session = await ledger.create(sessionId, [
      { type: 'turn.started', turn: 1, id: 't1', text: 'Earlier turn', model: { ...chosen, autoSelected: true } },
      { type: 'turn.finished', turn: 1, id: 't1', status: 'completed' },
    ])
    await session.close()
  } finally { await ledger.close() }
  await box.start(daemon)
  for (const model of [{ auto: true }, chosen]) {
    const { turn } = await box.rpc<{ turn: number }>('session.send', { sessionId, text: 'Use local Pi', model })
    const events = async () => (await box.rpc<SessionEventsResult>('session.events', { sessionId, afterSeq: 0 })).events
    await expect.poll(events, { timeout: 10_000 }).toContainEqual(expect.objectContaining({ type: 'turn.finished', turn, status: 'completed' }))
    expect((await events()).find(event => event.type === 'turn.started' && event.turn === turn)).toMatchObject({
      model: 'auto' in model ? { provider: 'openai-codex', model: 'gpt-6.2-sol', autoSelected: true } : chosen,
    })
  }
  expect(await box.rpc('session.context.inspect', { sessionId, model: 'group/worker' })).toMatchObject({ model: { contextWindow: 200_000, maxOutputTokens: 32_000 } })
  const records = box.piRecords()
  expect(records).toHaveLength(3)
  expect(records[0].argv).toEqual(['--list-models'])
  expect(records[1].argv).not.toContain('--model')
  expect(records[2].argv).toContain('magpie/group/worker')
  for (const record of records) {
    expect(record).toMatchObject({ agentDir: box.env.PI_CODING_AGENT_DIR, gatewayToken: false })
    expect(record.argv).not.toContain('--provider')
  }
  expect(existsSync(join(box.env.WRENYARD_STATE_HOME, 'sessions', sessionId, 'agent'))).toBe(false)
}, 30_000)

it('ignores a historical endpoint at startup, completes a ticket and never contacts the old server', async () => {
  const requests: string[] = []
  const server = createServer((req, res) => { requests.push(req.url ?? ''); res.writeHead(410).end() })
  const endpoint = { url: `http://127.0.0.1:${await listen(server)}/v1`, token: 'retired-credential' }
  try {
    const channelId = await start('group/worker', { endpoint })
    expect(await box.rpc('config.models.get')).toMatchObject({ piReady: true })
    const { key, sessionId } = await startTicketSession(channelId)
    await expect.poll(() => sessionList(key), { timeout: 10_000 }).toMatchObject([{ sessionId, status: 'completed', model: 'pi:group/worker', piSessionId: expect.any(String) }])
    const { events } = await box.rpc<{ events: unknown[] }>('ticket.session.events', { key, sessionId })
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn.finished', finalText: 'hello from group/worker' }))
    await box.rpc('agent.wake', { id: 'owner', text: 'Confirm the route.' })
    const botEvents = async () => (await box.rpc<SessionEventsResult>('agent.events', { id: 'owner', afterSeq: 0 })).events
    await expect.poll(botEvents, { timeout: 10_000 }).toContainEqual(expect.objectContaining({ type: 'turn.finished', status: 'completed' }))
    expect((await botEvents())[0]).toMatchObject({ type: 'turn.started', model: { provider: 'pi', model: 'group/worker' } })
    const log = await readFile(join(box.env.WRENYARD_STATE_HOME, 'logs', 'daemon.log'), 'utf8')
    expect(log.match(/warn: endpoint is deprecated/g)).toHaveLength(1)
    expect(log).not.toContain(endpoint.token)
    expect(JSON.parse(await readFile(box.config, 'utf8')).endpoint).toEqual(endpoint)
    expect(box.piRecords().some(record => record.argv.includes('group/worker'))).toBe(true)
    expect(requests).toEqual([])
  } finally { await closeServer(server) }
}, 30_000)
