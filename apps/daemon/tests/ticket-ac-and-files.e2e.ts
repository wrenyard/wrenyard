// L3 half of ticket-ac-and-files.spec.ts: these tests start real child processes (git, node, sh, ps, ffmpeg). The in-process cases stay in
// ticket-ac-and-files.spec.ts. docs/development.md describes the test tiers.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { captureAcceptance, verifyAcceptanceArtifact } from '../lib/core/router/acceptance.mts'
import { viewEvidence } from '../lib/core/router/evidence-view.mts'
import { clearWorkerMedia, workerMediaDir } from '../lib/core/router/worker-context.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { evidenceFileId } from '../lib/core/ticket/ac.mts'
import { factTicketFiles } from '../lib/core/ticket/files.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { reviewClipPath } from './review-clip.ts'
import { createTicketDaemon, runCli } from '../../cli/tests/ticket-daemon.ts'

// Branch delivery automation spec, section C and BDC_4a.
describe('Ticket AC declarations and unified files', () => {
  let root: string, workspace: string, state: string, runtime: AgentExecutor | undefined, service: TicketRouterService | undefined, rpc: RpcRouter
  const board = <T,>(action: (store: TicketBoard) => T, readOnly = false) => TicketBoard.run(workspace, readOnly, action)
  const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
  const png = readFileSync(new URL('../../../docs/images/agents.png', import.meta.url))

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ticket-ac-files-')))
    workspace = join(root, 'workspace'); state = join(root, 'state')
    mkdirSync(workspace)
    vi.stubEnv('WRENYARD_STATE_HOME', state)
    vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  })
  afterEach(async () => {
    await service?.stop(); await runtime?.shutdown(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true })
  })

  function project() {
    const checkout = join(root, 'checkout')
    execFileSync('git', ['init', '-qb', 'main', checkout])
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'chore: initialize'], { cwd: checkout })
    const dir = join(workspace, 'projects', 'sample')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'sample.fmproj'), JSON.stringify({ name: 'sample', description: 'Fixture', hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
    return checkout
  }

  it('captures nested AC media and descriptions through the real acceptance collector', async () => {
    const todo = '1234abcd'
    const { key } = board(store => store.create({ title: 'Collect nested evidence', project: 'sample', ac: [{ title: 'Caption' }] }))
    const inbox = await workerMediaDir(key, todo)
    const nested = join(inbox, 'ac', 'ac1')
    mkdirSync(nested, { recursive: true })
    copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), join(nested, 'shot.png'))
    copyFileSync(reviewClipPath(), join(nested, 'clip.webm'))
    copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), join(inbox, 'overview.png'))
    writeFileSync(join(nested, 'shot.md'), 'The caption is fully visible.')
    writeFileSync(join(nested, 'clip.md'), 'The recording demonstrates the complete interaction.')
    writeFileSync(join(inbox, 'overview.md'), 'The general workspace overview.')
    const artifacts = await captureAcceptance({ ticket: { key, acceptance: null }, todoId: todo, worktree: root, attempt: 1, round: 0 })
    if (!Array.isArray(artifacts)) throw new Error(artifacts.detail)
    expect(artifacts).toHaveLength(3)
    const commit = 'a'.repeat(40)
    board(store => { store.claim(key, { todo_id: todo, worktree_id: todo, branch: 'main' }); store.handoff(key, commit, artifacts) })
    const bound = board(store => store.view(key), true)
    const nestedArtifacts = artifacts.filter(item => item.uri.includes('/ac/ac1/'))
    expect(bound.ac?.[0].evidence).toEqual(expect.arrayContaining(nestedArtifacts.map(item => evidenceFileId(item.uri))))
    expect(bound.ac?.[0].evidence).toHaveLength(2)
    expect(bound.ac?.[0].evidence).not.toContain(evidenceFileId(artifacts.find(item => item.uri.endsWith('/overview.png'))!.uri))
    for (const artifact of nestedArtifacts) {
      const result = await viewEvidence(key, artifacts, { id: evidenceFileId(artifact.uri) }, false)
      const text = result.result[0] as { text: string }
      const manifest = JSON.parse(text.text)
      expect(manifest.description).toBe(artifact.uri.endsWith('.webm') ? 'The recording demonstrates the complete interaction.' : 'The caption is fully visible.')
    }
  }, 30_000)

  it('routes agent AC decisions and verified attachments through the daemon for a Story and Task', async () => {
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: root })
    runtime = new AgentExecutor({ readConfig })
    service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime, undefined, undefined, id => id === 'sample-bot')
    rpc = new RpcRouter()
    registerTicketHandlers(rpc, service, runtime, readConfig)
    const owner = 'bot:sample-bot'
    const story = await call('ticket.create', { type: 'story', project: 'sample', title: 'Export preview', story_fields: {
      user_value: 'Review the export', acceptance_criteria: [{ given: 'A report', when: 'Exported', then: 'Caption is visible' }],
    } })
    board(store => store.move(story.key, 'in_progress', 'local'))
    const upload = await call('ticket.attachment.upload', { name: 'source.png', data: png.toString('base64') })
    const spec = 'docs/preview.md'
    mkdirSync(join(workspace, 'docs'))
    writeFileSync(join(workspace, spec), '# Caption')
    const task = await call('ticket.create', { project: 'sample', title: 'Render preview', parent: story.key,
      ac: [{ title: 'Caption', story_ac_id: 'ac1' }], uploads: [upload.token], spec_paths: [spec] })
    expect(task.ac?.[0].status).toBe('pending')
    const key = task.key, todoId = '1234abcd'
    const media = join(await workerMediaDir(key, todoId), 'ac', 'ac1')
    mkdirSync(media, { recursive: true })
    copyFileSync(reviewClipPath(), join(media, 'preview.webm'))
    writeFileSync(join(media, 'preview.md'), 'Preview recording')
    const artifacts = await captureAcceptance({ ticket: task, todoId, worktree: root, attempt: 1, round: 0 })
    if (!Array.isArray(artifacts)) throw new Error(artifacts.detail)
    board(store => {
      store.claim(key, { todo_id: todoId, worktree_id: todoId, branch: 'main' })
      store.handoff(key, 'a'.repeat(40), artifacts)
    })
    const mark = (target: string, status: string, actor: string) => rpc.invoke('ticket.ac.mark', {
      key: target, id: 'ac1', status, note: 'Reviewed preview',
    }, { actor }) as Promise<TicketView>
    const denied = { data: { code: 'forbidden_actor' } }
    for (const actor of ['ticket-bot', owner]) {
      await expect(rpc.invoke('ticket.ac.mark', { key, id: 'ac1', status: 'failed', note: 'Spoofed', actor })).rejects.toMatchObject(denied)
    }
    await expect(mark(key, 'failed', 'local')).rejects.toMatchObject(denied)
    await expect(mark(key, 'skipped', 'ticket-bot')).rejects.toMatchObject(denied)
    await expect(mark(story.key, 'failed', 'ticket-bot')).rejects.toMatchObject(denied)
    await expect(mark(story.key, 'passed', owner)).rejects.toMatchObject({ data: { code: 'story_ac_unmet' } })
    await expect(mark(story.key, 'failed', owner)).resolves.toMatchObject({ story_fields: { acceptance_criteria: [{ status: 'failed' }] } })
    await expect(mark(key, 'failed', 'ticket-bot')).resolves.toMatchObject({ ac: [{ status: 'failed' }] })
    await expect(mark(key, 'skipped', owner)).resolves.toMatchObject({ ac: [{ status: 'skipped' }] })
    await expect(mark(key, 'passed', 'ticket-bot')).resolves.toMatchObject({ ac: [{ status: 'passed' }] })
    const { attachments } = await call('ticket.attachments.list', { key, scope: 'workspace' })
    expect(attachments).toMatchObject([{ kind: 'spec' }, { kind: 'upload', id: upload.id },
      { kind: 'evidence', ac_id: 'ac1', width: 160, height: 90, duration_ms: expect.any(Number), description: 'Preview recording' }])
    for (const params of [{ id: upload.id }, { id: attachments[2].id, frame: 1 }, { id: artifacts[0].uri, atSeconds: 0.2 }]) {
      const { result } = await call('ticket.attachments.view', { key, ...params })
      expect(result[1]).toMatchObject({ type: 'image', data: expect.any(String) })
    }
    for (const selection of [{ frame: 1, atSeconds: 0 }, { frame: 0 }, { frame: 9 }, { atSeconds: -1 }]) {
      await expect(call('ticket.attachments.view', { key, id: artifacts[0].uri, ...selection })).rejects.toMatchObject({ code: -32602 })
    }
    board(store => store.completeDelivery(key, { actor: 'router' }, { candidate: 'a'.repeat(40), commit: 'a'.repeat(40), released: false, evidence: artifacts }))
    const linked = await call('ticket.attachments.list', { key: story.key })
    expect(linked.attachments).toMatchObject([{ id: attachments[2].id, ac_id: 'ac1' }])
    await expect(call('ticket.attachments.view', { key: story.key, id: linked.attachments[0].id, frame: 2 })).resolves.toMatchObject({ result: [{ type: 'text' }, { type: 'image' }] })
    expect((await mark(story.key, 'passed', owner)).status).toBe('done')
    for (const method of ['ticket.storyAc.mark', 'ticket.evidence']) await expect(rpc.invoke(method, { key })).rejects.toMatchObject({ code: -32601 })
  })

  it('retains judgments and evidence across Worker rounds and delivers the complete union', async () => {
    project()
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { default: { model: 'fixture/model' } } }, { configDir: root })
    runtime = new AgentExecutor({ readConfig, resolveExecutable: async () => { throw new Error('Not used') }, env: process.env })
    service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    rpc = new RpcRouter(); registerTicketHandlers(rpc, service, runtime, readConfig)
    const { key } = board(store => store.create({ title: 'Review two media rounds', project: 'sample', ac: [{ title: 'Caption' }] }))
    const tree = await service.engine.projects.createWorktree('sample')
    const worktree = tree.path
    const branch = tree.branch
    const evidenceRoot = join(state, 'evidence', key, tree.worktree_id)
    const nested = join(evidenceRoot, 'ac', 'ac1')
    mkdirSync(nested, { recursive: true })
    const firstPath = join(nested, 'shot.png'), secondPath = join(nested, 'clip.webm')
    copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), firstPath)
    copyFileSync(reviewClipPath(), secondPath)
    const first = { uri: `state://evidence/${key}/${tree.worktree_id}/ac/ac1/shot.png`, ...await verifyAcceptanceArtifact(firstPath, evidenceRoot) }
    const second = { uri: `state://evidence/${key}/${tree.worktree_id}/ac/ac1/clip.webm`, ...await verifyAcceptanceArtifact(secondPath, evidenceRoot) }
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim()
    const commit = (name: string, text: string) => {
      writeFileSync(join(worktree, name), text)
      execFileSync('git', ['add', name], { cwd: worktree })
      execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '-qm', `feat: add ${name}`], { cwd: worktree })
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim()
    }
    const firstCommit = commit('first.txt', 'first\n')
    board(store => { store.claim(key, { todo_id: tree.worktree_id, worktree_id: tree.worktree_id, branch }); store.handoff(key, firstCommit, [first]) })
    const marked = await rpc.invoke('ticket.ac.mark', { key, id: 'ac1', status: 'passed', note: 'The screenshot matches the caption.' }, { actor: 'ticket-bot' }) as TicketView
    board(store => store.requestWorkerRound(key, { id: 'second-round', text: 'Capture the complete interaction.' }, 2))
    expect(board(store => store.view(key), true).ac).toEqual(marked.ac)
    const secondCommit = commit('second.txt', 'second\n')
    board(store => store.updateCandidateCommit(key, firstCommit, secondCommit, false))
    expect((await call('ticket.get', { key })).ac).toEqual(marked.ac)
    board(store => store.handoff(key, secondCommit, [second]))
    const reviewHash = reviewIntentHash(board(store => store.view(key), true))
    board(store => store.recordReview(key, secondCommit, reviewHash, { whatChanged: 'Added the recording', whatVerified: 'Checked both media files', decisionNeeded: true,
      reason: 'The complete interaction is ready for review' }, [second]))
    const reviewed = board(store => store.view(key), true)
    const union = reviewed.meta!.acceptance_evidence.map(item => item.uri)
    const expectedIds = [first, second].map(item => evidenceFileId(item.uri)).sort()
    expect([...reviewed.ac![0].evidence].sort()).toEqual(expectedIds)
    expect([...union].sort()).toEqual([first.uri, second.uri].sort())
    for (const id of expectedIds) {
      expect(await call('ticket.file.read', { key, id })).toMatchObject({ id, kind: 'evidence', url: expect.stringContaining(`/api/evidence/${key}/`) })
    }
    expect(reviewed.comments.find(comment => comment.body.includes('验收报告'))?.evidence?.map(item => item.uri)).toEqual(union)
    const timestamp = new Date().toISOString()
    service.engine.state.writeTodo({ id: tree.worktree_id, ticket_key: key, project: 'sample', status: 'ready', attempt: 1,
      worktree_id: tree.worktree_id, worktree_path: worktree, branch, base_sha: base, candidate_commit: secondCommit,
      verified_commit: secondCommit, verified_intent: reviewHash, verified_evidence: [second], merged_commit: null,
      error: null, blocked_reason: null, created_at: timestamp, updated_at: timestamp,
      worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', pid: null, started_at: timestamp, finished_at: timestamp,
        exit_code: 0, events_log: join(evidenceRoot, 'worker-events.jsonl'), result_file: join(evidenceRoot, 'worker-result.json') } })
    await expect(call('ticket.deliver', { key })).resolves.toMatchObject({ status: 'done' })
    const delivered = await call('ticket.get', { key })
    const evidenceFiles = delivered.files.filter(file => file.kind === 'evidence')
    expect(evidenceFiles.map(file => file.uri)).toEqual(expect.arrayContaining([first.uri, second.uri]))
    expect(evidenceFiles).toHaveLength(2)
    expect(delivered.meta!.acceptance_evidence.map(item => item.uri).sort()).toEqual(evidenceFiles.map(file => file.uri).sort())
  }, 30_000)

  it('delivers evidence captured in real attempt round directories with only the last round verified', async () => {
    project()
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { default: { model: 'fixture/model' } } }, { configDir: root })
    runtime = new AgentExecutor({ readConfig, resolveExecutable: async () => { throw new Error('Not used') }, env: process.env })
    service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    rpc = new RpcRouter(); registerTicketHandlers(rpc, service, runtime, readConfig)
    const { key } = board(store => store.create({ title: 'Deliver two attempt rounds', project: 'sample', ac: [{ title: 'Caption' }] }))
    const tree = await service.engine.projects.createWorktree('sample')
    const branch = tree.branch
    const commit = (name: string, text: string) => {
      writeFileSync(join(tree.path, name), text)
      execFileSync('git', ['add', name], { cwd: tree.path })
      execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '-qm', `feat: add ${name}`], { cwd: tree.path })
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tree.path, encoding: 'utf8' }).trim()
    }
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tree.path, encoding: 'utf8' }).trim()
    const firstCommit = commit('first.txt', 'first\n')
    const round1 = await workerMediaDir(key, tree.worktree_id)
    const evidenceRoot = dirname(round1)
    expect(round1).toBe(join(state, 'evidence', key, tree.worktree_id, 'current'))
    mkdirSync(join(round1, 'ac', 'ac1'), { recursive: true })
    copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), join(round1, 'ac', 'ac1', 'shot.png'))
    writeFileSync(join(round1, 'ac', 'ac1', 'shot.md'), 'The first-round caption is visible.')
    const captured1 = await captureAcceptance({ ticket: { key, acceptance: null }, todoId: tree.worktree_id, worktree: tree.path, attempt: 1, round: 1 })
    if (!Array.isArray(captured1)) throw new Error(captured1.detail)
    const firstUri = `state://evidence/${key}/${tree.worktree_id}/attempt-1-round-1/ac/ac1/shot.png`
    expect(captured1.map(item => item.uri)).toEqual([firstUri])
    board(store => { store.claim(key, { todo_id: tree.worktree_id, worktree_id: tree.worktree_id, branch }); store.handoff(key, firstCommit, captured1) })
    board(store => store.requestWorkerRound(key, { id: 'round-2', text: 'Capture the recording.' }, 2))
    await clearWorkerMedia(key, tree.worktree_id)
    const round2 = await workerMediaDir(key, tree.worktree_id)
    expect(round2).toBe(round1)
    mkdirSync(join(round2, 'ac', 'ac1'), { recursive: true })
    copyFileSync(reviewClipPath(), join(round2, 'ac', 'ac1', 'clip.webm'))
    writeFileSync(join(round2, 'ac', 'ac1', 'clip.md'), 'The second-round recording is visible.')
    const captured2 = await captureAcceptance({ ticket: { key, acceptance: null }, todoId: tree.worktree_id, worktree: tree.path, attempt: 1, round: 2 })
    if (!Array.isArray(captured2)) throw new Error(captured2.detail)
    const secondUri = `state://evidence/${key}/${tree.worktree_id}/attempt-1-round-2/ac/ac1/clip.webm`
    expect(captured2.map(item => item.uri)).toEqual([secondUri])
    const secondCommit = commit('second.txt', 'second\n')
    board(store => store.handoff(key, secondCommit, captured2))
    const reviewHash = reviewIntentHash(board(store => store.view(key), true))
    board(store => store.recordReview(key, secondCommit, reviewHash, { whatChanged: 'Captured both rounds', whatVerified: 'Checked the screenshot and the recording', decisionNeeded: true,
      reason: 'Both rounds are ready for delivery' }, captured2))
    const timestamp = new Date().toISOString()
    service.engine.state.writeTodo({ id: tree.worktree_id, ticket_key: key, project: 'sample', status: 'ready', attempt: 1,
      worktree_id: tree.worktree_id, worktree_path: tree.path, branch, base_sha: base, candidate_commit: secondCommit,
      verified_commit: secondCommit, verified_intent: reviewHash, verified_evidence: captured2, merged_commit: null,
      error: null, blocked_reason: null, created_at: timestamp, updated_at: timestamp,
      worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', pid: null, started_at: timestamp, finished_at: timestamp,
        exit_code: 0, events_log: join(evidenceRoot, 'worker-events.jsonl'), result_file: join(evidenceRoot, 'worker-result.json') } })
    await rpc.invoke('ticket.ac.mark', { key, id: 'ac1', status: 'passed', note: 'Both captures verified.' }, { actor: 'ticket-bot' })
    await expect(call('ticket.deliver', { key })).resolves.toMatchObject({ status: 'done' })
    const delivered = await call('ticket.get', { key })
    const ids = delivered.ac![0].evidence
    expect(ids).toHaveLength(2)
    expect(ids).toEqual(expect.arrayContaining([evidenceFileId(firstUri), evidenceFileId(secondUri)]))
    for (const id of ids) {
      expect(await call('ticket.file.read', { key, id })).toMatchObject({ id, kind: 'evidence', url: expect.stringContaining(`/api/evidence/${key}/`) })
    }
    expect(delivered.meta!.acceptance_evidence.map(item => item.uri)).toEqual(expect.arrayContaining([firstUri, secondUri]))
  }, 30_000)

  it('returns one logical file list and reads only files belonging to the selected ticket', async () => {
    project()
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { default: { model: 'fixture/model' } } }, { configDir: root })
    runtime = new AgentExecutor({ readConfig, resolveExecutable: async () => { throw new Error('Not used') }, env: process.env })
    service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    rpc = new RpcRouter(); registerTicketHandlers(rpc, service, runtime, readConfig)
    const spec = 'projects/sample/docs/spec.md'
    mkdirSync(join(workspace, spec, '..'), { recursive: true }); writeFileSync(join(workspace, spec), '# Requirements\nCaption is readable.\n')
    const upload = await call('ticket.attachment.upload', { name: 'notes.md', data: Buffer.from('# Notes\nFull uploaded text').toString('base64') })
    const { key } = await call('ticket.create', { title: 'Read the attached requirements', project: 'sample', spec_paths: [spec], uploads: [upload.token], ac: [{ title: 'Caption' }] })
    const todo = '1234abcd'
    const uri = `state://evidence/${key}/${todo}/ac/ac1/preview.png`
    const evidenceDir = join(state, 'evidence', key, todo)
    mkdirSync(join(evidenceDir, 'ac', 'ac1'), { recursive: true }); copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), join(evidenceDir, 'ac', 'ac1', 'preview.png'))
    const artifact = { uri, ...await verifyAcceptanceArtifact(join(evidenceDir, 'ac', 'ac1', 'preview.png'), evidenceDir) }
    board(store => { store.claim(key, { todo_id: todo, worktree_id: todo, branch: 'main' }); store.handoff(key, 'a'.repeat(40), [artifact]) })
    const ticket = await call('ticket.get', { key })
    expect(ticket.files.map(file => [file.kind, file.name, file.ac_id])).toEqual([['spec', 'spec.md', undefined], ['upload', 'notes.md', undefined], ['evidence', 'preview.png', 'ac1']])
    expect(ticket.files.map(file => file.uri)).toEqual([`workspace://${spec}`, `ticket://attachments/${key}/${ticket.attachments![0].path.split('/').at(-1)}`, uri])
    expect(JSON.stringify(ticket.files)).not.toContain(root)
    const specRead = await call('ticket.file.read', { key, id: ticket.files[0].id })
    expect(specRead).toMatchObject({ kind: 'spec', mime: 'text/markdown', text: '# Requirements\nCaption is readable.\n' })
    const binarySpec = 'projects/sample/docs/image.png'
    copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), join(workspace, binarySpec))
    board(store => store.update(key, { addPaths: [binarySpec] }, 'local'))
    const binary = (await call('ticket.get', { key })).files.find(file => file.name === 'image.png')!
    await expect(call('ticket.file.read', { key, id: binary.id })).rejects.toMatchObject({ data: { code: 'file_unavailable' } })
    const largeSpec = 'projects/sample/docs/large.txt'
    const prefix = 'a'.repeat(256 * 1024 - 1)
    writeFileSync(join(workspace, largeSpec), `${prefix}验收`)
    board(store => store.update(key, { addPaths: [largeSpec] }, 'local'))
    const large = (await call('ticket.get', { key })).files.find(file => file.name === 'large.txt')!
    const capped = await call('ticket.file.read', { key, id: large.id })
    expect(capped).toMatchObject({ mime: 'text/plain', truncated: true })
    expect(capped.text === prefix).toBe(true)
    expect(await call('ticket.file.read', { key, id: ticket.files[1].id })).toMatchObject({ kind: 'upload', mime: 'text/markdown', text: '# Notes\nFull uploaded text' })
    expect(await call('ticket.file.read', { key, id: ticket.files[2].id })).toMatchObject({ kind: 'evidence', url: `/api/evidence/${key}/${artifact.sha256}` })
    const expired = new Date(Date.now() - 8 * 86_400_000)
    utimesSync(join(evidenceDir, 'ac', 'ac1', 'preview.png'), expired, expired)
    await expect(call('ticket.file.read', { key, id: ticket.files[2].id })).rejects.toMatchObject({ data: { code: 'file_expired' } })
    rmSync(join(evidenceDir, 'ac', 'ac1', 'preview.png'))
    await expect(call('ticket.file.read', { key, id: ticket.files[2].id })).rejects.toMatchObject({ data: { code: 'file_unavailable' } })
    const other = await call('ticket.create', { title: 'Another ticket' })
    await expect(call('ticket.file.read', { key: other.key, id: ticket.files[1].id })).rejects.toMatchObject({ data: { code: 'file_not_found' } })
    const current = board(store => store.view(key), true)
    expect((await factTicketFiles(workspace, current)).find(file => file.id === ticket.files[1].id)).toMatchObject({ text: '# Notes\nFull uploaded text' })
  })

  it('exposes AC declarations and locking through the real CLI after startup migration', async () => {
    const fixture = createTicketDaemon()
    workspace = fixture.workspace; state = fixture.state
    const legacy = board(store => store.create({ title: 'Legacy execution', spec_tests: [{ feature: 'Old', rule: 'Old visual check', example: 'See the old view', kind: 'example', status: 'pending' }] }))
    const story = board(store => store.create({ type: 'story', title: 'Legacy story', description: '## 验收标准\n- 保持原样。', spec_tests: [{ feature: 'Old', rule: 'Story check', example: 'Keep me', kind: 'example', status: 'pending' }] }))
    // A record from before the review status was removed still counts as reviewed.
    const reviewed = board(store => {
      const { key } = store.create({ title: 'Reviewed execution', ac: [{ title: 'Reviewed view' }] })
      return store.move(key, 'in_progress', 'local')
    })
    const record = join(workspace, 'tickets', `${reviewed.key}.json`)
    const stored = JSON.parse(readFileSync(record, 'utf8'))
    stored.status = 'in_review'
    stored.history.push({ ...stored.history.at(-1), id: 'h-review', from_status: 'in_progress', to_status: 'in_review' })
    writeFileSync(record, JSON.stringify(stored))
    await fixture.start()
    const migrated = await runCli(['ticket', 'show', legacy.key, '--json'])
    expect(migrated.code, migrated.stderr).toBe(0)
    expect(migrated.json<TicketView>()).toMatchObject({ spec_tests: [], ac: [{ title: 'Old visual check', description: 'See the old view', status: 'pending' }] })
    expect((await runCli(['ticket', 'show', story.key, '--json'])).json<TicketView>().spec_tests).toHaveLength(1)
    expect(readFileSync(join(state, 'logs', 'daemon.log'), 'utf8')).toContain('Ticket AC items migrated: 1')
    const create = await runCli(['ticket', 'create', '--title', 'Declare visual acceptance', '--ac', 'Caption::The caption is readable', '--ac', 'Second view', '--json'])
    expect(create.code, create.stderr).toBe(0)
    const { key } = create.json<{ key: string }>()
    const update = await runCli(['ticket', 'update', key, '--ac', 'Mobile layout::No clipping', '--json'])
    expect(update.code, update.stderr).toBe(0)
    expect(update.json<TicketView>().ac).toMatchObject([{ title: 'Mobile layout', description: 'No clipping', status: 'pending' }])
    expect((await runCli(['ticket', 'transition', key, 'in_progress', '--json'])).code).toBe(0)
    expect((await runCli(['ticket', 'transition', key, 'in_review', '--json'])).code).toBe(1)
    const locked = await runCli(['ticket', 'update', reviewed.key, '--ac', 'Replacement', '--json'])
    expect(locked.code).toBe(1)
    expect(locked.stderr).toContain('ac_locked')
    expect((await runCli(['ticket', 'reopen', reviewed.key, '--to', 'todo', '--json'])).code).toBe(1)
    expect((await runCli(['ticket', 'rework', reviewed.key, '--text', 'Correct the layout', '--json'])).code).toBe(0)
    const reopened = await runCli(['ticket', 'update', reviewed.key, '--ac', 'Still locked', '--json'])
    expect(reopened.code).toBe(1)
    expect(reopened.stderr).toContain('ac_locked')
    const help = (await runCli(['ticket', 'update', '--help'])).stdout
    expect(help).toContain('--ac "<title>[::<description>]"')
    expect(help).toContain('update replaces the whole list')
    expect(help).toContain('lock once the candidate is under review')
  }, 30_000)

  // AC opt-in review policy spec, sections 2 and 3. Media-only rework uses the same per-item evidence location.
  it('lets the ticket Bot judge ACs and refuses delivery while any item is unmet', async () => {
    const checkout = project()
    const model = String.raw`
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
const argv = process.argv.slice(2), prompt = argv.at(-1), emit = value => console.log(JSON.stringify(value))
const root = dirname(process.env.AC_TOOL_RESULTS)
async function tool(id, name, args) {
  const response = await fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST', headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id, name, arguments: JSON.stringify(args) }) })
  return { status: response.status, text: await response.text() }
}
if (!process.env.WRENYARD_TICKET_BOT_CONTEXT) {
  const evidence = process.env.WRENYARD_EVIDENCE_DIR
  const secondRound = existsSync('change.txt')
  writeFileSync('change.txt', secondRound ? 'second complete\n' : 'complete\n')
  mkdirSync(evidence + '/ac/ac1', { recursive: true })
  if (secondRound) {
    writeFileSync(join(root, 'second-worker-system'), argv[argv.indexOf('--append-system-prompt') + 1])
    copyFileSync('clip.webm', evidence + '/ac/ac1/clip.webm')
    writeFileSync(evidence + '/ac/ac1/clip.md', 'The complete interaction is visible.')
  } else {
    copyFileSync('preview.png', evidence + '/ac/ac1/preview.png')
    writeFileSync(evidence + '/ac/ac1/preview.md', 'The requested caption is visible.')
  }
  execFileSync('git', ['add', '.'])
  execFileSync('git', ['commit', '-qm', secondRound ? 'feat: add the interaction recording' : 'feat: complete the preview'])
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Preview completed.' }] } })
} else {
  const second = existsSync(join(root, 'round-requested'))
  const inspected = await tool('inspect', 'ticket_inspect', {})
  const listed = await tool('list', 'ticket_attachments_list', {})
  const viewed = await tool('view', 'ticket_attachments_view', { id: JSON.parse(listed.text).attachments.find(file => file.ac_id === 'ac1').id })
  const premature = await tool('premature', 'ticket_deliver', { whatChanged: 'Preview changed', whatVerified: 'Check current judgments', reason: 'Outstanding acceptance items' })
  const missing = await tool('missing', 'ticket_ac_mark', { id: 'ac2', status: 'passed', note: 'No evidence was supplied.' })
  const unmet = await tool('unmet', 'ticket_deliver', { whatChanged: 'Preview changed', whatVerified: 'Checked the available evidence', reason: 'Not complete' })
  const passed = await tool('passed', 'ticket_ac_mark', { id: 'ac1', status: 'passed', note: 'Caption matches the requested view.' })
  const failed = await tool('failed', 'ticket_ac_mark', { id: 'ac2', status: 'failed', note: 'No second view was supplied.' })
  const stillUnmet = await tool('still-unmet', 'ticket_deliver', { whatChanged: 'Preview changed', whatVerified: 'Checked both items', reason: 'Still incomplete' })
  const outcome = { inspected, listed, viewed, premature, missing, unmet, passed, failed, stillUnmet, rework: { status: 0, text: '' } }
  if (!second) {
    writeFileSync(join(root, 'round-requested'), '')
    try { outcome.rework = await tool('rework', 'agent_session', { op: 'resume', prompt: 'Capture the complete interaction for ac1 as a video.', verificationOnly: 'media' }) }
    catch (error) { outcome.rework = { status: 599, text: String(error) } }
  }
  writeFileSync(second ? join(root, 'second-results.json') : process.env.AC_TOOL_RESULTS, JSON.stringify(outcome))
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'AC judgment recorded.' }] } })
}
emit({ type: 'agent_end', messages: [] })
`
    writeFileSync(join(root, 'model.mjs'), `#!${process.execPath}\n${model}`, { mode: 0o755 })
    const results = join(root, 'results.json')
    const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { default: { model: 'fixture/model' } } }, { configDir: workspace })
    runtime = new AgentExecutor({ readConfig: config, resolveExecutable: async () => join(root, 'model.mjs'),
      env: { ...process.env, AC_TOOL_RESULTS: results } })
    service = new TicketRouterService(workspace, config, await fixedBudget(), runtime)
    rpc = new RpcRouter(); registerTicketHandlers(rpc, service, runtime, config)
    copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), join(checkout, 'preview.png'))
    const spec = 'projects/sample/docs/preview.md'
    mkdirSync(join(workspace, spec, '..'), { recursive: true }); writeFileSync(join(workspace, spec), '# Preview\nThe caption is visible.')
    const upload = await call('ticket.attachment.upload', { name: 'notes.md', data: Buffer.from('# Worker notes').toString('base64') })
    copyFileSync(reviewClipPath(), join(checkout, 'clip.webm'))
    execFileSync('git', ['add', '.'], { cwd: checkout })
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '-qm', 'chore: add preview'], { cwd: checkout })
    const { key } = await call('ticket.create', { title: 'Verify the visual preview', project: 'sample', spec_paths: [spec], uploads: [upload.token], ac: [{ title: 'Caption' }, { title: 'Second view' }],
      spec_tests: [{ feature: 'Output', rule: 'Changed', example: 'Output exists', kind: 'example', status: 'pending', command: 'test -s change.txt' }] })
    const inspect = async () => { await call('router.tick', { project: 'sample' }); return call('ticket.get', { key }) }
    await expect.poll(inspect, { timeout: 15_000, interval: 50 }).toMatchObject({ status: 'in_progress', meta: { candidate_commit: expect.any(String) } })
    await expect.poll(() => readFileSync(results, 'utf8'), { timeout: 10_000, interval: 50 }).toContain('"rework"')
    const outcomes = JSON.parse(readFileSync(results, 'utf8'))
    expect(outcomes.missing.status).toBe(400)
    expect(outcomes.missing.text).toContain('ac_evidence_missing')
    expect(outcomes.unmet.status).toBe(400)
    expect(outcomes.unmet.text).toContain('delivery_gate_unmet')
    expect(outcomes.passed.status).toBe(200)
    expect(outcomes.failed.status).toBe(200)
    expect(outcomes.stillUnmet.text).toContain('delivery_gate_unmet')
    expect(outcomes.rework.status).toBe(200)
    const final = await call('ticket.get', { key })
    expect(outcomes.inspected.status).toBe(200)
    expect(outcomes.inspected.text).not.toMatch(/candidate_commit|"todo_id"/)
    const inspected = JSON.parse(outcomes.inspected.text)
    expect(JSON.parse(outcomes.listed.text)).toMatchObject({ key, attachments: [{ kind: 'spec' }, { id: upload.id }, { ac_id: 'ac1' }] })
    expect(outcomes.viewed.status).toBe(200)
    expect(outcomes.viewed.text).toContain('The requested caption is visible.')
    expect(inspected.files.map((file: { kind: string; id: string }) => [file.kind, file.id])).toEqual([
      ['spec', `spec:${createHash('sha256').update(spec).digest('hex').slice(0, 8)}`],
      ['upload', upload.id],
      ['evidence', inspected.ac[0].evidence[0]],
    ])
    expect(inspected.files.find((file: { kind: string; ac_id?: string }) => file.kind === 'evidence').ac_id).toBe('ac1')
    expect(final.ac).toMatchObject([
      { status: 'passed', evidence: [expect.any(String)], note: 'Caption matches the requested view.', checked_by: 'ticket-bot' },
      { status: 'failed', note: 'No second view was supplied.', checked_by: 'ticket-bot' },
    ])
    expect(final.meta?.review_summary).toBeUndefined()
    const prompt = readFileSync(join(dirname((await call('ticket.runtime.list', { project: 'sample' }))[0].worker.result_file), 'worker-prompt.md'), 'utf8')
    expect(prompt).toContain(`\n\n## Spec paths\n${spec}\n\n## Spec tests\n`)
    expect(prompt).toContain('Output | Changed | Output exists\n\n## AC acceptance\nac1 | Caption\nac2 | Second view')
    expect(prompt).not.toContain('WRENYARD_EVIDENCE_DIR')
    const secondResults = join(root, 'second-results.json')
    await expect.poll(async () => { await call('router.tick', { project: 'sample' }); return existsSync(secondResults) }, { timeout: 15_000, interval: 50 }).toBe(true)
    const reworkPrompt = readFileSync(join(root, 'second-worker-system'), 'utf8')
    const inbox = join(state, 'evidence', key, final.meta!.todo_id!, 'current')
    expect(reworkPrompt).not.toContain('WRENYARD_EVIDENCE_DIR=')
    expect(existsSync(join(inbox, 'ac', 'ac1', 'preview.png'))).toBe(false)
    expect(reworkPrompt).toContain('spec_tests ST-1: test -s change.txt')
    expect(reworkPrompt).toContain('Capture fresh product media for the unpassed AC items without passing evidence.')
    expect(reworkPrompt).toContain('call the `evidence` tool with file, description and the matching ac id.')
    expect(reworkPrompt).toContain('The evidence tool creates the required description file and archive location automatically.')
    expect(reworkPrompt).not.toContain('/ac/<id>/')
    const second = JSON.parse(readFileSync(secondResults, 'utf8'))
    expect(JSON.parse(second.inspected.text).ac).toMatchObject([
      { status: 'passed', note: 'Caption matches the requested view.' }, { status: 'failed', note: 'No second view was supplied.' },
    ])
    expect(second.premature.status).toBe(400)
    expect(second.premature.text).toContain('delivery_gate_unmet')
    const afterRound = await call('ticket.get', { key })
    expect(afterRound.ac?.[0].evidence).toHaveLength(2)
    expect(afterRound.status).toBe('in_progress')
  }, 30_000)
})
