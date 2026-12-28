import { describe, expect, it, vi } from 'vitest'
import { candidateRange } from '../lib/core/router/ticket-fact-sources.mts'
import { diagnosticFingerprint } from '../lib/core/router/baseline-ci.mts'
import { messageScope, messageTrigger } from '../lib/daemon/services/bot-agents/message-trigger.mts'

// Candidate evidence and failure disposition invariants from the unified scheduler design.
describe('candidate evidence', () => {
  const target = 'a'.repeat(40)
  const candidate = 'b'.repeat(40)
  const fork = 'c'.repeat(40)
  it('pins the target before resolving a multi-commit range', async () => {
    const git = vi.fn().mockResolvedValueOnce(target).mockResolvedValueOnce(`${fork}\n`)
    expect(await candidateRange(candidate, 'main', git)).toEqual({ base: fork, target, range: `${fork}..${candidate}` })
    expect(git).toHaveBeenLastCalledWith('merge-base', '--all', target, candidate)
  })

  it.each([null, '', `${fork}\n${target}`])('rejects missing or ambiguous merge bases (%s)', async bases => {
    const git = vi.fn().mockResolvedValueOnce(target).mockResolvedValueOnce(bases)
    await expect(candidateRange(candidate, 'main', git)).rejects.toMatchObject({ code: 'candidate_base_unavailable' })
  })

  it('requires diagnostic evidence beyond a shared command exit code', () => {
    expect(diagnosticFingerprint('Command failed with exit code 1')).toBeUndefined()
    const error = 'main.ts(3): error TS2339: unknown property'
    expect(diagnosticFingerprint(`Starting\n${error}`)).toBe(diagnosticFingerprint(error))
    expect(diagnosticFingerprint(error)).not.toBe(diagnosticFingerprint('FAIL unrelated.spec.ts'))
  })

  it.each(['placeholder', ' TBD ', '...', '占位符'])('refuses a placeholder report (%s) before it can change state', text => {
    const scope = messageScope({ kind: 'ticket', key: 'APP-1', root: 'app' })
    expect(() => messageTrigger({ to: '@app-bot', text }, scope, { runId: 'turn', callId: 'report' })).toThrow(/concrete blocker/)
  })
})
