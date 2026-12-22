import { expect, it, vi } from 'vitest'
import { handleProjectWorktreeList } from '../src/commands/project.mts'

const connect = vi.hoisted(() => vi.fn())
vi.mock('@wrenyard/daemon/control/ipc-client', () => ({ connectIpcWrenyardClient: connect }))

it('omits the pool countdown even when an older daemon reports remaining days', async ({ onTestFinished }) => {
  const list = async () => [{ id: '00000001', pooled: true, state: 'occupied', ticket: 'APP-1', expires_in_days: 6 }]
  connect.mockResolvedValue({ project: { worktree: { list } }, close: vi.fn() })
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  onTestFinished(() => output.mockRestore())
  expect(await handleProjectWorktreeList(['app', '--config', 'test-config.json'])).toBe(0)
  expect(output).toHaveBeenCalledExactlyOnceWith('00000001  pooled  occupied  APP-1')
})
