// L3 half of activity-read-state.spec.ts: these tests start real child processes (git). The in-process cases stay in
// activity-read-state.spec.ts. docs/development.md describes the test tiers.
// Source: 2026-12-09 unified peer view and layered transport spec, section 4.6. The activity read cursor is a node's
// own runtime state, isolated per workspace and never written into the workspace: a mark is merged idempotently and
// announced on the event stream, so the connected browsers drop their unread dots.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ActivityReadState, TicketActivityResult } from '@wrenyard/protocol/daemon'
import { workspaceHash } from '@wrenyard/paths'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { ActivityReadStateStore } from '../lib/daemon/services/activity-read-state.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { commit, git } from './worktree-git-fixture.ts'

const at = (minute: number) => new Date(`2026-01-09T10:${String(minute).padStart(2, '0')}:00Z`).toISOString()
const NOTHING_READ: ActivityReadState = { lastReadAt: new Date(0).toISOString(), readIds: [] }
let root: string
let workspace: string
let stateRoot: string
let budget: Awaited<ReturnType<typeof fixedBudget>>
const opened: { service: TicketRouterService; runtime: AgentExecutor; rpc: RpcRouter }[] = []

const cursorFile = (ws = workspace) => join(stateRoot, 'activity', workspaceHash(ws), 'read-state.json')

/** One daemon workspace binding, as the daemon opens it; every binding shares the device state root. */
function open(ws: string) {
  const config = () => normalizeWrenyardServiceConfig({ envName: 'Studio', workspace: { root: ws } }, { configDir: ws })
  const runtime = new AgentExecutor({ readConfig: config })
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

it('keeps the read cursor in the device state directory, isolated per workspace and out of the workspace', async () => {
  const { rpc } = open(workspace)
  git(workspace, 'init', '-qb', 'main')
  git(workspace, 'config', 'user.name', 'Fixture')
  git(workspace, 'config', 'user.email', 'noreply@github.com')
  const { key } = await rpc.invoke('ticket.create', { title: 'Release', type: 'epic', status: 'todo' }) as { key: string }
  await rpc.invoke('ticket.transition', { key, to: 'in_progress' })
  await rpc.invoke('ticket.close', { key })
  const head = commit(workspace, 'chore: tickets', 'tickets')
  expect(git(workspace, 'status', '--porcelain', '--untracked-files=all')).toBe('')

  // The list carries the cursor; reading one creates no file.
  const listed = await rpc.invoke('ticket.activity', {}) as TicketActivityResult
  expect(listed.items.map(item => item.kind)).toEqual(['done'])
  expect(listed.readState).toEqual(NOTHING_READ)
  expect(existsSync(cursorFile())).toBe(false)

  const marked = await rpc.invoke('ticket.activity.markRead', { lastReadAt: at(30), readIds: [listed.items[0]!.id] }) as ActivityReadState
  expect(marked).toEqual({ lastReadAt: at(30), readIds: [listed.items[0]!.id] })
  expect(JSON.parse(readFileSync(cursorFile(), 'utf8'))).toEqual({ version: 1, ...marked })
  expect(await new ActivityReadStateStore({ stateRoot, workspaceRoot: workspace }).read()).toEqual(marked)
  expect((await rpc.invoke('ticket.activity', {}) as TicketActivityResult).readState).toEqual(marked)

  // The workspace Git tree is exactly as it was: no new file, no new commit.
  expect(git(workspace, 'status', '--porcelain', '--untracked-files=all')).toBe('')
  expect(git(workspace, 'rev-parse', 'HEAD')).toBe(head)
  expect(readdirSync(workspace).sort()).toEqual(['.git', 'tickets'])

  // Another workspace on this device keeps a cursor of its own.
  const other = join(root, 'other-workspace')
  mkdirSync(other)
  expect(await open(other).rpc.invoke('ticket.activity', {}) as TicketActivityResult).toMatchObject({ readState: NOTHING_READ })
  expect(existsSync(cursorFile(other))).toBe(false)
})
