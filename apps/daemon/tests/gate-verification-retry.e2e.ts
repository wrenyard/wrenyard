import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inspectHandoff } from '../lib/core/project/worktree-driver.mts'
import { TicketRouter, type TicketBotAgent } from '../lib/core/router/engine.mts'
import { workerFiles } from '../lib/core/router/state-store.mts'
import type { RouterOptions, RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { fixedBudget } from './resource-fixtures.ts'

// Source: gate semantics and transient retry spec, section 1.
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const head = (cwd: string) => git(cwd, 'rev-parse', 'HEAD')

let root: string
let workspace: string
let checkout: string
let stateRoot: string
let router: TicketRouter
let ciStateFile: string

const routerOptions: RouterOptions = {
  model: 'fixture/model',
  reasoningEffort: 'low',
  workerTimeoutMs: 60_000,
}

function writeProjectConfig(ciCommands: { name?: string; command: string }[] = []) {
  const dir = join(workspace, 'projects', 'sample')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'sample.wyproj'), JSON.stringify({
    name: 'sample',
    description: 'Gate verification retry fixture',
    hosts: { [hostname()]: checkout },
    git: { remote: checkout, default_branch: 'trunk' },
    ...(ciCommands.length && { automation: { ci: ciCommands } }),
  }))
}

function commitFile(dir: string, file: string, content: string, subject: string) {
  writeFileSync(join(dir, file), content)
  git(dir, 'add', file)
  git(dir, 'commit', '-qm', subject)
  return head(dir)
}

async function createManagedCandidate(options: {
  ciCommands?: { name?: string; command: string }[]
  specTests?: { id: string; feature: string; rule: string; example: string; kind: 'example'; status: 'pending'; command: string }[]
  exhaustWorkerBudget?: boolean
} = {}) {
  writeProjectConfig(options.ciCommands ?? [])
  const created = TicketBoard.run(workspace, false, board => board.create({
    project: 'sample',
    title: 'Deliver candidate through pure gate re-verification',
    description: 'Verify integration gate retry without adding commits or coding rounds.',
    status: 'todo',
    spec_tests: options.specTests ?? [],
  }))
  const key = created.key
  const todoId = 'aa00bb11'
  const branch = `wrenyard/${todoId}`
  const base = head(checkout)
  const worktreePath = (await router.projects.createWorktree('sample', branch, { id: todoId, startRef: base })).path
  git(worktreePath, 'config', 'user.name', 'Fixture Author')
  git(worktreePath, 'config', 'user.email', 'fixture@users.noreply.github.com')
  const candidate = commitFile(worktreePath, 'feature.txt', 'candidate implementation\n', 'feat: add feature implementation')

  const now = new Date().toISOString()
  const ticket = TicketBoard.run(workspace, false, board => {
    board.claim(key, { todo_id: todoId, worktree_id: todoId, branch })
    if (options.exhaustWorkerBudget) {
      for (let i = 0; i < 3; i++) board.chargeWorkerRound(key, 3)
    }
    if (options.specTests?.length) {
      board.recordSpecResults(key, options.specTests.map(test => ({ id: test.id, status: 'passed' })))
    }
    const handedOff = board.handoff(key, candidate, [])
    return board.recordReview(key, candidate, reviewIntentHash(handedOff), {
      whatChanged: 'Initial candidate implementation.',
      whatVerified: 'Initial handoff gates passed.',
      decisionNeeded: false,
      reason: 'Ready for initial delivery.',
    }, [])
  })

  const todo: RuntimeTodoRecord = {
    id: todoId,
    ticket_key: key,
    project: 'sample',
    status: 'ready',
    attempt: 1,
    worktree_id: todoId,
    worktree_path: worktreePath,
    branch,
    base_sha: candidate,
    candidate_commit: candidate,
    verified_commit: candidate,
    verified_intent: reviewIntentHash(ticket),
    verified_evidence: [],
    verified_fact_pack: 1,
    verification_round: 1,
    merged_commit: null,
    worker: {
      client: 'pi',
      model: 'fixture/model',
      reasoning_effort: 'low',
      pid: null,
      started_at: now,
      finished_at: now,
      exit_code: 0,
      result_file: workerFiles(key, todoId, 1).result_file,
    },
    error: null,
    blocked_reason: null,
    created_at: now,
    updated_at: now,
  }
  router.state.writeTodo(todo)
  return { key, todoId, worktreePath, candidate, base, ticket }
}

function attachApprovingBot() {
  const events: { kind: 'gateFailed' | 'workerFinished'; key: string; code?: string; commit?: string }[] = []
  const bot: TicketBotAgent = {
    gateFailed(ticket) {
      events.push({ kind: 'gateFailed', key: ticket.key, code: ticket.meta?.last_failure?.code })
    },
    workerFinished(ticket, candidate) {
      events.push({ kind: 'workerFinished', key: ticket.key, commit: candidate.commit })
      TicketBoard.run(workspace, false, board => {
        board.recordReview(ticket.key, candidate.commit, candidate.intent, {
          whatChanged: 'Verified existing candidate.',
          whatVerified: 'Automated gates passed.',
          decisionNeeded: false,
          reason: 'Ready for delivery.',
        }, [])
      })
    },
    wakeStalledCandidate() {},
    isActive() { return false },
    acceptInstruction() {},
    instructionProgress() {},
    instructionDelivered() {},
  }
  router.ticketBot = bot
  return events
}

beforeEach(async () => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'gate-verify-retry-'))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  stateRoot = join(root, 'state')
  ciStateFile = join(root, 'ci-status.txt')
  mkdirSync(join(workspace, 'projects', 'sample'), { recursive: true })
  git(root, 'init', '-q', '-b', 'trunk', checkout)
  git(checkout, 'config', 'user.name', 'Fixture Committer')
  git(checkout, 'config', 'user.email', 'fixture@users.noreply.github.com')
  commitFile(checkout, 'baseline.txt', 'ok\n', 'chore: initialize fixture repository')
  writeProjectConfig()
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  router = new TicketRouter(workspace, await fixedBudget(), undefined, undefined, undefined, () => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { force: true, recursive: true })
})

describe('inspectHandoff no_commits invariant against target branch (L2)', () => {
  function setupWorktree() {
    const ticket = TicketBoard.run(workspace, false, board => board.create({
      project: 'sample',
      title: 'Check handoff commit range',
      status: 'todo',
    }))
    const todoId = 'cc22dd33'
    const worktreePath = join(root, 'worktrees', todoId)
    mkdirSync(join(root, 'worktrees'), { recursive: true })
    const base = head(checkout)
    git(checkout, 'worktree', 'add', '-q', '-b', `wrenyard/${todoId}`, worktreePath, base)
    git(worktreePath, 'config', 'user.name', 'Fixture Author')
    git(worktreePath, 'config', 'user.email', 'fixture@users.noreply.github.com')
    const claimed = TicketBoard.run(workspace, false, board => board.claim(ticket.key, {
      todo_id: todoId, worktree_id: todoId, branch: `wrenyard/${todoId}`,
    }))
    const rules = TicketBoard.run(workspace, true, board => board.commitMessageRules(claimed, todoId))
    return { worktreePath, base, rules, todoId }
  }

  it('rejects an empty branch with no_commits when target..head is 0', async () => {
    const { worktreePath, base, rules } = setupWorktree()
    expect(await inspectHandoff(worktreePath, base, 'trunk', rules)).toMatchObject({ ok: false, code: 'no_commits' })
  })

  it('rejects a branch behind an advanced target when target..head is 0', async () => {
    const { worktreePath, base, rules } = setupWorktree()
    commitFile(checkout, 'upstream.txt', 'advance\n', 'chore: advance target branch')
    expect(await inspectHandoff(worktreePath, base, 'trunk', rules)).toMatchObject({ ok: false, code: 'no_commits' })
  })

  it('accepts a clean branch with leading commits over target even when baseSha equals head', async () => {
    const { worktreePath, rules } = setupWorktree()
    const candidate = commitFile(worktreePath, 'feature.txt', 'ready\n', 'feat: add ready implementation')
    // Retained worktree / pure re-verification round starts with baseSha === head.
    expect(await inspectHandoff(worktreePath, candidate, 'trunk', rules)).toEqual({ ok: true, head: candidate })
  })

  it('still intercepts dirty_worktree and commit_hygiene when baseSha equals head with leading commits', async () => {
    const { worktreePath, rules, todoId } = setupWorktree()
    const badCommit = commitFile(worktreePath, 'feature.txt', 'ready\n', `feat: leak ${todoId}`)
    expect(await inspectHandoff(worktreePath, badCommit, 'trunk', rules)).toMatchObject({ ok: false, code: 'commit_hygiene' })

    writeFileSync(join(worktreePath, 'untracked.txt'), 'debris\n')
    expect(await inspectHandoff(worktreePath, badCommit, 'trunk', rules)).toMatchObject({ ok: false, code: 'dirty_worktree' })
  })
})

describe('Router integration_ci_failed pure re-verification and delivery (L2)', () => {
  it('retries integration_ci_failed on the existing candidate without spec_tests commands, new commits or coding rounds', async () => {
    writeFileSync(ciStateFile, 'fail\n')
    const { key, todoId, candidate } = await createManagedCandidate({
      ciCommands: [{ name: 'project-gate', command: `grep -qx pass "${ciStateFile}"` }],
      exhaustWorkerBudget: true,
    })
    const events = attachApprovingBot()

    // Initial tick triggers delivery -> integration CI fails.
    await router.tick(routerOptions)
    const failed = TicketBoard.run(workspace, true, board => board.view(key))
    expect(failed).toMatchObject({
      status: 'in_progress',
      meta: { last_failure: { code: 'integration_ci_failed' }, worker_rounds: 3 },
    })
    expect(router.state.readTodo(todoId)).toMatchObject({ status: 'awaiting_bot', candidate_commit: candidate })
    const failureId = failed.history.findLast(entry => entry.field === 'last_failure')?.id

    // Fix the failing CI condition and request pure gate re-verification.
    writeFileSync(ciStateFile, 'pass\n')
    await expect(router.requestSpecRetry(key, 'retry-ci-1', failureId)).resolves.toEqual({ id: 'retry-ci-1', status: 'queued' })
    // The same turn also proposed a report. Neither it nor a replay can supersede the retry.
    expect(await router.decideFailure(key, failureId!, 'Request a project decision.')).toBe(false)
    expect(TicketBoard.run(workspace, true, board => board.view(key)).status).toBe('in_progress')

    // Tick reruns formal verification, stub Bot approves, and delivery fast-forwards trunk.
    const first = await router.tick(routerOptions)
    const second = first.delivered?.includes(key) ? first : await router.tick(routerOptions)
    expect(second.delivered).toEqual([key])

    const done = TicketBoard.run(workspace, true, board => board.view(key))
    expect(done).toMatchObject({
      status: 'done',
      meta: { commit: candidate, merged_branch: 'trunk', worker_rounds: 3 },
    })
    expect(done.meta).not.toHaveProperty('last_failure')
    expect(done.meta).not.toHaveProperty('integration_failure')
    expect(head(checkout)).toBe(candidate)
    expect(events).toEqual([
      { kind: 'gateFailed', key, code: 'integration_ci_failed' },
      { kind: 'workerFinished', key, commit: candidate },
    ])
  })

  it('cleanly rebases an integration_ci_failed candidate onto an advanced target baseline and delivers it', async () => {
    // The ticket check passes, but project CI fails until upstream fixes baseline.txt.
    commitFile(checkout, 'baseline.txt', 'broken\n', 'chore: introduce broken baseline')
    const { key, todoId, candidate } = await createManagedCandidate({
      ciCommands: [{ name: 'baseline-ci', command: 'grep -qx fixed baseline.txt' }],
      specTests: [{
        id: 'st-baseline',
        feature: 'Baseline',
        rule: 'Keep candidate changes',
        example: 'The feature survives the rebase',
        kind: 'example',
        status: 'pending',
        command: 'grep -qx "candidate implementation" feature.txt',
      }],
      exhaustWorkerBudget: true,
    })
    attachApprovingBot()

    // Integration CI fails on the broken baseline; the ticket stays in progress with the ticket Bot.
    await router.tick(routerOptions)
    const failed = TicketBoard.run(workspace, true, board => board.view(key))
    expect(failed).toMatchObject({ status: 'in_progress', meta: { last_failure: { code: 'integration_ci_failed' }, worker_rounds: 3 } })
    expect(router.state.readTodo(todoId).status).toBe('awaiting_bot')
    const failureId = failed.history.findLast(entry => entry.field === 'last_failure')?.id

    // Upstream baseline fix lands on trunk.
    const fixedTarget = commitFile(checkout, 'baseline.txt', 'fixed\n', 'fix: repair baseline check')

    // Queue pure re-verification: no new commit, no Worker round.
    await expect(router.requestSpecRetry(key, 'retry-ci-rebased', failureId)).resolves.toEqual({ id: 'retry-ci-rebased', status: 'queued' })

    // Rebase onto fixedTarget, review the new candidate and run both checks before delivery.
    let delivered: string[] | undefined
    for (let attempt = 0; attempt < 3 && !delivered?.includes(key); attempt++) delivered = (await router.tick(routerOptions)).delivered
    expect(delivered).toEqual([key])

    const done = TicketBoard.run(workspace, true, board => board.view(key))
    expect(done).toMatchObject({
      status: 'done',
      spec_summary: { passed: 1 },
      meta: { merged_branch: 'trunk', worker_rounds: 3 },
    })
    expect(done.meta).not.toHaveProperty('last_failure')
    expect(done.meta).not.toHaveProperty('integration_failure')
    expect(done.meta?.commit).not.toBe(candidate)
    expect(done.comments.some(comment => comment.body.includes(`已自动变基至 trunk@${fixedTarget.slice(0, 7)}`))).toBe(true)
    expect(head(checkout)).toBe(done.meta?.commit)
    expect(git(checkout, 'rev-parse', 'HEAD^')).toBe(fixedTarget)
    expect(readFileSync(join(checkout, 'feature.txt'), 'utf8')).toBe('candidate implementation\n')
    expect(readFileSync(join(checkout, 'baseline.txt'), 'utf8')).toBe('fixed\n')
  })

  it('reports rebase_conflict cleanly when pure re-verification hits a conflict with an advanced target', async () => {
    writeFileSync(ciStateFile, 'fail\n')
    const { key, todoId, worktreePath, candidate } = await createManagedCandidate({
      ciCommands: [{ name: 'project-gate', command: `grep -qx pass "${ciStateFile}"` }],
    })
    const events = attachApprovingBot()

    await router.tick(routerOptions)
    const failed = TicketBoard.run(workspace, true, board => board.view(key))
    const failureId = failed.history.findLast(entry => entry.field === 'last_failure')?.id

    // Target modifies the same file as the candidate, causing a rebase conflict.
    const conflictingTarget = commitFile(checkout, 'feature.txt', 'conflicting upstream change\n', 'feat: conflicting upstream edit')
    writeFileSync(ciStateFile, 'pass\n')

    await router.requestSpecRetry(key, 'retry-ci-conflict', failureId)
    await router.tick(routerOptions)

    const conflicted = TicketBoard.run(workspace, true, board => board.view(key))
    expect(conflicted).toMatchObject({
      status: 'in_progress',
      meta: { last_failure: { code: 'rebase_conflict', conflicts: ['feature.txt'] } },
    })
    const todo = router.state.readTodo(todoId)
    expect(todo).toMatchObject({ status: 'awaiting_bot', candidate_commit: candidate })
    expect(todo).not.toHaveProperty('spec_retry')
    expect(head(worktreePath)).toBe(candidate)
    expect(git(worktreePath, 'status', '--porcelain')).toBe('')
    expect(head(checkout)).toBe(conflictingTarget)
    expect(existsSync(worktreePath)).toBe(true)
    expect(events.at(-1)).toEqual({ kind: 'gateFailed', key, code: 'rebase_conflict' })
  })
})
