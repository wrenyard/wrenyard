import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { redactWorktreeRoots } from '../lib/core/project/commit-hygiene.mts'
import { inspectHandoff } from '../lib/core/project/worktree-driver.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

// V2 comment-trigger and worker-context spec, section C (HYG_1a–HYG_1f).
// Script the model adapter and use the actual Git and daemon tool handlers.
const model = String.raw`
import { execFileSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const root = process.env.HYGIENE_FIXTURE
const argv = process.argv.slice(2)
const system = argv[argv.indexOf('--append-system-prompt') + 1]
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
appendFileSync(join(root, 'argv.jsonl'), JSON.stringify(argv) + '\n')
if (system.includes('## Verification before committing')) {
  writeFileSync('change.txt', 'working copy\n')
  git('add', 'change.txt')
  git('commit', '-qm', 'fix: verify output for ' + process.env.WRENYARD_TICKET_KEY, '-m', 'Preserve the validated output.')
}
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Turn finished.' }], stopReason: 'stop' } }))
console.log(JSON.stringify({ type: 'agent_end', messages: [] }))
`

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const head = (cwd: string) => git(cwd, 'rev-parse', 'HEAD')
const poll = { timeout: 12_000, interval: 30 }
const goodSubject = 'fix: preserve UTF-8 and SHA-256 output'
const earlierKey = `${'GOL'}-${13}`
const lowercaseKey = `${'wy'}-${92}`

let root: string
let workspace: string
let checkout: string
let runtime: PiRuntimeService
let service: TicketRouterService
let rpc: RpcRouter

const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const tick = () => call('router.tick', { project: 'sample' })
const view = (key: string) => call('ticket.get', { key })
const argv = (): string[][] => readFileSync(join(root, 'argv.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'commit-hygiene-'))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  const projects = join(workspace, 'projects')
  mkdirSync(join(projects, 'sample'), { recursive: true })
  mkdirSync(join(projects, 'other'), { recursive: true })
  git(root, 'init', '-q', '-b', 'trunk', checkout)
  git(checkout, 'config', 'user.name', 'Fixture Committer')
  git(checkout, 'config', 'user.email', 'fixture@users.noreply.github.com')
  git(checkout, 'commit', '--allow-empty', '-qm', 'chore: initialize fixture')
  for (const name of ['sample', 'other']) {
    writeFileSync(join(projects, name, `${name}.fmproj`), JSON.stringify({ name, description: 'Sample repository',
      hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'trunk' } }))
  }
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  const executable = join(root, 'model.mjs')
  writeFileSync(executable, `#!${process.execPath}\n${model}`, { mode: 0o755 })
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'stub/model', reasoningEffort: 'low' } } }, { configDir: workspace })
  runtime = new PiRuntimeService({ readConfig: config, env: { ...process.env, HYGIENE_FIXTURE: root }, resolveExecutable: async () => executable })
  service = new TicketRouterService(workspace, config, await fixedBudget(), runtime)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, config)
  registerProjectHandlers(rpc, { workspaceRoot: workspace }, service.engine.projects)
})

afterEach(async () => {
  await service.stop()
  await runtime.shutdown()
  vi.unstubAllEnvs()
  rmSync(root, { force: true, recursive: true })
})

function commit(path: string, subject: string, body = 'Verify the complete output.') {
  writeFileSync(join(path, 'content.txt'), `${head(path)}\n`)
  git(path, 'add', 'content.txt')
  git(path, 'commit', '-qm', subject, '-m', body, '--author=Example Author <author@example.org>', '--date=2024-05-13T15:00:00+05:30')
  return head(path)
}

async function fixtureWorktree() {
  await call('ticket.create', { title: 'Register a second project prefix', project: 'other', prefix: 'GOL' })
  const tree = await call('project.worktree.create', { project: 'sample' })
  const ticket = await call('ticket.create', { project: 'sample', prefix: 'WY', title: 'Verify the report', status: 'todo' })
  const claimed = TicketBoard.run(workspace, false, board => board.claim(ticket.key, {
    todo_id: 'dead1234', worktree_id: tree.worktree_id, branch: tree.branch,
  }))
  const rules = TicketBoard.run(workspace, true, board => board.commitMessageRules(claimed))
  return { ...tree, base: head(checkout), rules, todoId: claimed.meta!.todo_id! }
}

async function dispatch() {
  const { key } = await call('ticket.create', { title: 'Verify output', project: 'sample', status: 'todo',
    spec_tests: [{ id: 'check-output', feature: 'Output', rule: 'Valid', example: 'Match the expected output', kind: 'example', status: 'pending',
      command: 'test "$(git show HEAD:change.txt)" = "working copy"' }] })
  expect(await tick()).toMatchObject({ picked_up: [key] })
  const ticket = await view(key)
  const todo = await call('ticket.runtime.get', { id: ticket.meta!.todo_id! })
  await expect.poll(() => existsSync(todo.worker.result_file), poll).toBe(true)
  expect(JSON.parse(readFileSync(todo.worker.result_file, 'utf8'))).toMatchObject({ exit_code: 0 })
  return { key, todo, oldHead: head(todo.worktree_path!) }
}

const advance = async (key: string) => { await tick(); return view(key) }

describe('Commit message hygiene', () => {
  it('HYG_1a reports every delivery-range violation, including commits from earlier attempts', async () => {
    const { path, rules, todoId } = await fixtureWorktree()
    const subjects = [`fix: process ${earlierKey}`, `fix: restore ${lowercaseKey}`, `fix: restore ${todoId}`, 'fix: restore the report']
    const shas = subjects.map((subject, i) => commit(path, subject, i === 3 ? `Previous branch: wrenyard/${todoId}` : undefined))
    const pathCommit = commit(path, 'fix: document the converter', `Previous home: ${'/home'}/fixture/settings`)
    const result = await inspectHandoff(path, pathCommit, 'trunk', rules)
    expect(result).toMatchObject({ ok: false, code: 'commit_hygiene' })
    if (result.ok) throw new Error('Expected a hygiene failure')
    for (const [i, sha] of shas.entries()) expect(result.detail).toContain(`${sha.slice(0, 12)} ${subjects[i]}`)
    expect(result.detail).toContain(`${pathCommit.slice(0, 12)} fix: document the converter ([private home path])`)
  })

  // Custom worktree root spec, privacy checks for filesystem roots and escaped Windows paths.
  it.each([
    { root: 'V:\\', reference: 'V:\\aa000001\\report.txt', masked: '[private path]\\report.txt' },
    { root: 'V:\\', reference: JSON.stringify('V:\\aa000001\\report.txt'), masked: '"[private path]\\\\report.txt"' },
    { root: 'V:\\trees\\managed', reference: JSON.stringify('V:\\trees\\managed\\aa000001'), masked: '"[private path]\\\\aa000001"' },
    { root: '/', reference: '/aa000001/report.txt', masked: '[private path]/report.txt' },
  ])('rejects and masks the configured worktree path $reference in a commit subject', async ({ root, reference, masked }) => {
    const { path, base, rules } = await fixtureWorktree()
    const subject = `docs: mention ${reference}`
    const privateRoots = [root]
    const sha = commit(path, subject)
    expect(await inspectHandoff(path, base, 'trunk', { ...rules, privateRoots })).toMatchObject({
      ok: false, code: 'commit_hygiene', detail: `${sha.slice(0, 12)} docs: mention ${masked} ([private path])`,
    })
    expect(redactWorktreeRoots(subject, privateRoots)).toBe(`docs: mention ${masked}`)
  })

  it('keeps ordinary slashes and relative paths when the configured root is the POSIX volume root', async () => {
    const { path, base, rules } = await fixtureWorktree()
    const subject = 'docs: explain / and /api/v1, docs/aa000001 and /aa0000010'
    const privateRoots = ['/']
    const sha = commit(path, subject)
    expect(await inspectHandoff(path, base, 'trunk', { ...rules, privateRoots })).toEqual({ ok: true, head: sha })
    expect(redactWorktreeRoots(subject, privateRoots)).toBe(subject)
  })

  it('HYG_1a accepts engineering terms that resemble ticket keys', async () => {
    const { path, rules, base } = await fixtureWorktree()
    expect(await inspectHandoff(path, base, 'trunk', rules)).toMatchObject({ ok: false, code: 'no_commits' })
    const sha = commit(path, goodSubject)
    expect(await inspectHandoff(path, base, 'trunk', rules)).toEqual({ ok: true, head: sha })
  })

  it('HYG_1e names the forbidden literals in first-run and manual prompts', async () => {
    const { key, todo } = await dispatch()
    const expected = `Never write ${key}, any ${key.split('-')[0]}-<number> ticket key, the todo id ${todo.id}`
    const prompt = readFileSync(join(dirname(todo.worker.result_file), 'worker-prompt.md'), 'utf8')
    expect(prompt).not.toContain(expected)
    const worker = argv().find(args => args.at(-1) === prompt)!
    expect(worker[worker.indexOf('--append-system-prompt') + 1]).toContain(expected)
    // One writer per worktree: a working session waits until the Router reaped its Worker.
    await expect(call('ticket.session.start', { key, message: 'Inspect the output.' })).rejects.toMatchObject({ data: { code: 'session_running' } })
    await runtime.get(todo.worker.run_id!)?.wait()
    await advance(key)
    await expect.poll(async () => (await call('ticket.session.list', { key })).some(ref => ref.status === 'running'), poll).toBe(false)
    await call('ticket.session.start', { key, message: 'Inspect the output.' })
    const sessionPrompt = (text: string) => {
      const args = argv().find(item => item.at(-1)?.startsWith(text))
      return args?.[args.indexOf('--append-system-prompt') + 1]
    }
    await expect.poll(() => sessionPrompt('Inspect the output.'), poll).toContain(expected)
  })

  it('HYG_1f rejects a fixed legacy candidate before integration and keeps the default branch in place', async () => {
    const { key, oldHead } = await dispatch()
    const base = head(checkout)
    const instruction = TicketBoard.run(workspace, false, board => {
      const ticket = board.view(key)
      board.recordSpecResults(key, ticket.spec_tests.map(test => ({ id: test.id, status: 'passed' })))
      const candidate = board.handoff(key, oldHead)
      board.recordReview(key, oldHead, reviewIntentHash(candidate), { whatChanged: 'Updated the output', whatVerified: 'Ran the check', decisionNeeded: true, reason: 'Confirm the output' }, [])
      return board.instruct(key, { kind: 'approve' }, 'local').instruction
    })
    await expect(call('ticket.deliver', { key, actor: 'router' })).rejects.toMatchObject({ data: { code: 'commit_hygiene' } })
    expect(head(checkout)).toBe(base)
    // The approval did not deliver, so the ticket returns to automation.
    TicketBoard.run(workspace, false, board => board.finishInstruction(key, instruction!.id, true))
    expect(await advance(key)).toMatchObject({ status: 'in_progress', meta: { candidate_commit: null, last_failure: { code: 'commit_hygiene' } } })
    expect(head(checkout)).toBe(base)
    await expect.poll(() => argv().some(args => args.at(-1)?.includes('gate.failed')), poll).toBe(true)
  })
})
