// Source: 2026-12-09 unified peer view and layered transport spec, section 4.6. The activity read cursor is a node's
// own runtime state, isolated per workspace and never written into the workspace: a mark is merged idempotently and
// announced on the event stream, so the connected browsers drop their unread dots.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ActivityReadState } from '@wrenyard/protocol/daemon'
import { workspaceHash } from '@wrenyard/paths'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardEvent } from '../lib/events/event-types.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

const at = (minute: number) => new Date(`2026-01-09T10:${String(minute).padStart(2, '0')}:00Z`).toISOString()
let root: string
let workspace: string
let stateRoot: string
let budget: Awaited<ReturnType<typeof fixedBudget>>
const opened: { service: TicketRouterService; runtime: PiRuntimeService; rpc: RpcRouter }[] = []

const cursorFile = (ws = workspace) => join(stateRoot, 'activity', workspaceHash(ws), 'read-state.json')

/** One daemon workspace binding, as the daemon opens it; every binding shares the device state root. */
function open(ws: string) {
  const config = () => normalizeWrenyardServiceConfig({ envName: 'Studio', workspace: { root: ws } }, { configDir: ws })
  const runtime = new PiRuntimeService({ readConfig: config })
  const service = new TicketRouterService(ws, config, budget, runtime)
  const rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, config)
  const binding = { service, runtime, rpc }
  opened.push(binding)
  return binding
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'activity-read-'))
  stateRoot = join(root, 'state')
  workspace = join(root, 'workspace')
  mkdirSync(workspace)
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  budget = await fixedBudget()
})
afterEach(async () => {
  for (const { service, runtime } of opened) {
    await service.stop()
    await runtime.shutdown()
  }
  opened.length = 0
  budget.close()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it('merges marks idempotently: the later cutoff and the union of the read ids apply', async () => {
  const { rpc } = open(workspace)
  const mark = (params: { lastReadAt?: string; readIds?: string[] }) => rpc.invoke('ticket.activity.markRead', params) as Promise<ActivityReadState>
  expect(await mark({ lastReadAt: at(30), readIds: ['TKT-1:review:a'] })).toEqual({ lastReadAt: at(30), readIds: ['TKT-1:review:a'] })
  // An older cutoff never moves the cursor back; its read ids still join.
  expect(await mark({ lastReadAt: at(10), readIds: ['TKT-2:h1'] })).toEqual({ lastReadAt: at(30), readIds: ['TKT-1:review:a', 'TKT-2:h1'] })

  utimesSync(cursorFile(), 1, 1)
  const stored = readFileSync(cursorFile(), 'utf8')
  // The same marks again add nothing and leave the file untouched.
  expect(await mark({ lastReadAt: at(30), readIds: ['TKT-2:h1', 'TKT-1:review:a'] })).toEqual({ lastReadAt: at(30), readIds: ['TKT-1:review:a', 'TKT-2:h1'] })
  expect(await mark({})).toEqual({ lastReadAt: at(30), readIds: ['TKT-1:review:a', 'TKT-2:h1'] })
  expect(readFileSync(cursorFile(), 'utf8')).toBe(stored)
  expect(statSync(cursorFile()).mtimeMs).toBe(1000)

  // A cursor keeps at most its limit of read ids; the newest acknowledgements win.
  const many = Array.from({ length: 200 }, (_, index) => `NEW-${index}:h1`)
  expect((await mark({ readIds: many })).readIds).toEqual(many)
})

it('announces a changed cursor on the event stream and stays quiet for a mark that adds nothing', async () => {
  const { rpc } = open(workspace)
  const events: WrenyardEvent[] = []
  const unsubscribe = getWrenyardEventBus().subscribe({ handle: event => { events.push(event) } })
  try {
    await rpc.invoke('ticket.activity.markRead', { lastReadAt: at(30) })
    await rpc.invoke('ticket.activity.markRead', { lastReadAt: at(30), readIds: [] })
    await rpc.invoke('ticket.activity', {})
  } finally { unsubscribe() }
  expect(events.map(event => [event.kind, event.data?.workspace])).toEqual([['ticket.activity_read', workspace]])
})

it('rejects a cutoff that is not a timestamp and every mark from an agent', async () => {
  const { rpc } = open(workspace)
  await expect(rpc.invoke('ticket.activity.markRead', { lastReadAt: 'yesterday' })).rejects.toMatchObject({ data: { details: expect.arrayContaining([expect.stringContaining('lastReadAt')]) } })
  await expect(rpc.invoke('ticket.activity.markRead', { lastReadAt: '2026-13-45T00:00:00Z' })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
  await expect(rpc.invoke('ticket.activity.markRead', { readIds: ['TKT-1:h1'] }, { actor: 'worker:example' })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
  await expect(rpc.invoke('ticket.activity.markRead', { readIds: ['TKT-1:h1'] }, { actor: 'bot:design-bot' })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
  expect(existsSync(cursorFile())).toBe(false)
})
