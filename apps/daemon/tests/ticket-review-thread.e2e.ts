import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import type { WrenyardEvent } from '../lib/events/event-types.mts'
import { eventNotification } from '../lib/server/web-push.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { messageScope, messageTrigger } from '../lib/daemon/services/bot-agents/message-trigger.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { ticketChannelKernel } from './ticket-pi-sandbox.ts'
import { fixedBudget } from './resource-fixtures.ts'
import { reviewClipPath } from './review-clip.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const description = 'Keep the preview caption visible.'
const brief = 'Move the caption above the footer.'
const fullReport = '**验收报告**\n\nAdjusted the preview caption.\n\nVerified the caption in the rendered preview.\n\nCheck its position.'
const media = [
  { name: 'preview.png', source: join(import.meta.dirname, '../../../docs/images/agents.png'), kind: 'screenshot' },
  { name: 'preview.webm', source: reviewClipPath(), kind: 'video' },
] as const
const updatedScreenshot = join(import.meta.dirname, '../../../docs/images/mobile/390x844-dark.png')
const gate = { feature: 'Preview', rule: 'Caption', example: 'The preview contains a caption', kind: 'example', status: 'pending',
  command: 'grep -qx caption preview.txt' } as const

// The model adapter supplies a verdict. Git, the Router, media validation, and RPC handlers run normally.
const model = String.raw`
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
const prompt = process.argv.at(-1)
const evidenceDir = process.env.WRENYARD_EVIDENCE_DIR
const visualWorker = /Repair visual (checks|source|capture) round (\d+)/.exec(prompt)
async function tool(name, args) {
  const response = await fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST',
    headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id: name, name, arguments: JSON.stringify(args) }) })
  const result = await response.text()
  if (!response.ok) throw new Error(result)
  return result
}
const input = prompt.startsWith('[ticket-trigger-batch ') ? JSON.parse(prompt.split('\n')[1]) : undefined
const failure = input?.triggers.find(trigger => trigger.kind === 'gate.failed')?.failure
const sessionDir = process.argv[process.argv.indexOf('--session-dir') + 1]
let title = input?.factPack.sections.ticket?.content.title
if (title) writeFileSync(join(sessionDir, 'previous.json'), JSON.stringify({ title }))
else if (input && (failure || input.triggers.some(trigger => trigger.kind === 'worker.finished'))) {
  title = JSON.parse(await import('node:fs/promises').then(fs => fs.readFile(join(sessionDir, 'previous.json'), 'utf8'))).title
}
if (input?.triggers.some(trigger => trigger.kind === 'ticket.message' && trigger.message.text === 'Repeat only the failed caption gate.')) {
  const state = process.env.WRENYARD_STATE_HOME
  while (!existsSync(join(state, 'allow-caption-ruling'))) await delay(10)
  const result = await tool('pi_session', { op: 'resume', prompt: 'Repeat the formal caption gate on the original commit.', verificationOnly: 'spec_tests' })
    .catch(error => error.message)
  writeFileSync(join(state, 'caption-ruling-result'), result)
} else if (input?.triggers.some(trigger => trigger.instruction?.kind === 'rework')) {
  await tool('ticket_rework', { brief: 'Move the caption above the footer.' })
} else if (failure) {
  const { used, limit } = input.workerRounds
  if (used < limit) await tool('pi_session', { op: 'resume', prompt: 'Repair visual ' + title.split(' ').at(-1) + ' round ' + (used + 1) })
  else await tool('message', { to: '#sample', text: failure.detail })
} else if (input?.triggers.some(trigger => trigger.kind === 'worker.finished')) {
  const summary = { whatChanged: 'Adjusted the preview caption.', whatVerified: 'Verified the caption in the rendered preview.', reason: 'Check its position.' }
  const { evidence } = input.factPack.sections
  const hasEvidence = Boolean(evidence?.content.text)
  const repairing = title.startsWith('Review with media after repair')
  const visual = title.startsWith('Review with media') && (!repairing || input.workerRounds.used >= (title.endsWith('checks') ? 2 : 1))
  if (title === 'Verify a fresh recording' && !hasEvidence) {
    await tool('pi_session', { op: 'resume', prompt: 'Record the complete preview with the caption and footer in view.', verificationOnly: 'media' })
  } else if (title === 'Rerun the preview gate' && input.workerRounds.used === 0) {
    await tool('pi_session', { op: 'resume', prompt: 'Repeat the caption check.', verificationOnly: 'spec_tests' })
  } else if (visual) await tool('message', { to: '#sample', text: summary.reason, review: summary, category: 'product_decision' })
  else await tool('ticket_approve_done', summary)
} else if (process.env.WRENYARD_BOT_TOOL_URL) {
  // Project-channel replies are independent of the ticket verdict.
} else if (visualWorker) {
  const [, scenario, round] = visualWorker
  if (scenario === 'checks' && round === '1') {
    writeFileSync('tests/preview.sh', "grep -qx '<h1>Intermediate</h1>' preview.html\n")
  } else if (scenario === 'checks') {
    writeFileSync('tests/preview.sh', "grep -qx '<h1>Current</h1>' preview.html\n")
  } else if (round === '1') {
    writeFileSync('preview.html', '<h1>Updated</h1>\n')
    writeFileSync('tests/preview.sh', "grep -qx '<h1>Updated</h1>' preview.html\n")
    if (scenario === 'capture') copyFileSync('updated.png', join(evidenceDir, 'updated.png'))
  }
  if (scenario === 'checks' || round === '1') execFileSync('git', ['commit', '-am', 'fix: repair visual candidate'])
} else if (prompt.includes('Review with media after repair')) {
  mkdirSync('tests', { recursive: true })
  writeFileSync('preview.html', '<h1>Current</h1>\n')
  writeFileSync('tests/preview.sh', "grep -qx '<h1>Previous</h1>' preview.html\n")
  copyFileSync('preview.png', join(evidenceDir, 'initial.png'))
  execFileSync('git', ['add', 'preview.html', 'tests/preview.sh'])
  execFileSync('git', ['commit', '-qm', 'feat: add visual preview'])
} else if (prompt.includes('Record the complete preview with the caption and footer in view.')) {
  copyFileSync('preview.webm', join(evidenceDir, 'complete-preview.webm'))
} else if (prompt.includes('Repeat the caption check.')) {
  execFileSync('grep', ['-qx', 'caption', 'preview.txt'])
} else {
  writeFileSync('preview.txt', 'caption\n')
  if (prompt.includes('Review with media')) {
    for (const name of ['preview.png', 'preview.webm']) copyFileSync(name, join(evidenceDir, name))
  }
  execFileSync('git', ['commit', '-am', 'feat: add preview caption'])
}
console.log(JSON.stringify({ type: 'agent_end', messages: [] }))
`

let state: string
let checkout: string
let rpc: RpcRouter
let service: TicketRouterService
let deliverMessage: Awaited<ReturnType<typeof ticketChannelKernel>>['deliverMessage']
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })

beforeEach(async ({ onTestFinished }) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'review-thread-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
  state = join(root, 'state')
  const workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  const project = join(workspace, 'projects', 'sample')
  await mkdir(project, { recursive: true })
  git(root, 'init', '-q', '-b', 'main', checkout)
  git(checkout, 'config', 'user.name', 'Fixture')
  git(checkout, 'config', 'user.email', 'noreply@example.org')
  await writeFile(join(checkout, 'preview.txt'), 'preview\n')
  for (const { source, name } of media) await copyFile(source, join(checkout, name))
  await copyFile(updatedScreenshot, join(checkout, 'updated.png'))
  git(checkout, 'add', '.')
  git(checkout, 'commit', '-qm', 'chore: initialize preview')
  await writeFile(join(project, 'sample.fmproj'), JSON.stringify({ name: 'sample', description: 'Preview fixture',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
  const executable = join(root, 'model.mjs')
  await writeFile(executable, `#!${process.execPath}\n${model}`, { mode: 0o755 })
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'fixture/model', reasoningEffort: 'low' } } }, { configDir: workspace })
  const runtime = new PiRuntimeService({ readConfig: config, resolveExecutable: async () => executable })
  onTestFinished(() => runtime.shutdown())
  service = new TicketRouterService(workspace, config, await fixedBudget(), runtime)
  onTestFinished(() => service.stop())
  rpc = new RpcRouter()
  const channels = new ChannelStore({ workspaceRoot: workspace, stateRoot: state })
  await channels.reconcileProjectChannels(['sample'])
  const kernel = await ticketChannelKernel(service, channels, rpc, runtime, config, state, 'sample')
  deliverMessage = kernel.deliverMessage
  onTestFinished(kernel.stop)
  registerTicketHandlers(rpc, service, runtime, config, kernel.deliverMessage)
})

async function review(title: string, status: 'in_progress' | 'done') {
  const { key } = await call('ticket.create', { title, description, project: 'sample', spec_tests: [gate] })
  await expect.poll(async () => {
    await call('router.tick', { project: 'sample' })
    const ticket = await call('ticket.get', { key })
    if (ticket.status === 'blocked') throw new Error(ticket.blocked_reason ?? 'Review blocked')
    return ticket
  }, { timeout: 8000, interval: 40 }).toMatchObject({ status, spec_summary: { [status === 'done' ? 'passed' : 'pending']: 1 }, meta: { review_summary: { whatChanged: 'Adjusted the preview caption.' } } })
  return call('ticket.get', { key })
}

const retryPoll = { timeout: 8000, interval: 40 }

async function failedCaptionGate() {
  const input = join(state, 'caption-gate')
  await writeFile(input, 'initial failure\n')
  const target = git(checkout, 'rev-parse', 'HEAD').toString().trim()
  const { key } = await call('ticket.create', { title: 'Retry a failed caption gate', description, project: 'sample', spec_tests: [{ ...gate,
    command: 'git rev-parse HEAD --show-toplevel && git rev-parse HEAD >> "$WRENYARD_STATE_HOME/caption-heads" && cat "$WRENYARD_STATE_HOME/caption-gate" && grep -qx ready "$WRENYARD_STATE_HOME/caption-gate"',
  }] })
  const limit = service.maxWorkerRounds
  TicketBoard.run(service.workspace, false, board => {
    for (let round = 0; round < limit; round++) board.chargeWorkerRound(key, limit)
  })
  const get = () => call('ticket.get', { key })
  const tick = () => call('router.tick', { project: 'sample' })
  await expect.poll(async () => { await tick(); return get() }, retryPoll).toMatchObject({ status: 'in_progress', spec_summary: { failed: 1 },
    meta: { candidate_commit: null, last_failure: { code: 'failed_spec_tests' }, worker_rounds: limit } })
  await expect.poll(() => service.chat!.isActive(key), retryPoll).toBe(false)
  const ticket = await get()
  const runtime = () => call('ticket.runtime.get', { id: ticket.meta!.todo_id! })
  const todo = await runtime()
  expect(todo).toMatchObject({ status: 'awaiting_bot', verified_commit: null, candidate_commit: expect.any(String) })
  expect(git(todo.worktree_path!, 'status', '--porcelain').toString()).toBe('')
  return { key, input, target, ticket, todo, get, tick, runtime }
}

async function retryRuling(key: string, beforeAdmission?: () => void) {
  const sender = { kind: 'project', root: 'sample' } as const
  const ruling = messageTrigger({ to: `#${key}`, text: 'Repeat only the failed caption gate.' }, messageScope(sender, { tickets: [key] }),
    { runId: randomUUID(), callId: 'ruling' })
  await deliverMessage(sender, ruling)
  beforeAdmission?.()
  await writeFile(join(state, 'allow-caption-ruling'), '')
  const result = join(state, 'caption-ruling-result')
  await expect.poll(() => readFile(result, 'utf8').catch(() => ''), retryPoll).not.toBe('')
  return readFile(result, 'utf8')
}

// Source: Router spec-test retry spec, SPEC-RETRY-1 and SPEC-RETRY-2.
describe('Project rulings to rerun a failed spec gate', () => {
  it.each(['passed', 'failed'] as const)('records a new %s gate run on the original candidate without a Worker round', async status => {
    const { key, input, target, ticket, todo, get, tick, runtime } = await failedCaptionGate()
    const original = ticket.meta!.ci_runs!.at(-1)!
    const output = status === 'passed' ? 'ready' : 'retry still failing'
    await writeFile(input, `${output}\n`)
    expect(JSON.parse(await retryRuling(key))).toMatchObject({ status: 'queued', verificationOnly: 'spec_tests' })
    await expect.poll(async () => { await tick(); return get() }, retryPoll).toMatchObject({
      status: status === 'passed' ? 'done' : 'in_progress', spec_summary: { [status]: 1 },
      ...(status === 'failed' && { meta: { awaiting_decision: { actor: 'ticket-bot' } } }),
    })
    const updated = await get()
    const result = updated.meta!.ci_runs!.find(run => run.seq === original.seq + 1)!
    expect(result).toMatchObject({ phase: 'integration', commit: todo.candidate_commit, items: [{ source: 'ticket', status }] })
    const uri = result.items[0].log_uri
    expect(uri).not.toBe(original.items[0].log_uri)
    const log = await call('ticket.ci.log', { key, uri })
    expect(log.chunks.map(chunk => chunk.d).join('')).toBe(`${todo.candidate_commit}\n${todo.worktree_path}\n${output}\n`)
    expect(updated.meta?.worker_rounds).toBe(ticket.meta?.worker_rounds)
    expect(updated.sessions).toEqual(ticket.sessions)
    const retried = await runtime()
    expect(retried.worker).toEqual(todo.worker)
    expect(retried.worker_round).toBe(todo.worker_round)
    if (status === 'failed') {
      expect(updated.meta?.last_failure?.code).toBe('failed_spec_tests')
      expect(updated.history.findLast(entry => entry.field === 'last_failure')?.id).not.toBe(ticket.history.findLast(entry => entry.field === 'last_failure')?.id)
      await expect(call('ticket.deliver', { key })).rejects.toMatchObject({ data: { code: 'failed_spec_tests' } })
      expect(git(checkout, 'rev-parse', 'HEAD').toString().trim()).toBe(target)
    } else {
      expect(updated.meta?.commit).toBe(todo.candidate_commit)
    }
  }, 15_000)

  it.each([
    { change: 'superseded failure', timing: 'before admission', reason: 'The requested spec-test failure is no longer current.' },
    { change: 'superseded failure', timing: 'after admission', reason: 'The requested spec-test failure is no longer current.' },
    { change: 'removed worktree', timing: 'before admission', reason: 'The failed candidate’s worktree is unavailable.' },
  ])('refuses a retry for $change $timing', async ({ change, timing, reason }) => {
    const { key, ticket, todo, get, tick } = await failedCaptionGate()
    const invalidate = () => {
      if (change === 'superseded failure') {
        TicketBoard.run(service.workspace, false, board => board.recordGateFailure(key, { code: 'failed_spec_tests', detail: 'A newer gate failure.' }))
      } else {
        git(checkout, 'worktree', 'remove', todo.worktree_path!)
        rmSync(join(state, 'worktrees', WORKTREE_METADATA_DIR, `${todo.worktree_id}.json`), { force: true })
      }
    }
    if (timing === 'before admission') {
      expect(await retryRuling(key, invalidate)).toBe(reason)
    } else {
      expect(JSON.parse(await retryRuling(key))).toMatchObject({ status: 'queued' })
      invalidate()
      await tick()
      expect((await get()).comments).toContainEqual(expect.objectContaining({ body: expect.stringContaining(reason) }))
    }
    const refused = await get()
    expect(refused.meta?.ci_runs).toEqual(ticket.meta?.ci_runs)
    expect(refused.meta?.last_failure?.detail).toBe(change === 'superseded failure' ? 'A newer gate failure.' : ticket.meta?.last_failure?.detail)
    expect(await readFile(join(state, 'caption-heads'), 'utf8')).toBe(`${todo.candidate_commit}\n`)
  }, 15_000)

  it.each(['before admission', 'after admission'] as const)('reruns the failed spec gate on a clean moved HEAD %s', async timing => {
    const { key, ticket, todo, get, tick, runtime } = await failedCaptionGate()
    const original = ticket.meta!.ci_runs!.at(-1)!
    const moveHead = () => {
      git(todo.worktree_path!, 'commit', '--allow-empty', '-qm', 'chore: move fixture candidate')
      return git(todo.worktree_path!, 'rev-parse', 'HEAD').toString().trim()
    }
    let nextHead: string
    if (timing === 'before admission') {
      nextHead = moveHead()
      expect(JSON.parse(await retryRuling(key))).toMatchObject({ status: 'queued', verificationOnly: 'spec_tests' })
    } else {
      expect(JSON.parse(await retryRuling(key))).toMatchObject({ status: 'queued', verificationOnly: 'spec_tests' })
      nextHead = moveHead()
    }
    expect(nextHead).not.toBe(todo.candidate_commit)
    await expect.poll(async () => { await tick(); return get() }, retryPoll).toMatchObject({
      status: 'in_progress', spec_summary: { failed: 1 }, meta: { awaiting_decision: { actor: 'ticket-bot' } },
    })
    const updated = await get()
    expect(updated.meta!.ci_runs!.find(run => run.seq === original.seq + 1)).toMatchObject({
      phase: 'integration', commit: nextHead, items: [{ source: 'ticket', status: 'failed' }],
    })
    expect((await runtime()).candidate_commit).toBe(nextHead)
    expect(await readFile(join(state, 'caption-heads'), 'utf8')).toBe(`${todo.candidate_commit}\n${nextHead}\n`)
  }, 15_000)
})

// Decision-first ticket and inbox spec §6.2 and §6.3.
describe('Ticket review Thread', () => {
  it('TRT_1a posts one complete report with verified media and preserves it through rework', async () => {
    const { key, meta } = await review('Review with media', 'in_progress')
    // System events and run cards surround the speech; the report itself is what people and Bots said.
    const thread = async () => (await call('ticket.chat.list', { key })).messages.filter(message => message.authorKind !== 'system')
    const evidence = meta!.acceptance_evidence
    expect(evidence).toHaveLength(media.length)
    for (const { source, name, kind } of media) {
      const artifact = evidence.find(item => item.uri.endsWith(`/${name}`))!
      const bytes = await readFile(source)
      expect(artifact).toMatchObject({ kind, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length })
      expect(await readFile(join(state, artifact.uri.slice('state://'.length)))).toEqual(bytes)
    }
    const report = { authorKind: 'bot', authorId: 'ticket-bot', text: fullReport,
      cards: [{ kind: 'evidence', summary: '验收证据', artifacts: evidence.map(({ uri, kind }) => ({ uri, mediaType: kind === 'video' ? 'video' : 'image' })) }] }
    await call('router.tick', { project: 'sample' })
    expect(await thread()).toMatchObject([report])
    const note = 'Confirm the caption position before delivery.'
    await call('ticket.comment', { key, body: note, author: 'bot:sample-owner' })
    await call('ticket.instruct', { key, kind: 'rework', text: brief })
    await expect.poll(() => call('ticket.get', { key })).toMatchObject({ status: 'todo', description,
      meta: { acceptance_evidence: [] }, comments: expect.arrayContaining([expect.objectContaining({ body: brief, author: 'ticket-bot' })]) })
    expect(await thread()).toMatchObject([report, { authorKind: 'bot', text: note }, { authorKind: 'user', text: brief }, { authorKind: 'bot', text: brief }])
  }, 15_000)

  // A managed ticket enters review only for a human decision now, so its status event must reach devices.
  it('notifies the human decision review instead of suppressing it as an automated handoff', async () => {
    const events: WrenyardEvent[] = []
    const unsubscribe = getWrenyardEventBus().subscribe({ handle: async event => { events.push(event) } })
    try {
      const { key } = await review('Review with media', 'in_progress')
      const statuses = () => events.filter(event => event.kind === 'ticket.status_changed' && event.data?.key === key)
      await expect.poll(() => statuses().some(event => event.data?.status === 'in_progress')).toBe(true)
      const status = statuses().find(event => event.data?.status === 'in_progress')!
      expect(status.data ?? {}).not.toHaveProperty('awaitingVerdict')
      expect(eventNotification(status)).toBeUndefined()
      // The automated handoff itself stays in progress and emits no review notification.
      expect(statuses().map(event => event.data?.status)).toEqual(['in_progress'])
    } finally { unsubscribe() }
  }, 15_000)

  it('TRT_1a posts the complete report for a review without any media', async () => {
    const { key, meta } = await review('Review without media', 'done')
    const feed = (await call('ticket.chat.list', { key })).messages
    const report = feed.find(message => message.authorKind === 'bot')!
    expect(report).toMatchObject({ authorId: 'ticket-bot', text: fullReport })
    expect(report.attachments).toBeUndefined()
    expect(report.cards).toBeUndefined()
    expect(feed.filter(message => message.event?.kind === 'merged')).toMatchObject([{ authorKind: 'system', text: expect.stringContaining(meta!.commit!.slice(0, 7)) }])
  }, 15_000)

  // Channel authors and local ticket rework spec, ST-1.
  it('requeues the same candidate for evidence-only rework and verifies fresh media without a new commit', async () => {
    const { key, meta } = await review('Verify a fresh recording', 'done')
    expect(meta).toMatchObject({ attempts: 1, worker_rounds: 1, acceptance_evidence: [{ kind: 'video', uri: expect.stringContaining('/attempt-1-round-1/complete-preview.webm') }] })
    expect(meta).not.toHaveProperty('escalation')
    const todo = await call('ticket.runtime.get', { id: meta!.todo_id! })
    expect(meta?.candidate_commit).toBe(todo.verified_commit)
    expect(git(checkout, 'rev-list', '--count', `${todo.base_sha}..${todo.verified_commit}`).toString().trim()).toBe('1')
    // Source: Concise Bot replies spec, section 5.4.
    expect((await call('ticket.chat.list', { key })).messages).toContainEqual(expect.objectContaining({ text: '已让 Worker 继续处理，要求见会话记录。' }))
  }, 15_000)

  it('reruns executable spec tests on the same candidate without a new commit or channel escalation', async () => {
    const { meta, spec_summary } = await review('Rerun the preview gate', 'done')
    expect(meta).toMatchObject({ attempts: 1, worker_rounds: 1, acceptance_evidence: [] })
    expect(meta).not.toHaveProperty('escalation')
    const todo = await call('ticket.runtime.get', { id: meta!.todo_id! })
    expect(meta?.candidate_commit).toBe(todo.verified_commit)
    expect(git(checkout, 'rev-list', '--count', `${todo.base_sha}..${todo.verified_commit}`).toString().trim()).toBe('1')
    expect(spec_summary).toMatchObject({ passed: 1 })
  }, 15_000)

  // Visual evidence across Worker rounds, ST-1.
  it.each([
    { scenario: 'checks', repairs: 2, file: 'attempt-1-round-0/initial.png' },
    { scenario: 'capture', repairs: 1, file: 'attempt-1-round-1/updated.png' },
    { scenario: 'source', repairs: 3, file: undefined },
  ])('keeps visual evidence tied to the reviewed candidate after repairing $scenario', async ({ scenario, repairs, file }) => {
    const { key } = await call('ticket.create', { title: `Review with media after repair ${scenario}`, description, project: 'sample',
      labels: ['review:screenshot'], spec_tests: [{ ...gate, command: 'sh tests/preview.sh' }],
      ...(scenario === 'source' && { acceptance: { mode: 'cli-render', command: 'cat preview.html', expect_output: ['Updated'] } }),
    })
    const advance = async () => {
      await call('router.tick', { project: 'sample' })
      return call('ticket.get', { key })
    }
    const poll = { timeout: 12_000, interval: 40 }
    await expect.poll(advance, poll).toMatchObject({ status: 'in_progress', meta: { last_failure: { code: file ? 'failed_spec_tests' : 'acceptance_failed' } } })
    if (!file) {
      await expect.poll(advance, poll).toMatchObject({ status: 'in_progress', spec_summary: { pending: 1 }, blocked_reason: null,
        meta: { worker_rounds: repairs, last_failure: { code: 'acceptance_failed', detail: expect.stringContaining('截图缺失') }, acceptance_evidence: [] } })
      return
    }
    await expect.poll(advance, poll).toMatchObject({ status: 'in_progress', spec_summary: { pending: 1 },
      meta: { worker_rounds: repairs, review_summary: { decisionNeeded: true, channelMessageId: expect.stringMatching(/^msg-/) } } })
    const { meta } = await call('ticket.get', { key })
    const uri = `state://evidence/${key}/${meta!.todo_id}/${file}`
    const bytes = await readFile(scenario === 'capture' ? updatedScreenshot : media[0].source)
    expect(meta?.acceptance_evidence).toEqual([expect.objectContaining({ kind: 'screenshot', uri, sha256: createHash('sha256').update(bytes).digest('hex') })])
    expect(await readFile(join(state, uri.slice('state://'.length)))).toEqual(bytes)
    expect((await call('ticket.chat.list', { key })).messages).toContainEqual(expect.objectContaining({ authorId: 'ticket-bot',
      cards: [expect.objectContaining({ kind: 'evidence', summary: '验收证据', artifacts: [expect.objectContaining({ uri, mediaType: 'image' })] })] }))
  }, 25_000)

  it.each(['in_progress', 'blocked'] as const)('TRT_1b rejects a large Bot append in %s and accepts the human edit', async status => {
    const original = '需'.repeat(100)
    const { key } = await call('ticket.create', { title: 'Keep the requirements concise', description: original })
    await call('ticket.transition', { key, to: 'in_progress' })
    if (status !== 'in_progress') await call('ticket.transition', { key, to: status, reason: 'Review fixture' })
    const appended = original + '程'.repeat(31)
    await expect(call('ticket.update', { key, description: appended, actor: 'bot:sample-owner' })).rejects.toMatchObject({
      message: expect.stringContaining('Thread'), data: { code: 'description_append_forbidden' },
    })
    expect(await call('ticket.get', { key })).toMatchObject({ description: original })
    const exactThreshold = original + '补'.repeat(30)
    expect(await call('ticket.update', { key, description: exactThreshold, actor: 'worker' })).toMatchObject({ description: exactThreshold })
    expect(await call('ticket.update', { key, description: appended, actor: 'human' })).toMatchObject({ description: appended })
    const replacement = '新'.repeat(2000)
    expect(await call('ticket.update', { key, description: replacement, actor: 'ticket-bot' })).toMatchObject({ description: replacement })
    const tooLong = '改'.repeat(2001)
    await expect(call('ticket.update', { key, description: tooLong, actor: 'ticket-bot' })).rejects.toMatchObject({ data: { code: 'description_append_forbidden' } })
    expect(await call('ticket.update', { key, description: tooLong, actor: 'local' })).toMatchObject({ description: tooLong })
    expect(await call('ticket.update', { key, description: tooLong, actor: 'ticket-bot', priority: 'high' })).toMatchObject({ description: tooLong, priority: 'high' })
  })

  it('TRT_1b permits the Bot to fill an empty description and to expand a queued description', async () => {
    const { key } = await call('ticket.create', { title: 'Describe the preview' })
    const update = (description: string) => call('ticket.update', { key, description, actor: 'bot:sample-owner' })
    await update('Provide a preview.')
    const queued = 'Provide a preview. Include caption placement and export requirements.'
    expect(await update(queued)).toMatchObject({ status: 'todo', description: queued })
    await call('ticket.update', { key, description: '', actor: 'human' })
    await call('ticket.transition', { key, to: 'in_progress' })
    expect(await update(description)).toMatchObject({ status: 'in_progress', description })
  })
})
