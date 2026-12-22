import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('@wrenyard/daemon/control/ipc-client', () => ({ connectIpcWrenyardClient: connect }))

import { handleTicket } from '../src/commands/ticket.mts'

beforeEach(() => {
  connect.mockResolvedValue({ ticketRequest: vi.fn().mockResolvedValue({ key: 'WY-2', title: '新 Story', status: 'backlog', resolution: null }), close: vi.fn() })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  connect.mockReset()
})

it('maps create and update --supersedes values to the RPC payload', async () => {
  expect(await handleTicket(['create', '--type', 'story', '--title', '新 Story', '--supersedes', 'wy-1', '--config', 'test-config.json'])).toBe(0)
  const createClient = await connect.mock.results[0].value
  expect(createClient.ticketRequest).toHaveBeenCalledWith('ticket.create', expect.objectContaining({ supersedes: 'WY-1' }))

  expect(await handleTicket(['update', 'wy-2', '--supersedes', 'none', '--config', 'test-config.json'])).toBe(0)
  const updateClient = await connect.mock.results[1].value
  expect(updateClient.ticketRequest).toHaveBeenLastCalledWith('ticket.update', expect.objectContaining({ key: 'wy-2', supersedes: null }))
})

it('explains cancellation in create and update help', async () => {
  await handleTicket(['create', '--help', '--config', 'test-config.json'])
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('--supersedes <KEY|none>'))
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('cancels the unfinished old Story'))
})

it('shows both Story relation lines in text output', async () => {
  const detail = {
    key: 'WY-2', title: '新 Story', type: 'story', status: 'backlog', priority: 'medium', project: 'wrenyard',
    assignee: null, reporter: 'local', labels: [], meta: null, parent: null, children: [], blocks: [], blocked_by: [],
    description: '', spec_paths: [], spec_tests: [], spec_summary: { passed: 0, failed: 0, pending: 0, skipped: 0, total: 0 },
    sessions: [], comments: [], history: [], created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    resolution: null, blocked_reason: null, acceptance: null, delivery_target: null, supersedes: 'WY-1', superseded_by: ['WY-3'],
  }
  const request = vi.fn().mockResolvedValue(detail)
  connect.mockResolvedValue({ ticketRequest: request, close: vi.fn() })
  expect(await handleTicket(['show', 'WY-2', '--config', 'test-config.json'])).toBe(0)
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Supersedes: WY-1'))
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Superseded by: WY-3'))
})
