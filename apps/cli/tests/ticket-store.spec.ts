import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TicketBoard } from '../src/ticket/store.mts'
import type { TicketError } from '../src/ticket/types.mts'

// Source: Wrenyard V2 Spec 02, Feature 4 (Ticket Schema V2): optional project, exclusive 0..1 worktree, sessions and reopen.
describe('Ticket board schema V2', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ticket-board-v2-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  const write = <T,>(action: (board: TicketBoard) => T) => TicketBoard.run(root, false, action)
  const read = <T,>(action: (board: TicketBoard) => T) => TicketBoard.run(root, true, action)
  const code = (action: () => unknown) => {
    try { action() } catch (error) { return (error as TicketError).code }
    return 'ok'
  }
  const claim = (key: string, id: string) => write(board => board.claim(key, { todo_id: id, worktree_id: id, branch: `wrenyard/${id}` }))

  // Explicit device validation must leave the board unchanged on failure.
  it('checks execution devices against the target project before writing', () => {
    const dir = join(root, 'projects', 'demo')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'demo.wyproj'), JSON.stringify({ name: 'demo', description: 'Reports', hosts: { 'Atlas.local': dir, Boreal: dir } }))
    const input = { title: 'Export totals', project: 'demo' }
    const invalid = expect.objectContaining({ code: 'invalid_env', message: expect.stringMatching(/Typo.*demo.*Atlas, Boreal$/) })
    expect(() => write(board => board.create({ ...input, env: 'Typo' }))).toThrow(invalid)
    const task = write(board => board.create({ ...input, env: 'ATLAS' }))
    expect(task).toMatchObject({ key: 'DEMO-1', env: 'Atlas' })
    expect(() => write(board => board.update(task.key, { env: 'Typo', title: 'Changed' }, 'local'))).toThrow(invalid)
    expect(read(board => board.view(task.key))).toMatchObject({ ...input, env: 'Atlas' })
    expect(write(board => board.update(task.key, { env: 'boreal.LOCAL' }, 'local')).env).toBe('Boreal')
  })

  it('rejects remote targets and never redirects stored ones to a local branch', async () => {
    const input = { title: 'Check the target', project: 'demo' }
    const { key, delivery_target } = write(board => board.create(input))
    expect(delivery_target).toEqual({ branch: 'main', isDefault: true })
    for (const deliver_to of ['origin/main', 'refs/remotes/origin/main']) {
      expect(code(() => write(board => board.create({ ...input, deliver_to })))).toBe('unsupported_delivery_target')
      expect(code(() => write(board => board.update(key, { deliver_to }, 'local')))).toBe('unsupported_delivery_target')
    }
    const path = join(root, 'tickets', `${key}.json`)
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...stored, deliver_to: 'origin/main' }))
    expect(read(board => board.view(key)).delivery_target).toBeNull()
    await expect(TicketBoard.read(root, board => board.deliverySnapshot(key))).rejects.toMatchObject({ code: 'unsupported_delivery_target' })
    expect(write(board => board.update(key, { deliver_to: null }, 'local')).delivery_target).toEqual(delivery_target)
  })

  it('loads ticket files written before schema V2 with an empty session list', () => {
    const dir = join(root, 'tickets')
    mkdirSync(dir)
    const legacy = {
      key: 'OLD-1', type: 'task', title: 'Legacy', description: '', status: 'todo', priority: 'medium', labels: [], assignee: null,
      reporter: 'local', parent: null, blocks: [], blocked_by: [], blocked_reason: null, resolution: null, spec_paths: [], spec_tests: [],
      comments: [], history: [], created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    }
    writeFileSync(join(dir, 'OLD-1.json'), JSON.stringify({ ...legacy, project: 'demo' }))
    writeFileSync(join(dir, 'OLD-2.json'), JSON.stringify({ ...legacy, key: 'OLD-2' }))
    expect(read(board => board.view('OLD-1'))).toMatchObject({ project: 'demo', sessions: [], meta: null, acceptance: null })
    expect(read(board => board.list({ project: null }).map(ticket => ticket.key))).toEqual(['OLD-2'])
    writeFileSync(join(dir, 'OLD-3.json'), JSON.stringify({ ...legacy, key: 'OLD-3', sessions: [{ sessionId: 's1' }] }))
    expect(code(() => read(board => board.list()))).toBe('invalid_file')
  })

  // ST-1: unified ticket status spec, section 3.4.
  it('reads a stored in_review ticket as in progress without writing the file', () => {
    const dir = join(root, 'tickets')
    mkdirSync(dir)
    const entry = { id: 'h1', timestamp: '2026-01-02T00:00:00.000Z', actor: 'ticket-bot', action: 'transition', from_status: 'in_progress',
      to_status: 'in_review', reason: 'Checks failed.', summary: 'in_progress -> in_review' }
    const legacy = { type: 'task', title: 'Legacy', description: '', status: 'in_review', priority: 'medium', labels: [], assignee: null, project: 'demo',
      reporter: 'local', parent: null, blocks: [], blocked_by: [], blocked_reason: null, resolution: null, spec_paths: [], spec_tests: [], comments: [],
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-03T00:00:00.000Z' }
    const bound = { todo_id: 'a1b2c3d4', worktree_id: 'a1b2c3d4', branch: 'wrenyard/a1b2c3d4' }
    const files = [
      { ...legacy, key: 'OLD-1', history: [entry], meta: bound },
      { ...legacy, key: 'OLD-2', history: [], meta: { ...bound, todo_id: 'b2c3d4e5', worktree_id: 'b2c3d4e5' } },
      { ...legacy, key: 'OLD-3', history: [entry], meta: null },
    ].map(ticket => ({ path: join(dir, `${ticket.key}.json`), text: JSON.stringify(ticket) }))
    for (const { path, text } of files) writeFileSync(path, text)

    const [router, undated, manual] = ['OLD-1', 'OLD-2', 'OLD-3'].map(key => read(board => board.view(key)))
    expect(router).toMatchObject({ status: 'in_progress', history: [entry],
      meta: { awaiting_decision: { at: entry.timestamp, actor: 'ticket-bot', reason: 'Checks failed.' } } })
    expect(undated).toMatchObject({ status: 'in_progress', meta: { awaiting_decision: { at: legacy.updated_at } } })
    expect(manual.status).toBe('in_progress')
    expect(manual.meta?.awaiting_decision).toBeUndefined()
    expect(read(board => board.list({ status: ['in_review'] }).map(ticket => ticket.key))).toEqual(['OLD-1', 'OLD-2', 'OLD-3'])
    // A command that changes another ticket leaves these files alone too.
    write(board => board.create({ title: 'Another', project: 'demo' }))
    for (const { path, text } of files) expect(readFileSync(path, 'utf8')).toBe(text)
  })

  it('rejects a router claim on a worktree another ticket holds and leaves the ticket in todo', () => {
    write(board => board.create({ title: 'Holder', project: 'demo', status: 'todo' }))
    write(board => board.create({ title: 'Contender', project: 'demo', status: 'todo' }))
    claim('DEMO-1', 'a1b2c3d4')
    expect(code(() => claim('DEMO-2', 'a1b2c3d4'))).toBe('worktree_already_claimed')
    expect(read(board => board.view('DEMO-2'))).toMatchObject({ status: 'todo', meta: null })
    expect(code(() => write(board => board.update('DEMO-2', { worktree_id: 'a1b2c3d4' }, 'local')))).toBe('worktree_already_claimed')
    // A worktree bound outside the router is not silently replaced by the dispatch.
    write(board => board.update('DEMO-2', { worktree_id: 'manual-wt' }, 'local'))
    expect(code(() => claim('DEMO-2', 'e5f6a7b8'))).toBe('worktree_conflict')
    expect(claim('DEMO-2', 'manual-wt').meta).toMatchObject({ todo_id: 'manual-wt', worktree_id: 'manual-wt' })
  })

  it('never claims a worktree for a project-less ticket', () => {
    write(board => board.create({ title: 'Discussion', status: 'todo' }))
    expect(code(() => claim('TKT-1', 'a1b2c3d4'))).toBe('worktree_requires_project')
    expect(read(board => board.view('TKT-1'))).toMatchObject({ project: null, status: 'todo', meta: null })
  })

  it('reopens a router-managed review for rework on the same todo, worktree and branch', () => {
    write(board => board.create({ title: 'Managed', project: 'demo', status: 'todo' }))
    claim('DEMO-1', 'a1b2c3d4')
    write(board => {
      board.handoff('DEMO-1', 'abcdef1')
      board.handOffFailure('DEMO-1', 'Request human review')
    })
    const reopened = write(board => board.queueRework('DEMO-1', 'Acceptance failed', 'carbon'))
    expect(reopened).toMatchObject({ status: 'todo', resolution: null, blocked_reason: null })
    expect(reopened.meta).toMatchObject({ todo_id: 'a1b2c3d4', worktree_id: 'a1b2c3d4', branch: 'wrenyard/a1b2c3d4', candidate_commit: null, attempts: 1 })
    expect(code(() => write(board => board.update('DEMO-1', { worktree_id: null }, 'local')))).toBe('worktree_managed')
    // The next dispatch keeps the original bindings even if the router proposes a new todo.
    expect(claim('DEMO-1', 'ffff0000').meta).toMatchObject({ todo_id: 'a1b2c3d4', worktree_id: 'a1b2c3d4', branch: 'wrenyard/a1b2c3d4', attempts: 2 })
  })

  it('hands a gate failure to the channel Owner before or after its Worker round request', () => {
    write(board => board.create({ title: 'Round first', project: 'demo', status: 'todo' }))
    claim('DEMO-1', 'a1b2c3d4')
    write(board => {
      board.recordGateFailure('DEMO-1', { code: 'failed_spec_tests', detail: 'The gate failed.' })
      board.requestWorkerRound('DEMO-1', { id: 'round-1', text: 'Fix the gate.' }, 3)
    })
    expect(read(board => board.view('DEMO-1').meta?.last_failure)).toBeUndefined()
    // The escalation still applies after the Worker round request cleared the failure.
    write(board => board.handOffFailure('DEMO-1', 'The Worker round budget is exhausted.'))
    expect(read(board => board.view('DEMO-1'))).toMatchObject({ status: 'in_progress', meta: { awaiting_decision: { actor: 'ticket-bot' } } })

    write(board => board.create({ title: 'Escalation first', project: 'demo', status: 'todo' }))
    claim('DEMO-2', 'b2c3d4e5')
    write(board => {
      board.recordGateFailure('DEMO-2', { code: 'failed_spec_tests', detail: 'The gate failed.' })
      board.handOffFailure('DEMO-2', 'The Owner must decide.')
    })
    expect(read(board => board.view('DEMO-2'))).toMatchObject({ status: 'in_progress', meta: { awaiting_decision: { actor: 'ticket-bot' } } })
    // The reverse order resumes automation instead of leaving the ticket parked.
    write(board => board.requestWorkerRound('DEMO-2', { id: 'round-2', text: 'Fix the gate.' }, 3))
    expect(read(board => board.view('DEMO-2'))).toMatchObject({ status: 'in_progress', meta: { worker_request: { id: 'round-2' } } })

    write(board => board.create({ title: 'Integration failure', project: 'demo', status: 'todo' }))
    claim('DEMO-3', 'c3d4e5f6')
    write(board => {
      board.recordIntegrationFailure('DEMO-3', { code: 'integration_conflict', target: 'main@abcdef1', conflicts: ['change.txt'],
        at: new Date().toISOString() }, 'The rebase conflicted.')
      board.requestWorkerRound('DEMO-3', { id: 'round-3', text: 'Resolve the conflict.' }, 3)
      board.handOffFailure('DEMO-3', 'The Owner must resolve the conflict.')
    })
    expect(read(board => board.view('DEMO-3'))).toMatchObject({ status: 'blocked', blocked_reason: 'The Owner must resolve the conflict.' })
  })

  it('releases a merged worktree to other tickets and refuses to reopen the merged ticket onto it', () => {
    write(board => board.create({ title: 'Merged', project: 'demo', status: 'todo' }))
    write(board => board.create({ title: 'Successor', project: 'demo' }))
    claim('DEMO-1', 'a1b2c3d4')
    write(board => board.handoff('DEMO-1', 'abcdef1'))
    const delivered = write(board => board.completeDelivery('DEMO-1', {}, { candidate: 'abcdef1', commit: 'abcdef1', mergedBranch: 'main', released: false, evidence: [] }))
    expect(delivered.meta).not.toHaveProperty('pushed')
    expect(delivered.meta).not.toHaveProperty('remote_ref')
    expect(delivered.meta).toMatchObject({ worktree_id: 'a1b2c3d4', merged_branch: 'main' })
    write(board => board.update('DEMO-2', { worktree_id: 'a1b2c3d4' }, 'local'))
    expect(code(() => write(board => board.reopen('DEMO-1', 'in_progress', 'local')))).toBe('worktree_already_claimed')
    expect(read(board => board.view('DEMO-1'))).toMatchObject({ status: 'done', resolution: 'done' })
    write(board => board.update('DEMO-2', { worktree_id: null }, 'local'))
    const back = write(board => board.reopen('DEMO-1', 'todo', 'local'))
    expect(back.meta).toMatchObject({ worktree_id: null, commit: null, merged_branch: null, merged_at: null })
    expect(back.history.at(-1)).toMatchObject({ from_status: 'done', to_status: 'todo', from: { commit: 'abcdef1', merged_branch: 'main' } })
  })

  it('persists session references and channel bridge fields across board runs', () => {
    write(board => board.create({ title: 'From channel', status: 'todo', sourceChannelId: 'ch-general', sourceThreadId: 'th-7' }))
    write(board => board.move('TKT-1', 'in_progress', 'local'))
    write(board => board.addSession('TKT-1', { sessionId: 'w1', kind: 'router-worker', model: 'zhipu/glm-5.4' }, 'router'))
    write(board => board.updateSession('TKT-1', { sessionId: 'w1', status: 'interrupted' }, 'router'))
    const stored = JSON.parse(readFileSync(join(root, 'tickets', 'TKT-1.json'), 'utf8'))
    expect(stored).toMatchObject({ project: null, sourceChannelId: 'ch-general', sourceThreadId: 'th-7' })
    expect(stored.sessions).toMatchObject([{ sessionId: 'w1', kind: 'router-worker', model: 'zhipu/glm-5.4', status: 'interrupted' }])
    expect(read(board => board.view('TKT-1').sessions)).toEqual(stored.sessions)
  })

  // Source: unified durable session view spec, section 2.1.
  it('reads the records of one resumed Router Worker attempt as one session and lets a continuation ID update it', () => {
    write(board => board.create({ title: 'Resumed', project: 'demo', status: 'todo' }))
    claim('DEMO-1', 'a1b2c3d4')
    // Records as the Router wrote them before one attempt kept one session: one per run, every pause marked interrupted.
    for (const [sessionId, status, model] of [['router-a1b2c3d4-1', 'interrupted', 'm/primary'], ['router-a1b2c3d4-1-r1', 'interrupted', 'm/primary'],
      ['router-a1b2c3d4-1-r2', 'running', 'm/fallback']] as const) {
      write(board => board.addSession('DEMO-1', { sessionId, kind: 'router-worker', model, piSessionId: 'pi-1', status }, 'router'))
    }
    write(board => board.addSession('DEMO-1', { sessionId: 'router-a1b2c3d4-2', kind: 'router-worker', model: 'm/primary' }, 'router'))
    write(board => board.addSession('DEMO-1', { sessionId: 'review-1', kind: 'reviewer', model: 'm/reviewer', focus: 'code' }, 'router'))
    const stored = JSON.parse(readFileSync(join(root, 'tickets', 'DEMO-1.json'), 'utf8')).sessions as { sessionId: string; createdAt: string; updatedAt: string }[]
    expect(stored.map(ref => ref.sessionId)).toEqual(['router-a1b2c3d4-1', 'router-a1b2c3d4-1-r1', 'router-a1b2c3d4-1-r2', 'router-a1b2c3d4-2', 'review-1'])
    // The three records of the first attempt read as its first run's session with the newest record's state.
    const merged = read(board => board.view('DEMO-1').sessions)!
    expect(merged.map(ref => ref.sessionId)).toEqual(['router-a1b2c3d4-1', 'router-a1b2c3d4-2', 'review-1'])
    expect(merged[0]).toMatchObject({ kind: 'router-worker', status: 'running', model: 'm/fallback', piSessionId: 'pi-1', createdAt: stored[0]!.createdAt, updatedAt: stored[2]!.updatedAt })
    expect(read(board => board.list()[0]!.sessions)).toEqual(merged)
    // A continuation ID names the session it continues: the update lands on its first run's record.
    write(board => board.updateSession('DEMO-1', { sessionId: 'router-a1b2c3d4-1-r2', status: 'completed' }, 'router'))
    expect(read(board => board.view('DEMO-1').sessions![0])).toMatchObject({ sessionId: 'router-a1b2c3d4-1', status: 'completed' })
    expect(JSON.parse(readFileSync(join(root, 'tickets', 'DEMO-1.json'), 'utf8')).sessions[0]).toMatchObject({ sessionId: 'router-a1b2c3d4-1', status: 'completed' })
  })
})
