import { hostname } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { runWrenyardCli } from '../src/index.mts'

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('@wrenyard/daemon/control/ipc-client', () => ({ connectIpcWrenyardClient: connect }))

afterEach(() => {
  vi.restoreAllMocks()
  connect.mockReset()
})

// Source: Bot message origin request (2026-12-12).
it('sends the hostname of the CLI device alongside the private message', async () => {
  const wake = vi.fn().mockResolvedValue({ queued: 1 })
  connect.mockResolvedValue({ agent: { wake }, close: vi.fn() })
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  expect(await runWrenyardCli(['agent', 'send', 'helper', 'Check the export', '--config', 'test-config.json', '--json'])).toBe(0)
  expect(wake).toHaveBeenCalledExactlyOnceWith({ id: 'helper', text: 'Check the export', origin: { source: 'cli', device: hostname() } })
  expect(JSON.parse(out.mock.calls[0][0])).toEqual({ queued: 1 })
})

it('rejects blank messages before connecting', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(await runWrenyardCli(['agent', 'send', 'helper', ' '])).toBe(1)
  expect(connect).not.toHaveBeenCalled()
})
