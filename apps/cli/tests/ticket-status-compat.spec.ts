import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('@wrenyard/daemon/control/ipc-client', () => ({ connectIpcWrenyardClient: connect }))

import { handleTicket } from '../src/commands/ticket.mts'

// ST-4: unified ticket status spec, section 3.4.
const row = { key: 'APP-1', title: 'Export', type: 'task', status: 'in_progress', priority: 'medium', project: 'app', labels: [],
  blocked_by: [], sessions: [], spec_summary: { passed: 0, failed: 0, pending: 0, total: 0 } }
const request = vi.fn(async (_method: string, _params: Record<string, unknown>): Promise<unknown> => [row])
const printed = () => vi.mocked(console.log).mock.calls.flat().join('\n')

beforeEach(() => {
  request.mockClear()
  connect.mockResolvedValue({ ticketRequest: request, close: vi.fn() })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => { vi.restoreAllMocks() })

it('lists tickets in progress for the retired in_review filter', async () => {
  expect(await handleTicket(['list', '--status', 'in_review'])).toBe(0)
  expect(request).toHaveBeenCalledWith('ticket.list', expect.objectContaining({ status: ['in_progress'] }))
  expect(printed()).toContain('APP-1')
})

it.each(['in_review', 'awaiting_acceptance'])('rejects a transition to %s before any request', async target => {
  expect(await handleTicket(['transition', 'APP-1', target])).toBe(1)
  expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain(`状态 ${target} 已移除`)
  expect(request).not.toHaveBeenCalled()
})

it('leaves the retired status out of help and the board columns', async () => {
  for (const args of [['--help'], ['list', '--help'], ['transition', '--help'], ['board']]) expect(await handleTicket(args)).toBe(0)
  expect(printed()).toContain('in_progress')
  expect(printed()).not.toMatch(/in_review|awaiting_acceptance/i)
})
