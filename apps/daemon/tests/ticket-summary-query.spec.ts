// Source: on-demand ticket loading spec, Web summary and delta protocol.
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { fixedBudget } from './resource-fixtures.ts'

let workspace: string
let rpc: RpcRouter
let runtime: PiRuntimeService
let service: TicketRouterService
let channels: ChannelStore
const errors: unknown[] = []
const boardEvents: (string | undefined)[] = []
let unsubscribe: () => void

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'ticket-summaries-'))
  const stateRoot = join(workspace, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, envName: 'alpha' }, { configDir: workspace })
  runtime = new PiRuntimeService({ readConfig })
  channels = new ChannelStore({ workspaceRoot: workspace, stateRoot, envName: () => 'alpha' })
  const bridge = new ChannelTicketBridge(workspace, channels, error => errors.push(error))
  service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime, bridge)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, readConfig)
  registerChannelHandlers(rpc, channels, bridge)
  unsubscribe = getWrenyardEventBus().subscribe({ handle(event) {
    if (event.kind === 'ticket.board_changed' && event.data?.workspace === workspace) boardEvents.push(event.data.key as string | undefined)
  } })
})

afterEach(async () => {
  unsubscribe()
  await service.stop()
  await rm(workspace, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  boardEvents.length = 0
  expect(errors.splice(0)).toEqual([])
})

function call<M extends WrenyardMethod>(method: M, params: MethodParams<M>) {
  return rpc.invoke(method, params) as Promise<MethodResult<M>>
}

it('returns a bounded summary for a long review and sends only changed rows and removals to an older revision', async () => {
  const long = 'Detailed review findings. '.repeat(2500)
  const a = await call('ticket.create', { title: 'Review export', project: 'demo', description: long })
  const b = await call('ticket.create', { title: 'Remove import' })
  const sha = 'a'.repeat(40)
  TicketBoard.run(workspace, false, board => {
    board.claim(a.key, { todo_id: '1234abcd', worktree_id: '1234abcd', branch: 'wrenyard/sample' })
    board.handoff(a.key, sha)
    board.recordReview(a.key, sha, reviewIntentHash(board.view(a.key)), {
      whatChanged: long, whatVerified: long, reason: long, decisionNeeded: true,
    }, [])
    board.addSession(a.key, { kind: 'reviewer', sessionId: 'review-session', model: 'test/model' }, 'local')
  })
  service.start(() => false, error => errors.push(error))
  const initial = await call('ticket.summaries', {})
  expect(initial.rows?.map(row => row.key)).toEqual([a.key, b.key])
  expect(initial.rows?.[0]).toMatchObject({ activeSessions: 1, activeKind: 'agent', reviewNeeded: true, title: 'Review export' })
  expect(initial.rows?.[1]).not.toHaveProperty('activeKind')
  const [legacy] = await call('ticket.list', {})
  const detail = await call('ticket.get', { key: a.key })
  expect(detail.description.startsWith('Detailed review findings.')).toBe(true)
  expect(detail.description.length).toBeGreaterThan(50_000)
  expect(detail.meta?.review_summary?.whatChanged).toContain('Detailed review findings.')
  expect(legacy.meta?.review_summary?.whatChanged.length).toBeGreaterThan(50_000)
  const wire = JSON.stringify(initial)
  expect(Buffer.byteLength(wire)).toBeLessThan(1000)
  expect(wire).not.toMatch(/review_summary|review-session|spec_tests|comments|history|Detailed review findings/)
  expect(await call('ticket.summaries', { revision: initial.revision })).toEqual({ revision: initial.revision })

  await call('ticket.update', { key: a.key, title: 'Export review revised' })
  await call('ticket.session.update', { key: a.key, sessionId: 'review-session', status: 'completed' })
  await unlink(join(workspace, 'tickets', `${b.key}.json`))
  await vi.waitFor(() => expect(boardEvents).toEqual(expect.arrayContaining([a.key, b.key])))
  const updated = await call('ticket.summaries', { revision: initial.revision })
  expect(updated).toMatchObject({ rows: [{ key: a.key, title: 'Export review revised', activeSessions: 0 }], removed: [b.key] })
  expect(await call('ticket.summaries', { revision: updated.revision })).toEqual({ revision: updated.revision })
  expect(await call('ticket.summaries', { revision: 'expired:1' })).toEqual({ revision: updated.revision, rows: updated.rows })
  const scoped = await call('ticket.summaries', { keys: [b.key, a.key.toLowerCase()], revision: updated.revision })
  expect(scoped).toMatchObject({ rows: [{ key: a.key }] })
  expect(scoped).not.toHaveProperty('removed')
  expect(scoped.revision).not.toBe(updated.revision)
})

it('applies host ownership and reflects a channel decision resolving without a ticket write', async () => {
  await channels.reconcileProjectChannels(['demo'])
  const channel = (await channels.getChannelByRootProject('demo'))!
  const owned = await call('ticket.create', { project: 'demo', title: 'Pick output', env: 'alpha' })
  const foreign = await call('ticket.create', { project: 'demo', title: 'Foreign', env: 'beta' })
  const { message } = await call('channel.card.post', { channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
    card: { kind: 'decision', decisionId: 'output', ticketKey: owned.key, prompt: 'Pick output', options: [{ id: 'csv', label: 'CSV' }] } })
  const ownedOnly = await call('ticket.summaries', { ownerOnly: true, scope: 'workspace' })
  expect(ownedOnly.rows?.map(row => row.key)).toEqual([owned.key])
  expect((await call('ticket.summaries', { keys: [foreign.key] })).rows).toMatchObject([{ key: foreign.key, inboxVisible: false }])
  const attention = await call('ticket.summaries', { attentionOnly: true })
  expect(attention.rows).toMatchObject([{ key: owned.key, reviewNeeded: true, decision: { channelId: channel.id, messageId: message.id, cardIndex: 0 } }])
  const before = (await call('ticket.get', { key: owned.key })).updated_at
  await call('channel.card.action', { channelId: channel.id, messageId: message.id, optionId: 'csv', action: 'resolve_decision' })
  expect((await call('ticket.get', { key: owned.key })).updated_at).toBe(before)
  expect(await call('ticket.summaries', { attentionOnly: true, revision: attention.revision })).toMatchObject({ rows: [], removed: [owned.key] })
})

it('includes the ticket Bot in summary deltas only while it is typing', async () => {
  const { key } = await call('ticket.create', { title: 'Review totals' })
  const idle = await call('ticket.summaries', {})
  let release!: () => void
  const reply = new Promise<void>(resolve => { release = resolve })
  vi.spyOn(runtime, 'launch').mockImplementation(async (spec, options) => {
    await reply
    options?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0, record: { type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Totals checked' }] } } })
    return { runId: spec.runId, pid: 0, model: 'test/model', subscribe: () => () => {}, kill: async () => {}, wait: async () => ({
      exitCode: 0, model: 'test/model', reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false,
    }) }
  })
  const answer = call('ticket.chat.send', { key, message: 'Check the totals' })
  try {
    await vi.waitFor(() => expect(service.chat?.isTyping(key)).toBe(true))
    const typing = await call('ticket.summaries', { revision: idle.revision })
    expect(typing.rows).toMatchObject([{ key, activeKind: 'bot', activeSessions: 0 }])
    release()
    await answer
    const finished = await call('ticket.summaries', { revision: typing.revision })
    expect(finished.rows).toMatchObject([{ key }])
    expect(finished.rows?.[0]).not.toHaveProperty('activeKind')
  } finally { release() }
})

// Source: work queue recent completion spec.
it('reports the last entry into done as the completion time of a summary row', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const done = await call('ticket.create', { title: 'Delivered export' })
  const open = await call('ticket.create', { title: 'Open export' })
  const row = async (key: string) => (await call('ticket.summaries', { keys: [key] })).rows?.[0]
  vi.setSystemTime(new Date('2026-06-01T08:00:00Z'))
  await call('ticket.transition', { key: done.key, to: 'in_progress' })
  await call('ticket.transition', { key: done.key, to: 'done' })
  expect(await row(done.key)).toMatchObject({ status: 'done', completed_at: '2026-06-01T08:00:00.000Z' })
  expect(await row(open.key)).not.toHaveProperty('completed_at')
  vi.setSystemTime(new Date('2026-06-01T09:00:00Z'))
  await call('ticket.reopen', { key: done.key, to: 'todo' })
  expect(await row(done.key)).not.toHaveProperty('completed_at')
  vi.setSystemTime(new Date('2026-06-01T10:00:00Z'))
  await call('ticket.transition', { key: done.key, to: 'in_progress' })
  await call('ticket.transition', { key: done.key, to: 'done' })
  expect(await row(done.key)).toMatchObject({ completed_at: '2026-06-01T10:00:00.000Z' })
})
