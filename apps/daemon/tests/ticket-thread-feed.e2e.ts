// Source: Branch delivery and ticket detail redesign spec D6, BDC_6a. The thread feed merges every ticket record.
import { execFileSync } from 'node:child_process'
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { workspaceHash } from '@wrenyard/paths'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { verifyAcceptanceArtifact } from '../lib/core/router/acceptance.mts'
import { workerEventsCopy, workerFiles } from '../lib/core/router/state-store.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { persist } from '../lib/core/ticket/persistence.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { fixedBudget } from './resource-fixtures.ts'

let root: string, workspace: string, state: string, checkout: string, rpc: RpcRouter, service: TicketRouterService
let runtime: AgentExecutor, store: ChannelStore, budget: Awaited<ReturnType<typeof fixedBudget>>
const errors: unknown[] = []
const todo = '1a2b3c4d'
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const thread = async (key: string) => (await call('ticket.chat.list', { key })).messages
const screenshot = join(import.meta.dirname, '../../../docs/images/agents.png')
const shape = (message: Awaited<ReturnType<typeof thread>>[number]) =>
  message.event ? `event:${message.event.kind}` : message.cards?.length ? `card:${message.cards[0].kind}` : message.authorKind

/** A reviewer that waits for its release before it answers; like pi, it keeps its session where it is told to and stores each message as it completes. */
const reviewerPi = `#!${process.execPath}
const fs = require('node:fs')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const argv = process.argv.slice(2)
const sessionDir = argv.includes('--session-dir') && argv[argv.indexOf('--session-dir') + 1]
const resume = argv.includes('--session') && argv[argv.indexOf('--session') + 1]
const file = sessionDir && join(sessionDir, resume && fs.readdirSync(sessionDir).find(name => name.endsWith('_' + resume + '.jsonl')) ||
  new Date().toISOString().replace(/[:.]/g, '-') + '_review-' + process.pid + '.jsonl')
const store = entry => fs.appendFileSync(file, JSON.stringify(entry) + '\\n')
async function run() {
  const dir = process.env.REVIEW_FIXTURE
  fs.writeFileSync(join(dir, 'started'), '')
  while (!fs.existsSync(join(dir, 'release'))) await delay(20)
  const answer = { role: 'assistant', stopReason: 'stop', timestamp: Date.now(), content: [{ type: 'text', text: 'The caption export reads correctly. Nothing blocks delivery.' }] }
  if (file) {
    if (!resume) store({ type: 'session', version: 3, id: 'review-' + process.pid, timestamp: new Date().toISOString(), cwd: process.cwd() })
    store({ type: 'message', id: 'answer-' + process.pid, parentId: null, timestamp: new Date().toISOString(), message: answer })
  }
  console.log(JSON.stringify({ type: 'message_end', message: answer }))
  console.log(JSON.stringify({ type: 'agent_end', messages: [] }))
}
run().catch(error => { console.error(error); process.exitCode = 1 })
`

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ticket-thread-feed-'))
  state = join(root, 'state')
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  budget = await fixedBudget()
  execFileSync('git', ['init', '-qb', 'main', checkout])
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', ...args], { cwd: checkout, stdio: 'pipe' })
  git('commit', '--allow-empty', '-qm', 'chore: initialize fixture')
  await mkdir(join(workspace, 'projects', 'sample'), { recursive: true })
  await writeFile(join(workspace, 'projects', 'sample', 'sample.fmproj'), JSON.stringify({ name: 'sample', description: 'Thread fixture',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  await writeFile(join(root, 'reviewer-pi'), reviewerPi, { mode: 0o755 })
  await mkdir(join(root, 'review'), { recursive: true })
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { default: { model: 'fixture/model' } } }, { configDir: workspace })
  runtime = new AgentExecutor({ readConfig, budget, resolveExecutable: async () => join(root, 'reviewer-pi'),
    env: { ...process.env, REVIEW_FIXTURE: join(root, 'review') } })
  store = new ChannelStore({ stateRoot: state, workspaceRoot: workspace })
  service = new TicketRouterService(workspace, readConfig, budget, runtime, new ChannelTicketBridge(workspace, store, error => errors.push(error)))
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, readConfig)
  registerChannelHandlers(rpc, store, service.channelBridge!)
  await store.reconcileProjectChannels(['sample'])
})

afterEach(async () => {
  vi.useRealTimers()
  await service.stop()
  await runtime.shutdown()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
  expect(errors.splice(0)).toEqual([])
})

function journal(key: string, records: Record<string, unknown>[]) {
  const file = join(state, 'ticket-chats', workspaceHash(workspace), `${key}.jsonl`)
  return mkdir(join(file, '..'), { recursive: true }).then(() => appendFile(file, records.map(record => `${JSON.stringify(record)}\n`).join('')))
}

async function claim(key: string) {
  TicketBoard.run(workspace, false, board => board.claim(key, { todo_id: todo, worktree_id: todo, branch: `wrenyard/${todo}` }))
}

describe('ticket thread feed', () => {
  it('merges status history, comments, the journal, runs, CI and delivery in time order, without channel decision cards', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const minute = () => vi.setSystemTime(Date.now() + 60_000)
    gitCommit('feat(export): add the caption')
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim()
    const { key } = await call('ticket.create', { title: 'Export the caption', project: 'sample',
      spec_tests: [{ feature: 'Export', rule: 'caption', example: 'file exists', kind: 'example', status: 'pending', command: 'true' }],
      ac: [{ title: 'Caption is visible' }] })
    minute()
    await claim(key)
    minute()
    TicketBoard.run(workspace, false, board => board.addSession(key, { sessionId: `router-${todo}-1`, kind: 'router-worker', model: 'fixture/worker' }, 'router'))
    minute()
    await journal(key, [{ id: 'human-1', role: 'user', text: '请顺便补上测试。', createdAt: new Date().toISOString() }])
    minute()
    const directory = join(state, 'evidence', key, todo, 'ac', 'ac1')
    await mkdir(directory, { recursive: true })
    await copyFile(screenshot, join(directory, 'caption.png'))
    const artifacts = [{ uri: `state://evidence/${key}/${todo}/ac/ac1/caption.png`, ...await verifyAcceptanceArtifact(join(directory, 'caption.png'), join(state, 'evidence', key, todo)) }]
    TicketBoard.run(workspace, false, board => {
      const candidate = board.handoff(key, sha, artifacts)
      // A verdict is recorded only after the gates passed.
      board.recordSpecResults(key, [{ id: candidate.spec_tests[0].id, status: 'passed', evidence: 'exit 0' }])
      board.recordReview(key, sha, reviewIntentHash(candidate), { whatChanged: 'Added the caption.', whatVerified: 'Ran the command.', decisionNeeded: true, reason: 'Confirm the caption.' }, [])
    })
    minute()
    TicketBoard.run(workspace, false, board => board.recordCiRun(key, { seq: 1, phase: 'handoff', commit: sha, started_at: new Date().toISOString(),
      items: [{ source: 'ticket', command: 'true', status: 'passed', exit: 0, duration_ms: 2000, log_uri: 'state://evidence/1.jsonl' }] }))
    minute()
    TicketBoard.run(workspace, false, board => board.markAc(key, 'ac1', 'passed', 'The caption is visible in the screenshot.', 'ticket-bot'))
    minute()
    const channel = (await store.getChannelByRootProject('sample'))!
    await call('channel.card.post', { channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', decisionId: 'caption', ticketKey: key, prompt: '接受这次交付？', options: [{ id: 'yes', label: '接受' }] } })
    minute()
    TicketBoard.run(workspace, false, board => board.recordCiRun(key, { seq: 2, phase: 'integration', commit: sha, target: `main@${sha.slice(0, 7)}`, started_at: new Date().toISOString(),
      items: [{ source: 'ticket', command: 'true', status: 'passed', exit: 0, duration_ms: 1500, log_uri: 'state://evidence/2.jsonl' },
        { source: 'project', command: 'pnpm test', name: '单元测试', status: 'failed', exit: 1, duration_ms: 30_000, log_uri: 'state://evidence/3.jsonl' }] }))
    minute()
    TicketBoard.run(workspace, false, board => {
      board.recordSpecResults(key, [{ id: board.view(key).spec_tests[0].id, status: 'passed' }])
      board.completeDelivery(key, { actor: 'local' }, { commit: sha, candidate: sha, mergedBranch: 'main', released: false, evidence: [] })
      board.releaseCompletedWorktree(key, todo)
    })
    const feed = await thread(key)
    // A passing CI run is the CI tab's badge and a rebase its latest target: neither reaches the thread.
    expect(feed.map(shape)).toEqual(['event:round', 'user', 'card:evidence', 'event:commit', 'event:ac',
      'event:ci', 'event:merged', 'event:status'])
    const [round, human, report, commit, ac, integration, merged, done] = feed
    expect(round.event).toMatchObject({ kind: 'round', round: 1, absorbed: ['状态：待处理 → 进行中'],
      session: { sessionId: `router-${todo}-1`, title: '执行员', status: 'running', elapsedMs: expect.any(Number) } })
    expect(human).toMatchObject({ authorId: 'user', authorKind: 'user', authorName: '你', text: '请顺便补上测试。' })
    expect(report).toMatchObject({ id: 'comment:c1', authorId: 'ticket-bot', authorKind: 'bot', authorName: '单据助手', text: expect.stringContaining('**验收报告**'),
      cards: [{ kind: 'evidence', summary: '验收证据', artifacts: [{ uri: artifacts[0].uri, mediaType: 'image' }] }] })
    expect(report.event).toBeUndefined()
    expect(commit).toMatchObject({ event: { kind: 'commit', sha, subject: 'feat(export): add the caption' } })
    expect(commit.text).toBe(`提交 ${sha.slice(0, 7)} feat(export): add the caption`)
    expect(ac).toMatchObject({ event: { kind: 'ac', title: 'Caption is visible', status: 'passed' } })
    expect(ac.text).toBe('AC「Caption is visible」已通过')
    expect(integration).toMatchObject({ event: { kind: 'ci', phase: 'integration', passed: 1, total: 2, duration_ms: 31_500,
      failed: { command: 'pnpm test', source: 'project', index: 0, exit: 1 } } })
    expect(integration.text).toBe('合入前 CI 未通过：`pnpm test` 退出 1')
    expect(merged).toMatchObject({ event: { kind: 'merged', target: `main@${sha.slice(0, 7)}` } })
    expect(merged.text).toBe(`已合入 main@${sha.slice(0, 7)}`)
    expect(done).toMatchObject({ event: { kind: 'status', from: 'in_progress', to: 'done' } })
    // The worktree reclaimed right after the merge is implied by it: the thread keeps no line of its own.
    expect(feed.some(message => message.event?.kind === 'worktree')).toBe(false)
    for (const message of [commit, ac, integration, merged, done]) expect(message.attachments).toBeUndefined()
  })

  // Source: thread activity and system timeline redesign spec, sections 5 and 9.C.
  it('attaches a review to both requesting turns and timestamps a reply without text at session creation', async () => {
    const { key } = await call('ticket.create', { title: 'Review the caption', project: 'sample' })
    const reviewId = 'reviewer-caption'
    const factPack = join(root, 'fact-pack.json')
    await writeFile(factPack, '{"sections":{}}')
    await journal(key, [{ id: 'with-text-reply', role: 'assistant', text: '正在安排评审。', createdAt: new Date().toISOString() }])
    const sessions = new TicketSessionService(workspace, service.engine.projects, runtime,
      () => normalizeWrenyardServiceConfig({ models: { default: { model: 'fixture/model' } } }, { configDir: workspace }))
    const review = { message: 'Verify the caption export.', role: 'reviewer', focus: 'code', sessionId: reviewId, cwd: workspace, factPackPath: factPack } as const
    const card = { title: '代码评审', sessionId: reviewId, model: 'pi:fixture/model' }
    const leases = []
    for (let lease = budget.tryAcquire('reviewer', { class: 'reviewer' }); lease; lease = budget.tryAcquire('reviewer', { class: 'reviewer' })) leases.push(lease)
    const request = { ...review, origin: { by: 'ticket-bot' as const, turns: ['with-text'] } }
    const started = sessions.start(key, request)
    // Observe a failed start immediately and propagate it after releasing the leases.
    void started.catch(() => undefined)
    try {
      await expect(sessions.start(key, request)).rejects.toMatchObject({ code: 'session_running' })
      await vi.waitFor(async () => expect(await thread(key)).toMatchObject([
        { id: 'with-text-reply', sessions: [{ ...card, status: 'queued' }] },
      ]))
      expect(await call('ticket.session.events', { key, sessionId: reviewId, view: 'transcript' })).toMatchObject({ events: [] })
    } finally {
      for (const lease of leases) lease.release()
      await started
    }
    const { createdAt } = await started
    expect(await thread(key)).toMatchObject([
      { id: 'with-text-reply', text: '正在安排评审。', sessions: [{ ...card, status: 'running' }] },
    ])
    await writeFile(join(root, 'review', 'release'), '')
    await sessions.reviewReport(key, reviewId)
    await sessions.start(key, { ...review, origin: { by: 'ticket-bot', turns: ['without-text'] } })
    await vi.waitFor(async () => expect(await thread(key)).toMatchObject([
      { id: 'with-text-reply', sessions: [{ ...card, status: 'completed' }] },
      { id: 'without-text-reply', authorId: 'ticket-bot', authorKind: 'bot', text: '', createdAt, sessions: [{ ...card, status: 'completed' }] },
    ]), { timeout: 10_000, interval: 50 })
    const transcript = await call('ticket.session.events', { key, sessionId: reviewId, direction: 'backward', view: 'transcript' })
    expect(transcript.events.some(event => event.type === 'message_end' && JSON.stringify(event).includes('reads correctly'))).toBe(true)
  }, 15_000)

  // Source: thread activity and system timeline redesign spec, sections 6 and 9.C.
  it('absorbs startup events within two minutes of each Router round and leaves later events on the timeline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { key } = await call('ticket.create', { title: 'Export the caption', project: 'sample' })
    const start = Date.now()
    const at = (seconds: number) => vi.setSystemTime(start + seconds * 1000)
    const branch = `wrenyard/${todo}`
    const board = (action: (board: TicketBoard) => void) => TicketBoard.run(workspace, false, action)
    const addWorker = (round: number) => board(board => board.addSession(key, { sessionId: `router-${todo}-${round}`,
      kind: 'router-worker', model: 'fixture/worker', origin: { by: 'router' } }, 'router'))
    await claim(key)
    at(120)
    addWorker(1)
    at(121)
    board(board => board.recordWorktreeCreated(key, branch))
    at(241)
    board(board => board.recordWorktreeCreated(key, 'other-worktree'))
    at(600)
    board(board => board.move(key, 'todo', 'router'))
    await claim(key)
    at(660)
    board(board => board.recordWorktreeCreated(key, branch))
    at(720)
    addWorker(2)
    const messages = await thread(key)
    const rounds = messages.filter(message => message.event?.kind === 'round')
    expect(rounds).toMatchObject([1, 2].map(round => ({ event: { kind: 'round', round,
      session: { sessionId: `router-${todo}-${round}`, title: '执行员' }, absorbed: ['状态：待处理 → 进行中', `工作树已创建 \`${branch}\``],
    } })))
    expect(messages.filter(message => message.event?.kind === 'worktree').map(message => message.text)).toEqual(['工作树已创建 `other-worktree`'])
    expect(messages.filter(message => message.event?.kind === 'status').map(message => message.text)).toEqual(['状态：进行中 → 待处理'])
    expect(messages.some(message => message.cards?.some(card => card.kind === 'live-run'))).toBe(false)
  })

  // Source: thread activity and system timeline redesign spec, section 5.2.
  it('uses the next assistant reply for a historical rework and keeps both links on the same logical session', async () => {
    const { key } = await call('ticket.create', { title: 'Resume the caption', project: 'sample' })
    await claim(key)
    // Records as the Router wrote them before one attempt kept one session.
    TicketBoard.run(workspace, false, board => {
      board.addSession(key, { sessionId: `router-${todo}-1`, kind: 'router-worker', model: 'fixture/worker', status: 'interrupted' }, 'router')
      board.addSession(key, { sessionId: `router-${todo}-1-r1`, kind: 'router-worker', model: 'fixture/worker' }, 'router')
    })
    await journal(key, [
      { id: 'before', role: 'assistant', text: '等待开工。', createdAt: new Date(Date.now() - 60_000).toISOString() },
      { id: 'after', role: 'assistant', text: '继续返工。', createdAt: new Date(Date.now() + 60_000).toISOString() },
    ])
    const messages = await thread(key)
    const sessionId = `router-${todo}-1`
    expect(messages).toMatchObject([
      { id: 'before' },
      { event: { kind: 'round', session: { sessionId, title: '执行员', status: 'interrupted' } } },
      { id: 'after', sessions: [{ sessionId, title: '执行员返工', status: 'running' }] },
    ])
    expect(messages[0].sessions).toBeUndefined()
  })

  // Source: thread activity and system timeline redesign spec, section 5.2. Some older boards kept only one Worker ref.
  it('recovers historical continuations from the transcript chain and keeps one session', async () => {
    const { key } = await call('ticket.create', { title: 'Resume the caption', project: 'sample' })
    await claim(key)
    const sessionId = `router-${todo}-1`
    const start = Date.now()
    const at = (seconds: number) => new Date(start + seconds * 1000).toISOString()
    const known = { runId: `${sessionId}-r2`, createdAt: at(60), origin: { by: 'ticket-bot' as const, turns: ['recorded'] } }
    TicketBoard.run(workspace, false, board => board.addSession(key, { sessionId, kind: 'router-worker', model: 'fixture/worker',
      status: 'completed', continuation: known }, 'router'))
    for (const [resume, seconds] of [[0, 0], [1, 30], [2, 60], [3, 80]]) {
      const resultFile = workerFiles(key, todo, 1, resume).result_file
      const copy = workerEventsCopy(key, todo, 1, resume)
      await mkdir(join(copy, '..'), { recursive: true })
      // Canonical run.started events across resumed runs keep one logical transcript chain.
      await writeFile(copy, `${JSON.stringify({ v: 1, type: 'run.started', runId: resume ? `${sessionId}-r${resume}` : sessionId, attempt: 0, ts: start + seconds * 1000, sessionHandle: 'pi-export' })}\n`)
      await writeFile(resultFile, JSON.stringify({ run_id: resume ? `${sessionId}-r${resume}` : sessionId, started_at: at(seconds) }))
    }
    await journal(key, [
      { id: 'before', role: 'assistant', text: '检查初始输出。', createdAt: at(20) },
      { id: 'after', role: 'assistant', text: '正在返工。', createdAt: at(40) },
      { id: 'unrelated', role: 'assistant', text: '检查相关资料。', createdAt: at(65) },
      { id: 'recorded-reply', role: 'assistant', text: '我让 Worker 继续修复。', createdAt: at(70) },
    ])
    const boardFile = join(workspace, 'tickets', `${key}.json`)
    const before = await readFile(boardFile, 'utf8')
    const card = { sessionId, title: '执行员返工', status: 'completed' }
    expect((await thread(key)).filter(message => message.sessions?.length)).toMatchObject([
      { id: 'after', sessions: [card] },
      { id: 'recorded-reply', sessions: [card] },
      { id: `session:${sessionId}-r3`, authorId: 'ticket-bot', text: '', createdAt: at(80), sessions: [card] },
    ])
    expect(await call('ticket.session.list', { key })).toMatchObject([{ sessionId, continuations: [known] }])
    expect(await readFile(boardFile, 'utf8')).toBe(before)
    const transcript = await call('ticket.session.events', { key, sessionId })
    expect(transcript.events).toHaveLength(4)
    expect(await call('ticket.session.events', { key, sessionId: `${sessionId}-r3` })).toEqual(transcript)
  })

  it('freezes earlier rounds and times each rework continuation from its own start without counting idle wait', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const t0 = Date.parse('2026-12-28T03:28:00.000Z')
    const round1Duration = (37 * 60 + 7) * 1000
    const t1 = t0 + round1Duration // 37m 7s
    const t2 = t1 + (4 * 60 + 42) * 60_000 + 53_000 // ~4h 43m idle gap
    const rework1RunningNow = t2 + 60_000 // 1m into rework 1
    const t3 = t2 + 10 * 60_000 // 10m rework 1 total
    const t4 = t3 + 3 * 3600_000 // 3h idle gap
    const rework2RunningNow = t4 + 2 * 60_000 // 2m into rework 2

    vi.setSystemTime(t0)
    const { key } = await call('ticket.create', { title: 'Multi-round rework timing', project: 'sample' })
    await claim(key)
    const sessionId = `router-${todo}-1`
    TicketBoard.run(workspace, false, board => board.addSession(key, {
      sessionId, kind: 'router-worker', model: 'fixture/worker-v1', origin: { by: 'router' },
    }, 'router'))

    vi.setSystemTime(t1)
    TicketBoard.run(workspace, false, board => board.updateSession(key, {
      sessionId, status: 'completed', model: 'fixture/worker-v1',
    }, 'router'))

    vi.setSystemTime(t2)
    const rework1 = { runId: `${sessionId}-r1`, createdAt: new Date(t2).toISOString(), origin: { by: 'ticket-bot' as const, turns: ['turn-rework-1'] } }
    TicketBoard.run(workspace, false, board => board.updateSession(key, {
      sessionId, status: 'running', model: 'fixture/worker-v2', continuation: rework1,
    }, 'router'))
    await journal(key, [{ id: 'turn-rework-1-reply', role: 'assistant', text: '请按评审意见返工。', createdAt: rework1.createdAt }])

    // 1 minute into rework 1: round 1 stays frozen at completed + 37m 7s; rework 1 ticks from t2 (1m).
    vi.setSystemTime(rework1RunningNow)
    const linksDuringRework1 = (await thread(key)).flatMap(message => message.event?.kind === 'round' ? [message.event.session] : message.sessions ?? [])
    expect(linksDuringRework1).toEqual([
      { sessionId, title: '执行员', status: 'completed', model: 'fixture/worker-v1', createdAt: new Date(t0).toISOString(), elapsedMs: round1Duration },
      { sessionId, title: '执行员返工', status: 'running', model: 'fixture/worker-v2', createdAt: new Date(t2).toISOString(), elapsedMs: 60_000 },
    ])
    const summaryDuringRework1 = await call('ticket.session.list', { key })
    expect(summaryDuringRework1).toMatchObject([{
      sessionId,
      status: 'running',
      initialStatus: 'completed',
      initialUpdatedAt: new Date(t1).toISOString(),
      initialModel: 'fixture/worker-v1',
      activeStartedAt: new Date(t2).toISOString(),
      priorElapsedMs: round1Duration,
    }])
    expect(summaryDuringRework1[0]).not.toHaveProperty('elapsedMs')

    // Complete rework 1 at t3, wait 3h, start rework 2 at t4.
    vi.setSystemTime(t3)
    TicketBoard.run(workspace, false, board => board.updateSession(key, {
      sessionId, status: 'completed', model: 'fixture/worker-v2',
    }, 'router'))
    // Idempotent update must not shift frozen completion timestamps.
    vi.setSystemTime(t3 + 30_000)
    TicketBoard.run(workspace, false, board => board.updateSession(key, {
      sessionId, status: 'completed', model: 'fixture/worker-v2',
    }, 'router'))

    vi.setSystemTime(t4)
    const rework2 = { runId: `${sessionId}-r2`, createdAt: new Date(t4).toISOString(), origin: { by: 'ticket-bot' as const, turns: ['turn-rework-2'] } }
    TicketBoard.run(workspace, false, board => board.updateSession(key, {
      sessionId, status: 'running', model: 'fixture/worker-v2', continuation: rework2,
    }, 'router'))
    await journal(key, [{ id: 'turn-rework-2-reply', role: 'assistant', text: '再补充一处边界处理。', createdAt: rework2.createdAt }])

    vi.setSystemTime(rework2RunningNow)
    const linksDuringRework2 = (await thread(key)).flatMap(message => message.event?.kind === 'round' ? [message.event.session] : message.sessions ?? [])
    expect(linksDuringRework2).toEqual([
      { sessionId, title: '执行员', status: 'completed', model: 'fixture/worker-v1', createdAt: new Date(t0).toISOString(), elapsedMs: round1Duration },
      { sessionId, title: '执行员返工', status: 'completed', model: 'fixture/worker-v2', createdAt: new Date(t2).toISOString(), elapsedMs: 10 * 60_000 },
      { sessionId, title: '执行员返工', status: 'running', model: 'fixture/worker-v2', createdAt: new Date(t4).toISOString(), elapsedMs: 2 * 60_000 },
    ])
    const summaryDuringRework2 = await call('ticket.session.list', { key })
    expect(summaryDuringRework2).toMatchObject([{
      sessionId,
      status: 'running',
      activeStartedAt: new Date(t4).toISOString(),
      priorElapsedMs: round1Duration + 10 * 60_000,
    }])
  })

  it('keeps legacy multi-round sessions without frozen fields from reverting round 1 to running or inflating elapsed time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const t0 = Date.parse('2026-12-28T03:28:00.000Z')
    const t1 = t0 + (37 * 60 + 7) * 1000
    const t2 = t0 + (5 * 60 + 20) * 60_000
    const now = t2 + 60_000
    vi.setSystemTime(now)

    const { key } = await call('ticket.create', { title: 'Legacy continuation record', project: 'sample' })
    await claim(key)
    const sessionId = `router-${todo}-1`
    TicketBoard.run(workspace, false, board => board.addSession(key, {
      sessionId, kind: 'router-worker', model: 'fixture/worker', origin: { by: 'router' },
    }, 'router'))

    // Simulate a legacy board JSON written before per-round status/updatedAt fields existed.
    const boardFile = join(workspace, 'tickets', `${key}.json`)
    const stored = JSON.parse(await readFile(boardFile, 'utf8'))
    stored.sessions = [{
      sessionId,
      kind: 'router-worker',
      model: 'fixture/worker',
      status: 'running',
      origin: { by: 'router' },
      createdAt: new Date(t0).toISOString(),
      updatedAt: new Date(t2).toISOString(),
      continuations: [{ runId: `${sessionId}-r1`, createdAt: new Date(t2).toISOString(), origin: { by: 'ticket-bot', turns: ['legacy-turn'] } }],
    }]
    await writeFile(boardFile, JSON.stringify(stored))
    await TicketBoard.invalidateSnapshot(workspace)
    await journal(key, [{ id: 'legacy-turn-reply', role: 'assistant', text: '继续修复。', createdAt: new Date(t2).toISOString() }])

    // Without run result files on disk: round 1 stays completed (no bogus 5h elapsed); rework ticks at 1m from t2.
    const linksWithoutFiles = (await thread(key)).flatMap(message => message.event?.kind === 'round' ? [message.event.session] : message.sessions ?? [])
    expect(linksWithoutFiles).toEqual([
      { sessionId, title: '执行员', status: 'completed', model: 'fixture/worker', createdAt: new Date(t0).toISOString() },
      { sessionId, title: '执行员返工', status: 'running', model: 'fixture/worker', createdAt: new Date(t2).toISOString(), elapsedMs: 60_000 },
    ])
    const summaryWithoutFiles = await call('ticket.session.list', { key })
    expect(summaryWithoutFiles).toMatchObject([{ sessionId, status: 'running', activeStartedAt: new Date(t2).toISOString() }])
    expect(summaryWithoutFiles[0]).not.toHaveProperty('priorElapsedMs')

    // With run 0 result_file on disk: both thread and session summary recover round 1's exact 37m 7s duration.
    const run0Result = workerFiles(key, todo, 1, 0).result_file
    await mkdir(join(run0Result, '..'), { recursive: true })
    await writeFile(run0Result, JSON.stringify({
      run_id: sessionId,
      started_at: new Date(t0).toISOString(),
      finished_at: new Date(t1).toISOString(),
      exit_code: 0,
    }))
    const linksWithFiles = (await thread(key)).flatMap(message => message.event?.kind === 'round' ? [message.event.session] : message.sessions ?? [])
    expect(linksWithFiles).toEqual([
      { sessionId, title: '执行员', status: 'completed', model: 'fixture/worker', createdAt: new Date(t0).toISOString(), elapsedMs: t1 - t0 },
      { sessionId, title: '执行员返工', status: 'running', model: 'fixture/worker', createdAt: new Date(t2).toISOString(), elapsedMs: 60_000 },
    ])
    expect(await call('ticket.session.list', { key })).toMatchObject([{
      sessionId,
      status: 'running',
      activeStartedAt: new Date(t2).toISOString(),
      priorElapsedMs: t1 - t0,
    }])
  })

  // Source: unified durable session view spec, section 2.2.
  it('calls a session that stopped without completing unfinished, never interrupted', async () => {
    const { key } = await call('ticket.create', { title: 'Stopped session', project: 'sample' })
    await claim(key)
    TicketBoard.run(workspace, false, board => {
      board.addSession(key, { sessionId: 'manual-1', kind: 'manual', model: 'fixture/model' }, 'local')
      board.updateSession(key, { sessionId: 'manual-1', status: 'interrupted' }, 'session')
    })
    const messages = await thread(key)
    expect(messages.find(message => message.event?.kind === 'session')).toMatchObject({ text: '开启工作会话',
      event: { kind: 'session', session: { sessionId: 'manual-1', title: '工作会话', status: 'interrupted' } } })
    expect(JSON.stringify(messages)).not.toMatch(/中断|守护进程/)
  })

  it('maps retired repair reports to one folded system line and keeps older journal roles', async () => {
    const { key } = await call('ticket.create', { title: 'Repair the export' })
    await journal(key, [
      { id: 'old-user', role: 'user', text: '交付检查为什么失败？', createdAt: '2026-01-01T00:00:00Z' },
      { id: 'repair-1a2b3c4d-1-1', role: 'assistant', createdAt: '2026-01-01T00:01:00Z', text: 'Auto-repair 1/3 · failed_spec_tests\n3 repair attempts exhausted. The test exited 1.\n' + 'detail line\n'.repeat(200) },
      { id: 'old-progress', role: 'assistant', text: '合入遇到冲突，正在修复并复测。冲突文件：apps/a.ts、apps/b.ts', createdAt: '2026-01-01T00:02:00Z' },
      { id: 'old-reply', role: 'assistant', text: '已重新运行测试。', createdAt: '2026-01-01T00:03:00Z' },
      { id: 'old-project', role: 'user', author: '#sample', text: '项目 Bot 来信：请确认交付目标。', createdAt: '2026-01-01T00:04:00Z' },
      { id: 'old-chief', role: 'user', author: 'chief', text: '记得同步频道。', createdAt: '2026-01-01T00:05:00Z' },
      { id: 'old-system', role: 'system', text: '工作树已回收。', createdAt: '2026-01-01T00:06:00Z' },
      { id: 'legacy-decision', role: 'assistant', text: '**验收报告**', createdAt: '2026-01-01T00:06:30Z' },
    ])
    expect(await thread(key)).toEqual([
      expect.objectContaining({ id: 'old-user', authorId: 'user', authorKind: 'user', text: '交付检查为什么失败？' }),
      expect.objectContaining({ id: 'repair-1a2b3c4d-1-1', authorId: 'system', authorKind: 'system', text: '历史自动修复记录（已折叠）',
        event: { kind: 'archived', summary: expect.stringContaining('3 repair attempts exhausted.') } }),
      expect.objectContaining({ id: 'old-progress', authorKind: 'system', text: '历史自动修复记录（已折叠）', event: { kind: 'archived', summary: expect.stringContaining('冲突文件：apps/a.ts') } }),
      expect.objectContaining({ id: 'old-reply', authorId: 'ticket-bot', authorKind: 'bot', authorName: '单据助手', text: '已重新运行测试。' }),
      expect.objectContaining({ id: 'old-project', authorId: '#sample', authorKind: 'bot', authorName: '#sample', text: '项目 Bot 来信：请确认交付目标。' }),
      expect.objectContaining({ id: 'old-chief', authorId: 'chief', authorKind: 'bot', authorName: 'chief' }),
      expect.objectContaining({ id: 'old-system', authorKind: 'system', event: { kind: 'notice', summary: '工作树已回收。' } }),
    ])
  })

  it('turns a retained branch into a system event', async () => {
    const task = await call('ticket.create', { title: 'Export without merge', project: 'sample' })
    await claim(task.key)
    TicketBoard.run(workspace, false, board => board.recordRetainedBranch(task.key, `wrenyard/${todo}`))
    const taskFeed = await thread(task.key)
    expect(taskFeed.map(message => message.event?.kind)).toEqual(['status', 'worktree'])
    expect(taskFeed[1]).toMatchObject({ authorKind: 'system', text: '工作树已回收，未合入的分支 `wrenyard/1a2b3c4d` 保留',
      event: { kind: 'worktree', action: 'removed', branch: 'wrenyard/1a2b3c4d', kept: true } })
  })

  it('keeps transition system lines concise without duplicating rework comment prose', async () => {
    const task = await call('ticket.create', { title: 'Keep status lines concise', project: 'sample' })
    await claim(task.key)
    const brief = '请按评论要求移除重复说明文本，并把状态条移到输入框上方。'
    TicketBoard.run(workspace, false, board => {
      board.queueRework(task.key, brief, 'bot:sample-bot')
      board.comment(task.key, '已按照评论要求安排返工。', 'bot:sample-bot')
    })
    const feed = await thread(task.key)
    const transitions = feed.filter(message => message.event?.kind === 'status')
    expect(transitions.map(message => message.text)).toEqual(['状态：待处理 → 进行中', '状态：进行中 → 待处理'])
    expect(transitions[1].event).toEqual({ kind: 'status', from: 'in_progress', to: 'todo' })
    const comments = feed.filter(message => message.id.startsWith('comment:'))
    expect(comments).toMatchObject([
      { authorId: '#sample', text: brief },
      { authorId: '#sample', text: '已按照评论要求安排返工。' },
    ])
  })
})

function gitCommit(subject: string) {
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', subject], { cwd: checkout })
}
