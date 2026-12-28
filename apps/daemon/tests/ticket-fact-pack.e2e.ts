import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { workspaceHash } from '@wrenyard/paths'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { runSpecTests } from '../lib/core/router/acceptance.mts'
import { buildFactPack, factPackDelta, type FactPack, type FactPackInput } from '../lib/core/router/ticket-fact-pack.mts'
import { collectFactPack, storeFactPack } from '../lib/core/router/ticket-fact-sources.mts'
import { workerEventsCopy, workerFiles } from '../lib/core/router/state-store.mts'
import { workerFacts } from '../lib/core/router/worker-runner.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { fixedBudget } from './resource-fixtures.ts'

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const defaultBranch = 'trunk'
const gate = { id: 'ST-1', feature: 'Preview', rule: 'Render', example: 'The preview has a caption', kind: 'example', status: 'pending',
  command: 'grep -qx caption preview.txt' } as const
const screenshot = new URL('../../../docs/images/agents.png', import.meta.url)
const poll = { timeout: 12_000, interval: 30 }
let root: string
let workspace: string
let checkout: string
let state: string

// The V2 Bot and Worker architecture spec, section 4, U2.
beforeEach(async ({ onTestFinished }) => {
  root = await mkdtemp(join(await realpath(tmpdir()), 'ticket-fact-pack-'))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  state = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  const project = join(workspace, 'projects', 'sample')
  await mkdir(project, { recursive: true })
  git(root, 'init', '-q', '-b', defaultBranch, checkout)
  git(checkout, 'config', 'user.name', 'Fixture')
  git(checkout, 'config', 'user.email', 'noreply@github.com')
  await writeFile(join(checkout, 'preview.txt'), 'original\n')
  await copyFile(screenshot, join(checkout, 'preview.png'))
  git(checkout, 'add', '.')
  git(checkout, 'commit', '-qm', 'chore: initialize preview')
  await writeFile(join(project, 'sample.fmproj'), JSON.stringify({ name: 'sample', description: 'Preview fixture',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: defaultBranch } }))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
})

const factDir = (key: string) => join(state, 'ticket-chats', workspaceHash(workspace), key, 'fact-packs')
const board = <T,>(action: (store: TicketBoard) => T) => TicketBoard.run(workspace, false, action)
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const textOf = (text: string | string[]) => Array.isArray(text) ? text.join('') : text

function limitInput(): FactPackInput {
  const ticket = board(store => store.create({ title: 'Preview', description: '主'.repeat(32_000), project: 'sample', spec_tests: [gate],
    ac: [{ title: 'Caption', description: 'The caption is readable' }, { title: 'Second view' }] }))
  ticket.comments = [{ id: 'comment', author: 'editor', created_at: '2025-01-01T00:00:00.000Z', body: '新'.repeat(9_000) }]
  const largePatch = Array.from({ length: 4 }, (_, index) => `diff --git a/src/file${index} b/src/file${index}\n${(`+${'文'.repeat(60)}\n`).repeat(500)}`).join('')
  return { ticket, parent: { ...ticket, type: 'story' },
    children: [{ ...ticket, key: 'DEMO-2' }, { ...ticket, key: 'DEMO-1' }],
    specs: [{ path: 'small.md', text: '# Small\n\nFull text.' }, { path: 'large.md', text: '# Large\n```md\n# In a code block\n```\n## Criteria\n' + '正文'.repeat(20_000) }],
    git: { base: 'base', candidate: 'candidate', commits: [{ sha: 'candidate', subject: 'a'.repeat(4_100) }],
      stat: '4 files changed', patch: largePatch, worktreeClean: true, commitHygiene: [], privacy: { status: 'passed' }, mergePreview: { target: 'trunk-head', status: 'clean' } },
    tests: [{ id: gate.id, status: 'failed', failureOutput: { text: 'x'.repeat(13_000), start: 200, originalLength: 13_200 } }],
    acceptance: { status: 'not-run' }, worker: { attempt: 1, resumes: 1, turns: 2, exitCode: 0, elapsedMs: 2000, toolCalls: { edit: 2, read: 1 }, answer: '答'.repeat(6_000) },
    evidence: [{ kind: 'video', id: `state://evidence/${ticket.key}/run/preview.webm`, bytes: 1024, sha256: hash('media'),
      width: undefined, height: undefined, durationMs: null, derivatives: [], derivativeStatus: 'not-generated', description: '证'.repeat(4_100) }],
    files: [
      { id: 'a'.repeat(64), kind: 'upload', name: 'notes.md', uri: `ticket://attachments/${ticket.key}/notes.md`, mime: 'text/markdown', bytes: 32_000,
        added_by: 'local', added_at: '2025-01-01T00:00:00.000Z', text: '文'.repeat(32_000) },
      ...Array.from({ length: 50 }, (_, index) => ({ id: `spec:${String(index).padStart(8, '0')}`, kind: 'spec' as const, name: `spec-${index}.md`,
        uri: `workspace://specs/spec-${index}.md`, mime: 'text/markdown', added_by: 'workspace', added_at: '2025-01-01T00:00:00.000Z' })),
    ],
  }
}

describe('Deterministic ticket fact packs', () => {
  it('retains all sections and reports where every oversized section was cut', () => {
    const input = limitInput()
    const { sections } = buildFactPack(input)
    expect(textOf(sections.ticket.content.description)).toBe(input.ticket.description)
    expect(sections.ticket.content.spec_tests).toMatchObject([{ id: gate.id, status: 'pending', command: gate.command }])
    const checkCap = (entry: { text: string | string[]; truncation?: { start: number; originalLength: number } } | null, limit: number) => {
      expect(textOf(entry!.text).length).toBeLessThanOrEqual(limit)
      expect(entry?.truncation?.start).toBeLessThanOrEqual(limit)
      expect(entry?.truncation?.originalLength).toBeGreaterThan(limit)
    }
    checkCap(sections.thread.content, 8_000)
    expect(sections.thread.content.text).toContain('Latest instructions')
    checkCap(sections.parent.content, 8_000)
    expect(sections.parent.content).toMatchObject({ type: 'story' })
    expect(sections.children.content.map(child => child.key)).toEqual(['DEMO-1', 'DEMO-2'])
    for (const child of sections.children.content) checkCap(child, 8_000)
    expect(sections.specs.content[0]).toEqual(input.specs[0])
    expect(sections.specs.content[1]).toMatchObject({ outline: { text: '# Large\n## Criteria' },
      truncation: { start: 0, originalLength: input.specs[1].text!.length } })
    checkCap(sections.commits.content, 4_000)
    checkCap(sections.diff.content, 60_000)
    const diff = textOf(sections.diff.content.text)
    expect(diff).toContain('original 501 lines')
    const firstFile = diff.split('\n\n')[1]
    expect(firstFile.split('\n')).toHaveLength(400)
    checkCap(sections.gates.content, 12_000)
    checkCap(sections.worker.content, 6_000)
    checkCap(sections.evidence.content, 4_000)
    checkCap(sections.files.content, 4_000)
    expect(textOf(sections.files.content.text)).toContain('notes.md')
    expect(sections.files.content.uploads).toMatchObject([{ id: 'a'.repeat(64), text: expect.anything(),
      truncation: { start: 30_000, originalLength: 32_000 } }])
    expect(textOf(sections.files.content.uploads[0].text).length).toBeLessThanOrEqual(30_000)
    expect(sections.ac.content).toMatchObject([{ id: 'ac1', status: 'pending' }, { id: 'ac2', status: 'pending' }])
  })

  it('stores byte-identical inputs once and returns only sections with changed hashes', async () => {
    const input = limitInput()
    const first = buildFactPack(input)
    const same = buildFactPack({ ...input, children: [...input.children].reverse(), worker: { ...input.worker, toolCalls: { read: 1, edit: 2 } } })
    expect(JSON.stringify(same)).toBe(JSON.stringify(first))
    expect(JSON.stringify(first, null, 2).split('\n').every(line => Buffer.byteLength(line) < 50 * 1024)).toBe(true)
    const hashes = Object.fromEntries(Object.entries(first.sections).map(([name, item]) => [name, item.hash]))
    expect(factPackDelta(first)).toEqual({ ...first, unchanged: [] })
    expect(factPackDelta(same, hashes)).toEqual({ version: 1, sections: {}, unchanged: Object.keys(first.sections) })
    const uncutBodyChange = input.specs[1].text!.slice(0, -1) + '末'
    const next = buildFactPack({ ...input, specs: [input.specs[0], { ...input.specs[1], text: uncutBodyChange }] })
    expect(factPackDelta(next, hashes)).toEqual({ version: 1, sections: { specs: next.sections.specs }, unchanged: Object.keys(first.sections).filter(name => name !== 'specs') })
    const changedUpload = buildFactPack({ ...input, files: [{ ...input.files[0], text: 'Changed upload text' }, ...input.files.slice(1)] })
    expect(factPackDelta(changedUpload, hashes)).toMatchObject({ sections: { files: changedUpload.sections.files }, unchanged: expect.arrayContaining(['ac', 'specs']) })
    const changedAc = buildFactPack({ ...input, ticket: { ...input.ticket, ac: [{ id: 'ac1', title: 'Caption', status: 'passed', evidence: [], updated_at: '' }] } })
    expect(factPackDelta(changedAc, hashes)).toMatchObject({ sections: { ac: changedAc.sections.ac }, unchanged: expect.arrayContaining(['files', 'specs']) })
    expect(await storeFactPack(workspace, input.ticket.key, first)).toBe(1)
    expect(await storeFactPack(workspace, input.ticket.key, same)).toBe(1)
    expect(await readFile(join(factDir(input.ticket.key), '1.json'), 'utf8')).toBe(`${JSON.stringify(first, null, 2)}\n`)
    expect(await storeFactPack(workspace, input.ticket.key, next)).toBe(2)
    expect(await readFile(join(factDir(input.ticket.key), '2.json'), 'utf8')).toBe(`${JSON.stringify(next, null, 2)}\n`)
  })

  it('reports real Git conflicts, hygiene and privacy findings even when later commits remove the added text', async () => {
    const ticket = board(store => store.create({ title: 'Inspect a candidate', project: 'sample', spec_paths: ['missing.md', 'escaped.md'] }))
    await writeFile(join(root, 'outside.md'), 'Out of workspace')
    await symlink(join(root, 'outside.md'), join(workspace, 'escaped.md'))
    const dispatchBase = git(checkout, 'rev-parse', 'HEAD')
    await writeFile(join(checkout, 'upstream.txt'), 'target only')
    git(checkout, 'add', 'upstream.txt')
    git(checkout, 'commit', '-qm', 'feat: advance target')
    const base = git(checkout, 'rev-parse', 'HEAD')
    const worktree = join(root, 'candidate')
    git(checkout, 'worktree', 'add', '-b', 'candidate', worktree, base)
    vi.stubEnv('USER', 'fixture-login')
    await writeFile(join(worktree, 'private.txt'), [`/${['Users', 'fixture-login', 'private'].join('/')}`, ticket.key].join('\n'))
    await writeFile(join(worktree, 'preview.txt'), 'caption\n')
    git(worktree, 'add', '.')
    git(worktree, 'commit', '-qm', 'feat: edit preview', '-m', `Recorded ${ticket.key}`)
    git(worktree, 'rm', 'private.txt')
    git(worktree, 'commit', '-qm', 'chore: remove a draft')
    const candidate = git(worktree, 'rev-parse', 'HEAD')
    await writeFile(join(checkout, 'preview.txt'), 'main branch edit\n')
    git(checkout, 'commit', '-qam', 'fix: edit preview on target')
    const target = git(checkout, 'rev-parse', 'HEAD')
    await writeFile(join(worktree, 'untracked.txt'), 'local draft')
    const status = git(worktree, 'status', '--porcelain')
    const todo: RuntimeTodoRecord = { id: '1234abcd', ticket_key: ticket.key, project: 'sample', status: 'verifying', attempt: 1,
      worktree_id: '1234abcd', worktree_path: worktree, branch: 'candidate', base_sha: dispatchBase, candidate_commit: candidate, verified_commit: null,
      merged_commit: null, worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', pid: null, started_at: null,
        finished_at: null, exit_code: null, events_log: join(root, 'missing.jsonl'), result_file: join(root, 'missing.json') },
      error: null, blocked_reason: null, created_at: '', updated_at: '' }
    const tests = await runSpecTests(worktree, [{ ...gate, command: `i=1; while [ "$i" -le 50 ]; do echo "failure-line-$i"; i=$((i+1)); done; exit 7`, updated_at: '' }])
    const rules = board(store => store.commitMessageRules(ticket, todo.id))
    const pack = await collectFactPack(workspace, ticket, todo, candidate, defaultBranch, rules, tests, { status: 'not-run' }, [])
    const { sections } = pack
    expect(sections.commits.content).toMatchObject({ base, dispatchBase, target })
    expect(sections.commits.content).not.toHaveProperty('candidate')
    expect(sections.commits.content.text).not.toContain('advance target')
    expect(textOf(sections.diff.content.text)).not.toContain('upstream.txt')
    expect(sections.commits.content.text).toContain(`${candidate} chore: remove a draft`)
    expect(textOf(sections.diff.content.text)).toContain('+caption')
    expect(textOf(sections.diff.content.text)).not.toContain('private.txt')
    expect(sections.specs.content).toEqual(['missing.md', 'escaped.md'].map(path => ({ path, status: 'unavailable' })))
    const gates = textOf(sections.gates.content.text)
    expect(gates).toContain('Worktree clean: false')
    expect(gates).toContain('Commit hygiene: 1 violations')
    expect(gates).toContain('"paths":1,"status":"findings","ticketKeys":2,"usernames":1')
    expect(gates).toContain(`"status":"conflicts","target":"${target}"`)
    expect(gates).toContain('Conflicting paths\n"preview.txt"')
    expect(gates).toContain('ST-1: failed (exit 7)')
    const output = gates.split('Failure output for ST-1\n')[1].split('\n')
    expect(output[0]).toMatch(/^\[Output starts at offset \d+; original \d+ characters\]$/)
    expect(output.slice(1)).toEqual(Array.from({ length: 40 }, (_, i) => `failure-line-${i + 11}`))
    expect(git(worktree, 'status', '--porcelain')).toBe(status)
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(candidate)
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(target)
  })

  // Source: pi native session transcript spec, section 10 case 6 (Worker part). What a Worker did is read from the session pi stored for its runs.
  it('counts the turns, the tool calls and the answer of a Worker from the session pi stored for its first run and its resumed run (native session)', async () => {
    const { key } = board(store => store.create({ title: 'Count the turns', project: 'sample' }))
    const todoId = '0a1b2c3d'
    const dir = join(root, 'sessions')
    await mkdir(dir)
    const file = join(dir, '2026-12-10T01-00-00-000Z_pi-1.jsonl')
    const minute = (n: number) => Date.parse(`2026-12-10T01:0${n}:00.000Z`)
    const said = (role: string, tools: string[], text: string, at: number) => ({ type: 'message', id: `${role}-${at}`, parentId: null, timestamp: new Date(at).toISOString(),
      message: { role, stopReason: 'stop', timestamp: at, content: [...tools.map(name => ({ type: 'toolCall', id: `${name}-${at}`, name, arguments: {} })), ...text ? [{ type: 'text', text }] : []] } })
    // Two replies of the first run, then three of the run that resumed the same session.
    await writeFile(file, [said('user', [], 'Implement the caption', minute(0)), said('assistant', ['read', 'read'], '', minute(1)), said('assistant', ['edit'], 'First reply', minute(2)),
      said('user', [], 'Your run was paused', minute(3)), said('assistant', ['bash'], '', minute(4)), said('assistant', ['bash', 'edit'], '', minute(5)), said('assistant', [], 'Caption added.', minute(6))]
      .map(entry => `${JSON.stringify(entry)}\n`).join(''))
    const files = (resume: number) => workerFiles(key, todoId, 1, resume)
    for (const resume of [0, 1]) {
      await mkdir(dirname(files(resume).result_file), { recursive: true })
      await writeFile(files(resume).result_file, JSON.stringify({ run_id: `router-${todoId}-1${resume ? `-r${resume}` : ''}`, attempts: [{ pi_session_file: file }] }))
    }
    const todo = { id: todoId, ticket_key: key, project: 'sample', status: 'verifying', attempt: 1, worktree_id: todoId, worktree_path: join(root, 'gone'),
      branch: `wrenyard/${todoId}`, base_sha: '', candidate_commit: null, verified_commit: null, merged_commit: null,
      worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', pid: null, started_at: null, finished_at: null, exit_code: 0, resume_count: 1, ...files(1) },
      error: null, blocked_reason: null, created_at: '', updated_at: '' } as RuntimeTodoRecord
    expect(await workerFacts(todo)).toMatchObject({ attempt: 1, resumes: 1, turns: 5, toolCalls: { read: 2, edit: 2, bash: 2 }, answer: 'Caption added.' })
  })

  // Source: pi native session transcript spec, section 6.6. An attempt pi stored no session for is counted from the event copies its runs kept.
  it('counts an attempt pi stored no session for from the event copies of its runs', async () => {
    const { key } = board(store => store.create({ title: 'Count the copied turns', project: 'sample' }))
    const todoId = '0a1b2c3d'
    const copy = workerEventsCopy(key, todoId, 1, 1)
    await mkdir(dirname(copy), { recursive: true })
    const reply = (text: string) => ({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } })
    await writeFile(copy, [{ type: 'turn_start' }, { type: 'tool_execution_start', toolName: 'read' }, reply('First reply'),
      { type: 'turn_start' }, { type: 'tool_execution_start', toolName: 'bash' }, reply('Second reply')].map(event => `${JSON.stringify(event)}\n`).join(''))
    const todo = { id: todoId, ticket_key: key, project: 'sample', status: 'verifying', attempt: 1, worktree_id: todoId, worktree_path: join(root, 'gone'),
      branch: `wrenyard/${todoId}`, base_sha: '', candidate_commit: null, verified_commit: null, merged_commit: null,
      worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', pid: null, started_at: null, finished_at: null, exit_code: 0, resume_count: 1,
        ...workerFiles(key, todoId, 1, 1) },
      error: null, blocked_reason: null, created_at: '', updated_at: '' } as RuntimeTodoRecord
    expect(await workerFacts(todo)).toMatchObject({ turns: 2, toolCalls: { read: 1, bash: 1 }, answer: 'Second reply' })
  })

  it.each(['passes', 'fails'])('records the acceptance pack when the actual gate %s', async (outcome) => {
    // The Pi executable supplies model-side behavior. Router, Git, shell tests,
    // media validation, the verdict bridge and delivery use their normal paths.
    const executable = join(root, 'model.mjs')
    const argvLog = join(root, 'review-input.json')
    const model = String.raw`
import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
const prompt = process.argv.at(-1)
const emit = record => console.log(JSON.stringify(record))
if (prompt.startsWith('[ticket-trigger-batch ')) {
  const input = JSON.parse(prompt.split('\n')[1])
  writeFileSync(process.env.FACT_REVIEW_INPUT, JSON.stringify(input))
  if (input.triggers.some(trigger => trigger.kind === 'gate.failed')) process.exit(0)
  while (!existsSync(process.env.FACT_REVIEW_INPUT + '.deliver')) await delay(20)
  const { sections } = input.factPack
  const response = await fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST',
    headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN }, body: JSON.stringify({ id: 'approve', name: 'ticket_deliver', arguments: JSON.stringify({
      whatChanged: sections.commits.content.text.split('\n')[0], whatVerified: sections.gates.content.text.split('\n').find(line => line.startsWith('ST-1:')), reason: sections.ticket.content.title
    }) }) })
  if (!response.ok) throw new Error(await response.text())
} else {
  // Like pi, the Worker keeps a session file where the agent directory holds the sessions of its cwd, and stores each message as it completes.
  const id = 'session-' + process.pid
  const sessionDir = join(process.env.PI_CODING_AGENT_DIR, 'sessions', '--' + process.cwd().replace(/^[/]+/, '').replace(/[/]/g, '-') + '--')
  const sessionFile = join(sessionDir, '2026-12-10T00-00-00-000Z_' + id + '.jsonl')
  const store = message => appendFileSync(sessionFile, JSON.stringify({ type: 'message', id: message.role, parentId: null, timestamp: new Date().toISOString(), message }) + '\n')
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(sessionFile, JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd: process.cwd() }) + '\n')
  store({ role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() })
  emit({ type: 'session', id })
  emit({ type: 'turn_start' })
  emit({ type: 'tool_execution_start', toolName: 'bash' })
  writeFileSync('preview.txt', 'caption\n')
  writeFileSync('nested/dist/compiled.js', 'build\n')
  writeFileSync('pnpm-lock.yaml', 'lock\n')
  writeFileSync('blob.bin', Buffer.from([0, 98, 105, 110]))
  const evidence = process.env.WRENYARD_EVIDENCE_DIR
  copyFileSync('preview.png', join(evidence, 'preview.png'))
  writeFileSync(join(evidence, 'preview.md'), 'Look for the preview caption.')
  execFileSync('git', ['add', '.'])
  execFileSync('git', ['commit', '-qm', 'feat: add preview caption'])
  const reply = { role: 'assistant', stopReason: 'stop', timestamp: Date.now(), content: [{ type: 'thinking', thinking: 'hidden' },
    { type: 'toolCall', id: 'call', name: 'bash', arguments: {} }, { type: 'text', text: 'Caption added.' }] }
  store(reply)
  emit({ type: 'message_end', message: reply })
}
emit({ type: 'agent_end', messages: [] })
`
    await writeFile(executable, `#!${process.execPath}\n${model}`, { mode: 0o755 })
    const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { default: { model: 'fixture/model' } } }, { configDir: workspace })
    const runtime = new AgentExecutor({ readConfig: config, resolveExecutable: async () => executable, env: { ...process.env, FACT_REVIEW_INPUT: argvLog } })
    const service = new TicketRouterService(workspace, config, await fixedBudget(), runtime)
    registerTicketHandlers(new RpcRouter(), service, runtime, config)
    onTestFinished(async () => { await service.stop(); await runtime.shutdown() })
    const specPath = 'projects/sample/docs/render.md'
    await mkdir(dirname(join(workspace, specPath)))
    await writeFile(join(workspace, specPath), '# Rendering\nThe caption is visible.\n')
    for (const path of ['nested/dist/compiled.js', 'pnpm-lock.yaml', 'blob.bin']) {
      await mkdir(dirname(join(checkout, path)), { recursive: true })
      await writeFile(join(checkout, path), 'before')
    }
    git(checkout, 'add', '.')
    git(checkout, 'commit', '-qm', 'chore: add fixture files')
    const target = git(checkout, 'rev-parse', 'HEAD')
    const spec = outcome === 'passes' ? gate : { ...gate, command: `grep -qx expected preview.txt || { sed 's/^/Unexpected value: /' preview.txt; exit 1; }` }
    const { ticket, parent, child } = board(store => {
      const parent = store.create({ type: 'story', project: 'sample', title: 'Preview story',
        description: 'The complete story.\n\n## 验收标准\n- The preview shows a caption.', spec_tests: [gate] })
      const ticket = store.create({ project: 'sample', parent: parent.key, title: 'Add caption', status: 'todo', labels: ['preview'],
        spec_paths: [specPath], spec_tests: [spec] })
      const child = store.create({ project: 'sample', parent: ticket.key, type: 'subtask', title: 'Preview child', description: 'The complete subtask.', spec_tests: [gate] })
      return { ticket: store.comment(ticket.key, 'Keep the caption visible.', 'local'), parent, child }
    })
    const inspect = async () => {
      await service.operations['router.tick']({ project: 'sample' })
      return service.operations['ticket.get']({ key: ticket.key })
    }
    const path = join(factDir(ticket.key), '1.json')
    if (outcome === 'fails') {
      await writeFile(`${argvLog}.deliver`, '')
      await expect.poll(inspect, poll).toMatchObject({ status: 'in_progress', spec_summary: { failed: 1 }, meta: { last_failure: { code: 'failed_spec_tests' } } })
      const failed = service.engine.state.readTodo((await inspect()).meta!.todo_id!).failed_fact_pack
      const { sections } = JSON.parse(await readFile(join(factDir(ticket.key), `${failed}.json`), 'utf8')) as FactPack
      expect(sections.ticket.content.spec_tests).toMatchObject([{ id: gate.id, status: 'failed' }])
      expect(textOf(sections.gates.content.text)).toContain('ST-1: failed (exit 1)\nFailure output for ST-1\nUnexpected value: caption')
      expect(sections.evidence.content.text).toBe('')
      expect(JSON.parse(await readFile(path, 'utf8')).sections.ticket.content.spec_tests[0].status).toBe('pending')
      return
    }
    // Inspect the actual review input before the direct tool call reclaims the Bot's fact packs.
    await expect.poll(inspect, poll).toMatchObject({ meta: { candidate_commit: expect.any(String) } })
    await expect.poll(() => readFile(argvLog, 'utf8'), poll).toContain('worker.finished')
    const review = JSON.parse(await readFile(argvLog, 'utf8'))
    expect(review.triggers).toMatchObject([{ kind: 'worker.finished' }])
    expect(JSON.stringify(review)).not.toMatch(/"(?:candidate|candidate_commit|todoId)":/)
    const packNames = await readdir(factDir(ticket.key))
    expect(packNames).toEqual(['1.json', '2.json'])
    expect(review.factPack.sections).toEqual(JSON.parse(await readFile(join(factDir(ticket.key), '2.json'), 'utf8')).sections)
    expect(review.factPack.sections.ticket.content.title).toBe(ticket.title)
    const { sections } = JSON.parse(await readFile(path, 'utf8')) as FactPack
    expect(sections.ticket.content).toMatchObject({ key: ticket.key, delivery_target: { branch: defaultBranch, isDefault: true }, labels: ['preview'], spec_tests: [{ id: gate.id, status: 'pending' }] })
    expect(sections.thread.content.text).toContain('Keep the caption visible.')
    expect(sections.parent.content).toMatchObject({ key: parent.key, text: expect.stringContaining('The complete story.') })
    expect(sections.parent.content?.text).toContain(gate.example)
    expect(sections.children.content).toMatchObject([{ key: child.key, text: expect.stringContaining('The complete subtask.') }])
    expect(sections.children.content[0].text).toContain(gate.example)
    expect(sections.specs.content).toEqual([{ path: specPath, text: '# Rendering\nThe caption is visible.\n' }])
    const [diffStat, patch] = textOf(sections.diff.content.text).split('\n\n', 2)
    for (const name of ['pnpm-lock.yaml', 'nested/dist/compiled.js', 'blob.bin']) {
      expect(diffStat).toContain(name)
      expect(patch).not.toContain(name)
    }
    expect(patch).toContain('+caption')
    const gates = textOf(sections.gates.content.text)
    expect(gates).toContain(`Merge preview: {"status":"clean","target":"${target}"}`)
    expect(gates).toContain('Worktree clean: true')
    expect(gates).toContain('"status":"passed","ticketKeys":0,"usernames":0')
    expect(sections.worker.content.text).toContain('"toolCalls":{"bash":1},"turns":1}\nCaption added.')
    expect(sections.worker.content.text).toContain('"exitCode":0')
    expect(JSON.parse(sections.evidence.content.text)).toMatchObject({ id: expect.stringMatching(/^state:\/\/evidence\//),
      kind: 'screenshot', sha256: hash(await readFile(screenshot)), width: expect.any(Number), height: expect.any(Number),
      derivatives: [expect.objectContaining({ file: 'image.jpg', kind: 'image' })], description: 'Look for the preview caption.' })
    await writeFile(`${argvLog}.deliver`, '')
    await expect.poll(inspect, poll).toMatchObject({ status: 'done', spec_summary: { passed: 1 } })
    const done = await service.operations['ticket.get']({ key: ticket.key })
    expect(done.history.at(-1)?.reason).toContain('feat: add preview caption')
    expect(done.history.at(-1)?.reason).toContain('ST-1: pending')
    await expect.poll(() => readdir(factDir(ticket.key)).catch(error => error.code), poll).toBe('ENOENT')
  }, 20_000)
})
