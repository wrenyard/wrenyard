// L3 half of acceptance-process.spec.ts: these tests start real child processes (sh). The in-process cases stay in
// acceptance-process.spec.ts. docs/development.md describes the test tiers.
import { expect, it, vi } from 'vitest'
import { runCommand } from '../lib/core/router/acceptance.mts'

// The ST-1 gate reached its deadline and reported kill EPERM when the exit callback signaled the group again.
it.skipIf(process.platform === 'win32')('signals the command group once when a spec command times out', async () => {
  const firstSignal = process.platform === 'darwin' ? 'SIGSTOP' : 'SIGKILL'
  const kill = vi.spyOn(process, 'kill')
  try {
    const result = await runCommand(process.cwd(), 'sleep 30 & wait', [], process.env, 200)
    expect(result).toMatchObject({ exit: 'timeout', passed: false })
    expect(kill.mock.calls.filter(([pid, signal]) => pid < 0 && signal === firstSignal)).toHaveLength(1)
  } finally {
    kill.mockRestore()
  }
})
