// Source: workspace decision 2026-12-08. The tickets directory holds ticket files only: key sequences and
// project prefixes derive from the ticket files, and the pending channel event queue is local runtime state.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceHash } from '@wrenyard/paths'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acknowledgeChannelEvents, pendingChannelEvents } from '../lib/core/ticket/channel-events.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { CreateInput } from '../lib/core/ticket/types.mts'

describe('Ticket board without underscore metadata files', () => {
  let root: string, workspace: string, tickets: string, queue: string
  const create = (input: CreateInput) => TicketBoard.run(workspace, false, board => board.create(input))
  const underscoreFiles = () => readdirSync(tickets).filter(name => name.startsWith('_'))
  const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ticket-no-underscore-')))
    workspace = join(root, 'workspace')
    tickets = join(workspace, 'tickets')
    mkdirSync(tickets, { recursive: true })
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    queue = join(root, 'state', 'channel-events', `${workspaceHash(workspace)}.json`)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  function writeTicket(key: string, project: string) {
    const now = new Date().toISOString()
    writeFileSync(join(tickets, `${key}.json`), JSON.stringify({ key, project, type: 'task', title: `Imported ${key}`, description: '', status: 'todo',
      priority: 'medium', labels: [], assignee: null, reporter: 'local', parent: null, blocked_reason: null, resolution: null, blocks: [], blocked_by: [],
      spec_paths: [], spec_tests: [], ac: [], acceptance: null, meta: null, sessions: [], comments: [], history: [], created_at: now, updated_at: now }))
  }

  it('numbers new tickets after the highest ticket of their project, an ancestor project or an explicit prefix', () => {
    writeTicket('WY-12', 'wrenyard')
    writeTicket('GOL-5', 'gol')
    expect(create({ project: 'wrenyard', title: 'Continue the series' }).key).toBe('WY-13')
    // A sub-project without tickets continues the prefix of an ancestor project that has tickets.
    expect(create({ project: 'gol/project', title: 'Sub-project work' }).key).toBe('GOL-6')
    expect(create({ project: 'app', title: 'New project' }).key).toBe('APP-1')
    expect(create({ project: 'demo', prefix: 'DM', title: 'Explicit prefix' }).key).toBe('DM-1')
    // A project keeps the prefix its tickets use; a different one is refused.
    expect(() => create({ project: 'app', prefix: 'OTHER', title: 'Mismatched prefix' })).toThrow(/already uses prefix APP/)
    expect(underscoreFiles()).toEqual([])
  })

  it('ignores a leftover board metadata file without rewriting it', () => {
    const legacy = join(tickets, '_board.json')
    writeFileSync(legacy, JSON.stringify({ version: 1, sequences: { TKT: 41 }, project_prefixes: {} }))
    expect(create({ title: 'Report' }).key).toBe('TKT-1')
    expect(readFileSync(legacy, 'utf8')).toBe(JSON.stringify({ version: 1, sequences: { TKT: 41 }, project_prefixes: {} }))
  })

  it('stores pending channel events below the state root of their workspace until they are acknowledged', async () => {
    const ticket = create({ title: 'Raised from a channel', project: 'app', sourceChannelId: 'ch-general', sourceThreadId: 'th-1' })
    expect(await pendingChannelEvents(workspace)).toEqual([])
    const blocked = TicketBoard.run(workspace, false, board => {
      board.move(ticket.key, 'in_progress', 'local')
      return board.environmentBlocked(ticket.key, 'dirty_worktree')
    })
    const events = await pendingChannelEvents(workspace)
    expect(events.map(event => event.id)).toEqual([blocked.meta!.escalation!.threadRootId])
    expect(readJson(queue)).toEqual(events)
    await acknowledgeChannelEvents(workspace, new Set(events.map(event => event.id)))
    expect(await pendingChannelEvents(workspace)).toEqual([])
    expect(readJson(queue)).toEqual([])
    expect(existsSync(join(tickets, '_channel-events.json'))).toBe(false)
    expect(underscoreFiles()).toEqual([])
  })

  it('takes over a non-empty queue left in the workspace once and leaves that file alone', async () => {
    const legacy = join(tickets, '_channel-events.json')
    const events = [{ id: 'legacy-1', channelId: 'ch-old', ticket: { kind: 'ticket', ticketKey: 'WY-1', title: 'Legacy', project: 'wrenyard',
      status: 'in_review', specSummary: { passed: 0, total: 0 } } }]
    writeFileSync(legacy, JSON.stringify(events))
    expect(await pendingChannelEvents(workspace)).toEqual(events)
    expect(readJson(queue)).toEqual(events)
    await acknowledgeChannelEvents(workspace, new Set(['legacy-1']))
    expect(await pendingChannelEvents(workspace)).toEqual([])
    expect(readFileSync(legacy, 'utf8')).toBe(JSON.stringify(events))
  })
})
