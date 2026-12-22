import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('@wrenyard/daemon/control/ipc-client', () => ({ connectIpcWrenyardClient: connect }))

import { handleTicket } from '../src/commands/ticket.mts'

beforeEach(() => {
  connect.mockResolvedValue({ ticketRequest: vi.fn(), close: vi.fn() })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  connect.mockReset()
})

it('removes sync from ticket help and rejects it before any RPC connection', async () => {
  expect(await handleTicket(['--help'])).toBe(0)
  expect(console.log).toHaveBeenCalledWith(expect.not.stringContaining('sync'))
  expect(await handleTicket(['sync', 'WY-1'])).toBe(1)
  expect(connect).not.toHaveBeenCalled()
})

it.each(['transition', 'reopen'])('documents automatic planner start in %s help', async command => {
  expect(await handleTicket([command, '--help'])).toBe(0)
  expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining('starts a planner session'))
})
