import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { workspaceHash } from '@wrenyard/paths'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Sandbox } from '../../../tests/spec/_sandbox.ts'
import { discoverProjects } from '../lib/core/project/loader.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import type { TicketChatListResult } from '@wrenyard/protocol/workspace'

let box: Sandbox
let checkout: string
let remote: string
let definition: string

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: box.root } }).trim()
}

function configureGit(auto_push?: unknown) {
  writeFileSync(definition, JSON.stringify({ name: 'ledger', description: 'Ledger', hosts: { [hostname()]: checkout }, git: { remote, default_branch: 'trunk', auto_push } }))
}

function commit(path: string, name: string) {
  writeFileSync(join(path, name), 'Ledger entry\n')
  git(path, 'add', name)
  git(path, 'commit', '-qm', 'feat: record ledger entry')
  return git(path, 'rev-parse', 'HEAD')
}

const ticket = (key: string) => box.rpc<TicketView>('ticket.get', { key })
const storedPath = (key: string) => join(box.workspace, 'tickets', `${key}.json`)
const transition = (key: string, to: string) => box.rpc('ticket.transition', { key, to })

async function prepareReview(deliver_to?: string, change = true) {
  const { key } = await box.rpc<TicketView>('ticket.create', { title: 'Review the ledger', project: 'ledger', deliver_to })
  await transition(key, 'in_progress')
  const tree = await box.rpc<{ worktree_id: string; path: string; branch: string }>('project.worktree.create', { project: 'ledger', branch: 'wrenyard/ledger-review' })
  await box.rpc('ticket.update', { key, worktree_id: tree.worktree_id })
  const head = change ? commit(tree.path, 'entry.txt') : git(tree.path, 'rev-parse', 'HEAD')
  await transition(key, 'in_review')
  return { key, tree, head }
}

beforeEach(async () => {
  box = new Sandbox()
  await box.init({ router: { intervalMs: 60_000 } })
  checkout = join(box.root, 'checkout')
  remote = join(box.root, 'origin.git')
  git(box.root, 'init', '-q', '-b', 'trunk', checkout)
  git(box.root, 'init', '-q', '--bare', '-b', 'trunk', remote)
  git(checkout, 'config', 'user.name', 'Fixture')
  git(checkout, 'config', 'user.email', 'noreply@github.com')
  git(checkout, 'commit', '-qm', 'chore: initialize ledger', '--allow-empty')
  git(checkout, 'remote', 'add', 'origin', remote)
  git(checkout, 'push', '-q', 'origin', 'trunk')
  const projects = join(box.workspace, 'projects', 'ledger')
  mkdirSync(projects, { recursive: true })
  definition = join(projects, 'ledger.fmproj')
  configureGit()
})
afterEach(async () => { await box?.dispose() })

// Branch delivery spec A, BDC_1a.
describe('Default branch delivery', () => {
  it.each([undefined, true])('integrates only locally and reclaims the worktree with legacy auto_push=%s', async autoPush => {
    configureGit(autoPush)
    const originBefore = git(remote, 'rev-parse', 'trunk')
    commit(checkout, 'local-history.txt')
    await box.start()
    const { key, tree, head } = await prepareReview()
    if (autoPush) {
      const path = storedPath(key)
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), deliver_to: 'origin/trunk' }))
    }
    expect(await ticket(key)).toMatchObject({ delivery_target: { branch: 'trunk', push: false, isDefault: true } })
    const done = await box.rpc<TicketView>('ticket.deliver', { key })
    expect(done).toMatchObject({ status: 'done', meta: { commit: head, merged_branch: 'trunk', pushed: false, remote_ref: null, worktree_id: null } })
    expect(git(checkout, 'rev-parse', 'trunk')).toBe(head)
    expect(git(remote, 'rev-parse', 'trunk')).toBe(originBefore)
    expect(existsSync(tree.path)).toBe(false)
    expect(git(checkout, 'worktree', 'list', '--porcelain')).not.toContain(tree.branch)
    expect(git(checkout, 'branch', '--list', tree.branch)).toBe('')
  })

  it('validates targets on create and update and normalizes local targets and null', async () => {
    await box.start()
    const input = { project: 'ledger', title: 'Check branch targets' }
    await expect(box.rpc('ticket.create', { ...input, deliver_to: 'origin/feature' })).rejects.toMatchObject({ data: { code: 'unsupported_delivery_target' } })
    for (const type of ['story', 'epic']) {
      await expect(box.rpc('ticket.create', { ...input, type, deliver_to: 'trunk' })).rejects.toMatchObject({ data: { code: 'invalid_delivery_target' } })
      const planning = await box.rpc<TicketView>('ticket.create', { ...input, type })
      await expect(box.rpc('ticket.update', { key: planning.key, deliver_to: null })).rejects.toMatchObject({ data: { code: 'invalid_delivery_target' } })
      expect(planning.delivery_target).toBeNull()
    }
    const { key } = await box.rpc<TicketView>('ticket.create', { ...input, deliver_to: 'trunk' })
    const unsupported = { data: { code: 'unsupported_delivery_target' } }
    await expect(box.rpc('ticket.create', { ...input, deliver_to: 'origin/trunk' })).rejects.toMatchObject(unsupported)
    await expect(box.rpc('ticket.update', { key, deliver_to: 'origin/trunk' })).rejects.toMatchObject(unsupported)
    await expect(box.rpc('ticket.update', { key, deliver_to: 'feature' })).rejects.toMatchObject(unsupported)
    expect(await ticket(key)).not.toHaveProperty('deliver_to')
    await box.rpc('ticket.update', { key, deliver_to: null })
    expect(await ticket(key)).not.toHaveProperty('deliver_to')
    expect(await box.rpc('ticket.list', { project: 'ledger', type: ['task'] })).toEqual([expect.objectContaining({ key, delivery_target: { branch: 'trunk', push: false, isDefault: true } })])
  })

  it.each([
    { executionType: 'task', planningType: 'story' },
    { executionType: 'bug', planningType: 'epic' },
    { executionType: 'subtask', planningType: 'story' },
  ])('clears the explicit target when a $executionType becomes a $planningType and returns', async ({ executionType, planningType }) => {
    await box.start()
    const parent = executionType === 'subtask'
      ? (await box.rpc<TicketView>('ticket.create', { title: 'Plan ledger checks', project: 'ledger' })).key
      : null
    const actor = 'human'
    git(checkout, 'branch', 'release')
    const created = await box.rpc<TicketView>('ticket.create', {
      title: 'Review ledger checks', project: 'ledger', type: executionType, parent, deliver_to: 'release',
    })
    const { key } = created
    const read = () => readFileSync(storedPath(key), 'utf8')
    const original = read()
    expect(JSON.parse(original)).toMatchObject({ type: executionType, deliver_to: 'release' })
    expect(created.delivery_target).toEqual({ branch: 'release', push: false, isDefault: false })

    await expect(box.rpc('ticket.update', { key, type: planningType, parent: null, deliver_to: 'origin/trunk', actor }))
      .rejects.toMatchObject({ data: { code: 'invalid_delivery_target' } })
    expect(read()).toBe(original)

    const planned = await box.rpc<TicketView>('ticket.update', { key, type: planningType, parent: null, actor })
    expect(planned).toMatchObject({ type: planningType, delivery_target: null })
    expect(planned).not.toHaveProperty('deliver_to')
    const planningRecord = read()
    const saved = JSON.parse(planningRecord) as TicketView
    expect(saved).toHaveProperty('type', planningType)
    expect(saved).not.toHaveProperty('deliver_to')
    expect(saved.history.slice(created.history.length).filter(entry => entry.field === 'type' || entry.field === 'deliver_to')).toMatchObject([
      { actor, action: 'updated', field: 'type', from: executionType, to: planningType },
      { actor, action: 'updated', field: 'deliver_to', from: 'release', summary: 'Cleared the delivery target' },
    ])
    await expect(box.rpc('ticket.update', { key, deliver_to: 'origin/trunk', actor }))
      .rejects.toMatchObject({ data: { code: 'invalid_delivery_target' } })
    expect(read()).toBe(planningRecord)

    const restored = await box.rpc<TicketView>('ticket.update', { key, type: executionType, parent, actor })
    expect(restored).toMatchObject({ type: executionType, delivery_target: { branch: 'trunk', push: false, isDefault: true } })
    expect(restored).not.toHaveProperty('deliver_to')
    // The update wakes the ticket Bot. Its turn shows as a live stage until it ends.
    await expect.poll(async () => (await ticket(key)).live_stage, { timeout: 10_000 }).toBeUndefined()
    expect(await ticket(key)).toEqual({ ...restored, projectChannelAvailable: true, files: [], ci: { items: [], passed: 0, total: 0 } })
    const restoredRecord = JSON.parse(read()) as TicketView
    expect(restoredRecord).toHaveProperty('type', executionType)
    expect(restoredRecord).not.toHaveProperty('deliver_to')
    expect(restoredRecord.history.slice(saved.history.length).map(entry => entry.field)).not.toContain('deliver_to')
  })

  it.each(['story', 'epic'])('drops a stale target persisted on %s when it becomes a task', async type => {
    await box.start()
    const { key } = await box.rpc<TicketView>('ticket.create', { title: 'Plan ledger work', project: 'ledger', type })
    const path = storedPath(key)
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...stored, deliver_to: 'release' }))

    const restored = await box.rpc<TicketView>('ticket.update', { key, type: 'task', actor: 'human' })
    expect(restored).toMatchObject({ type: 'task', delivery_target: { branch: 'trunk', push: false, isDefault: true } })
    expect(restored).not.toHaveProperty('deliver_to')
    const saved = JSON.parse(readFileSync(path, 'utf8')) as TicketView
    expect(saved).not.toHaveProperty('deliver_to')
    expect(saved.history.filter(entry => entry.field === 'deliver_to')).toMatchObject([
      { actor: 'human', action: 'updated', field: 'deliver_to', from: 'release', summary: 'Cleared the delivery target' },
    ])
  })

  it('ignores obsolete push settings and preserves the local branch of an old remote target', () => {
    configureGit('true')
    expect(discoverProjects(box.workspace).get('ledger')?.config.git).toEqual({ remote, default_branch: 'trunk' })
    const { key } = TicketBoard.run(box.workspace, false, board => board.create({ title: 'Historic target', project: 'ledger' }))
    const path = storedPath(key)
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), deliver_to: 'origin/release/stable' }))
    expect(TicketBoard.run(box.workspace, true, board => board.view(key))).toMatchObject({
      deliver_to: 'release/stable', delivery_target: { branch: 'release/stable', push: false, isDefault: false },
    })
    expect(TicketBoard.run(box.workspace, false, board => board.migrateDeliveryTargets())).toBe(1)
    expect(JSON.parse(readFileSync(path, 'utf8')).deliver_to).toBe('release/stable')
  })

  it('reads old delivery data before startup and migrates it once with history', async () => {
    const rows = ['push', 'merge-local', 'keep-worktree', 'none', 'unknown', undefined].map(delivery => {
      const { key } = TicketBoard.run(box.workspace, false, board => board.create({ title: 'Legacy ledger item', project: 'ledger', labels: ['ledger'] }))
      const path = storedPath(key)
      const saved = JSON.parse(readFileSync(path, 'utf8'))
      const labels = delivery === 'push' ? saved.labels : [...saved.labels, `delivery:${delivery ?? 'push'}`]
      const legacy = JSON.stringify({ ...saved, status: 'done', delivery, labels })
      writeFileSync(path, legacy)
      expect(TicketBoard.run(box.workspace, true, board => board.view(key))).toMatchObject({
        delivery_target: { branch: 'trunk', push: false, isDefault: true }, labels: ['ledger'],
      })
      expect(readFileSync(path, 'utf8')).toBe(legacy)
      return { key, path }
    })
    await box.start()
    const receipts = rows.map(({ key, path }) => {
      const text = readFileSync(path, 'utf8')
      const saved = JSON.parse(text)
      expect(saved).toMatchObject({ key, labels: ['ledger'] })
      expect(saved).not.toHaveProperty('delivery')
      expect(saved).not.toHaveProperty('deliver_to')
      expect(saved.history.filter((entry: { field?: string }) => entry.field === 'deliver_to')).toMatchObject([
        { action: 'updated', summary: 'Migrated legacy delivery mode' },
      ])
      return text
    })
    expect(TicketBoard.run(box.workspace, true, board => board.migrateDeliveryTargets())).toBe(0)
    expect(rows.map(({ path }) => readFileSync(path, 'utf8'))).toEqual(receipts)
    expect(readFileSync(join(box.env.WRENYARD_STATE_HOME, 'logs', 'daemon.log'), 'utf8')).toContain('Ticket delivery targets migrated: 6')
  })

  it('reclaims a closed worktree and records its retained branch in the thread', async () => {
    await box.start()
    const { key, tree, head } = await prepareReview()
    const closed = await box.rpc<TicketView>('ticket.close', { key, resolution: 'wontfix' })
    expect(closed).toMatchObject({ status: 'done', meta: { worktree_id: null, merged_branch: null } })
    expect(existsSync(tree.path)).toBe(false)
    expect(git(checkout, 'rev-parse', tree.branch)).toBe(head)
    const doctor = await box.cli('doctor', '--config', box.config, '--json')
    const report = JSON.parse(doctor.stdout)
    expect(report).toMatchObject({
      config: { ok: true }, workspace_check: { ok: true }, daemon: { ok: true }, ipc: 'ok (ok)', endpoint: { ok: true },
      projects: { ok: true, unmerged_managed_branches: 1 },
    })
    if (doctor.code !== 0) {
      expect((report.admission?.ok === false && report.admission?.zone === 'brake') || report.disk?.ok === false).toBe(true)
    }
    await expect(box.rpc<TicketChatListResult>('ticket.chat.list', { key }).then(result => result.messages)).resolves.toContainEqual(expect.objectContaining({
      authorKind: 'system', event: { kind: 'worktree', action: 'removed', branch: tree.branch, kept: true }, text: expect.stringContaining(`未合入的分支 \`${tree.branch}\` 保留`),
    }))
  })

  it('sweeps done bindings and Git registrations while preserving unmerged branches and unrelated worktrees', async () => {
    const manager = new ProjectManager({ workspaceRoot: box.workspace, stateRoot: box.env.WRENYARD_STATE_HOME })
    const unmerged = await manager.createWorktree('ledger')
    const merged = await manager.createWorktree('ledger')
    const unrelated = await manager.createWorktree('ledger')
    const deleted = await manager.createWorktree('ledger')
    const head = commit(unmerged.path, 'research.txt')
    const completed = [unmerged, merged].map(tree =>
      TicketBoard.run(box.workspace, false, board => {
        const { key } = board.create({ title: 'A completed ledger item', project: 'ledger' })
        board.update(key, { worktree_id: tree.worktree_id }, 'fixture')
        board.move(key, 'in_progress', 'fixture')
        return board.move(key, 'done', 'fixture').key
      }))
    const deletedKey = TicketBoard.run(box.workspace, false, board => board.create({ title: 'A deleted ledger item', project: 'ledger' })).key
    const todoId = deleted.worktree_id
    const timestamp = new Date().toISOString()
    const todo: RuntimeTodoRecord = { id: todoId, ticket_key: deletedKey, project: 'ledger', status: 'done', attempt: 1,
      worktree_id: todoId, worktree_path: deleted.path, branch: deleted.branch, base_sha: git(checkout, 'rev-parse', 'trunk'),
      candidate_commit: null, verified_commit: null, merged_commit: null, error: null, blocked_reason: null, created_at: timestamp, updated_at: timestamp,
      worker: { client: 'pi', model: 'fixture/model', reasoning_effort: 'low', pid: null, started_at: timestamp, finished_at: timestamp,
        exit_code: 0, events_log: 'events.jsonl', result_file: 'result.json' } }
    const todos = join(box.env.WRENYARD_STATE_HOME, 'todos', workspaceHash(box.workspace))
    mkdirSync(todos, { recursive: true })
    writeFileSync(join(todos, `${todoId}.json`), JSON.stringify(todo))
    rmSync(storedPath(deletedKey))
    // The linked directory can disappear while Git still registers its worktree.
    rmSync(merged.path, { recursive: true })
    box.configure({ router: { intervalMs: 60_000 }, models: { default: { model: 'fixture/model' } } })
    await box.start()
    await box.rpc('router.tick')
    await expect.poll(() => existsSync(unmerged.path)).toBe(false)
    expect(git(checkout, 'rev-parse', unmerged.branch)).toBe(head)
    await expect.poll(() => git(checkout, 'worktree', 'list', '--porcelain')).not.toContain(merged.branch)
    await expect.poll(() => git(checkout, 'branch', '--list', merged.branch)).toBe('')
    await expect.poll(() => existsSync(deleted.path)).toBe(false)
    await expect.poll(() => box.rpc('ticket.runtime.get', { id: todoId })).toMatchObject({ worktree_path: null })
    for (const key of completed) expect((await ticket(key)).comments).toEqual([])
    expect(existsSync(unrelated.path)).toBe(true)
  })

  it('completes a zero-commit review without pushing and retains the branch', async () => {
    await box.start()
    const { key, tree, head } = await prepareReview('trunk', false)
    const done = await box.rpc('ticket.deliver', { key })
    expect(done).toMatchObject({ status: 'done', meta: { commit: null, candidate_commit: null, merged_branch: null, pushed: false, worktree_id: null } })
    expect(existsSync(tree.path)).toBe(false)
    expect(git(checkout, 'rev-parse', tree.branch)).toBe(head)
    expect(git(remote, 'rev-parse', 'trunk')).toBe(head)
  })

  it('completes review for a ticket without a project', async () => {
    await box.start()
    const { key } = await box.rpc<TicketView>('ticket.create', { title: 'Research ledger formats' })
    await transition(key, 'in_progress')
    await transition(key, 'in_review')
    expect(await box.rpc('ticket.deliver', { key })).toMatchObject({ status: 'done', delivery_target: null, meta: { commit: null, worktree_id: null } })
  })
})
