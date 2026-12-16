// Source: ticket detail architecture, section 9.C.
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ticketSessionRounds, type TicketSessionRef } from '../lib/core/ticket/types.mts'
import { endedSessionElapsedMs, SessionToolCalls, toolCallsInLine } from '../lib/daemon/services/ticket-session-summary.mts'

const call = { type: 'toolCall', name: 'read', id: 'a' }
const text = { type: 'text', text: 'toolCall' }
const message = (role: string, content: unknown) => ({ type: 'message', message: { role, content } })
const session: TicketSessionRef = { sessionId: 'test', kind: 'manual', status: 'completed', model: 'fixture/model',
  createdAt: '2026-12-10T01:00:00.000Z', updatedAt: '2026-12-10T01:04:00.000Z' }

describe('native pi session summaries', () => {
  it.each([
    ['parallel assistant calls', message('assistant', [text, call, { ...call, id: 'b' }]), 2],
    ['plain text', message('assistant', 'toolCall'), 0],
    ['a tool result', message('toolResult', [text]), 0],
    ['a user message', message('user', [call]), 0],
    ['the session header', { type: 'session', version: 3 }, 0],
    ['a compaction', { type: 'compaction', summary: 'Done' }, 0],
  ] as const)('counts only assistant tool blocks in %s', (_, entry, expected) => {
    expect(toolCallsInLine(JSON.stringify(entry))).toBe(expected)
  })

  const router = { ...session, sessionId: 'router-0123abcd-4', kind: 'router-worker', origin: { by: 'router' } } as const
  const later = { ...router, sessionId: 'router-0123abcd-7', createdAt: session.updatedAt }
  const review = { ...session, kind: 'reviewer', createdAt: '2026-12-10T01:02:00.000Z' } as const
  it.each([
    { name: 'before the first Router start', refs: [session], expected: [[0, false]] },
    { name: 'a historical Router start', refs: [{ ...router, origin: undefined }], expected: [[1, true]] },
    { name: 'a review between two starts in an unsorted list', refs: [later, review, router], expected: [[1, true], [1, false], [2, true]] },
    { name: 'a rework requested by a bot', refs: [router, { ...later, origin: { by: 'ticket-bot' as const, turns: ['t'] } }], expected: [[1, true], [1, false]] },
    { name: 'a manual session after redispatch', refs: [router, later, { ...session, createdAt: later.createdAt }], expected: [[1, true], [2, true], [2, false]] },
  ])('uses the discussion round for $name', ({ refs, expected }) => {
    expect(ticketSessionRounds(refs).map(({ round, startsRound }) => [round, startsRound])).toEqual(expected)
  })

  it.each([
    ['completed', 240_000], ['failed', 240_000], ['interrupted', 240_000], ['running', undefined], ['queued', undefined],
  ] as const)('reports elapsed time only for ended sessions (%s)', (status, expected) => {
    expect(endedSessionElapsedMs({ ...session, status })).toBe(expected)
  })

  it.each([
    { change: 'nothing', name: 'a', extra: '', time: 0, expected: 1 },
    { change: 'only the path', name: 'b', extra: '', time: 0, expected: 0 },
    { change: 'only the size', name: 'a', extra: '\n', time: 0, expected: 0 },
    { change: 'only the modification time', name: 'a', extra: '', time: 1, expected: 0 },
  ])('checks the cached count after changing $change', async ({ name, extra, time, expected }) => {
    const root = await mkdtemp(join(tmpdir(), 'session-summary-'))
    try {
      const counts = new SessionToolCalls(root, 'workspace')
      const file = join(root, 'a.jsonl')
      const record = JSON.stringify(message('assistant', [call])) + '\n'
      const stamp = 1_700_000_000
      await writeFile(file, record)
      await utimes(file, stamp, stamp)
      expect(await counts.count('key', session, root)).toBe(1)
      // Replace the block with an equal-length one. Identical metadata must reuse the previous count.
      const next = join(root, `${name}.jsonl`)
      if (next !== file) await rm(file)
      await writeFile(next, record.replace('toolCall', 'thinking') + extra)
      await utimes(next, stamp, stamp + time)
      expect(await counts.count('key', session, root)).toBe(expected)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
