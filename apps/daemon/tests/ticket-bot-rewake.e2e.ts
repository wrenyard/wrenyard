import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceHash } from '@wrenyard/paths'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { prepareWorktree } from '../lib/core/project/worktree-driver.mts'
import { workerFiles } from '../lib/core/router/state-store.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { acquireBoardLockAsync } from '../lib/core/ticket/persistence.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService, type PiLaunchSpec, type PiRunResult } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { readChannelJournal, TicketChannel, type TicketTrigger } from '../lib/daemon/services/ticket-channel.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

// Source: Router reconcile spec (idempotent reconcile), invariant 3. A verified candidate that the ticket Bot
// did not advance is woken again after a cooling that grows with each re-wake, three times at the most, and a
// ticket Bot turn that threw waits before it runs again. Git, the Router, the ticket channel and the RPC handlers
// run as in production; only the model turn and the clock are scripted.

/** How one scripted model turn ends: a reply, a model error, a run that stays active until the test releases it, or a launch that throws. */
type Script = { text: string } | { error: string } | { hang: true } | { throws: string }
type Candidate = { key: string; todo: string; worktree: string; commit: string; intent: string }

const todoId = '1a2b3c4d'
const firstWake = `worker-${todoId}-1-1`
const stopComment = '单据 Bot 多次未能推进已验证候选，已停止自动唤醒，请在单据中留言或检查模型可用性。'
const verdict = { whatChanged: '导出了字幕。', whatVerified: '门禁全部通过。', reason: '请确认导出格式。' }
const start = Date.parse('2026-12-10T08:00:00.000Z')
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

let root: string, workspace: string, state: string, rpc: RpcRouter, service: TicketRouterService, runtime: PiRuntimeService
let launches: PiLaunchSpec[]
let model: (spec: PiLaunchSpec) => Script | Promise<Script>
/** The runs a `hang` script keeps active, each ended by the test through its release. */
let hanging: (() => void)[]

const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const tick = () => call('router.tick', { project: 'sample' })
/** Move the clock to `seconds` after the start of the test. */
const at = (seconds: number) => vi.setSystemTime(start + seconds * 1000)
const turns = () => launches.filter(spec => spec.owner?.kind === 'ticket-bot').length
const channelDir = (key: string) => join(state, 'ticket-chats', workspaceHash(workspace), key)
const ledger = (key: string) => new TicketChannel(channelDir(key), key).binding().stalled
/** The durable request file of the review round a test queues for the ticket Bot of `key`. */
const reviewRequest = (key: string) => join(channelDir(key), 'reviews', 'reviewer-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json')
const release = () => { for (const end of hanging.splice(0)) end() }

/** Every trigger the channel of `key` ever queued, oldest first. */
async function triggers(key: string) {
  return (await readChannelJournal<{ trigger?: TicketTrigger }>(join(channelDir(key), 'triggers.jsonl'))).records.flatMap(record => record.trigger ? [record.trigger] : [])
}
const wakes = async (key: string) => (await triggers(key)).filter(trigger => trigger.kind === 'worker.finished').map(trigger => trigger.id)
const stopComments = async (key: string) => (await call('ticket.get', { key })).comments.filter(comment => comment.author === 'router' && comment.body === stopComment)

/** Wait until the ticket Bot of `key` is idle. The clock is frozen, so the deadline uses a monotonic timer. */
async function settled(key: string) {
  const deadline = performance.now() + 10_000
  while (service.chat!.isActive(key)) {
    if (performance.now() > deadline) throw new Error(`The ticket Bot of ${key} did not settle.`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** A ticket as the Router leaves it after verifying a candidate: claimed, handed off, its todo ready with the verified commit. */
async function verifiedCandidate(env?: string): Promise<Candidate> {
  const { key } = await call('ticket.create', { project: 'sample', type: 'bug', title: 'Export the caption', description: 'The caption is exported.', ...(env && { env }) })
  const branch = `wrenyard/${todoId}`
  TicketBoard.run(workspace, false, board => board.claim(key, { todo_id: todoId, worktree_id: todoId, branch }))
  const worktree = await prepareWorktree(service.engine.projects, 'sample', todoId, branch, false, true)
  await writeFile(join(worktree.path, 'caption.txt'), 'caption\n')
  git(worktree.path, 'add', '.')
  git(worktree.path, 'commit', '-qm', 'feat: export the caption')
  return handOver(key, { worktree: worktree.path, round: 1 })
}

/** Record on the todo and the ticket that the Router verified the worktree HEAD in review round `round`. */
function handOver(key: string, { worktree, round }: { worktree: string; round: number }): Candidate {
  const todo = todoId
  const commit = git(worktree, 'rev-parse', 'HEAD')
  const handedOff = TicketBoard.run(workspace, false, board => board.handoff(key, commit, []))
  const intent = reviewIntentHash(handedOff)
  const now = new Date().toISOString()
  const previous = round === 1 ? undefined : service.engine.state.readTodo(todo)
  service.engine.state.writeTodo({
    id: todo, ticket_key: key, project: 'sample', status: 'ready', attempt: 1, worktree_id: todo, worktree_path: worktree,
    branch: `wrenyard/${todo}`, base_sha: git(worktree, 'rev-parse', 'main'), candidate_commit: commit, verified_commit: commit,
    verified_intent: intent, verified_evidence: [], verification_round: round, merged_commit: null,
    worker: { client: 'pi', model: 'bot-model', reasoning_effort: 'default', pid: null, started_at: null, finished_at: null, exit_code: 0,
      ...workerFiles(key, todo, 1) },
    error: null, blocked_reason: null, created_at: previous?.created_at ?? now, updated_at: now,
  })
  return { key, todo, worktree, commit, intent }
}

beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), 'ticket-bot-rewake-'))
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  workspace = join(root, 'workspace')
  const checkout = join(root, 'checkout')
  state = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  await mkdir(workspace)
  git(root, 'init', '-qb', 'main', checkout)
  git(checkout, 'config', 'user.name', 'Fixture')
  git(checkout, 'config', 'user.email', 'noreply@example.org')
  git(checkout, 'commit', '--allow-empty', '-qm', 'chore: initialize preview')
  const project = join(workspace, 'projects', 'sample')
  await mkdir(project, { recursive: true })
  await writeFile(join(project, 'sample.wyproj'), JSON.stringify({ name: 'sample', description: 'Preview fixture',
    hosts: { [hostname()]: checkout, 'another-device': checkout }, git: { remote: checkout, default_branch: 'main' } }))

  const config = normalizeWrenyardServiceConfig({ workspace: { root: workspace }, router: { intervalMs: 120_000 },
    models: { default: { model: 'bot-model' } } }, { configDir: root })
  runtime = new PiRuntimeService({ readConfig: () => config })
  launches = []
  hanging = []
  // The ticket Bot fails with a model error no upstream pause covers unless a test scripts another ending. Every other role stays
  // active until released.
  model = spec => spec.owner?.kind === 'ticket-bot' ? { error: 'The model returned a malformed reply.' } : { hang: true }
  vi.spyOn(runtime, 'launch').mockImplementation(async (spec, options) => {
    launches.push(spec)
    const script = await model(spec)
    if ('throws' in script) throw new Error(script.throws)
    const text = 'text' in script ? script.text : ''
    if (text) options?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0,
      record: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } } })
    const result: PiRunResult = { exitCode: 'error' in script ? 1 : 0, model: 'bot-model', reasoningEffort: 'default',
      outputStarted: !!text, timedOut: false, cancelled: 'hang' in script, ...('hang' in script && { cancelReason: 'shutdown' }),
      ...('error' in script && { error: script.error }) }
    return { runId: spec.runId, pid: process.pid, model: 'bot-model', subscribe: () => () => {}, kill: async () => {},
      wait: () => new Promise(resolve => { if ('hang' in script) hanging.push(() => resolve(result)); else resolve(result) }) }
  })
  service = new TicketRouterService(workspace, () => config, await fixedBudget(), runtime)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, () => config)
})

afterEach(async () => {
  release()
  await service?.stop()
  await runtime?.shutdown()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  if (root) await rm(root, { recursive: true, force: true })
})

describe('Ticket Bot re-wake of a stalled verified candidate', () => {
  // Source: Router reconcile spec, invariant 3, first case.
  it('stalled candidate: queues the wake again once the candidate waited for ten minutes, and queues each number once', async () => {
    const { key, commit } = await verifiedCandidate()
    await tick()
    await settled(key)
    // The first wake ran and ended in a model error.
    expect(turns()).toBe(1)
    expect(await wakes(key)).toEqual([firstWake])
    // The cooling has not passed.
    at(9 * 60)
    await tick()
    expect(await wakes(key)).toEqual([firstWake])
    // Ten minutes after the failed turn ended, the candidate is woken again under the next number.
    at(10 * 60)
    await tick()
    expect(await wakes(key)).toEqual([firstWake, `${firstWake}-w1`])
    await settled(key)
    expect(turns()).toBe(2)
    // The next poll neither queues that number again nor starts the next cooling early.
    await tick()
    expect(await wakes(key)).toEqual([firstWake, `${firstWake}-w1`])
    expect(turns()).toBe(2)
    expect(ledger(key)).toEqual({ candidate: { todoId, attempt: 1, verificationRound: 1, commit }, rewakes: 1, seq: 1, stalledSince: start + 10 * 60_000 })
  })

  // Source: Router reconcile spec, invariant 3: the cooling doubles with each re-wake, three is the limit, and another candidate starts over.
  it('rewake backoff: waits 10, 20 and 40 minutes, stops after three re-wakes with one comment, and starts over for another candidate', async () => {
    const { key, worktree, commit } = await verifiedCandidate()
    await tick()
    await settled(key)
    // The first re-wake is due 10 minutes after the first turn, the second 20 minutes after that turn, the third 40 minutes after that.
    const due = [10, 30, 70]
    const expected = [firstWake]
    for (const [index, minute] of due.entries()) {
      at((minute - 1) * 60)
      await tick()
      expect(await wakes(key)).toEqual(expected)
      at(minute * 60)
      await tick()
      await settled(key)
      expected.push(`${firstWake}-w${index + 1}`)
      expect(await wakes(key)).toEqual(expected)
    }
    // The fourth cooling passes without a wake. Once it has, the Router says so, once.
    at(109 * 60)
    await tick()
    expect(await wakes(key)).toHaveLength(4)
    expect(await stopComments(key)).toEqual([])
    at(110 * 60)
    await tick()
    await tick()
    at(200 * 60)
    await tick()
    expect(await wakes(key)).toEqual(expected)
    expect(turns()).toBe(4)
    expect(await stopComments(key)).toHaveLength(1)
    // The stopped ledger still names when its stall began: the end of the third re-wake turn.
    expect(ledger(key)).toEqual({ candidate: { todoId, attempt: 1, verificationRound: 1, commit }, rewakes: 3, seq: 3, stopped: true, stalledSince: start + 70 * 60_000 })
    // Another candidate of the same ticket counts from the beginning. Its numbers go on where the last ones stopped.
    git(worktree, 'commit', '--allow-empty', '-qm', 'feat: export the caption footer')
    const next = handOver(key, { worktree, round: 2 })
    expect(next.commit).not.toBe(commit)
    await tick()
    await settled(key)
    expect((await wakes(key)).slice(-1)).toEqual([`worker-${todoId}-1-2`])
    at(209 * 60)
    await tick()
    expect(await wakes(key)).toHaveLength(5)
    at(210 * 60)
    await tick()
    await settled(key)
    expect((await wakes(key)).slice(-1)).toEqual([`worker-${todoId}-1-2-w4`])
    expect(ledger(key)).toMatchObject({ candidate: { verificationRound: 2, commit: next.commit }, rewakes: 1, seq: 4 })
    expect(await stopComments(key)).toHaveLength(1)
  })

  // Source: Router reconcile spec, invariant 3, exclusions. Each one is set up after the first wake ended in a model error.
  // `holds` checks that the condition is really in place after the poll.
  const exclusions: { condition: string; env?: string; busy?: true; block: (candidate: Candidate) => unknown; holds: (key: string) => Promise<void> }[] = [
    { condition: 'a human instruction is pending',
      // The next poll hands the instruction to the ticket Bot, whose turn fails like the first one.
      block: ({ key }) => TicketBoard.run(workspace, false, board => board.instruct(key, { kind: 'follow_up', text: '请再核对一次导出结果。' }, 'local')),
      holds: async () => { expect(turns()).toBe(2) } },
    { condition: 'an escalation waits for a decision',
      block: ({ key, commit, intent }) => TicketBoard.run(workspace, false, board => board.recordReview(key, commit, intent, { ...verdict, decisionNeeded: true }, [])),
      holds: async key => { expect(await call('ticket.get', { key })).toMatchObject({ status: 'in_progress', meta: { escalation: { reason: 'review_requested' } } }) } },
    { condition: 'a review summary matches the candidate',
      // A verdict that needs nobody is delivered by the same poll.
      block: ({ key, commit, intent }) => TicketBoard.run(workspace, false, board => board.recordReview(key, commit, intent, { ...verdict, decisionNeeded: false }, [])),
      holds: async key => { expect((await call('ticket.get', { key })).status).toBe('done') } },
    { condition: 'a Worker round is queued',
      block: ({ key }) => TicketBoard.run(workspace, false, board => board.requestWorkerRound(key, { id: 'round-1', text: '补上导出测试。' }, 3)),
      holds: async key => { expect((await call('ticket.runtime.get', { id: todoId })).worker.run_id).toBe(`router-${todoId}-1-r1`) } },
    { condition: 'a gate failed',
      block: ({ key }) => TicketBoard.run(workspace, false, board => board.recordGateFailure(key, { code: 'failed_spec_tests', detail: 'One or more spec tests failed.' })),
      holds: async key => { expect(await call('ticket.get', { key })).toMatchObject({ meta: { last_failure: { code: 'failed_spec_tests' } } }) } },
    { condition: 'a ticket Bot turn is running', busy: true,
      block: ({ key }) => {
        model = () => ({ hang: true })
        return service.chat!.receiveHumanMessage(key, randomUUID(), '请看一下导出结果。')
      },
      holds: async key => { expect(service.chat!.isActive(key)).toBe(true) } },
    { condition: 'a reviewer is running',
      // The durable request of a review round the ticket Bot asked for; the next poll starts its session.
      block: async ({ key, worktree }) => {
        await mkdir(join(channelDir(key), 'reviews'), { recursive: true })
        await writeFile(reviewRequest(key), JSON.stringify({
          turn: 'earlier-turn', focus: 'code', question: 'Review the candidate.',
          factPack: service.engine.state.readTodo(todoId).verified_fact_pack, cwd: worktree,
        }))
      },
      // The round is still due: its request is on disk and no report has reached the channel.
      holds: async key => {
        await vi.waitFor(() => expect(launches.filter(spec => spec.role === 'reviewer')).toHaveLength(1))
        expect(existsSync(reviewRequest(key))).toBe(true)
        expect(existsSync(reviewRequest(key).replace(/\.json$/, '.reported.json'))).toBe(false)
      } },
    { condition: 'the Router is draining',
      block: () => service.drain(),
      holds: async () => { expect(service.engine.draining).toBe(true) } },
    { condition: 'another device owns the ticket', env: 'another-device', block: () => {},
      holds: async key => { expect((await call('ticket.get', { key })).env).toBe('another-device') } },
  ]
  it.for(exclusions)('rewake exclusions: queues no wake while $condition', async ({ block, busy, env, holds }, { onTestFinished }) => {
    const candidate = await verifiedCandidate(env)
    const { key } = candidate
    onTestFinished(release)
    await tick()
    await settled(key)
    expect(await wakes(key)).toEqual([firstWake])
    await block(candidate)
    // Well past the first cooling.
    at(11 * 60)
    await tick()
    if (!busy) await settled(key)
    await holds(key)
    expect(await wakes(key)).toEqual([firstWake])
  })

  // Source: upstream quota pause and auto-resume spec. An upstream outage is not a failed turn: this one waits, then resumes.
  it('upstream pause: keeps the turn open through an upstream outage, resumes it after a minute and records no failure', async () => {
    const { key } = await call('ticket.create', { project: 'sample', type: 'task', title: 'Check the export' })
    await call('ticket.transition', { key, to: 'in_progress' })
    let replies = 0
    model = spec => {
      if (spec.owner?.kind !== 'ticket-bot') return { hang: true }
      return ++replies === 1 ? { error: 'HTTP 429 quota exceeded' } : { text: '导出正常。' }
    }
    const reply = call('ticket.chat.send', { key, message: '检查一下导出。' })
    await vi.waitFor(() => expect(turns()).toBe(1))
    await settled(key)
    const first = await call('ticket.get', { key })
    expect(first).toMatchObject({ status: 'in_progress', upstream_paused: { pause_kind: 'upstream_quota', pause_detail: 'HTTP 429', count: 1 } })
    // Without a retry hint the first wait lasts a minute.
    const pausedAt = Date.parse(first.upstream_paused!.paused_at)
    expect(Date.parse(first.upstream_paused!.resume_after) - pausedAt).toBe(60_000)
    expect(await call('ticket.summaries', { keys: [key] })).toMatchObject({ rows: [{ key, status: 'in_progress', upstream_paused: first.upstream_paused }] })
    expect(first.meta?.last_failure).toBeUndefined()
    // The polls before the deadline leave the turn as it is.
    vi.setSystemTime(pausedAt + 59_000)
    for (const poll of [1, 2, 3]) { await tick(); await settled(key) }
    expect(turns()).toBe(1)
    expect(await call('ticket.get', { key })).toHaveProperty('upstream_paused')
    vi.setSystemTime(pausedAt + 60_000)
    await tick()
    expect(await reply).toMatchObject({ text: '导出正常。' })
    expect(turns()).toBe(2)
    // Both runs belong to the one turn the person's message opened.
    expect(new Set(launches.filter(spec => spec.owner?.kind === 'ticket-bot').map(spec => spec.runId)).size).toBe(1)
    expect(await call('ticket.get', { key })).not.toHaveProperty('upstream_paused')
    expect((await call('ticket.get', { key })).meta?.last_failure).toBeUndefined()
    expect((await call('ticket.chat.list', { key })).activeRuns).toEqual([])
  })

  // Source: Router reconcile spec, invariant 3, failure backoff of a ticket Bot turn that threw.
  it('failed turn backoff: tries a thrown turn again after a minute that doubles up to thirty, and a human message ends the wait', async () => {
    const { key } = await call('ticket.create', { project: 'sample', type: 'task', title: 'Check the export' })
    await call('ticket.transition', { key, to: 'in_progress' })
    const reason = 'Could not open the ticket bot session after repair.'
    // Every thrown turn is also reported as a warning.
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    model = () => ({ throws: reason })
    await expect(call('ticket.chat.send', { key, message: '检查一下导出。' })).rejects.toThrow(reason)
    expect(turns()).toBe(1)
    // Two minutes of polls every fifteen seconds: the thrown turn runs again once, after one minute.
    for (const seconds of [15, 30, 45, 60, 75, 90, 105, 120]) {
      at(seconds)
      await tick()
      await settled(key)
    }
    expect(turns()).toBe(2)
    // Every later wait doubles, up to thirty minutes: a poll just before it passed stays idle, the one at its end runs the turn.
    let count = 2
    for (const retryAt of [180, 420, 900, 1860, 3660, 5460]) {
      at(retryAt - 15)
      await tick()
      await settled(key)
      expect(turns()).toBe(count)
      at(retryAt)
      await tick()
      await settled(key)
      expect(turns()).toBe(++count)
    }
    // A human message ends the wait: without any further pause the open turn is completed and the message gets its own turn.
    model = () => ({ text: '已继续处理。' })
    await service.chat!.receiveHumanMessage(key, randomUUID(), '模型已恢复，请继续。')
    await tick()
    await settled(key)
    expect(turns()).toBe(count + 2)
    // A turn that completed starts the count over: the next thrown turn is tried again after one minute, not thirty.
    model = () => ({ throws: reason })
    await service.chat!.ticketChanged(key, randomUUID(), 'ticket.updated', { description: 'The caption is exported, with its footer.' })
    await tick()
    await settled(key)
    for (const seconds of [5475, 5490, 5505]) {
      at(seconds)
      await tick()
      await settled(key)
    }
    expect(turns()).toBe(count + 3)
    at(5520)
    await tick()
    await settled(key)
    expect(turns()).toBe(count + 4)
  })

  // Regression: wakeStalledCandidate awaits an async board lock before persisting `stopped = true` and must reload bot.json instead of overwriting concurrent turn updates.
  it('preserves concurrent bot.json updates made while wakeStalledCandidate waits on the board lock', async () => {
    const { key, commit, intent } = await verifiedCandidate()
    await tick()
    await settled(key)
    for (const minute of [10, 30, 70]) {
      at(minute * 60)
      await tick()
      await settled(key)
    }
    at(110 * 60)
    const ticket = await call('ticket.get', { key })
    const verified = { todoId, attempt: 1, commit, intent, factPack: service.engine.state.readTodo(todoId).verified_fact_pack!, verificationRound: 1 }
    const channel = new TicketChannel(channelDir(key), key)

    // Case 1: a concurrent turn resets the stalled ledger and rotates the session while the stop comment waits on the board lock.
    const unlockReset = await acquireBoardLockAsync(join(workspace, 'tickets'), true)
    let stoppingReset: Promise<void>
    try {
      stoppingReset = service.chat!.wakeStalledCandidate(ticket, verified)
      const concurrent = channel.binding()
      concurrent.generation = 2
      concurrent.sessionDir = 'pi-g2'
      concurrent.turn = { id: 'turn-concurrent', triggers: ['human-1'], factPack: verified.factPack }
      concurrent.stalled = { candidate: { todoId, attempt: 1, verificationRound: 1, commit }, rewakes: 0, seq: 3 }
      await channel.save(concurrent)
    } finally { await unlockReset() }
    await stoppingReset
    expect(channel.binding()).toMatchObject({
      generation: 2,
      sessionDir: 'pi-g2',
      turn: { id: 'turn-concurrent' },
      stalled: { candidate: { todoId, attempt: 1, verificationRound: 1, commit }, rewakes: 0, seq: 3 },
    })
    expect(channel.binding().stalled?.stopped).toBeUndefined()

    // Case 2: a concurrent metadata update leaves the stalled ledger exhausted for the same candidate; both updates persist.
    const exhausted = channel.binding()
    delete exhausted.turn
    exhausted.stalled = { candidate: { todoId, attempt: 1, verificationRound: 1, commit }, rewakes: 3, seq: 3, stalledSince: start + 70 * 60_000 }
    await channel.save(exhausted)
    const unlockMeta = await acquireBoardLockAsync(join(workspace, 'tickets'), true)
    let stoppingMeta: Promise<void>
    try {
      stoppingMeta = service.chat!.wakeStalledCandidate(ticket, verified)
      const concurrent = channel.binding()
      concurrent.generation = 3
      concurrent.sessionDir = 'pi-g3'
      await channel.save(concurrent)
    } finally { await unlockMeta() }
    await stoppingMeta
    expect(channel.binding()).toMatchObject({
      generation: 3,
      sessionDir: 'pi-g3',
      stalled: { candidate: { todoId, attempt: 1, verificationRound: 1, commit }, rewakes: 3, seq: 3, stopped: true },
    })
  })
})
