import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { autoRebaseWorktree, inspectHandoff } from '../lib/core/project/worktree-driver.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import type { TicketChatListResult } from '@wrenyard/protocol/workspace'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { ticketChannelKernel } from './ticket-pi-sandbox.ts'

// Avoid host-wide process-table collisions with git commands spawned by sibling Vitest e2e workers.
vi.mock('../lib/core/vcs/worktree-state.mts', async importOriginal => {
  const original = await importOriginal<typeof import('../lib/core/vcs/worktree-state.mts')>()
  return { ...original, checkGitLocks: (dir: string) => original.checkGitLocks(dir, false) }
})

// Unified Bot / Worker messaging and review architecture spec, section 4. A retained worktree with
// uncommitted changes never blocks dispatch: the Router rebases it onto the target first, keeps every
// change, records the outcome on the ticket, tells a new session the full state and a resumed session
// only what changed. Real temporary repositories; only the model is scripted.
const model = String.raw`
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const argv = process.argv.slice(2)
const prompt = argv.at(-1)
const arg = name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined
const append = (file, value) => appendFileSync(join(process.env.FIXTURE_DIR, file), JSON.stringify(value) + '\n')
const emit = value => console.log(JSON.stringify(value))
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const statusLines = () => execFileSync('git', ['status', '--porcelain', '-uall', '--no-renames'], { encoding: 'utf8' }).split('\n').filter(Boolean)
  .sort((a, b) => a.slice(3).localeCompare(b.slice(3)))
const unmerged = () => git('diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean)
const attempt = fn => { try { fn(); return true } catch { return false } }
async function tool(name, args) {
  const response = await fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST',
    headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id: name, name, arguments: JSON.stringify(args) }) })
  const body = await response.text()
  append('tools.jsonl', { name, args, status: response.status, body })
  return response.ok
}
if (prompt.startsWith('[ticket-trigger-batch ')) {
  const { triggers, factPack, workerRounds } = JSON.parse(prompt.split('\n')[1])
  append('triggers.jsonl', { triggers, workerRounds })
  const failure = triggers.find(trigger => trigger.kind === 'gate.failed')?.failure
  const finished = triggers.find(trigger => trigger.kind === 'worker.finished')
  // Later turns carry a fact pack delta; only the first one repeats the ticket section.
  const title = factPack.sections.ticket?.content.title
  if (failure) {
    await tool('message', { to: '@sample-bot', text: 'Gate failed: ' + failure.code })
  } else if (finished && workerRounds.used === 0 && title?.includes('Follow up once')) {
    await tool('agent_session', { op: 'resume', prompt: 'Make the final follow-up change.' })
  } else if (finished) {
    await tool('ticket_deliver', { whatChanged: 'Recorded the committed work', whatVerified: 'The candidate passed its spec tests.', reason: 'Ready' })
  }
} else if (!process.env.WRENYARD_BOT_TOOL_URL) {
  runWorker()
}
if (!process.exitCode) {
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Turn finished.' }], stopReason: 'stop' } })
  emit({ type: 'agent_end', messages: [] })
}

function runWorker() {
  const cwd = process.cwd()
  const session = arg('--session')
  // Like pi: a session lives in the directory the launcher named, else under the agent directory.
  const dir = arg('--session-dir') || process.env.PI_CODING_AGENT_SESSION_DIR || join(process.env.PI_CODING_AGENT_DIR, 'sessions', '--' + cwd.slice(1).replaceAll('/', '-') + '--')
  mkdirSync(dir, { recursive: true })
  const id = session ?? 'fixture-' + process.pid
  const file = join(dir, 'fixture_' + id + '.jsonl')
  if (session && !existsSync(file)) throw new Error('Missing prior pi session')
  if (!session) writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\n')
  appendFileSync(file, JSON.stringify({ type: 'message', id: String(process.pid), parentId: null,
    message: { role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n')
  emit({ type: 'session', id })
  const conflicts = unmerged()
  const system = arg('--append-system-prompt')
  append('workers.jsonl', { id, session, prompt, system, head: git('rev-parse', 'HEAD'), branch: git('branch', '--show-current'),
    status: statusLines(),
    conflicts: conflicts.map(path => [path, readFileSync(path, 'utf8')]),
    snapshot: existsSync(join(git('rev-parse', '--absolute-git-dir'), 'wrenyard')),
    onTarget: attempt(() => git('merge-base', '--is-ancestor', 'refs/heads/main', 'HEAD')) })
  if (session) {
    if (prompt.includes('Make the final follow-up change')) {
      writeFileSync('follow-up.txt', 'complete\n')
      git('add', 'follow-up.txt')
      git('commit', '-qm', 'fix: finish the requested follow-up')
    }
    return
  }
  if (prompt.includes('Leave debris behind.')) {
    writeFileSync('debris.txt', 'debris\n')
    return
  }
  if (prompt.includes('Write the output.')) writeFileSync('output.txt', 'ready\n')
  if (system.includes('Auto-rebase before this run: stopped:')) {
    // Keep the uncommitted changes first, then merge the target and resolve what conflicts.
    git('add', '-A')
    git('commit', '-qm', 'feat: keep the uncommitted changes')
    if (!attempt(() => git('rebase', 'refs/heads/main'))) {
      for (const path of unmerged()) writeFileSync(path, path + ' merged\n')
      git('add', '-A')
      execFileSync('git', ['rebase', '--continue'], { stdio: 'ignore', env: { ...process.env, GIT_EDITOR: 'true' } })
    }
  } else {
    // Conflict markers the rebase left are resolved; then every uncommitted change is kept.
    for (const path of conflicts) writeFileSync(path, path + ' resolved\n')
    git('add', '-A')
    git('commit', '-qm', 'feat: continue on the retained changes')
  }
  if (prompt.includes('Advance the target after committing.')) {
    execFileSync('git', ['-C', process.env.FIXTURE_CHECKOUT, 'commit', '-q', '--allow-empty', '-m', 'chore: advance the target branch'])
  }
}
`

let root: string
let workspace: string
let checkout: string
let initial: string
let rpc: RpcRouter
let channels: ChannelStore
let service: TicketRouterService
let runtime: AgentExecutor
let readConfig: () => ReturnType<typeof normalizeWrenyardServiceConfig>
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const commit = (cwd: string, message: string, ...files: string[]) => {
  if (files.length) git(cwd, 'add', '--', ...files)
  git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', message)
}
const call = <T,>(method: string, params: object) => rpc.invoke(method, params) as Promise<T>
const view = (key: string) => call<TicketView>('ticket.get', { key })
const advance = async (key: string) => { await call('router.tick', {}); return view(key) }
const poll = { timeout: 10_000, interval: 35 }
function records<T>(name: string): T[] {
  try { return readFileSync(join(root, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}
interface Run {
  id: string
  session?: string
  prompt: string
  system: string
  head: string
  branch: string
  status: string[]
  conflicts: [path: string, content: string][]
  snapshot: boolean
  /** Whether the branch sits on top of the target tip. */
  onTarget: boolean
}
const workers = () => records<Run>('workers.jsonl')
const rebaseNotice = /^(?:已自动变基至|目标分支)/
const rebaseComments = async (key: string) => (await call<TicketView>('ticket.get', { key })).comments
  .filter(comment => comment.author === 'router' && rebaseNotice.test(comment.body)).map(comment => comment.body)
const todo = (key: string) => service.engine.state.readTodo(service.engine.state.listTodos().find(item => item.ticket_key === key)!.id)
const create = (title: string, description: string, command = 'grep -qx ready output.txt') => call<TicketView>('ticket.create', { title, description, project: 'sample',
  spec_tests: [{ feature: 'Output', rule: 'Ready', example: 'Read the committed result', status: 'pending', kind: 'example', command }] })

beforeEach(async ({ onTestFinished }) => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-rebase-')))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  const state = join(root, 'state')
  const project = join(workspace, 'projects', 'sample')
  mkdirSync(project, { recursive: true })
  git(root, 'init', '-q', '-b', 'main', checkout)
  git(checkout, 'config', 'user.name', 'Fixture')
  git(checkout, 'config', 'user.email', 'noreply@example.org')
  for (const [file, text] of [['a.txt', 'a1\n'], ['b.txt', 'b1\n'], ['bin.dat', '\u0000\u0001original']] as [string, string][]) writeFileSync(join(checkout, file), text)
  commit(checkout, 'chore: initialize fixture', 'a.txt', 'b.txt', 'bin.dat')
  initial = git(checkout, 'rev-parse', 'HEAD')
  writeFileSync(join(project, 'sample.fmproj'), JSON.stringify({ name: 'sample', description: 'Rebase fixture',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  const executable = join(root, 'model.mjs')
  writeFileSync(executable, `#!${process.execPath}\n${model}`, { mode: 0o700 })
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  vi.stubEnv('FIXTURE_DIR', root)
  vi.stubEnv('FIXTURE_CHECKOUT', checkout)
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'fixture/model', reasoningEffort: 'low' }, worker: { model: 'fixture/model', reasoningEffort: 'low' } } }, { configDir: workspace })
  readConfig = config
  runtime = new AgentExecutor({ readConfig: config, resolveExecutable: async () => executable })
  rpc = new RpcRouter()
  channels = new ChannelStore({ workspaceRoot: workspace, stateRoot: state })
  await channels.reconcileProjectChannels(['sample'])
  const bridge = new ChannelTicketBridge(workspace, channels, error => { throw error })
  service = new TicketRouterService(workspace, config, await fixedBudget(), runtime, bridge)
  registerChannelHandlers(rpc, channels, bridge)
  const kernel = await ticketChannelKernel(service, channels, rpc, runtime, config, state, 'sample')
  registerTicketHandlers(rpc, service, runtime, config, kernel.deliverMessage)
  onTestFinished(async () => {
    await service.stop()
    await kernel.stop()
    await runtime.shutdown()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
}, 30_000)

/** A worktree an earlier Worker left behind, with its own commits and the changes it never handed off. */
async function retainedWorktree(build?: (path: string) => void) {
  const tree = await service.engine.projects.createWorktree('sample')
  if (build) build(tree.path)
  return { ...tree, head: git(tree.path, 'rev-parse', 'HEAD') }
}

/** A managed worktree outside the Router, for the rebase itself. */
function bareWorktree(id: string) {
  const path = join(root, `wt-${id}`)
  git(checkout, 'worktree', 'add', '-q', '-b', `wrenyard/${id}`, path, 'main')
  return { path, head: git(path, 'rev-parse', 'HEAD') }
}
/** The rebase state beside the worktree's Git directory: a snapshot in flight, or the copies of a conflict. */
const gitState = (path: string) => join(git(path, 'rev-parse', '--absolute-git-dir'), 'wrenyard')
const status = (path: string) => execFileSync('git', ['status', '--porcelain', '-uall', '--no-renames'], { cwd: path, encoding: 'utf8' })
  .split('\n').filter(Boolean).sort((a, b) => a.slice(3).localeCompare(b.slice(3)))

/** Commits on the target that the retained branch has not seen yet. */
function advanceTarget(message: string, files: Record<string, string | Buffer>) {
  for (const [file, text] of Object.entries(files)) writeFileSync(join(checkout, file), text)
  commit(checkout, message, ...Object.keys(files))
  return git(checkout, 'rev-parse', 'refs/heads/main')
}

async function settled(key: string): Promise<TicketView> {
  await expect.poll(async () => {
    const ticket = await advance(key)
    return ticket.status === 'done' || ticket.history.some(entry => entry.field === 'last_failure')
  }, poll).toBe(true)
  return view(key)
}

const liveState = ['## Workspace & Worktree Live State', 'Dirty worktree:', 'Current git status:', 'Current git log', 'Auto-rebase before this run:']

it('starts a Worker on a dirty retained worktree and tells it the state instead of failing the dispatch', async () => {
  const tree = await retainedWorktree(path => {
    writeFileSync(join(path, 'feature.txt'), 'feature\n')
    commit(path, 'feat: add the feature', 'feature.txt')
    writeFileSync(join(path, 'a.txt'), 'a-local\n')
    mkdirSync(join(path, 'sub'))
    writeFileSync(join(path, 'sub', 'notes.md'), 'notes\n')
  })
  const { key } = await create('Continue the retained work', 'Keep the uncommitted changes and commit them.', 'grep -qx a-local a.txt && test -f sub/notes.md && test -f feature.txt')
  await call('ticket.update', { key, worktree_id: tree.worktree_id })
  const done = await settled(key)
  expect(done).toMatchObject({ status: 'done', spec_summary: { passed: 1 }, meta: { merged_branch: 'main' } })
  expect(done.history.some(entry => entry.field === 'last_failure')).toBe(false)
  const [run] = workers()
  expect(run).toMatchObject({ head: tree.head, branch: tree.branch, snapshot: false })
  expect(run.status).toEqual([' M a.txt', '?? sub/notes.md'])
  for (const detail of [...liveState, 'Dirty worktree: yes, 2 uncommitted paths', ' M a.txt', '?? sub/notes.md', 'feat: add the feature',
    'Worker round 0 of attempt 1', `Auto-rebase before this run: already on main@${initial.slice(0, 7)}; the target had no new commits`]) {
    expect(run.system).toContain(detail)
    expect(run.prompt).not.toContain(detail)
  }
  expect(run.prompt).not.toContain('[System:')
  expect(git(checkout, 'show', 'main:a.txt')).toBe('a-local')
  expect(git(checkout, 'show', 'main:sub/notes.md')).toBe('notes')
  expect(await rebaseComments(key)).toEqual([])
}, 30_000)

it('rebases onto the advanced target before the run, keeps every uncommitted change and records the event', async () => {
  const tree = await retainedWorktree(path => {
    writeFileSync(join(path, 'feature.txt'), 'feature\n')
    commit(path, 'feat: add the feature', 'feature.txt')
    writeFileSync(join(path, 'a.txt'), 'a-local\n')
    writeFileSync(join(path, 'staged.txt'), 'staged\n')
    git(path, 'add', 'staged.txt')
    writeFileSync(join(path, 'notes.md'), 'notes\n')
  })
  const target = advanceTarget('feat: advance the target', { 'c.txt': 'c\n' })
  const { key } = await create('Rebase the retained work', 'Keep the uncommitted changes and commit them.', 'grep -qx a-local a.txt && test -f staged.txt && test -f notes.md')
  await call('ticket.update', { key, worktree_id: tree.worktree_id })
  const done = await settled(key)
  expect(done).toMatchObject({ status: 'done', spec_summary: { passed: 1 }, meta: { merged_branch: 'main' } })
  const [run] = workers()
  expect(run).toMatchObject({ onTarget: true, snapshot: false })
  expect(run.head).not.toBe(tree.head)
  expect(run.status).toHaveLength(3)
  expect(run.status).toEqual(expect.arrayContaining([' M a.txt', 'A  staged.txt', '?? notes.md']))
  expect(run.system).toContain(`Auto-rebase before this run: rebased onto main@${target.slice(0, 7)} (1 new commit; 3 uncommitted paths preserved)`)
  expect(todo(key).base_sha).toBe(target)
  expect(await rebaseComments(key)).toEqual([`已自动变基至 main@${target.slice(0, 7)}（同步 1 个新提交，保留 3 个未提交文件）`])
  // Thread activity and system timeline redesign spec, section 4.3.
  const { messages } = await call<TicketChatListResult>('ticket.chat.list', { key })
  expect(messages.some(message => rebaseNotice.test(message.text))).toBe(false)
  expect(git(checkout, 'show', 'main:a.txt')).toBe('a-local')
  expect(git(checkout, 'show', 'main:staged.txt')).toBe('staged')
  expect(git(checkout, 'show', 'main:notes.md')).toBe('notes')
}, 30_000)

it('aborts a rebase that conflicts, restores the worktree exactly and hands the conflict files to the Worker', async () => {
  const tree = await retainedWorktree(path => {
    writeFileSync(join(path, 'a.txt'), 'a-branch\n')
    commit(path, 'feat: branch change', 'a.txt')
    writeFileSync(join(path, 'b.txt'), 'b-local\n')
    writeFileSync(join(path, 'notes.md'), 'notes\n')
  })
  const target = advanceTarget('feat: conflicting target change', { 'a.txt': 'a-main\n' })
  const { key } = await create('Merge the conflicting target', 'Keep the uncommitted changes and commit them.',
    'grep -qx "a.txt merged" a.txt && grep -qx b-local b.txt && test -f notes.md')
  await call('ticket.update', { key, worktree_id: tree.worktree_id })
  const done = await settled(key)
  expect(done).toMatchObject({ status: 'done', spec_summary: { passed: 1 }, meta: { merged_branch: 'main' } })
  const [run] = workers()
  // The branch stayed where it was with every change; the target's own commit is listed for the Worker.
  expect(run).toMatchObject({ head: tree.head, onTarget: false, snapshot: false })
  expect(run.status).toEqual([' M b.txt', '?? notes.md'])
  expect(run.system).toContain(`Auto-rebase before this run: stopped: target main@${target.slice(0, 7)} advanced by 1 commit and conflicts with this branch in a.txt. ` +
    `The branch stays at ${tree.head.slice(0, 7)} with every uncommitted change intact`)
  expect(run.system).toContain('Target commits not in this branch:')
  expect(run.system).toContain('feat: conflicting target change')
  expect(todo(key).base_sha).toBe(tree.head)
  expect(await rebaseComments(key)).toEqual([`目标分支 main@${target.slice(0, 7)} 已前进 1 个提交，检测到 a.txt 冲突，工作区改动已原样保留，已交由本轮执行员合并处理`])
  // The Worker merged the target itself: the delivered commit carries both sides.
  expect(git(checkout, 'show', 'main:a.txt')).toBe('a.txt merged')
  expect(git(checkout, 'show', 'main:b.txt')).toBe('b-local')
  expect(git(checkout, 'merge-base', '--is-ancestor', target, 'main')).toBe('')
}, 30_000)

// Regression for a daemon cutover after the Worker staged a conflict resolution.
it('aborts an interrupted rebase before resuming the same Worker session', async () => {
  const { key } = await create('Resume the interrupted Worker', 'Leave debris behind.')
  const failed = await settled(key)
  expect(workers()).toHaveLength(2) // Initial run and the one automatic dirty-worktree bounce.
  const record = todo(key)
  const path = record.worktree_path!
  // Reproduce the state left by the Worker after it committed its work and started its own rebase.
  writeFileSync(join(path, 'a.txt'), 'branch\n')
  commit(path, 'feat: save progress', 'a.txt', 'debris.txt')
  const head = git(path, 'rev-parse', 'HEAD')
  const target = advanceTarget('feat: conflicting change', { 'a.txt': 'target\n' })
  expect(() => git(path, 'rebase', '--merge', 'main')).toThrow()
  writeFileSync(join(path, 'a.txt'), 'partial\n')
  git(path, 'add', 'a.txt')
  const rebaseDir = join(git(path, 'rev-parse', '--absolute-git-dir'), 'rebase-merge')
  expect(existsSync(rebaseDir)).toBe(true)
  expect(existsSync(join(gitState(path), 'rebase-snapshot', 'state.json'))).toBe(false)
  expect(git(path, 'rev-parse', 'HEAD')).toBe(target)
  expect(git(path, 'branch', '--show-current')).toBe('')
  const staged = status(path)
  await expect(autoRebaseWorktree(path, 'main', undefined, undefined, 'wrenyard/other')).rejects.toMatchObject({ code: 'worktree_mismatch' })
  expect(status(path)).toEqual(staged)
  expect(git(path, 'show', ':a.txt')).toBe('partial')

  // The scripted ticket Bot first reports the failure to the project owner, which parks the ticket for review;
  // the round is requested afterwards, as a Bot turn does.
  await expect.poll(async () => (await advance(key)).status, poll).toBe('in_progress')
  const failureId = failed.history.findLast(entry => entry.field === 'last_failure')!.id
  await service.engine.requestWorkerRound(key, 'resume-rebase', 'Continue.', 3, undefined, failureId)
  await expect.poll(async () => { await advance(key); return workers().length }, poll).toBe(3)
  const [first, , resumed] = workers()
  // The same pi session continues in a clean worktree, back at the commit the rebase started from.
  expect(resumed).toMatchObject({ session: first.id, head, branch: record.branch, status: [], snapshot: false })
  expect(resumed.prompt).toContain(`automatic rebase stopped: target main@${target.slice(0, 7)} advanced by 1 commit with conflicts in a.txt`)
  expect(existsSync(rebaseDir)).toBe(false)
  expect((await view(key)).comments.filter(comment => comment.author === 'router').map(comment => comment.body)).toEqual([
    '检测到工作区仍有未提交改动，系统已自动打回执行员要求清理并准确提交。',
    `工作树停在变基中途，已中止该变基，分支回到变基前提交 ${head.slice(0, 7)}`,
    `目标分支 main@${target.slice(0, 7)} 已前进 1 个提交，检测到 a.txt 冲突，工作区改动已原样保留，已交由本轮执行员合并处理`,
  ])
}, 30_000)

it('re-applies the preserved changes with conflict markers when only they disagree with the target', async () => {
  const tree = await retainedWorktree(path => {
    writeFileSync(join(path, 'a.txt'), 'a-local\n')
    writeFileSync(join(path, 'notes.md'), 'notes\n')
  })
  const target = advanceTarget('feat: target change', { 'a.txt': 'a-main\n' })
  const { key } = await create('Resolve the markers', 'Keep the uncommitted changes and commit them.', 'grep -qx "a.txt resolved" a.txt && test -f notes.md')
  await call('ticket.update', { key, worktree_id: tree.worktree_id })
  const done = await settled(key)
  expect(done).toMatchObject({ status: 'done', spec_summary: { passed: 1 }, meta: { merged_branch: 'main' } })
  const [run] = workers()
  expect(run).toMatchObject({ head: target, onTarget: true })
  expect(run.status).toEqual(['UU a.txt', '?? notes.md'])
  expect(run.conflicts).toEqual([['a.txt', expect.stringContaining('<<<<<<< ours')]])
  expect(run.conflicts[0][1]).toContain('a-main')
  expect(run.conflicts[0][1]).toContain('a-local')
  expect(run.system).toContain(`Auto-rebase before this run: rebased onto main@${target.slice(0, 7)} (1 new commit; 2 uncommitted paths preserved); ` +
    'the preserved changes carry conflict markers in a.txt')
  expect(await rebaseComments(key))
    .toEqual([`已自动变基至 main@${target.slice(0, 7)}（同步 1 个新提交，保留 2 个未提交文件），a.txt 存在冲突标记，变更前副本已保留，待本轮执行员处理`])
  expect(git(checkout, 'show', 'main:a.txt')).toBe('a.txt resolved')
  expect(git(checkout, 'show', 'main:notes.md')).toBe('notes')
}, 30_000)

it.each([false, true])('resumes the same pi session for a follow-up round without repeating the state (target advanced: %s)', async advanced => {
  const description = `Write the output. Follow up once.${advanced ? ' Advance the target after committing.' : ''}`
  const { key } = await create('Follow up once on the same session', description)
  await expect.poll(() => advance(key), poll).toMatchObject({ status: 'done', spec_summary: { passed: 1 }, meta: { worker_rounds: 1 } })
  const [first, resumed] = workers()
  expect(workers()).toHaveLength(2)
  expect(resumed).toMatchObject({ session: first.id, snapshot: false })
  expect(first.system).toContain('## Workspace & Worktree Live State')
  expect(first.system).toContain(`Auto-rebase before this run: already on main@${initial.slice(0, 7)}`)
  // Only this round's instruction follows: the resumed session keeps its own history.
  const lines = resumed.prompt.split('\n')
  expect(lines.slice(advanced ? 1 : 0).join('\n')).toMatch(/^\[worker-round [^\]]+\]\nMake the final follow-up change\.$/)
  expect(resumed.system).not.toContain('WRENYARD_EVIDENCE_DIR=')
  expect(resumed.system).toContain('call the `evidence` tool with the captured file and a Markdown description.')
  expect(resumed.system).not.toContain('## Workspace & Worktree Live State')
  expect(lines[0]).toMatch(advanced ? /^\[System: auto-rebased onto main@[0-9a-f]{7} \(1 new commit\)\.\]$/ : /^\[worker-round /)
  for (const detail of [...liveState, 'Spec paths', 'Write the output.']) expect(resumed.prompt).not.toContain(detail)
  expect(await rebaseComments(key)).toHaveLength(advanced ? 1 : 0)
}, 30_000)

it('still fails the handoff, not the dispatch, while uncommitted work remains', async () => {
  const { key } = await create('Leave the work unfinished', 'Leave debris behind.')
  const failed = await settled(key)
  expect(failed).toMatchObject({ status: 'in_progress', meta: { last_failure: { code: 'dirty_worktree', detail: 'Uncommitted work remains.' } } })
  const record = todo(key)
  expect(existsSync(join(record.worktree_path!, 'debris.txt'))).toBe(true)
  expect(await inspectHandoff(record.worktree_path!, record.base_sha, 'main', TicketBoard.run(workspace, true, board => board.commitMessageRules(failed, record.id))))
    .toMatchObject({ ok: false, code: 'dirty_worktree' })
}, 30_000)

// Section 4.2 requires complete preservation even when reset removes a directory in a tracked file's place.
it.each(['rebased', 'conflict'] as const)('keeps untracked bytes in a directory that replaced a tracked file when the outcome is %s', async outcome => {
  const original = Buffer.from('original settings\n')
  advanceTarget('feat: add settings file', { settings: original })
  const { path, head } = bareWorktree('settings-directory')
  const settings = join(path, 'settings')
  const notes = join(settings, 'notes.txt')
  const bytes = Buffer.from([0, 1, 128, 255, 13, 10])
  rmSync(settings)
  mkdirSync(settings)
  writeFileSync(notes, bytes)
  const before = status(path)
  const index = git(path, 'ls-files', '--stage')
  expect(before).toEqual([' D settings', '?? settings/notes.txt'])
  expect(readFileSync(notes)).toEqual(bytes)

  if (outcome === 'conflict') {
    rmSync(join(checkout, 'settings'))
    mkdirSync(join(checkout, 'settings'))
  }
  const target = advanceTarget('feat: advance the target', outcome === 'rebased' ? { 'c.txt': 'c\n' } : { 'settings/notes.txt': 'target notes\n' })
  const expectedHead = outcome === 'rebased' ? target : head
  expect(await autoRebaseWorktree(path, 'main')).toMatchObject({ status: outcome, base: head, target, head: expectedHead,
    conflicts: outcome === 'rebased' ? [] : ['settings/notes.txt'] })
  expect(git(path, 'rev-parse', 'HEAD')).toBe(expectedHead)
  expect(readFileSync(notes)).toEqual(bytes)
  expect(status(path)).toEqual(before)
  expect(execFileSync('git', ['show', ':settings'], { cwd: path })).toEqual(original)
  expect(git(path, 'diff', '--cached', '--name-only')).toBe('')
  if (outcome === 'conflict') expect(git(path, 'ls-files', '--stage')).toBe(index)
  expect(existsSync(gitState(path))).toBe(false)
})

it('keeps a file unlinked from the index but left in the working tree through a clean rebase', async () => {
  const { path } = bareWorktree('aaaa0001')
  // `git rm --cached` plus a local edit: Git reports the path as a staged deletion and as untracked.
  git(path, 'rm', '-q', '--cached', 'a.txt')
  writeFileSync(join(path, 'a.txt'), 'a-user\n')
  expect(status(path)).toEqual(['D  a.txt', '?? a.txt'])
  const target = advanceTarget('feat: advance the target', { 'c.txt': 'c\n' })
  const rebase = await autoRebaseWorktree(path, 'main')
  expect(rebase).toMatchObject({ status: 'rebased', target, head: target, preserved: 1, conflicts: [] })
  // The deletion `git diff HEAD` describes would have removed the file; the local copy returns as it was.
  expect(readFileSync(join(path, 'a.txt'), 'utf8')).toBe('a-user\n')
  expect(status(path)).toEqual(['D  a.txt', '?? a.txt'])
  expect(existsSync(gitState(path))).toBe(false)
}, 30_000)

it('keeps a file unlinked from the index but left in the working tree through a rebase it rolls back', async () => {
  const { path } = bareWorktree('aaaa0002')
  writeFileSync(join(path, 'b.txt'), 'b-branch\n')
  commit(path, 'feat: branch change', 'b.txt')
  const base = git(path, 'rev-parse', 'HEAD')
  git(path, 'rm', '-q', '--cached', 'a.txt')
  writeFileSync(join(path, 'a.txt'), 'a-user\n')
  const target = advanceTarget('feat: conflicting target change', { 'b.txt': 'b-main\n' })
  const rebase = await autoRebaseWorktree(path, 'main')
  expect(rebase).toMatchObject({ status: 'conflict', target, head: base, conflicts: ['b.txt'] })
  expect(readFileSync(join(path, 'a.txt'), 'utf8')).toBe('a-user\n')
  expect(status(path)).toEqual(['D  a.txt', '?? a.txt'])
  expect(existsSync(gitState(path))).toBe(false)
}, 30_000)

it('keeps an ignored file on disk after its staged removal and a clean rebase', async () => {
  const { path } = bareWorktree('ignored-file')
  writeFileSync(join(checkout, '.git', 'info', 'exclude'), '/a.txt\n/b.txt\n')
  git(path, 'rm', '--cached', 'a.txt', 'b.txt')
  const user = Buffer.from([0, 1, 128, 255, 10])
  writeFileSync(join(path, 'a.txt'), user)
  rmSync(join(path, 'b.txt'))
  symlinkSync('missing-target', join(path, 'b.txt'))
  expect(status(path)).toEqual(['D  a.txt', 'D  b.txt'])

  const target = advanceTarget('feat: advance target', { 'c.txt': 'target\n' })
  expect(await autoRebaseWorktree(path, 'main')).toMatchObject({ status: 'rebased', head: target, conflicts: [] })
  expect(readFileSync(join(path, 'a.txt'))).toEqual(user)
  expect(readlinkSync(join(path, 'b.txt'))).toBe('missing-target')
  expect(status(path)).toEqual(['D  a.txt', 'D  b.txt'])
  expect(git(path, 'check-ignore', 'a.txt', 'b.txt')).toBe('a.txt\nb.txt')
  expect(existsSync(gitState(path))).toBe(false)
})

it.each(['rebased', 'conflict'] as const)('preserves the distinct index and working tree versions when the outcome is %s', async outcome => {
  const { path } = bareWorktree('two-versions')
  if (outcome === 'conflict') {
    writeFileSync(join(path, 'conflict.txt'), 'branch\n')
    commit(path, 'feat: add branch file', 'conflict.txt')
  }
  const before = git(path, 'rev-parse', 'HEAD')
  const original = readFileSync(join(path, 'a.txt'))
  const third = Buffer.from('third version\n')
  const staged = Buffer.from('staged version\n')
  writeFileSync(join(path, 'a.txt'), staged)
  writeFileSync(join(path, 'b.txt'), staged)
  git(path, 'add', 'a.txt', 'b.txt')
  writeFileSync(join(path, 'a.txt'), original)
  writeFileSync(join(path, 'b.txt'), third)
  expect(status(path)).toEqual(['MM a.txt', 'MM b.txt'])
  expect(git(path, 'diff', 'HEAD', '--', 'a.txt')).toBe('')

  const target = advanceTarget('feat: advance target', { 'conflict.txt': 'target\n' })
  expect(await autoRebaseWorktree(path, 'main')).toMatchObject({ status: outcome,
    head: outcome === 'rebased' ? target : before, conflicts: outcome === 'rebased' ? [] : ['conflict.txt'] })
  expect(git(path, 'rev-parse', 'HEAD')).toBe(outcome === 'rebased' ? target : before)
  expect(status(path)).toEqual(['MM a.txt', 'MM b.txt'])
  for (const [file, disk] of [['a.txt', original], ['b.txt', third]] as const) {
    expect(execFileSync('git', ['show', `:${file}`], { cwd: path })).toEqual(staged)
    expect(readFileSync(join(path, file))).toEqual(disk)
  }
  expect(existsSync(gitState(path))).toBe(false)
})

it('rolls back when replaying unstaged edits would replace their staged version with a conflict', async () => {
  const initialContent = 'first line\nsecond line\nthird line\nfourth line\nfifth line\nsixth line\nseventh line\neighth line\n'
  advanceTarget('feat: add layered file', { 'layered.txt': initialContent })
  const { path, head } = bareWorktree('replay-conflict')
  const staged = initialContent.replace('first line', 'staged first line')
  const local = staged.replace('eighth line', 'local eighth line')
  writeFileSync(join(path, 'layered.txt'), staged)
  git(path, 'add', 'layered.txt')
  writeFileSync(join(path, 'layered.txt'), local)
  advanceTarget('feat: change last line', { 'layered.txt': initialContent.replace('eighth line', 'target eighth line') })

  expect(await autoRebaseWorktree(path, 'main')).toMatchObject({ status: 'conflict', head, conflicts: ['layered.txt'], detail: 'Could not safely replay the unstaged changes.' })
  expect(git(path, 'rev-parse', 'HEAD')).toBe(head)
  expect(execFileSync('git', ['show', ':layered.txt'], { cwd: path })).toEqual(Buffer.from(staged))
  expect(readFileSync(join(path, 'layered.txt'))).toEqual(Buffer.from(local))
  expect(status(path)).toEqual(['MM layered.txt'])
  expect(existsSync(gitState(path))).toBe(false)
})

it('keeps the pre-rebase copies of a binary conflict and never rolls the rebased branch back on the next run', async () => {
  const { path } = bareWorktree('aaaa0003')
  const user = Buffer.from([0, 1, 2, 0, ...Buffer.from('USER')])
  const theirs = Buffer.from([0, 1, 2, 0, ...Buffer.from('TARGET')])
  writeFileSync(join(path, 'bin.dat'), user)
  writeFileSync(join(path, 'a.txt'), 'a-user\n')
  const target = advanceTarget('feat: target change', { 'bin.dat': theirs, 'a.txt': 'a-target\n' })
  const rebase = await autoRebaseWorktree(path, 'main')
  expect(rebase).toMatchObject({ status: 'rebased', head: target, conflicts: ['a.txt', 'bin.dat'], binary: ['bin.dat'], copies: join(gitState(path), 'rebase-conflicts', 'files') })
  // Git cannot mark a binary conflict: the working tree keeps the target's bytes, the earlier ones sit in index stage 3.
  expect(readFileSync(join(path, 'bin.dat'))).toEqual(theirs)
  expect(git(path, 'rev-parse', ':3:bin.dat')).toBe(git(path, 'hash-object', '--no-filters', join(rebase.copies!, 'bin.dat')))
  expect(readFileSync(join(rebase.copies!, 'bin.dat'))).toEqual(user)
  expect(readFileSync(join(path, 'a.txt'), 'utf8')).toContain('<<<<<<< ours')
  expect(readFileSync(join(rebase.copies!, 'a.txt'), 'utf8')).toBe('a-user\n')
  expect(status(path)).toEqual(['UU a.txt', 'UU bin.dat'])
  // The copies outlive the snapshot; the next run finds a rebased branch and leaves it alone.
  expect(existsSync(join(gitState(path), 'rebase-snapshot'))).toBe(false)
  const again = await autoRebaseWorktree(path, 'main')
  expect(again).toMatchObject({ status: 'current', head: target, conflicts: [], copies: rebase.copies })
  expect(git(path, 'rev-parse', 'HEAD')).toBe(target)
  expect(status(path)).toEqual(['UU a.txt', 'UU bin.dat'])
  expect(readFileSync(join(rebase.copies!, 'bin.dat'))).toEqual(user)
}, 30_000)

it('restores a snapshot an interrupted run left behind before it rebases', async () => {
  advanceTarget('feat: add tracked settings', { settings: 'original settings\n' })
  const { path, head } = bareWorktree('aaaa0004')
  // The run stopped after its reset: the only copy of the changes is the snapshot beside the worktree's Git state.
  const dir = join(gitState(path), 'rebase-snapshot')
  mkdirSync(join(dir, 'files', 'settings'), { recursive: true })
  writeFileSync(join(dir, 'files', 'a.txt'), 'a-user\n')
  const notes = Buffer.from([0, 128, 255, 10])
  writeFileSync(join(dir, 'files', 'settings', 'notes.txt'), notes)
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ phase: 'snapshotted', head, entries: [
    { path: 'a.txt', kind: 'content' }, { path: 'b.txt', kind: 'deleted' },
    { path: 'settings', kind: 'directory' }, { path: 'settings/notes.txt', kind: 'untracked' },
  ] }))
  const target = advanceTarget('feat: advance the target', { 'c.txt': 'c\n' })
  const rebase = await autoRebaseWorktree(path, 'main')
  expect(rebase).toMatchObject({ status: 'rebased', head: target, preserved: 4, conflicts: [] })
  expect(readFileSync(join(path, 'a.txt'), 'utf8')).toBe('a-user\n')
  expect(existsSync(join(path, 'b.txt'))).toBe(false)
  expect(readFileSync(join(path, 'settings', 'notes.txt'))).toEqual(notes)
  expect(status(path)).toEqual([' M a.txt', ' D b.txt', ' D settings', '?? settings/notes.txt'])
  expect(existsSync(gitState(path))).toBe(false)
}, 30_000)

it('gives a new external worker session the rebase and the state, and a resumed one only the rebase line', async () => {
  const tree = await retainedWorktree(path => {
    writeFileSync(join(path, 'notes.md'), 'notes\n')
    writeFileSync(join(path, 'a.txt'), 'a-local\n')
  })
  const { key } = await create('External session on the retained worktree', 'Keep the uncommitted changes and commit them.', 'grep -qx a-local a.txt')
  await call('ticket.update', { key, worktree_id: tree.worktree_id })
  TicketBoard.run(workspace, false, board => board.claim(key, { todo_id: tree.worktree_id, worktree_id: tree.worktree_id, branch: tree.branch }))
  const sessions = new TicketSessionService(workspace, service.engine.projects, runtime, readConfig)
  const settledSession = () => expect.poll(async () => (await sessions.list(key)).map(ref => ref.status), { timeout: 10_000 }).toEqual(['completed'])
  const target = advanceTarget('feat: advance the target', { 'c.txt': 'c\n' })
  const started = await sessions.start(key, { message: 'Keep the uncommitted changes and commit them.', role: 'worker' })
  await settledSession()
  const [first] = workers()
  expect(first).toMatchObject({ head: target, snapshot: false })
  expect(first.status).toEqual([' M a.txt', '?? notes.md'])
  expect(first.prompt).toMatch(/^## Workspace & Worktree Live State\nWorktree: .*on branch wrenyard\/[0-9a-f]+\.\n[\s\S]*?Auto-rebase before this run: rebased onto main@[0-9a-f]{7} \(1 new commit; 2 uncommitted paths preserved\)\.\nKeep the uncommitted changes and commit them\.$/)
  expect(await rebaseComments(key)).toHaveLength(1)
  const next = advanceTarget('feat: advance the target again', { 'd.txt': 'd\n' })
  await sessions.send(key, started.sessionId, 'Continue.')
  await settledSession()
  const [, resumed] = workers()
  expect(resumed).toMatchObject({ session: first.id, onTarget: true, snapshot: false })
  expect(resumed.prompt).toBe(`[System: auto-rebased onto main@${next.slice(0, 7)} (1 new commit).]\nContinue.`)
  expect(await rebaseComments(key)).toHaveLength(2)
}, 30_000)
