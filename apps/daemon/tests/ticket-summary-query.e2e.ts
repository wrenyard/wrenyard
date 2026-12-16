// L3 half of ticket-summary-query.spec.ts: these tests start real child processes (ps). The in-process cases stay in
// ticket-summary-query.spec.ts. docs/development.md describes the test tiers.
// Source: on-demand ticket loading spec, Web summary and delta protocol.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TicketBoard } from '../lib/core/ticket/store.mts'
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

// Source: work queue status spec, sections 3.2 and 5.
it('reports live CI ahead of a running Worker and restores the Worker when the check ends', async () => {
  const command = 'pnpm check'
  const { key } = await call('ticket.create', { title: 'Verify totals', project: 'demo', spec_tests: [
    { feature: 'Export', rule: 'Totals', example: 'Check sums', command, kind: 'example', status: 'pending' },
  ] })
  const id = '1234abcd'
  const branch = 'wrenyard/sample'
  TicketBoard.run(workspace, false, board => {
    board.claim(key, { todo_id: id, worktree_id: id, branch })
    board.addSession(key, { kind: 'worker', sessionId: 'worker-session', model: 'test/model' }, 'local')
  })
  const worker = await call('ticket.summaries', {})
  expect(worker.rows).toMatchObject([{ activeKind: 'agent', activeSessions: 1 }])
  const now = new Date().toISOString()
  const state = service.engine.state
  state.writeTodo({ id, ticket_key: key, project: 'demo', status: 'verifying', attempt: 1, worktree_id: id, worktree_path: workspace,
    branch, base_sha: 'a'.repeat(40), candidate_commit: null, verified_commit: null, merged_commit: null, error: null, blocked_reason: null,
    created_at: now, updated_at: now, worker: { client: 'pi', model: 'test/model', reasoning_effort: 'low', pid: null,
      started_at: now, finished_at: null, exit_code: null, result_file: join(workspace, 'result.json') },
    ci_progress: { owner: { pid: process.pid, started_at: '' }, phase: 'handoff', index: 0, item: { source: 'ticket', command }, started_at: now } })
  const ci = await call('ticket.summaries', { revision: worker.revision })
  expect(ci.rows).toMatchObject([{ key, activeKind: 'ci', activeSessions: 1 }])
  await state.writeCiProgress(state.readTodo(id))
  expect((await call('ticket.summaries', { revision: ci.revision })).rows).toMatchObject([{ key, activeKind: 'agent' }])
})
