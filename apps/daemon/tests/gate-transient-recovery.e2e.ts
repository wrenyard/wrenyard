import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, hostname, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import type { runCommand } from '../lib/core/router/acceptance.mts'
import { DEFAULT_TRANSIENT_RETRY_BACKOFF_MS } from '../lib/core/router/gate-retry.mts'
import { TicketRouter, type TicketBotAgent } from '../lib/core/router/engine.mts'
import { workerFiles } from '../lib/core/router/state-store.mts'
import type { RouterOptions, RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { fixedBudget } from './resource-fixtures.ts'

// Source: gate semantics and transient retry spec, section 2.
// In-process L2 contract tests: real temporary Git repositories, Router and Delivery;
// shell gate commands use an in-process Test Double and time uses a Fake Clock.

type Exit = number | 'timeout'
interface FakeShell { cwd: string; out(text: string): void; err(text: string): void }

const shell = vi.hoisted(() => ({
  scripts: new Map<string, (io: FakeShell) => Exit | Promise<Exit>>(),
  calls: [] as string[],
}))

vi.mock('../lib/core/router/acceptance.mts', async importOriginal => {
  const run: typeof runCommand = async (cwd, command, _expected, _env, _timeout, _lease, context, onOutput) => {
    context?.signal?.throwIfAborted()
    shell.calls.push(command)
    const script = shell.scripts.get(command)
    if (!script) throw new Error(`No test double registered for command '${command}'.`)
    let output = ''
    const write = (stream: 'out' | 'err') => (text: string) => { output += text; onOutput?.(stream, text) }
    const exit = await script({ cwd, out: write('out'), err: write('err') })
    return { exit: String(exit), passed: exit === 0, output, outputLength: output.length, matched: true }
  }
  return { ...await importOriginal<object>(), runCommand: run }
})

const gitEnv = {
  PATH: [execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), process.env.PATH].join(delimiter),
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_EDITOR: 'true',
}
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...gitEnv },
}).trim()
const head = (cwd: string) => git(cwd, 'rev-parse', 'HEAD')

const routerOptions: RouterOptions = {
  model: 'fixture/model',
  reasoningEffort: 'low',
  workerTimeoutMs: 60_000,
}

let template: string
let root: string
let workspace: string
let checkout: string
let stateRoot: string
let fakeNow: number
let budget: Awaited<ReturnType<typeof fixedBudget>>

function registerCommand(text: string, script: (io: FakeShell) => Exit | Promise<Exit> = () => 0): string {
  shell.scripts.set(text, script)
  return text
}

const commandRuns = (text: string) => shell.calls.filter(item => item === text).length

function writeProjectConfig(ciCommands: { name?: string; command: string }[] = []) {
  const dir = join(workspace, 'projects', 'sample')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'sample.wyproj'), JSON.stringify({
    name: 'sample',
    description: 'Transient gate recovery fixture',
    hosts: { [hostname()]: checkout },
    git: { remote: checkout, default_branch: 'trunk' },
    ...(ciCommands.length && { delivery: { checks: ciCommands } }),
  }))
  invalidateProjectCache()
}

function commitFile(dir: string, file: string, content: string, subject: string): string {
  writeFileSync(join(dir, file), content)
  git(dir, 'add', file)
  git(dir, 'commit', '-qm', subject)
  return head(dir)
}

function createRouter() {
  return new TicketRouter(workspace, budget, undefined, undefined, undefined, () => {}, undefined, undefined, { now: () => fakeNow })
}

function attachStubBot(router: TicketRouter, autoApprove = true) {
  const events: { kind: 'gateFailed' | 'workerFinished'; key: string; id?: string; code?: string; commit?: string }[] = []
  const seenFailures = new Set<string>()
  const bot: TicketBotAgent = {
    gateFailed(ticket, id) {
      if (seenFailures.has(id)) return
      seenFailures.add(id)
      events.push({ kind: 'gateFailed', key: ticket.key, id, code: ticket.meta?.last_failure?.code })
    },
    workerFinished(ticket, candidate) {
      events.push({ kind: 'workerFinished', key: ticket.key, commit: candidate.commit })
      if (!autoApprove) return
      TicketBoard.run(workspace, false, board => {
        board.recordReview(ticket.key, candidate.commit, candidate.intent, {
          whatChanged: 'Verified candidate.',
          whatVerified: 'Automated gates passed.',
          decisionNeeded: false,
          reason: 'Ready for delivery.',
        }, [])
      })
    },
    wakeStalledCandidate() {},
    isActive() { return false },
  }
  router.ticketBot = bot
  return events
}

const view = (key: string) => TicketBoard.run(workspace, true, board => board.view(key))

/** Creates a managed worktree directly in the Router state directory without running the COW probe. */
function addManagedWorktree(todoId: string, branch: string, startRef: string): string {
  const worktreePath = join(stateRoot, 'worktrees', todoId)
  const metaDir = join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR)
  mkdirSync(metaDir, { recursive: true })
  git(checkout, 'worktree', 'add', '-q', '-b', branch, worktreePath, startRef)
  git(worktreePath, 'config', 'user.name', 'Fixture Author')
  git(worktreePath, 'config', 'user.email', 'fixture@users.noreply.github.com')
  writeFileSync(join(metaDir, `${todoId}.json`), JSON.stringify({ id: todoId, project: 'sample', path: worktreePath, pooled: false }))
  return worktreePath
}

/** Creates a ticket whose Worker has just finished cleanly and is ready for `reap()` -> `review()`. */
function createWorkerFinishedTicket(router: TicketRouter, options: {
  specCommand: string
  todoId?: string
}) {
  const todoId = options.todoId ?? 'aa110022'
  const branch = `wrenyard/${todoId}`
  const created = TicketBoard.run(workspace, false, board => board.create({
    project: 'sample',
    title: 'Verify spec gate transient retry',
    description: 'Run formal spec tests after worker handoff.',
    status: 'todo',
    spec_tests: [{
      id: 'st-1',
      feature: 'Gate',
      rule: 'Transient retry',
      example: 'Run spec command',
      kind: 'example',
      status: 'pending',
      command: options.specCommand,
    }],
  }))
  const key = created.key
  const base = head(checkout)
  const worktreePath = addManagedWorktree(todoId, branch, base)
  const candidate = commitFile(worktreePath, 'feature.txt', 'worker implementation\n', 'feat: implement feature')

  TicketBoard.run(workspace, false, board => board.claim(key, { todo_id: todoId, worktree_id: todoId, branch }))
  const nowIso = new Date(fakeNow).toISOString()
  const resultFile = workerFiles(key, todoId, 1).result_file
  mkdirSync(dirname(resultFile), { recursive: true })
  const runId = `router-${todoId}-1`
  writeFileSync(resultFile, JSON.stringify({ run_id: runId, exit_code: 0, started_at: nowIso, finished_at: nowIso }))

  const todo: RuntimeTodoRecord = {
    id: todoId,
    ticket_key: key,
    project: 'sample',
    status: 'in_progress',
    attempt: 1,
    worktree_id: todoId,
    worktree_path: worktreePath,
    branch,
    base_sha: base,
    candidate_commit: null,
    verified_commit: null,
    merged_commit: null,
    worker: {
      client: 'pi',
      run_id: runId,
      model: 'fixture/model',
      reasoning_effort: 'low',
      pid: null,
      started_at: nowIso,
      finished_at: nowIso,
      exit_code: 0,
      result_file: resultFile,
    },
    error: null,
    blocked_reason: null,
    created_at: nowIso,
    updated_at: nowIso,
  }
  router.state.writeTodo(todo)
  router.state.writeSlot({ todo_id: todoId, ticket_key: key, project: 'sample', started_at: nowIso, continuation: false })
  return { key, todoId, worktreePath, candidate, base }
}

/** Creates an already-approved candidate ready for integration delivery (`finishReview` -> `TicketDelivery`). */
function createApprovedCandidate(router: TicketRouter, options: {
  ciCommands: { name?: string; command: string }[]
  specCommand?: string
  todoId?: string
  blockedBy?: string[]
  exhaustWorkerRounds?: boolean
}) {
  writeProjectConfig(options.ciCommands)
  const todoId = options.todoId ?? 'bb220033'
  const branch = `wrenyard/${todoId}`
  const created = TicketBoard.run(workspace, false, board => board.create({
    project: 'sample',
    title: 'Deliver candidate through integration gate',
    description: 'Verify integration CI transient retry and unblocked re-verification.',
    status: 'todo',
    ...(options.blockedBy && { blocked_by: options.blockedBy }),
    spec_tests: options.specCommand ? [{
      id: 'st-1',
      feature: 'Gate',
      rule: 'Baseline check',
      example: 'Check repository state',
      kind: 'example',
      status: 'pending',
      command: options.specCommand,
    }] : [],
  }))
  const key = created.key
  const base = head(checkout)
  const worktreePath = addManagedWorktree(todoId, branch, base)
  const candidate = commitFile(worktreePath, 'feature.txt', 'candidate implementation\n', 'feat: add candidate implementation')

  const nowIso = new Date(fakeNow).toISOString()
  const ticket = TicketBoard.run(workspace, false, board => {
    board.claim(key, { todo_id: todoId, worktree_id: todoId, branch })
    if (options.exhaustWorkerRounds) {
      for (let i = 0; i < 3; i++) board.chargeWorkerRound(key, 3)
    }
    if (options.specCommand) {
      board.recordSpecResults(key, [{ id: 'st-1', status: 'passed' }])
    }
    const handedOff = board.handoff(key, candidate, [])
    return board.recordReview(key, candidate, reviewIntentHash(handedOff), {
      whatChanged: 'Initial candidate.',
      whatVerified: 'Handoff checks passed.',
      decisionNeeded: false,
      reason: 'Ready for delivery.',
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
      started_at: nowIso,
      finished_at: nowIso,
      exit_code: 0,
      result_file: workerFiles(key, todoId, 1).result_file,
    },
    error: null,
    blocked_reason: null,
    created_at: nowIso,
    updated_at: nowIso,
  }
  router.state.writeTodo(todo)
  return { key, todoId, worktreePath, candidate, base }
}

beforeAll(() => {
  template = mkdtempSync(join(realpathSync(tmpdir()), 'gate-transient-template-'))
  const source = join(template, 'checkout')
  git(template, 'init', '-q', '--template=', '-b', 'trunk', source)
  git(source, 'config', 'user.name', 'Fixture Committer')
  git(source, 'config', 'user.email', 'fixture@users.noreply.github.com')
  commitFile(source, 'baseline.txt', 'ok\n', 'chore: initialize fixture repository')
  writeFileSync(join(template, 'gitconfig'), '[core]\n\tfsync = none\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n')
})

afterAll(() => {
  rmSync(template, { force: true, recursive: true })
})

beforeEach(async () => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'gate-transient-recovery-'))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  stateRoot = join(root, 'state')
  fakeNow = Date.parse('2026-12-12T10:00:00.000Z')
  mkdirSync(join(workspace, 'projects', 'sample'), { recursive: true })
  cpSync(join(template, 'checkout'), checkout, { recursive: true })
  for (const [name, value] of Object.entries({ ...gitEnv, GIT_CONFIG_GLOBAL: join(template, 'gitconfig'), WRENYARD_STATE_HOME: stateRoot })) {
    vi.stubEnv(name, value)
  }
  writeProjectConfig()
  shell.scripts.clear()
  shell.calls.length = 0
  budget = await fixedBudget()
})

afterEach(() => {
  budget.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  invalidateProjectCache()
  rmSync(root, { force: true, recursive: true })
})

describe('Transient spec-gate backoff retry in TicketRouter (L2)', () => {
  it('retries board_locked spec failure once after backoff and delivers without another review or Worker round', async () => {
    let attempt = 0
    const specCmd = registerCommand('flaky-board-lock-spec', ({ err }) => {
      attempt++
      if (attempt === 1) {
        err('TicketError: Another board operation is in progress. Retry shortly.\n')
        return 1
      }
      return 0
    })
    const router = createRouter()
    const events = attachStubBot(router)
    const { key, todoId, candidate } = createWorkerFinishedTicket(router, { specCommand: specCmd })

    await router.tick(routerOptions)
    expect(commandRuns(specCmd)).toBe(0)
    expect(events).toEqual([{ kind: 'workerFinished', key, commit: candidate }])
    await router.tick(routerOptions)
    expect(commandRuns(specCmd)).toBe(1)
    expect(view(key).meta?.last_failure).toBeUndefined()
    expect(view(key).meta?.worker_rounds ?? 0).toBe(0)
    expect(events).toHaveLength(1)
    expect(router.state.readTodo(todoId).transient_gate_retry).toMatchObject({
      candidate_commit: candidate,
      gate_stage: 'integration_ci_failed',
      attempts: 1,
      pending: true,
      reason: 'board_locked',
    })

    // Tick before backoff elapses waits without running the spec command.
    fakeNow += DEFAULT_TRANSIENT_RETRY_BACKOFF_MS - 1
    await router.tick(routerOptions)
    expect(commandRuns(specCmd)).toBe(1)
    expect(events).toHaveLength(1)

    // Once backoff elapses the same candidate is delivered.
    fakeNow += 1
    await router.tick(routerOptions)
    expect(commandRuns(specCmd)).toBe(2)
    const handedOff = view(key)
    expect(handedOff.status).toBe('done')
    expect(handedOff.meta?.last_failure).toBeUndefined()
    expect(handedOff.meta?.worker_rounds ?? 0).toBe(0)
    expect(handedOff.meta?.candidate_commit).toBe(candidate)
    expect(handedOff.spec_summary.passed).toBe(1)
    expect(router.state.readTodo(todoId).transient_gate_retry).toBeUndefined()
    expect(events).toEqual([{ kind: 'workerFinished', key, commit: candidate }])
  })

  it('persists timeout retry state across restart, fails after 1 exhausted retry, and never exceeds the 1-retry cap', async () => {
    const specCmd = registerCommand('always-timeout-spec', () => 'timeout')
    const firstRouter = createRouter()
    const firstEvents = attachStubBot(firstRouter)
    const { key, todoId } = createWorkerFinishedTicket(firstRouter, { specCommand: specCmd })

    await firstRouter.tick(routerOptions)
    expect(commandRuns(specCmd)).toBe(0)
    await firstRouter.tick(routerOptions)
    expect(commandRuns(specCmd)).toBe(1)
    expect(view(key).meta?.last_failure).toBeUndefined()
    expect(firstEvents).toMatchObject([{ kind: 'workerFinished', key }])

    // Simulate daemon restart during backoff with a brand-new TicketRouter instance.
    const restartedRouter = createRouter()
    const restartedEvents = attachStubBot(restartedRouter)
    await restartedRouter.reconcile()

    // Before retry_at, restarted Router still waits.
    fakeNow += DEFAULT_TRANSIENT_RETRY_BACKOFF_MS - 1
    await restartedRouter.tick(routerOptions)
    expect(commandRuns(specCmd)).toBe(1)
    expect(restartedEvents).toEqual([])

    // After retry_at, restarted Router executes the single retry; persistent timeout records last_failure and notifies Bot.
    fakeNow += 1
    await restartedRouter.tick(routerOptions)
    expect(commandRuns(specCmd)).toBe(2)
    expect(view(key)).toMatchObject({
      status: 'in_progress',
      meta: { last_failure: { code: 'failed_spec_tests' } },
    })
    expect(restartedRouter.state.readTodo(todoId)).toMatchObject({
      status: 'awaiting_bot',
      transient_gate_retry: { gate_stage: 'integration_ci_failed', attempts: 1, pending: false },
    })
    expect(restartedEvents).toMatchObject([{ kind: 'gateFailed', key, code: 'failed_spec_tests' }])

    // Another restart and tick must not run a 3rd attempt.
    const thirdRouter = createRouter()
    attachStubBot(thirdRouter)
    fakeNow += DEFAULT_TRANSIENT_RETRY_BACKOFF_MS * 2
    await thirdRouter.tick(routerOptions)
    expect(commandRuns(specCmd)).toBe(2)
  })

  it('does not auto-retry deterministic spec-test failures', async () => {
    const specCmd = registerCommand('deterministic-fail-spec', ({ err }) => {
      err('AssertionError: expected 2 to equal 1\n')
      return 1
    })
    const router = createRouter()
    const events = attachStubBot(router)
    const { key, todoId } = createWorkerFinishedTicket(router, { specCommand: specCmd })

    await router.tick(routerOptions)
    expect(commandRuns(specCmd)).toBe(0)
    await router.tick(routerOptions)
    expect(commandRuns(specCmd)).toBe(1)
    expect(view(key)).toMatchObject({
      status: 'in_progress',
      meta: { last_failure: { code: 'failed_spec_tests' } },
    })
    expect(router.state.readTodo(todoId).transient_gate_retry).toBeUndefined()
    expect(events).toMatchObject([{ kind: 'workerFinished', key }, { kind: 'gateFailed', key, code: 'failed_spec_tests' }])
  })
})

// Cutover-resilient delivery spec, section 1. Interrupt the real delivery at the project command boundary.
describe('Router reconciliation after a cutover during integration CI (L2)', () => {
  it.each([
    ['unchanged', 'clean'], ['advanced', 'clean'], ['conflicting', 'clean'],
    ['unchanged', 'untracked'], ['advanced', 'untracked'], ['unchanged', 'edited'], ['advanced', 'edited'],
    ['already applied', 'untracked'],
  ])('recovers a rebased candidate when the target is %s and the interrupted CI left the worktree %s', async (change, residue) => {
    const router = createRouter()
    const tested: string[] = []
    const command = registerCommand('check-integration', ({ cwd }) => {
      tested.push(head(cwd))
      if (tested.length === 1) {
        // A command the cutover kills never cleans up after itself.
        if (residue === 'untracked') writeFileSync(join(cwd, 'generated.txt'), 'generated\n')
        if (residue === 'edited') appendFileSync(join(cwd, 'feature.txt'), 'ci residue\n')
        void router.freezeStages()
      }
      return !existsSync(join(cwd, 'generated.txt')) && readFileSync(join(cwd, 'feature.txt'), 'utf8') === 'candidate implementation\n' ? 0 : 1
    })
    const { key, todoId, worktreePath, candidate } = createApprovedCandidate(router, { ciCommands: [{ command }] })
    const before = commitFile(checkout, 'first.txt', 'first\n', 'chore: advance before delivery')
    await router.tick(routerOptions)
    const rebased = head(worktreePath)
    expect(rebased).not.toBe(candidate)
    expect(router.state.readTodo(todoId)).toMatchObject({ status: 'ready', paused: { phase: 'delivery' },
      delivery_intent: { step: 'rebased', candidate, rebased, target_before: before } })
    expect(git(worktreePath, 'status', '--porcelain', '-uall')).toBe(residue === 'untracked' ? '?? generated.txt' : residue === 'edited' ? 'M feature.txt' : '')
    router.dropSlotResources()
    if (change === 'already applied') git(checkout, 'merge', '-q', '--ff-only', rebased)
    const target = change === 'advanced' || change === 'conflicting' ? commitFile(checkout,
      change === 'conflicting' ? 'feature.txt' : 'next.txt', 'upstream\n', 'chore: advance during cutover') : before
    const restarted = createRouter()
    const events = attachStubBot(restarted)
    await restarted.reconcile()
    const ticket = view(key)
    const record = restarted.state.readTodo(todoId)
    expect(record.delivery_intent).toBeUndefined()
    expect(record.paused).toBeUndefined()
    expect(restarted.state.listSlots()).toEqual([])
    expect(ticket.meta?.worker_rounds ?? 0).toBe(0)
    if (change === 'conflicting') {
      expect(head(checkout)).toBe(target)
      expect(head(worktreePath)).toBe(candidate)
      expect(tested).toEqual([rebased])
      expect(record.status).toBe('awaiting_bot')
      expect(ticket.meta?.last_failure).toMatchObject({ code: 'rebase_conflict', conflicts: ['feature.txt'] })
      expect(events).toMatchObject([{ kind: 'gateFailed', code: 'rebase_conflict' }])
      return
    }
    const merged = head(checkout)
    expect(git(checkout, 'rev-parse', 'HEAD^')).toBe(target)
    expect(merged === rebased).toBe(change !== 'advanced')
    expect(tested).toEqual([rebased, merged])
    // The discarded CI residue never reaches the target.
    expect(git(checkout, 'show', 'HEAD:feature.txt')).toBe('candidate implementation')
    expect(git(checkout, 'ls-tree', '--name-only', 'HEAD')).not.toContain('generated.txt')
    expect(ticket).toMatchObject({ status: 'done', meta: { commit: merged, attempts: 1, ci_runs: [
      { phase: 'integration', commit: merged, target: `trunk@${target.slice(0, 7)}`, items: [{ status: 'passed' }] },
    ] } })
    expect(record).toMatchObject({ status: 'done', merged_commit: merged, worktree_path: null })
    expect(existsSync(worktreePath)).toBe(false)
    expect(events).toEqual([])
    await restarted.reconcile()
    expect(tested).toEqual([rebased, merged])
    expect(view(key).history.filter(entry => entry.to_status === 'done')).toHaveLength(1)
    expect(head(checkout)).toBe(merged)
  })
})

describe('Transient integration CI backoff retry in TicketDelivery (L2)', () => {
  it('retries board_locked integration CI once after backoff and delivers on pass without spending Worker rounds or notifying Bot', async () => {
    let attempt = 0
    const ciCmd = registerCommand('flaky-integration-lock', ({ err }) => {
      attempt++
      if (attempt === 1) {
        err('board_locked: temporary lock contention\n')
        return 1
      }
      return 0
    })
    const router = createRouter()
    const events = attachStubBot(router)
    const { key, todoId, worktreePath, candidate } = createApprovedCandidate(router, {
      ciCommands: [{ name: 'project-ci', command: ciCmd }],
    })

    // First delivery attempt hits transient board_locked -> worktree restored cleanly, deferred for backoff.
    expect((await router.tick(routerOptions)).delivered).toEqual([])
    expect(commandRuns(ciCmd)).toBe(1)
    expect(view(key).meta?.last_failure).toBeUndefined()
    expect(view(key).meta?.integration_failure).toBeUndefined()
    expect(events).toEqual([])
    expect(head(worktreePath)).toBe(candidate)
    expect(git(worktreePath, 'status', '--porcelain', '-uall')).toBe('')
    expect(router.state.readTodo(todoId)).toMatchObject({
      status: 'ready',
      transient_gate_retry: { candidate_commit: candidate, gate_stage: 'integration_ci_failed', attempts: 1, pending: true, reason: 'board_locked' },
    })
    expect(router.state.readTodo(todoId).delivery_intent).toBeUndefined()

    // Polling before retry_at does not re-run CI.
    fakeNow += DEFAULT_TRANSIENT_RETRY_BACKOFF_MS - 1
    expect((await router.tick(routerOptions)).delivered).toEqual([])
    expect(commandRuns(ciCmd)).toBe(1)

    // After backoff elapses, retry #1 runs, passes, and delivers without Worker rounds or gate failures.
    fakeNow += 1
    expect((await router.tick(routerOptions)).delivered).toEqual([key])
    expect(commandRuns(ciCmd)).toBe(2)
    const done = view(key)
    expect(done).toMatchObject({ status: 'done', meta: { commit: candidate, merged_branch: 'trunk' } })
    expect(done.meta?.worker_rounds ?? 0).toBe(0)
    expect(done.meta?.last_failure).toBeUndefined()
    expect(done.meta?.integration_failure).toBeUndefined()
    expect(events).toEqual([])
  })

  it('enforces the 1-retry cap across restart when integration CI timeout persists', async () => {
    const ciCmd = registerCommand('always-timeout-ci', () => 'timeout')
    const firstRouter = createRouter()
    const firstEvents = attachStubBot(firstRouter)
    const { key, todoId, worktreePath, candidate } = createApprovedCandidate(firstRouter, {
      ciCommands: [{ name: 'project-ci', command: ciCmd }],
    })

    // First tick schedules retry #1 on disk.
    await firstRouter.tick(routerOptions)
    expect(commandRuns(ciCmd)).toBe(1)
    expect(view(key).meta?.last_failure).toBeUndefined()
    expect(firstEvents).toEqual([])

    // Restart with a fresh TicketRouter instance while still in backoff.
    const restarted = createRouter()
    const restartedEvents = attachStubBot(restarted)
    fakeNow += DEFAULT_TRANSIENT_RETRY_BACKOFF_MS - 1
    await restarted.tick(routerOptions)
    expect(commandRuns(ciCmd)).toBe(1)

    // Advance past retry_at -> executes retry #1, fails again -> persists integration_failure & last_failure and notifies Bot.
    fakeNow += 1
    await restarted.tick(routerOptions)
    expect(commandRuns(ciCmd)).toBe(2)
    expect(view(key)).toMatchObject({
      status: 'in_progress',
      meta: {
        last_failure: { code: 'integration_ci_failed' },
        integration_failure: { code: 'integration_ci_failed', exit: 'timeout' },
      },
    })
    expect(head(worktreePath)).toBe(candidate)
    expect(restarted.state.readTodo(todoId)).toMatchObject({
      status: 'awaiting_bot',
      transient_gate_retry: { gate_stage: 'integration_ci_failed', attempts: 1, pending: false },
    })
    expect(restartedEvents).toMatchObject([{ kind: 'gateFailed', key, code: 'integration_ci_failed' }])

    // Another restart and tick never executes a 3rd CI run.
    const thirdRouter = createRouter()
    attachStubBot(thirdRouter)
    fakeNow += DEFAULT_TRANSIENT_RETRY_BACKOFF_MS * 2
    await thirdRouter.tick(routerOptions)
    expect(commandRuns(ciCmd)).toBe(2)
  })

  it('fails a deterministic integration CI check without baseline probing and allows requesting a Worker round', async () => {
    const ciCmd = registerCommand('deterministic-ci-fail', ({ err }) => {
      err('FAIL src/core.spec.ts: expected 42 to be 0\n')
      return 1
    })
    const router = createRouter()
    const events = attachStubBot(router)
    const { key, todoId, base, worktreePath, candidate } = createApprovedCandidate(router, {
      ciCommands: [{ name: 'project-ci', command: ciCmd }],
    })

    await router.tick(routerOptions)
    expect(commandRuns(ciCmd)).toBe(1)
    expect(head(worktreePath)).toBe(candidate)
    expect(head(checkout)).toBe(base)
    const failed = view(key)
    expect(failed.meta?.worker_rounds ?? 0).toBe(0)
    expect(failed).toMatchObject({
      status: 'in_progress',
      meta: {
        last_failure: { code: 'integration_ci_failed' },
        integration_failure: { code: 'integration_ci_failed', exit: 1 },
      },
    })
    expect(failed.meta?.integration_failure).not.toHaveProperty('baseline')
    expect(router.state.readTodo(todoId).transient_gate_retry).toBeUndefined()
    expect(events).toMatchObject([{ kind: 'gateFailed', key, code: 'integration_ci_failed' }])
    const reworked = TicketBoard.run(workspace, false, board => board.requestWorkerRound(key, { id: 'repair', text: 'Retry' }, 3))
    expect(reworked.meta).toMatchObject({
      worker_rounds: 1,
      worker_request: { id: 'repair', text: 'Retry' },
    })
  })
})

describe('Auto rebase and re-verification after blocked_by resolves (L2)', () => {
  it('waits until every blocked_by ticket is done, then cleanly rebases, re-verifies and delivers without spending Worker rounds', async () => {
    commitFile(checkout, 'baseline.txt', 'broken\n', 'chore: break baseline')
    const baselineCheck = registerCommand('check-baseline-fixed', ({ cwd }) =>
      readFileSync(join(cwd, 'baseline.txt'), 'utf8').trim() === 'fixed' ? 0 : 1)

    const router = createRouter()
    const events = attachStubBot(router)
    const { key, todoId, candidate } = createApprovedCandidate(router, {
      ciCommands: [{ name: 'baseline-ci', command: baselineCheck }],
      specCommand: registerCommand('check-feature', ({ cwd }) => existsSync(join(cwd, 'feature.txt')) ? 0 : 1),
      exhaustWorkerRounds: true,
    })

    // Initial delivery fails integration CI on the broken baseline.
    await router.tick(routerOptions)
    expect(view(key)).toMatchObject({
      status: 'in_progress',
      meta: { last_failure: { code: 'integration_ci_failed' }, worker_rounds: 3 },
    })

    // Create two prerequisite blocker tickets (project-less so Router does not dispatch workers for them), link them, and park the ticket as blocked.
    const blocker1 = TicketBoard.run(workspace, false, board => board.create({
      title: 'Fix part 1 of baseline', status: 'todo',
    }))
    const blocker2 = TicketBoard.run(workspace, false, board => board.create({
      title: 'Fix part 2 of baseline', status: 'todo',
    }))
    TicketBoard.run(workspace, false, board => {
      board.links(key, { blocked_by: [blocker1.key, blocker2.key] }, false, 'local')
      board.handOffFailure(key, 'Waiting for baseline fixes.')
    })

    // Tick while both blockers are open: ticket stays blocked.
    await router.tick(routerOptions)
    expect(view(key).status).toBe('blocked')
    expect(router.state.readTodo(todoId).status).toBe('blocked')

    // Complete only blocker1; blocker2 is still in_progress -> ticket stays blocked.
    TicketBoard.run(workspace, false, board => {
      board.move(blocker1.key, 'in_progress', 'local')
      recordMerge(board, blocker1.key)
      board.move(blocker2.key, 'in_progress', 'local')
    })
    await router.tick(routerOptions)
    expect(view(key).status).toBe('blocked')

    // Blocker2 lands the baseline fix on trunk and moves to done.
    const fixedTarget = commitFile(checkout, 'baseline.txt', 'fixed\n', 'fix: repair baseline')
    TicketBoard.run(workspace, false, board => recordMerge(board, blocker2.key))

    // Next tick automatically unblocks, rebases cleanly onto fixedTarget, re-verifies gates and delivers.
    let delivered: string[] | undefined
    for (let i = 0; i < 3 && !delivered?.includes(key); i++) {
      delivered = (await router.tick(routerOptions)).delivered
    }
    expect(delivered).toEqual([key])

    const done = view(key)
    expect(done).toMatchObject({
      status: 'done',
      spec_summary: { passed: 1 },
      meta: { merged_branch: 'trunk', worker_rounds: 3 },
    })
    expect(done.meta).not.toHaveProperty('last_failure')
    expect(done.meta).not.toHaveProperty('integration_failure')
    expect(done.meta?.commit).not.toBe(candidate)
    expect(head(checkout)).toBe(done.meta?.commit)
    expect(git(checkout, 'rev-parse', 'HEAD^')).toBe(fixedTarget)
    expect(readFileSync(join(checkout, 'feature.txt'), 'utf8')).toBe('candidate implementation\n')
    expect(readFileSync(join(checkout, 'baseline.txt'), 'utf8')).toBe('fixed\n')
    expect(done.comments.some(comment => comment.body.includes(`已自动变基至 trunk@${fixedTarget.slice(0, 7)}`))).toBe(true)
    expect(events).toMatchObject([
      { kind: 'gateFailed', key, code: 'integration_ci_failed' },
      { kind: 'workerFinished', key, commit: done.meta?.commit },
    ])
  })

  it('hands off rebase_conflict to the ticket Bot when an unblocked ticket conflicts with the advanced target', async () => {
    const ciCmd = registerCommand('always-fail-until-rebased', () => 1)
    const router = createRouter()
    const events = attachStubBot(router)
    const { key, todoId, worktreePath, candidate } = createApprovedCandidate(router, {
      ciCommands: [{ name: 'project-ci', command: ciCmd }],
    })

    await router.tick(routerOptions)
    const blocker = TicketBoard.run(workspace, false, board => board.create({ title: 'Conflicting fix', status: 'todo' }))
    TicketBoard.run(workspace, false, board => {
      board.links(key, { blocked_by: [blocker.key] }, false, 'local')
      board.handOffFailure(key, 'Blocked on conflicting fix.')
    })

    // Target edits the same file as the candidate before blocker completes.
    const conflictingTarget = commitFile(checkout, 'feature.txt', 'upstream conflicting change\n', 'fix: conflicting upstream change')
    TicketBoard.run(workspace, false, board => {
      board.move(blocker.key, 'in_progress', 'local')
      recordMerge(board, blocker.key)
    })

    await router.tick(routerOptions)
    const conflicted = view(key)
    expect(conflicted).toMatchObject({
      status: 'in_progress',
      meta: { last_failure: { code: 'rebase_conflict', conflicts: ['feature.txt'] } },
    })
    expect(router.state.readTodo(todoId)).toMatchObject({ status: 'awaiting_bot', candidate_commit: candidate })
    expect(head(worktreePath)).toBe(candidate)
    expect(git(worktreePath, 'status', '--porcelain', '-uall')).toBe('')
    expect(head(checkout)).toBe(conflictingTarget)
    expect(events.at(-1)).toMatchObject({ kind: 'gateFailed', key, code: 'rebase_conflict' })
  })

  it('keeps an unblocked integration_ci_failed ticket parked when its worktree is dirty or missing', async () => {
    const ciCmd = registerCommand('fail-ci-check', () => 1)
    const router = createRouter()
    attachStubBot(router)
    const { key, todoId, worktreePath } = createApprovedCandidate(router, {
      ciCommands: [{ name: 'project-ci', command: ciCmd }],
    })

    await router.tick(routerOptions)
    const blocker = TicketBoard.run(workspace, false, board => board.create({ title: 'Baseline fix', status: 'todo' }))
    TicketBoard.run(workspace, false, board => {
      board.links(key, { blocked_by: [blocker.key] }, false, 'local')
      board.handOffFailure(key, 'Blocked on baseline.')
      board.move(blocker.key, 'in_progress', 'local')
      recordMerge(board, blocker.key)
    })

    // Dirty the worktree so it is no longer intact.
    writeFileSync(join(worktreePath, 'dirty.txt'), 'uncommitted\n')
    await router.tick(routerOptions)
    expect(view(key).status).toBe('blocked')
    expect(router.state.readTodo(todoId).spec_retry).toBeUndefined()

    // Removing the worktree directory also keeps it parked.
    rmSync(worktreePath, { recursive: true, force: true })
    expect(existsSync(worktreePath)).toBe(false)
    await router.tick(routerOptions)
    expect(view(key).status).toBe('blocked')
  })

  it('does not loop re-verification when integration CI still fails or when blockers were already done before the failure', async () => {
    const ciCmd = registerCommand('persistent-ci-fail', () => 1)
    const router = createRouter()
    const events = attachStubBot(router)

    // Blocker0 is already done BEFORE the candidate fails integration CI.
    const preDoneBlocker = TicketBoard.run(workspace, false, board => {
      const created = board.create({ title: 'Already completed prerequisite', status: 'todo' })
      board.move(created.key, 'in_progress', 'local')
      return recordMerge(board, created.key)
    })
    const { key, todoId } = createApprovedCandidate(router, {
      ciCommands: [{ name: 'project-ci', command: ciCmd }],
      blockedBy: [preDoneBlocker.key],
    })

    // Integration CI fails while preDoneBlocker is already done.
    await router.tick(routerOptions)
    expect(commandRuns(ciCmd)).toBe(1)
    TicketBoard.run(workspace, false, board => board.handOffFailure(key, 'Failed on CI.'))

    // Next tick must NOT auto-reverify because preDoneBlocker was already done at failure time.
    await router.tick(routerOptions)
    expect(view(key).status).toBe('blocked')
    expect(commandRuns(ciCmd)).toBe(1)

    // Link a NEW blocker and finish it -> triggers exactly ONE automatic re-verification.
    const newBlocker = TicketBoard.run(workspace, false, board => board.create({ title: 'New baseline fix', status: 'todo' }))
    TicketBoard.run(workspace, false, board => {
      board.links(key, { blocked_by: [newBlocker.key] }, false, 'local')
      board.move(newBlocker.key, 'in_progress', 'local')
      recordMerge(board, newBlocker.key)
    })

    // Run ticks until the single re-verification runs CI and fails deterministically again.
    await router.tick(routerOptions)
    await router.tick(routerOptions)
    expect(commandRuns(ciCmd)).toBe(2)
    expect(view(key)).toMatchObject({ status: 'in_progress', meta: { last_failure: { code: 'integration_ci_failed' } } })
    expect(router.state.readTodo(todoId).status).toBe('awaiting_bot')

    // Subsequent ticks must NOT loop re-verifying for the same completed blockers.
    const countBefore = commandRuns(ciCmd)
    const failuresBefore = events.filter(event => event.kind === 'gateFailed').length
    const historyFailuresBefore = view(key).history.filter(entry => entry.field === 'last_failure').length
    await router.tick(routerOptions)
    await router.tick(routerOptions)
    expect(commandRuns(ciCmd)).toBe(countBefore)
    expect(events.filter(event => event.kind === 'gateFailed')).toHaveLength(failuresBefore)
    expect(view(key).history.filter(entry => entry.field === 'last_failure')).toHaveLength(historyFailuresBefore)
  })
})
