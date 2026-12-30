// Session summaries via canonical-log.mts only and ticket detail architecture.
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ticketSessionActiveStartedAt, ticketSessionPriorElapsedMs } from '@wrenyard/protocol/common'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { ticketThreadFeed } from '../lib/core/ticket/thread-feed.mts'
import { ticketSessionRounds, type TicketSessionRef } from '../lib/core/ticket/types.mts'
import { workerEventsCopy, workerFiles } from '../lib/core/router/state-store.mts'
import { AGENT_EVENT_SCHEMA_VERSION, type AgentEvent } from '../lib/daemon/execution/contract.mts'
import { endedSessionElapsedMs, SessionToolCalls, toolCallsInEventsLog } from '../lib/daemon/services/ticket-session-summary.mts'

const call = { type: 'toolCall', name: 'read', id: 'a' }
const text = { type: 'text', text: 'toolCall' }
const legacyMessage = (role: string, content: unknown) => ({ type: 'message', message: { role, content } })
const session: TicketSessionRef = { sessionId: 'test', kind: 'manual', status: 'completed', model: 'fixture/model',
  createdAt: '2026-12-10T01:00:00.000Z', updatedAt: '2026-12-10T01:04:00.000Z' }

function canonicalLine(event: AgentEvent): string {
  return `${JSON.stringify({ v: AGENT_EVENT_SCHEMA_VERSION, ...event })}\n`
}

describe('ST-2: session summaries via canonical-log.mts only', () => {
  it('never imports parsePiEntry or scans piDir directly in ticket-session-summary.mts', async () => {
    const sourcePath = join(dirname(fileURLToPath(import.meta.url)), '../lib/daemon/services/ticket-session-summary.mts')
    const source = await readFile(sourcePath, 'utf8')
    expect(source).not.toContain('parsePiEntry')
    expect(source).not.toContain('pi-session-transcript')
    expect(source).not.toContain('readdir')
    expect(source).not.toContain('PI_CODING_AGENT_DIR')
    expect(source).toContain('canonical-log.mts')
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

  it('falls back to canonical log elapsed time when board timestamps are unavailable', () => {
    const undated: TicketSessionRef = { ...session, createdAt: '', updatedAt: '' }
    expect(endedSessionElapsedMs(undated, 12_345)).toBe(12_345)
    expect(endedSessionElapsedMs({ ...undated, status: 'running' }, 12_345)).toBeUndefined()
  })

  it('excludes cross-round idle wait for ended and running multi-round sessions', () => {
    const multiRoundRunning: TicketSessionRef = {
      sessionId: 'router-0123abcd-1',
      kind: 'router-worker',
      status: 'running',
      model: 'fixture/worker',
      createdAt: '2026-12-28T03:28:00.000Z',
      updatedAt: '2026-12-28T08:48:00.000Z',
      initialStatus: 'completed',
      initialUpdatedAt: '2026-12-28T04:05:07.000Z',
      continuations: [
        {
          runId: 'router-0123abcd-1-r1',
          createdAt: '2026-12-28T08:48:00.000Z',
          updatedAt: '2026-12-28T08:48:00.000Z',
          status: 'running',
          origin: { by: 'ticket-bot', turns: ['turn-1'] },
        },
      ],
    }
    expect(endedSessionElapsedMs(multiRoundRunning)).toBeUndefined()
    expect(ticketSessionActiveStartedAt(multiRoundRunning)).toBe('2026-12-28T08:48:00.000Z')
    expect(ticketSessionPriorElapsedMs(multiRoundRunning)).toBe((37 * 60 + 7) * 1000)

    const multiRoundEnded: TicketSessionRef = {
      ...multiRoundRunning,
      status: 'completed',
      updatedAt: '2026-12-28T08:58:00.000Z',
      continuations: [
        {
          runId: 'router-0123abcd-1-r1',
          createdAt: '2026-12-28T08:48:00.000Z',
          updatedAt: '2026-12-28T08:58:00.000Z',
          status: 'completed',
          origin: { by: 'ticket-bot', turns: ['turn-1'] },
        },
      ],
    }
    expect(endedSessionElapsedMs(multiRoundEnded)).toBe((47 * 60 + 7) * 1000)

    const legacyEnded: TicketSessionRef = {
      sessionId: 'router-0123abcd-1',
      kind: 'router-worker',
      status: 'completed',
      model: 'fixture/worker',
      createdAt: '2026-12-28T03:28:00.000Z',
      updatedAt: '2026-12-28T08:58:00.000Z',
      continuations: [{ runId: 'router-0123abcd-1-r1', createdAt: '2026-12-28T08:48:00.000Z' }],
    }
    expect(endedSessionElapsedMs(legacyEnded)).toBe(10 * 60_000)
  })

  it('freezes initial and prior continuation rounds in TicketBoard and preserves legacy records without new fields', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const workspace = await mkdtemp(join(tmpdir(), 'session-freeze-'))
    try {
      const t0 = Date.parse('2026-12-28T03:28:00.000Z')
      const t1 = t0 + (37 * 60 + 7) * 1000
      const t2 = t0 + (5 * 60 + 20) * 60_000
      const t3 = t2 + 10 * 60_000
      const t4 = t3 + 2 * 3600_000
      const sessionId = 'router-1a2b3c4d-1'

      vi.setSystemTime(t0)
      const created = TicketBoard.run(workspace, false, board => {
        const ticket = board.create({ title: 'Per-round freeze check' })
        board.move(ticket.key, 'in_progress', 'router')
        return board.addSession(ticket.key, { sessionId, kind: 'router-worker', model: 'model-v1', origin: { by: 'router' } }, 'router')
      })

      vi.setSystemTime(t1)
      TicketBoard.run(workspace, false, board => board.updateSession(created.key, { sessionId, status: 'completed', model: 'model-v1' }, 'router'))

      vi.setSystemTime(t2)
      const afterRework1 = TicketBoard.run(workspace, false, board => board.updateSession(created.key, {
        sessionId,
        status: 'running',
        model: 'model-v2',
        continuation: { runId: `${sessionId}-r1`, createdAt: new Date(t2).toISOString(), origin: { by: 'ticket-bot', turns: ['t1'] } },
      }, 'router'))
      expect(afterRework1.sessions).toEqual([{
        sessionId,
        kind: 'router-worker',
        model: 'model-v2',
        status: 'running',
        origin: { by: 'router' },
        createdAt: new Date(t0).toISOString(),
        updatedAt: new Date(t2).toISOString(),
        initialStatus: 'completed',
        initialUpdatedAt: new Date(t1).toISOString(),
        initialModel: 'model-v1',
        continuations: [{
          runId: `${sessionId}-r1`,
          createdAt: new Date(t2).toISOString(),
          updatedAt: new Date(t2).toISOString(),
          status: 'running',
          model: 'model-v2',
          origin: { by: 'ticket-bot', turns: ['t1'] },
        }],
      }])

      const feed1 = ticketThreadFeed(afterRework1, { journal: [] }, t2 + 60_000)
      const links1 = feed1.flatMap(message => message.event?.kind === 'round' ? [message.event.session] : message.sessions ?? [])
      expect(links1).toEqual([
        { sessionId, title: '执行员', status: 'completed', model: 'model-v1', createdAt: new Date(t0).toISOString(), elapsedMs: t1 - t0 },
        { sessionId, title: '执行员返工', status: 'running', model: 'model-v2', createdAt: new Date(t2).toISOString(), elapsedMs: 60_000 },
      ])

      vi.setSystemTime(t3)
      TicketBoard.run(workspace, false, board => board.updateSession(created.key, { sessionId, status: 'completed', model: 'model-v2' }, 'router'))

      vi.setSystemTime(t4)
      const afterRework2 = TicketBoard.run(workspace, false, board => board.updateSession(created.key, {
        sessionId,
        status: 'running',
        model: 'model-v2',
        continuation: { runId: `${sessionId}-r2`, createdAt: new Date(t4).toISOString(), origin: { by: 'ticket-bot', turns: ['t2'] } },
      }, 'router'))
      expect(afterRework2.sessions?.[0]?.continuations).toEqual([
        {
          runId: `${sessionId}-r1`,
          createdAt: new Date(t2).toISOString(),
          updatedAt: new Date(t3).toISOString(),
          status: 'completed',
          model: 'model-v2',
          origin: { by: 'ticket-bot', turns: ['t1'] },
        },
        {
          runId: `${sessionId}-r2`,
          createdAt: new Date(t4).toISOString(),
          updatedAt: new Date(t4).toISOString(),
          status: 'running',
          model: 'model-v2',
          origin: { by: 'ticket-bot', turns: ['t2'] },
        },
      ])

      // Verify legacy JSON on disk without initialStatus/initialUpdatedAt or per-continuation status/updatedAt still parses cleanly.
      const ticketPath = join(workspace, 'tickets', `${created.key}.json`)
      const raw = JSON.parse(await readFile(ticketPath, 'utf8'))
      raw.sessions = [{
        sessionId,
        kind: 'router-worker',
        model: 'model-v1',
        status: 'running',
        origin: { by: 'router' },
        createdAt: new Date(t0).toISOString(),
        updatedAt: new Date(t2).toISOString(),
        continuations: [{ runId: `${sessionId}-r1`, createdAt: new Date(t2).toISOString(), origin: { by: 'ticket-bot', turns: ['t1'] } }],
      }]
      await writeFile(ticketPath, JSON.stringify(raw))
      await TicketBoard.invalidateSnapshot(workspace)
      const legacyView = await TicketBoard.read(workspace, board => board.view(created.key))
      const legacyLinks = ticketThreadFeed(legacyView, { journal: [] }, t2 + 60_000)
        .flatMap(message => message.event?.kind === 'round' ? [message.event.session] : message.sessions ?? [])
      expect(legacyLinks).toEqual([
        { sessionId, title: '执行员', status: 'completed', model: 'model-v1', createdAt: new Date(t0).toISOString() },
        { sessionId, title: '执行员返工', status: 'running', model: 'model-v1', createdAt: new Date(t2).toISOString(), elapsedMs: 60_000 },
      ])
    } finally {
      vi.useRealTimers()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it.each([
    { change: 'nothing', name: 'a', extra: '', time: 0, expected: 1 },
    { change: 'only the path', name: 'b', extra: '', time: 0, expected: 0 },
    { change: 'only the size', name: 'a', extra: '\n', time: 0, expected: 0 },
    { change: 'only the modification time', name: 'a', extra: '', time: 1, expected: 0 },
  ])('checks the cached count after changing $change (read-only legacy fallback via canonical-log)', async ({ name, extra, time, expected }) => {
    const root = await mkdtemp(join(tmpdir(), 'session-summary-'))
    try {
      const counts = new SessionToolCalls(root, 'workspace')
      const file = join(root, 'a.jsonl')
      const record = JSON.stringify(legacyMessage('assistant', [call])) + '\n'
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

describe('canonical event log summaries for Pi and ACP runs', () => {
  const acpRouter = { ...session, sessionId: 'router-0123abcd-4', kind: 'router-worker', origin: { by: 'router' } } as const

  afterEach(() => vi.unstubAllEnvs())

  it('counts canonical tool.started events in events.jsonl and skips corrupted or legacy noise lines', async () => {
    const root = await mkdtemp(join(tmpdir(), 'canonical-summary-'))
    try {
      const log = join(root, 'events.jsonl')
      await writeFile(log, [
        canonicalLine({ type: 'run.started', runId: 'r1', attempt: 0, ts: 1000, driver: 'acp' }),
        canonicalLine({ type: 'turn.started', runId: 'r1', attempt: 0, ts: 1001 }),
        canonicalLine({ type: 'text.delta', runId: 'r1', attempt: 0, ts: 1002, delta: 'Checking' }),
        canonicalLine({ type: 'tool.started', runId: 'r1', attempt: 0, ts: 1003, toolCallId: 'a', toolName: 'read' }),
        canonicalLine({ type: 'tool.finished', runId: 'r1', attempt: 0, ts: 1004, toolCallId: 'a', toolName: 'read', output: 'ok' }),
        canonicalLine({ type: 'tool.started', runId: 'r1', attempt: 0, ts: 1005, toolCallId: 'b', toolName: 'bash' }),
        canonicalLine({ type: 'tool.finished', runId: 'r1', attempt: 0, ts: 1006, toolCallId: 'b', toolName: 'bash', output: 'ok' }),
        canonicalLine({ type: 'turn.finished', runId: 'r1', attempt: 0, ts: 1007, stopReason: 'stop' }),
        canonicalLine({ type: 'run.ended', runId: 'r1', attempt: 0, ts: 1500, status: 'completed' }),
        JSON.stringify({ type: 'tool_execution_start', toolCallId: 'ignored-non-canonical' }) + '\n',
        '\n',
        'not json\n',
      ].join(''))
      expect(await toolCallsInEventsLog(log)).toBe(2)
      const stats = await new SessionToolCalls(root, 'workspace').summarize('key', session, join(root, 'none'), log)
      expect(stats).toEqual({ toolCalls: 2, elapsedMs: 500 })
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('reads canonical Router Worker events.jsonl without pi_session_file and prefers canonical over legacy piDir', async () => {
    const root = await mkdtemp(join(tmpdir(), 'acp-summary-'))
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    try {
      const key = 'WY-1'
      const events = workerEventsCopy(key, '0123abcd', 4)
      const files = { result: workerFiles(key, '0123abcd', 4).result_file, events }
      await mkdir(dirname(events), { recursive: true })
      await writeFile(files.events, [
        canonicalLine({ type: 'run.started', runId: acpRouter.sessionId, attempt: 0, ts: 1000, driver: 'acp' }),
        canonicalLine({ type: 'tool.started', runId: acpRouter.sessionId, attempt: 0, ts: 1010, toolCallId: 'a', toolName: 'read' }),
        canonicalLine({ type: 'tool.started', runId: acpRouter.sessionId, attempt: 0, ts: 1020, toolCallId: 'b', toolName: 'bash' }),
        canonicalLine({ type: 'run.ended', runId: acpRouter.sessionId, attempt: 0, ts: 2000, status: 'completed' }),
      ].join(''))
      await writeFile(files.result, JSON.stringify({ run_id: acpRouter.sessionId, driver: 'acp', pi_session_file: null, acp_session_id: 'acp-sess-1', events_log: files.events }))
      const counts = new SessionToolCalls(root, 'workspace')
      expect(await counts.summarize(key, acpRouter, join(root, 'no-pi-sessions'))).toEqual({ toolCalls: 2, elapsedMs: 1000 })
      // Running sessions reuse cached counts within the 5-second throttle window.
      await writeFile(files.events, [
        canonicalLine({ type: 'tool.started', runId: acpRouter.sessionId, attempt: 0, ts: 1010, toolCallId: 'c', toolName: 'read' }),
      ].join(''))
      expect(await counts.count(key, { ...acpRouter, status: 'running' }, join(root, 'no-pi-sessions'))).toBe(2)
      expect(await new SessionToolCalls(root, 'workspace').count(key, { ...acpRouter, status: 'running' }, join(root, 'no-pi-sessions'))).toBe(1)

      // Closed legacy session without canonical events.jsonl falls back read-only inside canonical-log.mts.
      const piDir = join(root, 'pi')
      await mkdir(piDir)
      await writeFile(join(piDir, '2026-12-10T01-00-00_abc.jsonl'), JSON.stringify(legacyMessage('assistant', [text, call])) + '\n')
      expect(await counts.count(key, session, piDir)).toBe(1)
      expect(await counts.count(key, session, join(root, 'none'))).toBeUndefined()

      // Once canonical events.jsonl exists, canonical takes precedence over legacy piDir.
      const canonicalFile = join(root, 'events.jsonl')
      await writeFile(canonicalFile, [
        canonicalLine({ type: 'tool.started', runId: 'pi-1', attempt: 0, ts: 1000, toolCallId: 'x1', toolName: 'read' }),
        canonicalLine({ type: 'tool.started', runId: 'pi-1', attempt: 0, ts: 1050, toolCallId: 'x2', toolName: 'edit' }),
        canonicalLine({ type: 'tool.started', runId: 'pi-1', attempt: 0, ts: 1100, toolCallId: 'x3', toolName: 'bash' }),
      ].join(''))
      expect(await counts.count(key, session, piDir, canonicalFile)).toBe(3)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('reads canonical events.jsonl for an external Ticket Session and returns undefined when absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'acp-summary-'))
    try {
      const log = join(root, 'events.jsonl')
      await writeFile(log, [
        canonicalLine({ type: 'tool.started', runId: 's1', attempt: 0, ts: 100, toolCallId: 'a', toolName: 'read' }),
        canonicalLine({ type: 'tool.started', runId: 's1', attempt: 0, ts: 200, toolCallId: 'b', toolName: 'edit' }),
        canonicalLine({ type: 'tool.started', runId: 's1', attempt: 0, ts: 300, toolCallId: 'c', toolName: 'bash' }),
      ].join(''))
      expect(await new SessionToolCalls(root, 'workspace').count('key', session, join(root, 'none'), log)).toBe(3)
      expect(await new SessionToolCalls(root, 'workspace').count('key', session, join(root, 'none'))).toBeUndefined()
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('extracts normalized plan summaries from ACP plan events and plan tools with full-override semantics and caching', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plan-summary-'))
    try {
      const log = join(root, 'events.jsonl')
      await writeFile(log, [
        canonicalLine({ type: 'run.started', runId: 's1', attempt: 0, ts: 100 }),
        canonicalLine({
          type: 'tool.started', runId: 's1', attempt: 0, ts: 110, toolCallId: 'p1', toolName: 'update_steps',
          args: { steps: [{ title: 'Inspect repo', status: 'in_progress' }, { title: 'Edit files', status: 'pending' }] },
        }),
        canonicalLine({
          type: 'tool.started', runId: 's1', attempt: 0, ts: 120, toolCallId: 'p2', toolName: 'TodoWrite',
          args: { todos: [{ content: 'Inspect repo', status: 'completed' }, { content: 'Edit files', status: 'in_progress' }, { content: 'Run tests', status: 'pending' }] },
        }),
        canonicalLine({
          type: 'tool.started', runId: 's1', attempt: 0, ts: 130, toolCallId: 'p3', toolName: 'update_plan',
          args: { plan: [{ step: 'Inspect repo', status: 'completed' }, { step: 'Edit files', status: 'completed' }, { step: 'Run tests', status: 'in_progress' }] },
        }),
        canonicalLine({ type: 'run.ended', runId: 's1', attempt: 0, ts: 500, status: 'completed' }),
      ].join(''))
      const stamp = 1_700_000_100
      await utimes(log, stamp, stamp)

      const summary = new SessionToolCalls(root, 'workspace')
      expect(await summary.summarize('key', session, join(root, 'none'), log)).toEqual({
        toolCalls: 3,
        elapsedMs: 400,
        plan: {
          completed: 2,
          total: 3,
          current: 'Run tests',
          steps: [
            { title: 'Inspect repo', status: 'done' },
            { title: 'Edit files', status: 'done' },
            { title: 'Run tests', status: 'in_progress' },
          ],
        },
      })

      // Later ACP plan.updated snapshot overrides earlier tool snapshots completely.
      await writeFile(log, [
        canonicalLine({ type: 'run.started', runId: 's1', attempt: 0, ts: 100 }),
        canonicalLine({
          type: 'plan.updated', runId: 's1', attempt: 0, ts: 200,
          steps: [
            { title: 'Inspect repo', status: 'done' },
            { title: 'Edit files', status: 'done' },
            { title: 'Run tests', status: 'done' },
          ],
        }),
        canonicalLine({ type: 'run.ended', runId: 's1', attempt: 0, ts: 500, status: 'completed' }),
      ].join(''))
      await utimes(log, stamp + 2, stamp + 2)
      expect(await summary.summarize('key', session, join(root, 'none'), log)).toEqual({
        toolCalls: 0,
        elapsedMs: 400,
        plan: {
          completed: 3,
          total: 3,
          steps: [
            { title: 'Inspect repo', status: 'done' },
            { title: 'Edit files', status: 'done' },
            { title: 'Run tests', status: 'done' },
          ],
        },
      })
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
