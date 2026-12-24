import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { acquireBoardLockAsync } from '../lib/core/ticket/persistence.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { ticketChannelKernel } from './ticket-pi-sandbox.ts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

// Source: Decision-first ticket and inbox spec, section 4.3 (INS_1a–INS_1e).
// Only Pi is scripted. Every tool request uses the real daemon tool listener.
const model = String.raw`
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
const root = process.env.INSTRUCT_FIXTURE
const prompt = process.argv.at(-1)
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
async function tool(name, args = {}) {
  const response = await fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST',
    headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id: name, name, arguments: JSON.stringify(args) }) })
  const text = await response.text()
  appendFileSync(join(root, 'tools.jsonl'), JSON.stringify({ name, status: response.status, text }) + '\n')
  return response
}
const batch = prompt.startsWith('[ticket-trigger-batch ') ? JSON.parse(prompt.split('\n')[1]) : undefined
const instruction = batch?.triggers.find(trigger => trigger.instruction)?.instruction
if (instruction) {
  while (existsSync(join(root, 'hold'))) await setTimeout(20)
  const { kind, text } = instruction
  if (kind === 'approve') await tool('ticket_deliver')
  else if (kind === 'rework') await tool('ticket_rework', { brief: text })
} else if (batch?.triggers.some(trigger => trigger.kind === 'gate.failed')) {
  const context = batch.triggers.find(trigger => trigger.kind === 'gate.failed')
  if (context.failure.code === 'git_failed') {
    writeFileSync(join(root, 'gate-failure.json'), JSON.stringify(context.failure))
  } else {
    if (!(context.failure.conflicts ?? []).includes('change.txt') && context.failure.code === 'integration_conflict') {
      throw new Error('The conflict file was missing from the gate trigger.')
    }
    const repair = context.failure.code === 'integration_ci_failed' ? 'Repair the gate regression' : 'Resolve the rebase conflict'
    if (!(await tool('pi_session', { op: 'resume', prompt: repair + ', verify and commit the result.' })).ok) throw new Error('Could not continue the Worker.')
  }
} else if (batch?.triggers.some(trigger => trigger.kind === 'worker.finished')) {
  const review = { whatChanged: 'Updated the fixture', whatVerified: 'Ran its gate', reason: 'Confirm intended text' }
  if (!(await tool('message', { to: '#sample', text: review.reason, review, category: 'product_decision' })).ok) throw new Error('Could not record the review.')
} else if (batch?.triggers.some(trigger => trigger.kind === 'human.message')) {
  if ((await tool('ticket_deliver')).ok) throw new Error('Delivery leaked into an ordinary turn.')
} else if (process.env.WRENYARD_BOT_TOOL_URL) {
  // The project Owner can discuss the request independently of the ticket Bot.
} else if (prompt.includes('Repair the gate regression')) {
  git('rebase', 'rsi')
  writeFileSync('change.txt', 'compatible ticket\n')
  git('commit', '-am', 'fix: pass the upstream gate')
} else if (prompt.includes('Resolve the rebase conflict')) {
  try { git('rebase', 'rsi') } catch {
    if (!git('diff', '--name-only', '--diff-filter=U').includes('change.txt')) throw new Error('Expected a real Git conflict.')
    writeFileSync('change.txt', 'upstream and ticket\n')
    git('add', 'change.txt')
    // An inherited GIT_EDITOR overrides even an explicit core.editor.
    process.env.GIT_EDITOR = 'true'
    git('rebase', '--continue')
  }
} else {
  writeFileSync('change.txt', 'ticket\n')
  git('add', 'change.txt')
  git('commit', '-m', 'feat: update fixture')
}
const answer = batch?.triggers.some(trigger => trigger.kind === 'worker.finished') ? '' : 'Turn finished.'
for (const event of [{ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: answer }], stopReason: 'stop' } },
  { type: 'agent_end', messages: [] }]) console.log(JSON.stringify(event))
`

let root: string
let checkout: string
let remote: string
let workspace: string
let channelId: string
let ownerBotId: string
let service: TicketRouterService
let runtime: PiRuntimeService
let rpc: RpcRouter
let stopKernel: () => Promise<void>
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const main = () => git(checkout, 'rev-parse', 'refs/heads/rsi')
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const tick = () => call('router.tick', { project: 'sample' })
const ticket = (key: string) => call('ticket.get', { key })
const thread = async (key: string) => (await call('ticket.chat.list', { key })).messages
/** What people and the ticket Bot said; system events, run cards and channel decision cards are left out. */
const speech = async (key: string) => (await thread(key)).filter(message => message.authorKind !== 'system')
const approve = (key: string) => call('ticket.instruct', { key, kind: 'approve' })
/** The project channel Bot carries out the answer it received. */
const approveAsOwner = (key: string) => rpc.invoke('ticket.instruct', { key, kind: 'approve', text: '按已验收的范围合入本地主干。' }, { actor: `bot:${ownerBotId}` })
const poll = { timeout: 20_000, interval: 50 }
const waitForApproval = () => writeFileSync(join(root, 'hold'), '')
const releaseApproval = () => rmSync(join(root, 'hold'), { force: true })
const toolCalls = () => readFileSync(join(root, 'tools.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ticket-instruct-'))
  checkout = join(root, 'Users', 'fixture-user', 'fixture-host', 'checkout')
  workspace = join(root, 'workspace')
  remote = join(root, 'origin.git')
  const project = join(workspace, 'projects', 'sample')
  const state = join(root, 'state')
  mkdirSync(project, { recursive: true })
  git(root, 'init', '-q', '-b', 'rsi', checkout)
  git(checkout, 'config', 'user.name', 'Test')
  git(checkout, 'config', 'user.email', 'noreply@github.com')
  writeFileSync(join(checkout, 'change.txt'), 'base\n')
  git(checkout, 'add', 'change.txt')
  git(checkout, 'commit', '-qm', 'chore: initialize fixture')
  git(root, 'clone', '--bare', checkout, remote)
  git(checkout, 'remote', 'add', 'origin', remote)
  writeFileSync(join(project, 'sample.fmproj'), JSON.stringify({ name: 'sample', description: 'Approval fixture',
    hosts: { [hostname()]: checkout }, git: { remote, default_branch: 'rsi' } }))
  const executable = join(root, 'model.mjs')
  writeFileSync(executable, `#!${process.execPath}\n${model}`, { mode: 0o755 })
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'stub/model', reasoningEffort: 'low' } } }, { configDir: workspace })
  runtime = new PiRuntimeService({ readConfig, env: { ...process.env, INSTRUCT_FIXTURE: root }, resolveExecutable: async () => executable })
  const channels = new ChannelStore({ workspaceRoot: workspace, stateRoot: state })
  await channels.reconcileProjectChannels(['sample'])
  const channel = (await channels.getChannelByRootProject('sample'))!
  channelId = channel.id
  ownerBotId = channel.ownerBotId
  const bridge = new ChannelTicketBridge(workspace, channels, error => { throw error })
  service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime, bridge)
  rpc = new RpcRouter()
  registerChannelHandlers(rpc, channels, bridge)
  const kernel = await ticketChannelKernel(service, channels, rpc, runtime, readConfig, state, 'sample')
  stopKernel = kernel.stop
  registerTicketHandlers(rpc, service, runtime, readConfig, kernel.deliverMessage)
})
afterEach(async () => {
  releaseApproval()
  await stopKernel?.()
  await service?.stop()
  await runtime?.shutdown()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function awaitingReview() {
  const { key } = await call('ticket.create', { title: 'Update fixture text', description: 'Record the ticket text.', project: 'sample',
    spec_tests: [{ feature: 'Fixture', rule: 'text', example: 'Preserve the ticket text', kind: 'example',
      status: 'pending', command: 'grep -q ticket change.txt && (! test -e upstream-gate || grep -q compatible change.txt) && git rev-parse HEAD' }] })
  await expect.poll(async () => {
    await tick()
    return ticket(key)
  }, poll).toMatchObject({ status: 'in_progress', meta: { review_summary: { decisionNeeded: true } }, spec_summary: { pending: 1 } })
  await call('channel.card.post', { channelId, authorKind: 'bot', authorId: ownerBotId,
    card: { kind: 'decision', ticketKey: key, decisionId: 'review', prompt: 'Approve the text?',
      options: [{ id: 'approve', label: '批准合入' }] } })
  const reviewing = await ticket(key)
  expect(reviewing).toMatchObject({ needsHumanDecision: true, delivery_target: { branch: 'rsi', push: false, isDefault: true } })
  const todo = await call('ticket.runtime.get', { id: reviewing.meta!.todo_id! })
  return { key, todo, decision: reviewing.decisionCard! }
}

async function expectDelivery(key: string, worktree: string, remoteBefore: string) {
  await expect.poll(() => ticket(key), poll).toMatchObject({ status: 'done', meta: { merged_branch: 'rsi', pushed: false, worktree_id: null } })
  const delivered = await ticket(key)
  const commit = delivered.meta!.commit!
  expect(commit).toMatch(/^[a-f0-9]{40}$/)
  expect(main()).toBe(commit)
  expect(git(remote, 'rev-parse', 'refs/heads/rsi')).toBe(remoteBefore)
  expect(existsSync(worktree)).toBe(false)
  expect((await call('router.status', {})).slots).toEqual([])
  await expect.poll(() => thread(key), poll).toEqual(expect.arrayContaining([
    expect.objectContaining({ authorKind: 'system', event: { kind: 'merged', target: `rsi@${commit.slice(0, 7)}` } }),
  ]))
  expect((await thread(key)).some(message => message.authorKind === 'user' || message.authorId === '#sample')).toBe(true)
  return delivered
}

describe('Human instructions and ticket delivery', () => {
  it('INS_1a delivers to the local CI branch after the Bot receives approval', async () => {
    const { key, todo } = await awaitingReview()
    const before = main()
    waitForApproval()
    expect(await approve(key)).toMatchObject({ status: 'in_progress', meta: {
      pending_instruction: { kind: 'approve', candidate_commit: todo.candidate_commit }, human_approval: { intent_hash: expect.any(String) },
    } })
    expect(main()).toBe(before)
    expect(await speech(key)).toMatchObject([{ authorKind: 'bot', text: expect.stringContaining('验收报告') }, { authorKind: 'user', text: '批准交付' }])
    releaseApproval()
    const delivered = await expectDelivery(key, todo.worktree_path!, before)
    expect(delivered.meta?.commit).toBe(todo.candidate_commit)
    await expect.poll(() => toolCalls().filter(call => call.name === 'ticket_deliver'), poll).toMatchObject([{ status: 200 }])
  }, 30_000)

  // Source: Decision-first ticket and inbox spec, section 4.2 (ticket_deliver): a transient deferral keeps the approval in
  // effect. The result names the reason, nobody has to approve again, and a later poll completes the delivery.
  it('INS_1f keeps the approval in effect across a transient delivery deferral and completes it on a later poll', async () => {
    const { key, todo } = await awaitingReview()
    const before = main()
    // The delivery rebases and runs the spec tests under the Router command lease.
    writeFileSync(join(checkout, 'upstream.txt'), 'upstream\n')
    git(checkout, 'add', 'upstream.txt')
    git(checkout, 'commit', '-qm', 'feat: advance upstream')
    const upstream = main()
    let sequence = 0
    const delay = (p99Ms: number) => service.engine.budget.observeEventLoop({ sequence: ++sequence,
      sampledAt: performance.now(), count: 10, p99Ms, maxMs: p99Ms, elapsedMs: 5_000, lagMs: 0 })
    // Another delivery holds the lane. Event-loop delay closes admission to new work throughout, but not to this delivery.
    const held = service.engine.budget.tryAcquire('bash', { class: 'router', flow: 'exit' })!
    delay(210)
    delay(210)
    waitForApproval()
    await approve(key)
    releaseApproval()
    const deliverCalls = () => existsSync(join(root, 'tools.jsonl')) ? toolCalls().filter(item => item.name === 'ticket_deliver') : []
    await expect.poll(() => deliverCalls().length, poll).toBe(1)
    const [call] = deliverCalls()
    expect(call).toMatchObject({ status: 200 })
    expect(JSON.parse(call.text)).toMatchObject({ status: 'delivery_deferred', code: 'acceptance_busy',
      reason: 'Router acceptance capacity is temporarily unavailable.', auto_retry: true, note: expect.stringContaining('approve again') })
    // The Bot turn ends with the approval still pending instead of returning the ticket to the human.
    await expect.poll(() => service.chat?.isActive(key), poll).toBe(false)
    expect(await ticket(key)).toMatchObject({ status: 'in_progress',
      meta: { pending_instruction: { kind: 'approve' }, human_approval: { intent_hash: expect.any(String) } } })
    expect((await thread(key)).some(message => message.text.includes('请重试'))).toBe(false)
    expect(main()).toBe(upstream)
    expect(existsSync(todo.worktree_path!)).toBe(true)
    await tick()
    expect(main()).toBe(upstream)
    expect((await ticket(key)).meta?.last_failure).toBeUndefined()
    held.release()
    await expect.poll(async () => {
      try { await tick() } catch (error) {
        if ((error as { data?: { code?: string } }).data?.code !== 'board_locked') throw error
      }
      return (await ticket(key)).status
    }, poll).toBe('done')
    const delivered = await expectDelivery(key, todo.worktree_path!, before)
    expect(git(checkout, 'rev-parse', 'HEAD^')).toBe(upstream)
    expect(readFileSync(join(checkout, 'change.txt'), 'utf8')).toBe('ticket\n')
    expect(deliverCalls()).toHaveLength(1)
    expect((await thread(key)).filter(message => message.authorKind === 'user' || message.authorId === '#sample')).toHaveLength(1)
  }, 30_000)

  it('keeps approval and the candidate while the Router backs off on a busy Git lock', async () => {
    const { key, todo } = await awaitingReview()
    const before = main()
    const lock = join(checkout, '.git', 'index.lock')
    writeFileSync(lock, '')
    await approve(key)

    const failure = { code: 'git_failed', detail: 'Git preflight failed. A Git lock is already held.' }
    await expect.poll(() => call('ticket.runtime.get', { id: todo.id }), poll).toMatchObject({ infra_retry: { ...failure, attempts: 1 } })
    const waiting = await ticket(key)
    expect(waiting).toMatchObject({ status: 'in_progress', meta: { candidate_commit: todo.candidate_commit, pending_instruction: { kind: 'approve' } } })
    expect(waiting.meta?.last_failure).toBeUndefined()
    expect(waiting.meta?.worker_rounds ?? 0).toBe(0)
    expect(waiting.history).toContainEqual(expect.objectContaining({ field: 'delivery_failure', summary: `${failure.code}: ${failure.detail}` }))
    expect(existsSync(join(root, 'gate-failure.json'))).toBe(false)
    expect(main()).toBe(before)
    expect(git(todo.worktree_path!, 'rev-parse', 'HEAD')).toBe(todo.candidate_commit)
    expect(existsSync(lock)).toBe(true)
  }, 30_000)

  // Source: Compact inline channel decision card spec, December approval revision, amended by the branch
  // delivery automation spec (section B): an integration failure retires the approval that covered the
  // candidate which failed, so the repaired candidate is reviewed again and needs a fresh approval.
  it('INS_1b delivers a channel approval across a real rebase conflict after a fresh review and approval', async () => {
    const { key, todo, decision } = await awaitingReview()
    const before = main()
    writeFileSync(join(checkout, 'change.txt'), 'upstream\n')
    git(checkout, 'commit', '-qam', 'feat: update upstream text')
    const upstream = main()
    const release = await acquireBoardLockAsync(join(workspace, 'tickets'), true)
    // The answer belongs to the channel alone, so a held board does not delay it.
    try {
      await call('channel.card.action', { channelId, messageId: decision.messageId, action: 'resolve_decision', optionId: 'approve' })
    } finally {
      await release()
    }
    expect(await ticket(key)).toMatchObject({ status: 'in_progress' })
    await approveAsOwner(key)
    // The conflict retires the first approval and sends the conflict files to the Bot.
    await expect.poll(async () => {
      await tick()
      return ticket(key)
    }, poll).toMatchObject({ status: 'in_progress', meta: { integration_failure: { code: 'integration_conflict', conflicts: ['change.txt'] } } })
    const failed = await ticket(key)
    expect(failed.meta).not.toHaveProperty('human_approval')
    expect(failed.meta).not.toHaveProperty('pending_instruction')
    expect(failed.meta?.review_required).toBe(true)
    // The Worker repairs and the repaired candidate is reviewed again as a new decision.
    await expect.poll(async () => {
      await tick()
      const current = await ticket(key)
      return current.status === 'in_progress' && current.meta?.review_summary?.decisionNeeded ? current.meta.review_summary.candidate_commit : undefined
    }, poll).toEqual(expect.stringMatching(/^[a-f0-9]{40}$/))
    const reviewed = await ticket(key)
    expect(reviewed.meta!.review_summary!.candidate_commit).not.toBe(todo.candidate_commit)
    expect(reviewed.meta).not.toHaveProperty('review_required')
    expect(reviewed.meta).not.toHaveProperty('human_approval')
    expect(reviewed.meta).not.toHaveProperty('pending_instruction')
    expect(main()).toBe(upstream)
    // The old approval must not deliver the repaired candidate; only a new one does.
    await approve(key)
    await expect.poll(async () => {
      const current = await ticket(key)
      expect(current.status).not.toBe('blocked')
      expect(current.needsHumanDecision).toBeFalsy()
      if (current.status !== 'done') await tick()
      return (await ticket(key)).status
    }, poll).toBe('done')
    const delivered = await expectDelivery(key, todo.worktree_path!, before)
    expect(git(checkout, 'rev-parse', 'HEAD^')).toBe(upstream)
    expect(readFileSync(join(checkout, 'change.txt'), 'utf8')).toBe('upstream and ticket\n')
    expect(delivered.meta!.ci_runs?.at(-1)).toMatchObject({ commit: delivered.meta!.commit, items: [{ source: 'ticket', status: 'passed' }] })
    expect(delivered.history.some(entry => entry.to_status === 'blocked')).toBe(false)
    expect(delivered.meta?.candidate_commit).toBe(reviewed.meta!.review_summary!.candidate_commit)
    expect(toolCalls().filter(call => call.name === 'ticket_deliver')).toMatchObject([
      { status: 200, text: expect.stringContaining('change.txt') }, { status: 200, text: expect.stringContaining('"status":"done"') },
    ])
    expect((await thread(key)).filter(message => message.authorKind === 'user' || message.authorId === '#sample')).toHaveLength(2)
  }, 40_000)

  it('INS_1b repairs a failed spec test introduced by a clean rebase', async () => {
    const { key, todo } = await awaitingReview()
    const before = main()
    writeFileSync(join(checkout, 'upstream-gate'), 'require compatibility\n')
    git(checkout, 'add', 'upstream-gate')
    git(checkout, 'commit', '-qm', 'test: add upstream gate')
    const upstream = main()
    await approve(key)
    // The gate failure retires the approval; the Worker repairs the candidate before it is reviewed again.
    await expect.poll(async () => {
      await tick()
      return ticket(key)
    }, poll).toMatchObject({ status: 'in_progress', meta: { integration_failure: { code: 'integration_ci_failed' } } })
    const failed = await ticket(key)
    expect(failed.meta).not.toHaveProperty('human_approval')
    expect(failed.meta).not.toHaveProperty('pending_instruction')
    await expect.poll(async () => {
      await tick()
      const current = await ticket(key)
      return current.status === 'in_progress' && current.meta?.review_summary?.decisionNeeded ? current.meta.review_summary.candidate_commit : undefined
    }, poll).toEqual(expect.stringMatching(/^[a-f0-9]{40}$/))
    const reviewed = await ticket(key)
    expect(reviewed.meta).not.toHaveProperty('human_approval')
    expect(reviewed.meta!.review_summary!.candidate_commit).not.toBe(todo.candidate_commit)
    await approve(key)
    await expect.poll(async () => {
      const current = await ticket(key)
      expect(current.status).not.toBe('blocked')
      expect(current.needsHumanDecision).toBeFalsy()
      if (current.status !== 'done') await tick()
      return (await ticket(key)).status
    }, poll).toBe('done')
    const delivered = await expectDelivery(key, todo.worktree_path!, before)
    expect(git(checkout, 'merge-base', upstream, delivered.meta!.commit!)).toBe(upstream)
    expect(readFileSync(join(checkout, 'change.txt'), 'utf8')).toBe('compatible ticket\n')
    expect(delivered.meta!.ci_runs?.at(-1)).toMatchObject({ commit: delivered.meta!.commit, items: [{ source: 'ticket', status: 'passed' }] })
    expect(toolCalls().filter(call => call.name === 'ticket_deliver')).toMatchObject([
      { status: 200, text: expect.stringContaining('integration_ci_failed') }, { status: 200, text: expect.stringContaining('"status":"done"') },
    ])
  }, 40_000)

  it.each([false, true])('INS_1c invalidates approval on a requirements edit (reverted: %s)', async reverted => {
    const { key, todo } = await awaitingReview()
    const before = main()
    waitForApproval()
    await approve(key)
    await call('ticket.update', { key, description: 'Use the revised requirements.' })
    if (reverted) await call('ticket.update', { key, description: 'Record the ticket text.' })
    releaseApproval()
    await expect.poll(() => thread(key), poll).toEqual(expect.arrayContaining([
      expect.objectContaining({ authorKind: 'bot', text: expect.stringContaining('本次批准失效') }),
    ]))
    await expect.poll(async () => { await tick(); return ticket(key) }, poll).toMatchObject({ status: 'in_progress', meta: { review_summary: { decisionNeeded: true }, commit: null } })
    expect(await ticket(key)).not.toHaveProperty('meta.human_approval')
    expect(toolCalls().filter(call => call.name === 'ticket_deliver')).toMatchObject([{ status: 400, text: expect.stringContaining('changed after approval') }])
    expect(main()).toBe(before)
    expect(existsSync(todo.worktree_path!)).toBe(true)
  }, 30_000)

  // Source: Compact inline channel decision card spec, December approval revision.
  it('INS_1d records an answer once and keeps the ticket in review until the project Bot approves it', async () => {
    const { key, todo, decision } = await awaitingReview()
    const before = main()
    waitForApproval()
    const select = { channelId, messageId: decision.messageId, action: 'resolve_decision' as const, optionId: 'approve' }
    const [first, replay] = await Promise.all([call('channel.card.action', select), call('channel.card.action', select)])
    expect(first).toMatchObject({ card: { resolvedOptionId: 'approve' } })
    expect(replay).toEqual(first)
    const feed = await call('channel.message.list', { channelId })
    expect(feed.messages.find(message => message.id === decision.messageId)).toMatchObject({ cards: [first.card] })
    expect((await ticket(key)).meta).not.toHaveProperty('pending_instruction')
    await approveAsOwner(key)
    expect(await ticket(key)).toMatchObject({ status: 'in_progress', blocked_reason: null, meta: {
      pending_instruction: { kind: 'approve', text: '按已验收的范围合入本地主干。', candidate_commit: todo.candidate_commit },
    } })
    expect(await thread(key)).toContainEqual(expect.objectContaining({ authorKind: 'bot', authorId: '#sample', text: '按已验收的范围合入本地主干。' }))
    expect(main()).toBe(before)
    await Promise.all([approve(key), approve(key), approve(key)])
    releaseApproval()
    const delivered = await expectDelivery(key, todo.worktree_path!, before)
    await approve(key)
    expect(delivered.history.filter(entry => entry.instruction)).toHaveLength(1)
    expect(delivered.history.some(entry => entry.to_status === 'blocked')).toBe(false)
    expect((await thread(key)).filter(message => message.authorKind === 'user' || message.authorId === '#sample')).toHaveLength(1)
    expect(git(checkout, 'reflog', 'show', '--format=%H', 'rsi').split('\n')).toEqual([delivered.meta!.commit, before])
    expect(toolCalls().filter(call => call.name === 'ticket_deliver')).toHaveLength(1)
  }, 30_000)

  it('INS_1e rejects an ordinary Bot turn and direct human transitions on a managed review', async () => {
    const { key, todo } = await awaitingReview()
    const before = main()
    await expect(call('ticket.transition', { key, to: 'done' })).rejects.toMatchObject({
      data: { code: 'instruction_required' }, message: expect.stringContaining('ticket.instruct'),
    })
    await expect(rpc.invoke('ticket.instruct', { key, kind: 'approve' }, { actor: 'bot:sample' })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
    await call('ticket.chat.send', { key, message: 'What was verified?' })
    expect(toolCalls().filter(call => call.name === 'ticket_deliver')).toMatchObject([{ status: 400, text: 'Delivery requires current human approval.' }])
    expect(await ticket(key)).toMatchObject({ status: 'in_progress', meta: { commit: null }, needsHumanDecision: true })
    expect(main()).toBe(before)
    expect(existsSync(todo.worktree_path!)).toBe(true)
  }, 30_000)
})
