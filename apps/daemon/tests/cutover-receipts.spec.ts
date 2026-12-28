import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkoutIdentity } from '../lib/core/router/worktree-recovery.mts'
import { resumableStop } from '../lib/daemon/services/ticket-session-service.mts'
import { completedWorkerTurn } from '../lib/daemon/execution/drivers/pi/session-repair.mts'

// Durable cutover and cleanup contracts. No process or installed Pi session is involved.
describe('cutover receipts', () => {
  it.each([
    ['stop', 300, 'text', true], ['stop', 100, 'text', false], ['stop', 300, 'toolCall', false], ['error', 300, 'text', false],
  ] as const)('checks %s at %i with a %s against the current run', async (stopReason, timestamp, type, completed) => {
    const root = await mkdtemp(join(tmpdir(), 'turn-'))
    try {
      const file = join(root, 'session.jsonl')
      const message = { role: 'assistant', stopReason, timestamp, content: [{ type, text: 'Done' }] }
      await writeFile(file, [JSON.stringify({ type: 'session', id: 'active' }), JSON.stringify({ type: 'message', message })].join('\n'))
      const startedAt = new Date(200).toISOString()
      expect(await completedWorkerTurn(file, 'active', startedAt)).toBe(completed)
      expect(await completedWorkerTurn(file, 'other', startedAt)).toBe(false)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it.each([
    ['shutdown', 'session', true], ['pause', 'session', true], ['user', 'session', false], ['shutdown', 'old', false],
  ] as const)('checks a %s receipt for %s before resuming an external Worker', (cancel_reason, pi_session_id, expected) => {
    const receipt = { run_id: 'run', pi_session_id, cancel_reason }
    expect(resumableStop('run', 'session', receipt)).toBe(expected)
    expect(resumableStop('run', 'session', receipt, { state: 'running', session: { id: 'session' } })).toBe(false)
  })

  it('retains the cleanup backoff across unrelated changes to Git metadata', async () => {
    const root = await mkdtemp(join(tmpdir(), 'checkout-'))
    try {
      const git = join(root, '.git')
      await mkdir(git)
      const before = await checkoutIdentity(root)
      await writeFile(join(git, 'index.lock'), '')
      await utimes(git, 1, 1)
      expect(await checkoutIdentity(root)).toEqual(before)
      await rm(git, { recursive: true })
      expect(await checkoutIdentity(root)).not.toEqual(before)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
