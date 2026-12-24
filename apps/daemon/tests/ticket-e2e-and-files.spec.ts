import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { verifyAcceptanceArtifact } from '../lib/core/router/acceptance.mts'
import { currentFactPack } from '../lib/core/router/ticket-fact-sources.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { evidenceFileId } from '../lib/core/ticket/e2e.mts'
import { ticketFiles } from '../lib/core/ticket/files.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'

// Branch delivery automation spec, section C and BDC_4a.
describe('Ticket E2E declarations and unified files', () => {
  let root: string, workspace: string, state: string
  const board = <T,>(action: (store: TicketBoard) => T, readOnly = false) => TicketBoard.run(workspace, readOnly, action)
  const png = readFileSync(new URL('../../../docs/images/agents.png', import.meta.url))

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ticket-e2e-files-')))
    workspace = join(root, 'workspace'); state = join(root, 'state')
    mkdirSync(workspace)
    vi.stubEnv('WRENYARD_STATE_HOME', state)
    vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  })
  afterEach(async () => {
    vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true })
  })

  it('declares and replaces E2E items, then locks declarations after review begins', () => {
    const created = board(store => store.create({ title: 'Check the preview', project: 'sample', e2e: [{ title: 'Caption', description: 'The caption is readable' }, { title: 'Second view' }] }))
    expect(created.e2e).toMatchObject([{ id: 'e1', title: 'Caption', description: 'The caption is readable', status: 'pending', evidence: [] }, { id: 'e2', status: 'pending' }])
    const replaced = board(store => store.update(created.key, { e2e: [{ title: 'Mobile view', description: 'No clipping' }] }, 'local'))
    expect(replaced.e2e).toMatchObject([{ id: 'e1', title: 'Mobile view', status: 'pending' }])
    expect(() => board(store => store.create({ title: 'Invalid title', e2e: [{ title: '长'.repeat(41) }] }))).toThrow(expect.objectContaining({ code: 'invalid_e2e' }))
    expect(() => board(store => store.create({ type: 'story', title: 'Story', description: '## 验收标准\n- 保持原样。', e2e: [{ title: 'Not here' }] }))).toThrow(expect.objectContaining({ code: 'invalid_e2e' }))
    expect(() => board(store => store.markE2E(created.key, 'e1', 'passed', 'Too early'))).toThrow(expect.objectContaining({ code: 'invalid_transition' }))
    board(store => {
      store.claim(created.key, { todo_id: '1234abcd', worktree_id: '1234abcd', branch: 'main' })
      store.handOffFailure(created.key, 'The preview needs a decision.')
    })
    expect(() => board(store => store.update(created.key, { e2e: [] }, 'local'))).toThrow(expect.objectContaining({ code: 'e2e_locked' }))
    expect(board(store => store.view(created.key), true).e2e).toMatchObject([{ title: 'Mobile view' }])
  })

  it('locks E2E declarations during an automated review round that never enters review', () => {
    const todo = '1a2b3c4d'
    const { key } = board(store => store.create({ title: 'Lock the automated review', project: 'sample', e2e: [{ title: 'Caption' }] }))
    board(store => store.claim(key, { todo_id: todo, worktree_id: todo, branch: 'main' }))
    board(store => store.handoff(key, 'a'.repeat(40)))
    const handedOff = board(store => store.view(key), true)
    expect(handedOff.status).toBe('in_progress')
    expect(handedOff.history.some(entry => entry.to_status === 'in_review')).toBe(false)
    expect(() => board(store => store.update(key, { e2e: [] }, 'local'))).toThrow(expect.objectContaining({ code: 'e2e_locked' }))
    // The next Worker round ends that review round: declarations can be adjusted before its candidate arrives.
    board(store => store.requestWorkerRound(key, { id: 'round', text: 'Recapture the caption.' }, 2))
    expect(board(store => store.update(key, { e2e: [{ title: 'Caption and footer' }] }, 'local')).e2e).toMatchObject([{ title: 'Caption and footer' }])
  })

  it('binds nested evidence, requires evidence for a pass, records human release and resets on reopen', async () => {
    const todo = '1234abcd'
    const { key } = board(store => store.create({ title: 'Inspect the preview', project: 'sample', e2e: [{ title: 'Caption' }, { title: 'Empty state' }] }))
    const evidenceDir = join(state, 'evidence', key, todo)
    const uri = `state://evidence/${key}/${todo}/e2e/e1/preview.png`
    mkdirSync(join(evidenceDir, 'e2e', 'e1'), { recursive: true })
    copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), join(evidenceDir, 'e2e', 'e1', 'preview.png'))
    const artifact = { uri, ...await verifyAcceptanceArtifact(join(evidenceDir, 'e2e', 'e1', 'preview.png'), evidenceDir) }
    const commit = 'a'.repeat(40)
    board(store => { store.claim(key, { todo_id: todo, worktree_id: todo, branch: 'main' }); store.handoff(key, commit, [artifact]) })
    const bound = board(store => store.view(key), true)
    expect(bound.e2e).toMatchObject([{ evidence: [evidenceFileId(uri)], status: 'pending' }, { evidence: [], status: 'pending' }])
    expect(() => board(store => store.markE2E(key, 'e2', 'passed', 'Looks good'))).toThrow(expect.objectContaining({ code: 'e2e_evidence_missing' }))
    expect(board(store => store.markE2E(key, 'e1', 'passed', 'Caption matches the requested view')).e2e?.[0]).toMatchObject({ status: 'passed', checked_by: 'ticket-bot' })
    board(store => store.markE2E(key, 'e2', 'failed', 'The empty state is missing'))
    const reviewHash = reviewIntentHash(board(store => store.view(key), true))
    board(store => store.recordReview(key, commit, reviewHash, {
      whatChanged: 'Updated preview', whatVerified: 'Inspected the caption and empty state', decisionNeeded: true, reason: 'The empty state needs a decision',
    }, [artifact]))
    const approved = board(store => store.instruct(key, { kind: 'approve' }, 'local')).ticket
    expect(approved.e2e).toMatchObject([{ status: 'passed', checked_by: 'ticket-bot' }, { status: 'failed', note: '人工放行', checked_by: 'user' }])
    const reopened = board(store => store.reopen(key, 'in_progress', 'local', 'Try again'))
    expect(reopened.e2e).toMatchObject([{ status: 'pending', evidence: [] }, { status: 'pending', evidence: [] }])
    expect(reopened.e2e?.every(item => !item.note && !item.checked_by)).toBe(true)
    expect(() => board(store => store.update(key, { e2e: [{ title: 'Replacement' }] }, 'local'))).toThrow(expect.objectContaining({ code: 'e2e_locked' }))
  })

  // Source: Channel ask_question and tiered Bot authority spec, section 3.4.
  it('records the project channel Bot as the one who released unmet E2E items', () => {
    const { key } = board(store => store.create({ title: 'Release the preview', project: 'sample/web', e2e: [{ title: 'Caption' }] }))
    board(store => { store.move(key, 'in_progress', 'local') })
    const { ticket } = board(store => store.instruct(key, { kind: 'approve' }, 'bot:sample-bot'))
    expect(ticket.e2e).toMatchObject([{ status: 'pending', note: '频道 Bot 放行', checked_by: 'bot:sample-bot' }])
    expect(ticket.history.filter(entry => entry.field === 'e2e' || entry.instruction).map(entry => entry.actor)).toEqual(['bot:sample-bot', 'bot:sample-bot'])
  })

  it('drops dangling evidence bindings when meta is rebuilt and refuses a pass without a resolvable artifact', async () => {
    const todo = '1234abcd'
    const { key } = board(store => store.create({ title: 'Drop dangling evidence', project: 'sample', e2e: [{ title: 'Caption' }] }))
    const evidenceRoot = join(state, 'evidence', key, todo)
    mkdirSync(join(evidenceRoot, 'e2e', 'e1'), { recursive: true })
    copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), join(evidenceRoot, 'e2e', 'e1', 'shot.png'))
    const artifact = { uri: `state://evidence/${key}/${todo}/e2e/e1/shot.png`, ...await verifyAcceptanceArtifact(join(evidenceRoot, 'e2e', 'e1', 'shot.png'), evidenceRoot) }
    const firstCommit = 'a'.repeat(40), secondCommit = 'b'.repeat(40)
    board(store => { store.claim(key, { todo_id: todo, worktree_id: todo, branch: 'main' }); store.handoff(key, firstCommit, [artifact]) })
    expect(board(store => store.view(key), true).e2e?.[0].evidence).toEqual([evidenceFileId(artifact.uri)])
    board(store => store.requestWorkerRound(key, { id: 'round', text: 'Repeat the capture.' }, 2))
    board(store => store.queueRework(key, 'Start over from todo.'))
    expect(board(store => store.view(key), true)).toMatchObject({ status: 'todo', e2e: [{ evidence: [evidenceFileId(artifact.uri)] }] })
    board(store => store.claim(key, { todo_id: todo, worktree_id: todo, branch: 'main' }))
    expect(board(store => store.view(key), true)).toMatchObject({ status: 'in_progress', meta: { acceptance_evidence: [] }, e2e: [{ evidence: [] }] })
    board(store => store.handoff(key, secondCommit))
    expect(() => board(store => store.markE2E(key, 'e1', 'passed', 'No artifact backs this judgment.'))).toThrow(expect.objectContaining({ code: 'e2e_evidence_missing' }))
    // A stale id persisted by an older build is pruned before judging and never reaches files or the fact pack.
    const storedPath = join(workspace, 'tickets', `${key}.json`)
    const stored = JSON.parse(readFileSync(storedPath, 'utf8')) as { e2e: { evidence: string[] }[] }
    stored.e2e[0].evidence.push('ev:deadbeef')
    writeFileSync(storedPath, JSON.stringify(stored))
    expect(() => board(store => store.markE2E(key, 'e1', 'passed', 'The stale id must not count.'))).toThrow(expect.objectContaining({ code: 'e2e_evidence_missing' }))
    expect(JSON.parse(readFileSync(storedPath, 'utf8')).e2e[0].evidence).toEqual([])
    stored.e2e[0].evidence.push('ev:cafebabe')
    writeFileSync(storedPath, JSON.stringify(stored))
    expect(board(store => store.markE2E(key, 'e1', 'failed', 'The stale id cannot support a failed judgment either.')).e2e?.[0]).toMatchObject({ status: 'failed', evidence: [] })
    expect(JSON.parse(readFileSync(storedPath, 'utf8')).e2e[0].evidence).toEqual([])
    const view = board(store => store.view(key), true)
    expect((await ticketFiles(workspace, view)).some(file => file.id === 'ev:deadbeef')).toBe(false)
    const pack = await currentFactPack(workspace, view)
    expect(pack.sections.e2e.content).toMatchObject([{ evidence: [] }])
    expect(JSON.stringify(pack.sections.e2e.content)).not.toContain('ev:deadbeef')
  })

  it('migrates command-less execution gates once and leaves Stories unchanged', () => {
    const task = board(store => store.create({ title: 'Old execution', spec_tests: [
      { feature: 'Preview', rule: 'Old caption', example: 'Caption remains readable', kind: 'example', status: 'passed' },
      { feature: 'Gate', rule: 'Executable', example: 'Keep this command', kind: 'example', status: 'pending', command: 'true' },
    ] }))
    const completed = board(store => {
      const { key } = store.create({ title: 'Completed execution', spec_tests: [
        { feature: 'Preview', rule: 'Completed visual check', example: 'Already accepted', kind: 'example', status: 'passed' },
      ] })
      store.move(key, 'in_progress', 'local'); store.move(key, 'done', 'local')
      return { key }
    })
    const story = board(store => store.create({ type: 'story', title: 'Old story', description: '## 验收标准\n- 保持原样。', spec_tests: [
      { feature: 'Story', rule: 'Keep story acceptance', example: 'Unchanged', kind: 'example', status: 'pending' },
    ] }))
    const blank = board(store => store.create({ title: 'Legacy empty rule', spec_tests: [
      { feature: 'Preview', rule: 'Placeholder', example: 'No title to migrate', kind: 'example', status: 'passed' },
    ] }))
    const blankPath = join(workspace, 'tickets', `${blank.key}.json`)
    const blankRecord = JSON.parse(readFileSync(blankPath, 'utf8'))
    blankRecord.spec_tests[0].rule = ''
    writeFileSync(blankPath, JSON.stringify(blankRecord))
    expect(board(store => store.migrateE2EItems(), true)).toBe(2)
    expect(board(store => store.view(task.key), true)).toMatchObject({ spec_tests: [{ rule: 'Executable' }],
      e2e: [{ title: 'Old caption', description: 'Caption remains readable', status: 'pending', evidence: [] }] })
    expect(board(store => store.view(completed.key), true)).toMatchObject({ spec_tests: [],
      e2e: [{ title: 'Completed visual check', description: 'Already accepted', status: 'passed', evidence: [] }] })
    expect(board(store => store.view(story.key), true).spec_tests).toMatchObject([{ rule: 'Keep story acceptance' }])
    expect(board(store => store.view(story.key), true).e2e).toEqual([])
    expect(board(store => store.view(blank.key), true)).toMatchObject({ spec_tests: [{ rule: '' }], e2e: [] })
    const raw = readFileSync(join(workspace, 'tickets', `${task.key}.json`), 'utf8')
    expect(board(store => store.migrateE2EItems(), true)).toBe(0)
    expect(readFileSync(join(workspace, 'tickets', `${task.key}.json`), 'utf8')).toBe(raw)
  })
})
