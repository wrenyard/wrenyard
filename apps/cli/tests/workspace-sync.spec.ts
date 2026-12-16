// Source: single-owner workspace sync spec (2026-12-14): agents call
// `wrenyard workspace sync` instead of committing workspace files themselves.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runWrenyardCli } from '../src/index.mts'

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('@wrenyard/daemon/control/ipc-client', () => ({ connectIpcWrenyardClient: connect }))

afterEach(() => {
  vi.restoreAllMocks()
  connect.mockReset()
})

function daemonReturning(status: object) {
  const workspaceSync = vi.fn().mockResolvedValue(status)
  const close = vi.fn()
  connect.mockResolvedValue({ workspaceSync, close })
  return { workspaceSync, close }
}

const synced = { enabled: true, result: 'synced', reason: 'Workspace commits pushed to origin.', lastRunAt: '2026-01-02T03:04:05.000Z' }

describe('wrenyard workspace sync', () => {
  it('prints the full status object with --json and exits 0 after a successful round', async () => {
    const { workspaceSync, close } = daemonReturning(synced)
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await runWrenyardCli(['workspace', 'sync', '--config', 'test-config.json', '--json'])).toBe(0)
    expect(workspaceSync).toHaveBeenCalledExactlyOnceWith()
    expect(JSON.parse(out.mock.calls[0][0])).toEqual(synced)
    expect(close).toHaveBeenCalledOnce()
  })

  it.each([
    [{ enabled: true, result: 'up_to_date', reason: 'Workspace and origin are up to date.' }, 0, 'workspace sync: up_to_date'],
    [{ enabled: true, result: 'conflict', reason: 'Rebase conflicted and was aborted.' }, 1, 'workspace sync: conflict (Rebase conflicted'],
    [{ enabled: false, result: 'skipped', reason: 'Workspace sync is disabled.' }, 1, 'workspace sync: disabled'],
  ])('prints a one-line summary for %o and exits %i', async (status, code, line) => {
    daemonReturning(status)
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await runWrenyardCli(['workspace', 'sync', '--config', 'test-config.json'])).toBe(code)
    expect(out.mock.calls[0][0]).toContain(line)
  })

  it('lists sync in the workspace usage and answers --help without connecting', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await runWrenyardCli(['workspace', 'sync', '--help'])).toBe(0)
    expect(await runWrenyardCli(['workspace', '--help'])).toBe(0)
    expect(out.mock.calls.flat().join('\n')).toMatch(/wrenyard workspace sync \[--config path\] \[--json\][\s\S]*<sync\|status/)
    expect(connect).not.toHaveBeenCalled()
  })
})
