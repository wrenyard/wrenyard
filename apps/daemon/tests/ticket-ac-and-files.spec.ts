import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { verifyAcceptanceArtifact } from '../lib/core/router/acceptance.mts'
import { currentFactPack } from '../lib/core/router/ticket-fact-sources.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { evidenceFileId, hasUnpassedAC } from '../lib/core/ticket/ac.mts'
import { ticketThreadFeed } from '../lib/core/ticket/thread-feed.mts'
import { ticketFiles } from '../lib/core/ticket/files.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'

// Branch delivery automation spec, section C and BDC_4a.
describe('Ticket AC declarations and unified files', () => {
  let root: string, workspace: string, state: string
  const board = <T,>(action: (store: TicketBoard) => T, readOnly = false) => TicketBoard.run(workspace, readOnly, action)

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ticket-ac-files-')))
    workspace = join(root, 'workspace'); state = join(root, 'state')
    mkdirSync(workspace)
    vi.stubEnv('WRENYARD_STATE_HOME', state)
    vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  })
  afterEach(async () => {
    vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true })
  })

  it('declares and replaces AC items, then locks declarations after review begins', () => {
    const created = board(store => store.create({ title: 'Check the preview', project: 'sample', ac: [{ title: 'Caption', description: 'The caption is readable' }, { title: 'Second view' }] }))
    expect(created.ac).toMatchObject([{ id: 'ac1', title: 'Caption', description: 'The caption is readable', status: 'pending', evidence: [] }, { id: 'ac2', status: 'pending' }])
    const replaced = board(store => store.update(created.key, { ac: [{ title: 'Mobile view', description: 'No clipping' }] }, 'local'))
    expect(replaced.ac).toMatchObject([{ id: 'ac1', title: 'Mobile view', status: 'pending' }])
    expect(() => board(store => store.create({ title: 'Invalid title', ac: [{ title: '长'.repeat(41) }] }))).toThrow(expect.objectContaining({ code: 'invalid_ac' }))
    expect(() => board(store => store.create({ type: 'story', title: 'Story', description: '## 验收标准\n- 保持原样。', ac: [{ title: 'Not here' }] }))).toThrow(expect.objectContaining({ code: 'invalid_ac' }))
    expect(() => board(store => store.markAc(created.key, 'ac1', 'passed', 'Too early', 'ticket-bot'))).toThrow(expect.objectContaining({ code: 'invalid_transition' }))
    board(store => {
      store.claim(created.key, { todo_id: '1234abcd', worktree_id: '1234abcd', branch: 'main' })
      store.handOffFailure(created.key, 'The preview needs a decision.')
    })
    expect(() => board(store => store.update(created.key, { ac: [] }, 'local'))).toThrow(expect.objectContaining({ code: 'ac_locked' }))
    expect(board(store => store.view(created.key), true).ac).toMatchObject([{ title: 'Mobile view' }])
  })

  it('locks AC declarations during an automated review round that never enters review', () => {
    const todo = '1a2b3c4d'
    const { key } = board(store => store.create({ title: 'Lock the automated review', project: 'sample', ac: [{ title: 'Caption' }] }))
    board(store => store.claim(key, { todo_id: todo, worktree_id: todo, branch: 'main' }))
    board(store => store.handoff(key, 'a'.repeat(40)))
    const handedOff = board(store => store.view(key), true)
    expect(handedOff.status).toBe('in_progress')
    expect(handedOff.history.some(entry => entry.to_status === 'in_review')).toBe(false)
    expect(() => board(store => store.update(key, { ac: [] }, 'local'))).toThrow(expect.objectContaining({ code: 'ac_locked' }))
    // The next Worker round ends that review round: declarations can be adjusted before its candidate arrives.
    board(store => store.requestWorkerRound(key, { id: 'round', text: 'Recapture the caption.' }, 2))
    expect(board(store => store.update(key, { ac: [{ title: 'Caption and footer' }] }, 'local')).ac).toMatchObject([{ title: 'Caption and footer' }])
  })

  it('binds evidence, requires it for a ticket Bot pass and retains decisions on reopen', async () => {
    const todo = '1234abcd'
    const { key } = board(store => store.create({ title: 'Inspect the preview', project: 'sample', ac: [{ title: 'Caption' }, { title: 'Empty state' }] }))
    const evidenceDir = join(state, 'evidence', key, todo)
    const uri = `state://evidence/${key}/${todo}/ac/ac1/preview.png`
    mkdirSync(join(evidenceDir, 'ac', 'ac1'), { recursive: true })
    copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), join(evidenceDir, 'ac', 'ac1', 'preview.png'))
    const artifact = { uri, ...await verifyAcceptanceArtifact(join(evidenceDir, 'ac', 'ac1', 'preview.png'), evidenceDir) }
    const commit = 'a'.repeat(40)
    board(store => { store.claim(key, { todo_id: todo, worktree_id: todo, branch: 'main' }); store.handoff(key, commit, [artifact]) })
    const bound = board(store => store.view(key), true)
    expect(bound.ac).toMatchObject([{ evidence: [evidenceFileId(uri)], status: 'pending' }, { evidence: [], status: 'pending' }])
    expect(() => board(store => store.markAc(key, 'ac2', 'passed', 'Looks good', 'ticket-bot'))).toThrow(expect.objectContaining({ code: 'ac_evidence_missing' }))
    expect(board(store => store.markAc(key, 'ac1', 'passed', 'Caption matches the requested view', 'ticket-bot')).ac?.[0]).toMatchObject({ status: 'passed', checked_by: 'ticket-bot' })
    board(store => store.markAc(key, 'ac2', 'failed', 'The empty state is missing', 'ticket-bot'))
    const reviewHash = reviewIntentHash(board(store => store.view(key), true))
    board(store => store.recordReview(key, commit, reviewHash, {
      whatChanged: 'Updated preview', whatVerified: 'Inspected the caption and empty state', decisionNeeded: true, reason: 'The empty state needs a decision',
    }, [artifact]))
    const approved = board(store => store.delivery(key, { actor: 'bot:sample-bot' }), true)
    expect(approved.ac).toMatchObject([{ status: 'passed', checked_by: 'ticket-bot' }, { status: 'failed', note: 'The empty state is missing', checked_by: 'ticket-bot' }])
    const reopened = board(store => store.queueRework(key, 'Try again', 'local'))
    expect(reopened.ac).toEqual(approved.ac)
    expect(reopened.meta?.acceptance_evidence).toEqual([artifact])
    expect(() => board(store => store.update(key, { ac: [{ title: 'Replacement' }] }, 'local'))).toThrow(expect.objectContaining({ code: 'ac_locked' }))
  })

  it('reads legacy e2e ticket fields, legacy e2e_id evidence bindings and legacy e2e/<id>/ paths', async () => {
    const todo = '1234abcd'
    const story = board(store => store.create({ type: 'story', title: 'Legacy story', project: 'sample',
      story_fields: { user_value: 'Read legacy evidence', acceptance_criteria: [{ given: 'Legacy record', when: 'Loaded', then: 'Evidence binds via ac_id' }] } }))
    const task = board(store => store.create({ title: 'Legacy execution', project: 'sample', parent: story.key }))
    const storyPath = join(workspace, 'tickets', `${story.key}.json`)
    const taskPath = join(workspace, 'tickets', `${task.key}.json`)
    const evidenceDir = join(state, 'evidence', task.key, todo)
    mkdirSync(join(evidenceDir, 'e2e', 'e1'), { recursive: true })
    copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), join(evidenceDir, 'e2e', 'e1', 'legacy.png'))
    const legacyUri = `state://evidence/${task.key}/${todo}/e2e/e1/legacy.png`
    const artifact = { uri: legacyUri, ...await verifyAcceptanceArtifact(join(evidenceDir, 'e2e', 'e1', 'legacy.png'), evidenceDir) }
    const rawTask = JSON.parse(readFileSync(taskPath, 'utf8'))
    delete rawTask.ac
    rawTask.e2e = [{ id: 'e1', title: 'Legacy visual', status: 'pending', evidence: [], updated_at: rawTask.updated_at }]
    writeFileSync(taskPath, JSON.stringify(rawTask))
    const rawStory = JSON.parse(readFileSync(storyPath, 'utf8'))
    rawStory.story_fields.acceptance_criteria[0].evidence = [{ ticket_key: task.key, ...artifact, e2e_id: 'e1' }]
    writeFileSync(storyPath, JSON.stringify(rawStory))
    const loadedStory = board(store => store.view(story.key), true)
    expect(loadedStory.story_fields?.acceptance_criteria[0].evidence?.[0]).toMatchObject({ ac_id: 'e1', uri: legacyUri })
    expect(loadedStory.story_fields?.acceptance_criteria[0].evidence?.[0]).not.toHaveProperty('e2e_id')
    board(store => { store.claim(task.key, { todo_id: todo, worktree_id: todo, branch: 'main' }); store.handoff(task.key, 'a'.repeat(40), [artifact]) })
    const loadedTask = board(store => store.view(task.key), true)
    expect(loadedTask.ac).toMatchObject([{ id: 'e1', title: 'Legacy visual', evidence: [evidenceFileId(legacyUri)] }])
    expect(loadedTask).not.toHaveProperty('e2e')
    expect((await ticketFiles(workspace, loadedTask)).find(file => file.kind === 'evidence')).toMatchObject({ ac_id: 'e1' })
  })

  it.each(['task', 'bug', 'subtask'] as const)('allows only the registered root Bot to waive a %s AC and preserves decisions on disk and in history', type => {
    const task = board(store => {
      const project = 'sample/web'
      const parent = type === 'subtask' ? store.create({ title: 'Build preview', project }).key : undefined
      return store.create({ type, parent, title: 'Release the preview', project, ac: [{ title: 'Caption' }] })
    })
    const { key } = task
    const mark = (actor: string, status: 'passed' | 'failed' | 'skipped' = 'skipped', registered = true) =>
      TicketBoard.run(workspace, false, store => store.markAc(key, 'ac1', status, 'Checked the preview', actor), undefined, id => registered && id === 'sample-bot')
    for (const actor of ['local', 'bot:other-bot', 'ticket-bot']) {
      expect(() => mark(actor)).toThrow(expect.objectContaining({ code: 'forbidden_actor' }))
    }
    const owner = 'bot:sample-bot'
    expect(() => mark(owner, 'passed', false)).toThrow(expect.objectContaining({ code: 'forbidden_actor' }))
    expect(hasUnpassedAC(task)).toBe(true)
    expect(hasUnpassedAC(mark(owner, 'failed'))).toBe(true)
    expect(hasUnpassedAC(mark(owner, 'passed'))).toBe(false)
    expect(hasUnpassedAC(mark(owner))).toBe(false)
    const saved = board(store => store.view(key), true)
    expect(saved.ac).toMatchObject([{ status: 'skipped', note: 'Checked the preview', checked_by: owner }])
    expect(ticketThreadFeed(saved, { journal: [] }).map(message => message.text)).toEqual(expect.arrayContaining([
      'AC「Caption」未通过', 'AC「Caption」已通过', 'AC「Caption」已跳过',
    ]))
  })

  it('drops dangling evidence bindings when meta is rebuilt and refuses a pass without a resolvable artifact', async () => {
    const todo = '1234abcd'
    const { key } = board(store => store.create({ title: 'Drop dangling evidence', project: 'sample', ac: [{ title: 'Caption' }] }))
    const evidenceRoot = join(state, 'evidence', key, todo)
    mkdirSync(join(evidenceRoot, 'ac', 'ac1'), { recursive: true })
    copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), join(evidenceRoot, 'ac', 'ac1', 'shot.png'))
    const artifact = { uri: `state://evidence/${key}/${todo}/ac/ac1/shot.png`, ...await verifyAcceptanceArtifact(join(evidenceRoot, 'ac', 'ac1', 'shot.png'), evidenceRoot) }
    const firstCommit = 'a'.repeat(40), secondCommit = 'b'.repeat(40)
    board(store => { store.claim(key, { todo_id: todo, worktree_id: todo, branch: 'main' }); store.handoff(key, firstCommit, [artifact]) })
    expect(board(store => store.view(key), true).ac?.[0].evidence).toEqual([evidenceFileId(artifact.uri)])
    board(store => store.requestWorkerRound(key, { id: 'round', text: 'Repeat the capture.' }, 2))
    board(store => store.queueRework(key, 'Start over from todo.'))
    expect(board(store => store.view(key), true)).toMatchObject({ status: 'todo', ac: [{ evidence: [evidenceFileId(artifact.uri)] }] })
    board(store => store.claim(key, { todo_id: todo, worktree_id: todo, branch: 'main' }))
    expect(board(store => store.view(key), true)).toMatchObject({ status: 'in_progress', meta: { acceptance_evidence: [artifact] }, ac: [{ evidence: [evidenceFileId(artifact.uri)] }] })
    board(store => store.handoff(key, secondCommit))
    rmSync(join(evidenceRoot, 'ac', 'ac1', 'shot.png'))
    expect(() => board(store => store.markAc(key, 'ac1', 'passed', 'Missing file', 'ticket-bot'))).toThrow(expect.objectContaining({ code: 'ac_evidence_missing' }))
    // A stale id persisted by an older build is pruned before judging and never reaches files or the fact pack.
    const storedPath = join(workspace, 'tickets', `${key}.json`)
    const stored = JSON.parse(readFileSync(storedPath, 'utf8')) as { ac: { evidence: string[] }[] }
    stored.ac[0].evidence = ['ev:deadbeef']
    writeFileSync(storedPath, JSON.stringify(stored))
    expect(() => board(store => store.markAc(key, 'ac1', 'passed', 'The stale id must not count.', 'ticket-bot'))).toThrow(expect.objectContaining({ code: 'ac_evidence_missing' }))
    expect(JSON.parse(readFileSync(storedPath, 'utf8')).ac[0].evidence).toEqual([])
    stored.ac[0].evidence.push('ev:cafebabe')
    writeFileSync(storedPath, JSON.stringify(stored))
    expect(board(store => store.markAc(key, 'ac1', 'failed', 'The stale id cannot support a failed judgment either.', 'ticket-bot')).ac?.[0]).toMatchObject({ status: 'failed', evidence: [] })
    expect(JSON.parse(readFileSync(storedPath, 'utf8')).ac[0].evidence).toEqual([])
    const view = board(store => store.view(key), true)
    expect((await ticketFiles(workspace, view)).some(file => file.id === 'ev:deadbeef')).toBe(false)
    const pack = await currentFactPack(workspace, view)
    expect(pack.sections.ac.content).toMatchObject([{ evidence: [] }])
    expect(JSON.stringify(pack.sections.ac.content)).not.toContain('ev:deadbeef')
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
      store.move(key, 'in_progress', 'local'); recordMerge(store, key)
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
    expect(board(store => store.migrateACItems(), true)).toBe(2)
    expect(board(store => store.view(task.key), true)).toMatchObject({ spec_tests: [{ rule: 'Executable' }],
      ac: [{ title: 'Old caption', description: 'Caption remains readable', status: 'pending', evidence: [] }] })
    expect(board(store => store.view(completed.key), true)).toMatchObject({ spec_tests: [],
      ac: [{ title: 'Completed visual check', description: 'Already accepted', status: 'passed', evidence: [] }] })
    expect(board(store => store.view(story.key), true).spec_tests).toMatchObject([{ rule: 'Keep story acceptance' }])
    expect(board(store => store.view(story.key), true).ac).toEqual([])
    expect(board(store => store.view(blank.key), true)).toMatchObject({ spec_tests: [{ rule: '' }], ac: [] })
    const raw = readFileSync(join(workspace, 'tickets', `${task.key}.json`), 'utf8')
    expect(board(store => store.migrateACItems(), true)).toBe(0)
    expect(readFileSync(join(workspace, 'tickets', `${task.key}.json`), 'utf8')).toBe(raw)
  })
})
