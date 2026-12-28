import { describe, expect, it } from 'vitest'
import {
  isAutoMergeableTicketPath,
  isBoardMetadataPath,
  isTicketJsonPath,
  mergeBoardMetadataJson,
  mergeTicketJson,
  mergeTicketJsonFile,
} from '../lib/core/ticket/merge.mts'

function makeTicket(overrides: Record<string, unknown> = {}) {
  return {
    key: 'TKT-42',
    project: 'wrenyard',
    type: 'epic',
    title: 'Sync conflict healing',
    description: 'Base description',
    status: 'backlog',
    priority: 'medium',
    labels: ['sync'],
    assignee: null,
    reporter: 'alice',
    parent: null,
    blocked_reason: null,
    resolution: null,
    blocks: ['WY-10'],
    blocked_by: [],
    spec_paths: ['docs/spec.md'],
    spec_tests: [],
    ac: [],
    acceptance: null,
    meta: null,
    sessions: [],
    comments: [],
    history: [
      { id: 'h1', timestamp: '2026-12-25T10:00:00.000Z', actor: 'alice', action: 'created', summary: 'Created TKT-42' },
    ],
    created_at: '2026-12-25T10:00:00.000Z',
    updated_at: '2026-12-25T10:00:00.000Z',
    ...overrides,
  }
}

describe('ticket conflict path matching', () => {
  it('matches ticket JSON files and _board.json only', () => {
    expect(isBoardMetadataPath('tickets/_board.json')).toBe(true)
    expect(isTicketJsonPath('tickets/TKT-42.json')).toBe(true)
    expect(isTicketJsonPath('tickets/TKT-1.json')).toBe(true)
    expect(isAutoMergeableTicketPath('tickets/_board.json')).toBe(true)
    expect(isAutoMergeableTicketPath('tickets/TKT-42.json')).toBe(true)

    expect(isAutoMergeableTicketPath('tickets/ledger.txt')).toBe(false)
    expect(isAutoMergeableTicketPath('tickets/_channel-events.json')).toBe(false)
    expect(isAutoMergeableTicketPath('tickets/sub/WY-1.json')).toBe(false)
    expect(isAutoMergeableTicketPath('tickets/not-a-key.json')).toBe(false)
    expect(isAutoMergeableTicketPath('docs/TKT-42.json')).toBe(false)
  })
})

describe('mergeTicketJson', () => {
  it('converges scalars by changed-from-base first and newer updated_at on concurrent edits', () => {
    const base = makeTicket({ priority: 'medium', title: 'Old title', assignee: null })
    const ours = makeTicket({
      priority: 'high',
      title: 'Title from Mac',
      assignee: 'alice',
      updated_at: '2026-12-25T10:05:00.000Z',
    })
    const theirs = makeTicket({
      priority: 'medium',
      title: 'Title from Node B',
      assignee: null,
      deliver_to: 'main',
      updated_at: '2026-12-25T10:10:00.000Z',
    })

    const res = mergeTicketJson('TKT-42', base, ours, theirs)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    // Only ours changed priority and assignee -> keep ours even though theirs has a newer updated_at.
    expect(res.data.priority).toBe('high')
    expect(res.data.assignee).toBe('alice')
    // Only theirs added deliver_to -> keep theirs.
    expect(res.data.deliver_to).toBe('main')
    // Both changed title -> newer updated_at (theirs) wins.
    expect(res.data.title).toBe('Title from Node B')
    expect(res.data.updated_at).toBe('2026-12-25T10:10:00.000Z')
  })

  it('keeps status-coupled fields consistent when both sides transition status differently', () => {
    const base = makeTicket({ status: 'in_progress' })
    const ours = makeTicket({
      status: 'done',
      resolution: 'done',
      blocked_reason: null,
      updated_at: '2026-12-25T10:20:00.000Z',
    })
    const theirs = makeTicket({
      status: 'blocked',
      resolution: null,
      blocked_reason: 'Waiting for API',
      updated_at: '2026-12-25T10:15:00.000Z',
    })

    const res = mergeTicketJson('TKT-42', base, ours, theirs)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.data.status).toBe('done')
    expect(res.data.resolution).toBe('done')
    expect(res.data.blocked_reason).toBeNull()
  })

  it('unions concurrent comments and history entries, remapping colliding sequential IDs and preserving links', () => {
    const base = makeTicket({
      comments: [{ id: 'c1', author: 'alice', body: 'Initial', created_at: '2026-12-25T10:01:00.000Z' }],
      history: [
        { id: 'h1', timestamp: '2026-12-25T10:00:00.000Z', actor: 'alice', action: 'created', summary: 'Created TKT-42' },
        { id: 'h2', timestamp: '2026-12-25T10:01:00.000Z', actor: 'alice', action: 'commented', summary: 'Added comment c1' },
      ],
    })
    const ours = makeTicket({
      comments: [
        ...base.comments,
        { id: 'c2', author: 'alice', body: 'From Mac', created_at: '2026-12-25T10:05:00.000Z' },
      ],
      history: [
        ...base.history,
        { id: 'h3', timestamp: '2026-12-25T10:05:00.000Z', actor: 'alice', action: 'commented', summary: 'Added comment c2' },
      ],
      updated_at: '2026-12-25T10:05:00.000Z',
    })
    const theirs = makeTicket({
      comments: [
        ...base.comments,
        { id: 'c2', author: 'bob', body: 'From Node B', created_at: '2026-12-25T10:03:00.000Z' },
      ],
      history: [
        ...base.history,
        { id: 'h3', timestamp: '2026-12-25T10:03:00.000Z', actor: 'bob', action: 'commented', summary: 'Added comment c2', comment_id: 'c2' },
      ],
      updated_at: '2026-12-25T10:03:00.000Z',
    })

    const res = mergeTicketJson('TKT-42', base, ours, theirs)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const comments = res.data.comments as Array<Record<string, unknown>>
    const history = res.data.history as Array<Record<string, unknown>>

    expect(comments).toEqual([
      { id: 'c1', author: 'alice', body: 'Initial', created_at: '2026-12-25T10:01:00.000Z' },
      { id: 'c3', author: 'bob', body: 'From Node B', created_at: '2026-12-25T10:03:00.000Z' },
      { id: 'c2', author: 'alice', body: 'From Mac', created_at: '2026-12-25T10:05:00.000Z' },
    ])
    expect(history).toEqual([
      { id: 'h1', timestamp: '2026-12-25T10:00:00.000Z', actor: 'alice', action: 'created', summary: 'Created TKT-42' },
      { id: 'h2', timestamp: '2026-12-25T10:01:00.000Z', actor: 'alice', action: 'commented', summary: 'Added comment c1' },
      { id: 'h4', timestamp: '2026-12-25T10:03:00.000Z', actor: 'bob', action: 'commented', summary: 'Added comment c3', comment_id: 'c3' },
      { id: 'h3', timestamp: '2026-12-25T10:05:00.000Z', actor: 'alice', action: 'commented', summary: 'Added comment c2' },
    ])
  })

  it('deduplicates identical comment and history events even when sequential IDs differ', () => {
    const base = makeTicket()
    const sharedComment = { author: 'alice', body: 'Shared note', created_at: '2026-12-25T10:05:00.000Z' }
    const ours = makeTicket({
      comments: [
        { id: 'c1', author: 'bob', body: 'Earlier', created_at: '2026-12-25T10:02:00.000Z' },
        { id: 'c2', ...sharedComment },
      ],
      history: [
        ...base.history,
        { id: 'h2', timestamp: '2026-12-25T10:02:00.000Z', actor: 'bob', action: 'commented', summary: 'Added comment c1' },
        { id: 'h3', timestamp: '2026-12-25T10:05:00.000Z', actor: 'alice', action: 'commented', summary: 'Added comment c2' },
      ],
      updated_at: '2026-12-25T10:05:00.000Z',
    })
    const theirs = makeTicket({
      comments: [{ id: 'c1', ...sharedComment }],
      history: [
        ...base.history,
        { id: 'h2', timestamp: '2026-12-25T10:05:00.000Z', actor: 'alice', action: 'commented', summary: 'Added comment c1' },
      ],
      updated_at: '2026-12-25T10:05:00.000Z',
    })

    const res = mergeTicketJson('TKT-42', base, ours, theirs)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.data.comments).toHaveLength(2)
    expect(res.data.history).toHaveLength(3)
  })

  it('unions sessions by sessionId, merges concurrent updates by updatedAt, and clears stale interrupt_reason', () => {
    const baseSession = {
      sessionId: 'router-11111111-1',
      kind: 'router-worker',
      model: 'model-a',
      status: 'interrupted',
      interrupt_reason: 'daemon_restart',
      origin: { by: 'ticket-bot', turns: ['t1'] },
      continuations: [{ runId: 'router-11111111-1-r1', createdAt: '2026-12-25T10:02:00.000Z' }],
      createdAt: '2026-12-25T10:01:00.000Z',
      updatedAt: '2026-12-25T10:02:00.000Z',
    }
    const base = makeTicket({ sessions: [baseSession] })
    const ours = makeTicket({
      sessions: [
        {
          ...baseSession,
          status: 'completed',
          origin: { by: 'ticket-bot', turns: ['t1', 't2'] },
          continuations: [
            ...baseSession.continuations,
            { runId: 'router-11111111-1-r2', createdAt: '2026-12-25T10:06:00.000Z' },
          ],
          updatedAt: '2026-12-25T10:08:00.000Z',
        },
        {
          sessionId: 'manual-mac',
          kind: 'manual',
          model: 'model-a',
          status: 'completed',
          createdAt: '2026-12-25T10:09:00.000Z',
          updatedAt: '2026-12-25T10:10:00.000Z',
        },
      ],
      updated_at: '2026-12-25T10:10:00.000Z',
    })
    const theirs = makeTicket({
      sessions: [
        {
          ...baseSession,
          status: 'interrupted',
          interrupt_reason: 'daemon_restart',
          origin: { by: 'ticket-bot', turns: ['t1', 't3'] },
          continuations: [
            ...baseSession.continuations,
            { runId: 'router-11111111-1-r3', createdAt: '2026-12-25T10:04:00.000Z' },
          ],
          updatedAt: '2026-12-25T10:04:00.000Z',
        },
        {
          sessionId: 'manual-node-b',
          kind: 'manual',
          model: 'model-b',
          status: 'running',
          createdAt: '2026-12-25T10:03:00.000Z',
          updatedAt: '2026-12-25T10:04:00.000Z',
        },
      ],
      updated_at: '2026-12-25T10:04:00.000Z',
    })

    const res = mergeTicketJson('TKT-42', base, ours, theirs)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const sessions = res.data.sessions as Array<Record<string, unknown>>
    expect(sessions.map(s => s.sessionId)).toEqual(['router-11111111-1', 'manual-node-b', 'manual-mac'])
    expect(sessions[0]).toMatchObject({
      sessionId: 'router-11111111-1',
      status: 'completed',
      origin: { by: 'ticket-bot', turns: ['t1', 't2', 't3'] },
      updatedAt: '2026-12-25T10:08:00.000Z',
    })
    expect(sessions[0]).not.toHaveProperty('interrupt_reason')
    expect((sessions[0].continuations as Array<{ runId: string }>).map(c => c.runId)).toEqual([
      'router-11111111-1-r1',
      'router-11111111-1-r3',
      'router-11111111-1-r2',
    ])
  })

  it('merges blocks, blocked_by, labels, spec_paths, epic_fields, ac and meta.ci_runs semantically', () => {
    const baseMeta = {
      todo_id: null, worktree_id: null, branch: null, candidate_commit: null, commit: null,
      merged_branch: null, merged_at: null, attempts: 1, acceptance_evidence: [],
      ci_runs: [],
    }
    const base = makeTicket({
      blocks: ['WY-1', 'WY-10'],
      labels: ['sync', 'old'],
      epic_fields: { background: 'bg', goals: 'g0', in_scope: 'in', out_of_scope: 'out', milestones: 'm0' },
      ac: [{ id: 'ac1', title: 'Check flow', status: 'pending', evidence: ['ev-0'], updated_at: '2026-12-25T10:00:00.000Z' }],
      meta: baseMeta,
    })
    const ours = makeTicket({
      blocks: ['WY-10', 'WY-2'],
      labels: ['sync', 'mac'],
      epic_fields: { background: 'bg', goals: 'g1', in_scope: 'in', out_of_scope: 'out', milestones: 'm0' },
      ac: [{ id: 'ac1', title: 'Check flow', status: 'passed', evidence: ['ev-0', 'ev-mac'], updated_at: '2026-12-25T10:05:00.000Z' }],
      meta: {
        ...baseMeta,
        attempts: 2,
        ci_runs: [{ seq: 1, phase: 'handoff', commit: 'aaa', started_at: '2026-12-25T10:04:00.000Z', items: [] }],
      },
      updated_at: '2026-12-25T10:05:00.000Z',
    })
    const theirs = makeTicket({
      blocks: ['WY-1', 'WY-10', 'WY-3'],
      labels: ['sync', 'old', 'node-b'],
      epic_fields: { background: 'bg', goals: 'g0', in_scope: 'in', out_of_scope: 'out', milestones: 'm1' },
      ac: [{ id: 'ac1', title: 'Check flow', status: 'pending', evidence: ['ev-0', 'ev-node-b'], updated_at: '2026-12-25T10:02:00.000Z' }],
      meta: {
        ...baseMeta,
        attempts: 3,
        ci_runs: [{ seq: 1, phase: 'handoff', commit: 'bbb', started_at: '2026-12-25T10:02:00.000Z', items: [] }],
      },
      updated_at: '2026-12-25T10:02:00.000Z',
    })

    const res = mergeTicketJson('TKT-42', base, ours, theirs)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    // WY-1 was removed by ours (untouched by theirs); WY-2 and WY-3 were added concurrently.
    expect(res.data.blocks).toEqual(['WY-2', 'WY-3', 'WY-10'])
    // 'old' was removed by ours; 'mac' and 'node-b' were added concurrently.
    expect(res.data.labels).toEqual(['mac', 'node-b', 'sync'])
    expect(res.data.epic_fields).toEqual({
      background: 'bg', goals: 'g1', in_scope: 'in', out_of_scope: 'out', milestones: 'm1',
    })
    expect(res.data.ac).toEqual([
      { id: 'ac1', title: 'Check flow', status: 'passed', evidence: ['ev-0', 'ev-mac', 'ev-node-b'], updated_at: '2026-12-25T10:05:00.000Z' },
    ])
    const meta = res.data.meta as Record<string, unknown>
    expect(meta.attempts).toBe(3)
    expect((meta.ci_runs as Array<{ commit: string; seq: number }>).map(r => [r.commit, r.seq])).toEqual([
      ['bbb', 1],
      ['aaa', 2],
    ])
  })

  it('normalizes legacy e2e arrays into ac during semantic ticket merge', () => {
    const base = makeTicket({ key: 'TKT-1', ac: undefined, e2e: [{ id: 'e1', title: 'Legacy check', status: 'pending', evidence: ['ev-0'], updated_at: '2026-12-25T10:00:00.000Z' }] })
    const ours = makeTicket({ key: 'TKT-1', ac: [{ id: 'e1', title: 'Legacy check', status: 'passed', evidence: ['ev-0', 'ev-1'], updated_at: '2026-12-25T10:05:00.000Z' }] })
    const theirs = makeTicket({ key: 'TKT-1', ac: undefined, e2e: [{ id: 'e1', title: 'Legacy check', status: 'pending', evidence: ['ev-0', 'ev-2'], updated_at: '2026-12-25T10:02:00.000Z' }] })
    const res = mergeTicketJson('TKT-1', base, ours, theirs)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.data.ac).toEqual([{ id: 'e1', title: 'Legacy check', status: 'passed', evidence: ['ev-0', 'ev-1', 'ev-2'], updated_at: '2026-12-25T10:05:00.000Z' }])
    expect(res.data).not.toHaveProperty('e2e')
  })

  it('refuses to merge invalid JSON, key mismatches, or independently created colliding tickets', () => {
    expect(mergeTicketJsonFile('tickets/TKT-42.json', { ours: '{bad', theirs: '{}' }).ok).toBe(false)
    expect(mergeTicketJsonFile('tickets/TKT-42.json', {
      base: JSON.stringify(makeTicket()),
      ours: JSON.stringify(makeTicket({ key: 'TKT-999' })),
      theirs: JSON.stringify(makeTicket()),
    }).ok).toBe(false)
    expect(mergeTicketJsonFile('tickets/TKT-42.json', {
      ours: JSON.stringify(makeTicket({ created_at: '2026-12-25T10:00:00.000Z' })),
      theirs: JSON.stringify(makeTicket({ created_at: '2026-12-25T11:00:00.000Z' })),
    }).ok).toBe(false)
  })
})

describe('mergeBoardMetadataJson', () => {
  it('takes the larger sequence number per prefix and merges project_prefixes', () => {
    const base = { version: 1, sequences: { WY: 14, TKT: 10 }, project_prefixes: { wrenyard: 'WY' } }
    const ours = { version: 1, sequences: { WY: 16, TKT: 10, APP: 2 }, project_prefixes: { wrenyard: 'WY', app: 'APP' } }
    const theirs = { version: 1, sequences: { WY: 15, TKT: 12, DEMO: 3 }, project_prefixes: { wrenyard: 'WY', demo: 'DEMO' } }

    const res = mergeBoardMetadataJson(base, ours, theirs)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.data).toEqual({
      version: 1,
      sequences: { APP: 2, DEMO: 3, TKT: 12, WY: 16 },
      project_prefixes: { wrenyard: 'WY', app: 'APP', demo: 'DEMO' },
    })
  })

  it('supports add/add merging of _board.json without a common base', () => {
    const ours = JSON.stringify({ version: 1, sequences: { WY: 10 }, project_prefixes: { wrenyard: 'WY' } })
    const theirs = JSON.stringify({ version: 1, sequences: { WY: 12, GOL: 1 }, project_prefixes: { gol: 'GOL' } })
    const res = mergeTicketJsonFile('tickets/_board.json', { ours, theirs })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(JSON.parse(res.content)).toEqual({
      version: 1,
      sequences: { GOL: 1, WY: 12 },
      project_prefixes: { wrenyard: 'WY', gol: 'GOL' },
    })
  })
})
