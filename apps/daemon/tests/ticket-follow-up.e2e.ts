import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { ticketChannelKernel } from './ticket-pi-sandbox.ts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { eventNotification } from '../lib/server/web-push.mts'
import type { ChannelMessage } from '@wrenyard/protocol/channel'
import type { WebNotification } from '@wrenyard/protocol/web-push'

// Decision-first inbox spec §5.4. The scripted model calls the real ticket tools.
const model = String.raw`
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
const root = process.env.FOLLOW_UP_FIXTURE
const prompt = process.argv.at(-1)
async function tool(name, args) {
  const response = await fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST',
    headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN }, body: JSON.stringify({ id: name, name, arguments: JSON.stringify(args) }) })
  appendFileSync(join(root, 'tool-calls.jsonl'), JSON.stringify({ name, status: response.status }) + '\n')
  return response
}
const brief = 'Move the caption above the footer.'
const feedback = '视频缺少信息，请补录并展示页脚上方的字幕。'
const workerBrief = 'Move the caption above the footer. Rerun the caption check and record the complete preview showing the caption and footer.'
let answer = ''
const batch = prompt.startsWith('[ticket-trigger-batch ') ? JSON.parse(prompt.split('\n')[1]) : undefined
const instruction = batch?.triggers.find(trigger => trigger.instruction)?.instruction
if (instruction) {
  answer = 'The gate checked the canvas bounds.'
  const { kind, text } = instruction
  while (existsSync(join(root, 'hold-reply'))) await setTimeout(20)
  if (text === feedback) {
    if (!process.argv[process.argv.indexOf('--system-prompt') + 1].includes('If a human explicitly requests visual evidence in this channel')) throw new Error('Missing human media rework instructions')
    const attempt = await tool('message', { to: '#sample', category: 'local_rework', text: feedback })
    if (attempt.status !== 400 || !(await attempt.text()).includes('Choose a channel escalation category')) throw new Error('Local rework was not rejected at the channel tool')
    const response = await tool('ticket_rework', { brief: workerBrief, verificationOnly: 'media' })
    if (!response.ok) throw new Error(await response.text())
    answer = '已安排补录。'
  } else if (text === brief || kind === 'rework') {
    const response = await tool('ticket_rework', { brief })
    if (!response.ok) throw new Error(await response.text())
    answer = kind === 'rework' ? 'Which part should change?' : ''
  }
} else if (batch?.triggers.some(trigger => trigger.kind === 'worker.finished')) {
  const sessionDir = process.argv[process.argv.indexOf('--session-dir') + 1]
  const title = batch.factPack.sections.ticket?.content.title ?? (await import('node:fs/promises').then(fs => fs.readFile(join(sessionDir, 'title'), 'utf8')))
  await import('node:fs/promises').then(fs => fs.writeFile(join(sessionDir, 'title'), title))
  const auto = title === 'Automatically verify the preview'
  const summary = { whatChanged: 'Adjusted the preview.', whatVerified: 'The gate verified the caption.', reason: 'Check the caption position.' }
  const response = auto ? await tool('ticket_approve_done', summary) : await tool('message', { to: '#sample', text: summary.reason,
    review: { ...summary, headline: 'Approve the resized canvas preview', question: 'Does the caption clear the footer now?' }, category: 'product_decision' })
  if (!response.ok) throw new Error(await response.text())
} else if (batch) {
  answer = 'Awaiting a human instruction.'
} else if (process.env.WRENYARD_BOT_TOOL_URL) {
  const review = /^Ticket (\S+) requests a decision/m.exec(prompt)
  if (review) {
    const [, ticketKey] = review
    const channelId = /^Channel ([^,\s]+)/.exec(prompt)[1]
    const response = await tool('channel_post_card', { channelId, card: { kind: 'decision', ticketKey, decisionId: 'preview-' + ticketKey,
      prompt: 'Is the caption visible?', options: [{ id: 'approve', label: 'Accept', action: { type: 'ticket.instruct', kind: 'approve' } }, { id: 'rework', label: 'Rework' }] } })
    if (!response.ok) throw new Error(await response.text())
  }
} else {
  const updated = prompt.split('\n').some(line => line.startsWith('- NEW Comment ') && (line.endsWith(brief) || line.endsWith(workerBrief)))
  appendFileSync('preview.txt', updated ? 'caption above footer\n' : 'visible caption\n')
  execFileSync('git', ['commit', '-am', updated ? 'fix: reposition caption' : 'feat: adjust preview'])
}
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: answer }], stopReason: 'stop' } }))
console.log(JSON.stringify({ type: 'agent_end', messages: [] }))
`

const description = 'Keep the caption visible in the preview.'
const brief = 'Move the caption above the footer.'
const question = 'Which gate verified the caption?'
const answer = 'The gate checked the canvas bounds.'
/** What people and the ticket Bot said; system events, run cards and channel decision cards are left out. */
const speech = async (key: string) => (await call('ticket.chat.list', { key })).messages.filter(message => message.authorKind !== 'system' && !message.address?.channelId)
const reviewReport = { authorKind: 'bot', authorId: 'ticket-bot', text: expect.stringContaining('验收报告') }
const poll = { timeout: 15_000, interval: 30 }
let root: string
let checkout: string
let workspace: string
let service: TicketRouterService
let runtime: PiRuntimeService
let rpc: RpcRouter
let stopKernel: () => Promise<void>
let notices: WebNotification[]
let channelWarnings: unknown[]
let channelFeed: () => Promise<readonly ChannelMessage[]>
let unsubscribe: () => void
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const get = (key: string) => call('ticket.get', { key })
const thread = async (key: string) => (await call('ticket.chat.list', { key })).messages
const tick = () => call('router.tick', { project: 'sample' })
const followUp = (key: string, text: string) => call('ticket.instruct', { key, kind: 'follow_up', text })

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ticket-follow-up-'))
  checkout = join(root, 'checkout')
  workspace = join(root, 'workspace')
  const state = join(root, 'state')
  const project = join(workspace, 'projects', 'sample')
  mkdirSync(project, { recursive: true })
  git(root, 'init', '-q', '-b', 'main', checkout)
  git(checkout, 'config', 'user.name', 'Test')
  git(checkout, 'config', 'user.email', 'noreply@github.com')
  writeFileSync(join(checkout, 'preview.txt'), 'preview\n')
  git(checkout, 'add', 'preview.txt')
  git(checkout, 'commit', '-qm', 'chore: initialize fixture')
  const remote = join(root, 'origin.git')
  git(root, 'clone', '--bare', checkout, remote)
  git(checkout, 'remote', 'add', 'origin', remote)
  writeFileSync(join(project, 'sample.fmproj'), JSON.stringify({ name: 'sample', description: 'Preview fixture',
    hosts: { [hostname()]: checkout }, git: { remote, default_branch: 'main' } }))
  const executable = join(root, 'model.mjs')
  writeFileSync(executable, `#!${process.execPath}\n${model}`, { mode: 0o755 })
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'stub/model', reasoningEffort: 'low' } } }, { configDir: workspace })
  runtime = new PiRuntimeService({ readConfig, env: { ...process.env, FOLLOW_UP_FIXTURE: root }, resolveExecutable: async () => executable })
  const channels = new ChannelStore({ workspaceRoot: workspace, stateRoot: state })
  await channels.reconcileProjectChannels(['sample'])
  const destination = (await channels.getChannelByRootProject('sample'))!
  channelFeed = () => channels.listMessages({ channelId: destination.id }).then(result => result.messages)
  channelWarnings = []
  const bridge = new ChannelTicketBridge(workspace, channels, error => channelWarnings.push(error))
  service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime, bridge)
  rpc = new RpcRouter()
  registerChannelHandlers(rpc, channels, bridge)
  const kernel = await ticketChannelKernel(service, channels, rpc, runtime, readConfig, state, 'sample')
  stopKernel = kernel.stop
  registerTicketHandlers(rpc, service, runtime, readConfig, kernel.deliverMessage)
  notices = []
  unsubscribe = getWrenyardEventBus().subscribe({ handle(event) {
    const notice = eventNotification(event)
    if (notice) notices.push(notice)
  } })
})

afterEach(async () => {
  rmSync(join(root, 'hold-reply'), { force: true })
  unsubscribe()
  await stopKernel()
  await service.stop()
  await runtime.shutdown()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function create(title: string) {
  return call('ticket.create', { title, description, project: 'sample',
    spec_tests: [{ feature: 'Preview', rule: 'Caption', example: 'Keep it visible', kind: 'example', status: 'pending', command: 'grep -q "visible caption" preview.txt' }] })
}

async function awaitingReview() {
  const { key } = await create('Verify the preview')
  await expect.poll(async () => {
    await tick()
    const current = await get(key)
    if (current.status === 'blocked') throw new Error(current.blocked_reason ?? current.meta?.escalation?.summary)
    return current
  }, poll).toMatchObject({ status: 'in_review', needsHumanDecision: true, spec_summary: { pending: 1, passed: 0 }, meta: {
    // Self-contained minimal decision card spec §3.6 persists the card copy from the ticket Bot's handoff.
    review_summary: { decisionNeeded: true, channelMessageId: expect.stringMatching(/^msg-/),
      headline: 'Approve the resized canvas preview', question: 'Does the caption clear the footer now?' },
  } })
  return get(key)
}

async function expectRework(key: string) {
  await expect.poll(() => get(key), poll).toMatchObject({ status: 'todo', description })
  const queued = await get(key)
  expect(queued.needsHumanDecision).toBeFalsy()
  expect(queued.meta).not.toHaveProperty('escalation')
  expect(queued.meta).not.toHaveProperty('human_approval')
  expect(queued.meta).not.toHaveProperty('pending_instruction')
  return queued
}

describe('Ticket follow-up', () => {
  it('TFU_1a records the question in the Thread, wakes the ticket Bot and restores the review card with its reply', async () => {
    const { key } = await awaitingReview()
    const reviewNotices = () => notices.filter(notice => notice.tag === `review:${key}`)
    expect(reviewNotices()).toEqual([])
    expect((await get(key)).decisionCard).toBeDefined()
    writeFileSync(join(root, 'hold-reply'), '')
    await followUp(key, question)
    expect((await get(key)).needsHumanDecision).toBeFalsy()
    expect(await speech(key)).toMatchObject([reviewReport, { authorKind: 'user', text: question }])
    rmSync(join(root, 'hold-reply'))
    await expect.poll(() => get(key), poll).toMatchObject({ status: 'in_review', needsHumanDecision: true, meta: { review_reply: answer } })
    expect(await speech(key)).toMatchObject([reviewReport, { authorKind: 'user', text: question }, { authorKind: 'bot', text: answer }])
    expect(reviewNotices()).toHaveLength(0)
  })

  it('TFU_1b keeps the description and starts another attempt with the rework brief in the original branch', async () => {
    const { key, meta, decisionCard } = await awaitingReview()
    const original = await call('ticket.runtime.get', { id: meta!.todo_id! })
    await followUp(key, brief)
    const queued = await expectRework(key)
    await expect(call('channel.card.action', { channelId: decisionCard!.channelId, messageId: decisionCard!.messageId,
      action: 'resolve_decision', optionId: 'approve' })).rejects.toThrow('This ticket review is no longer active.')
    expect(queued.meta).toMatchObject({ branch: original.branch, worktree_id: original.worktree_id })
    expect(await speech(key)).toMatchObject([reviewReport, { authorKind: 'user', text: brief }, { authorKind: 'bot', text: brief }])
    await expect.poll(async () => {
      await tick()
      return get(key)
    }, poll).toMatchObject({ status: 'in_review', meta: { attempts: 2, review_summary: { decisionNeeded: true } } })
    const next = await call('ticket.runtime.get', { id: original.id })
    expect(next).toMatchObject({ worktree_path: original.worktree_path, branch: original.branch, base_sha: original.candidate_commit })
    const prompt = readFileSync(join(dirname(next.worker.result_file), 'worker-prompt.md'), 'utf8')
    expect(prompt).toContain('## Latest instructions (take precedence over earlier description text)')
    expect(prompt.split('\n')).toContainEqual(expect.stringMatching(/^- NEW Comment c\d+ by ticket-bot at \S+: Move the caption above the footer\.$/))
    expect(readFileSync(join(next.worktree_path!, 'preview.txt'), 'utf8')).toContain('caption above footer')
  })

  // Source: Bot rework deadlock acceptance, ST-1.
  it('requires a rework reason from the project Bot before returning a reviewed ticket to the router', async () => {
    const { key } = await awaitingReview()
    const actor = 'bot:sample-bot'
    await expect(call('ticket.reopen', { key, actor })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
    await expect(call('ticket.reopen', { key, actor, reason: ' \n ' })).rejects.toMatchObject({ data: { code: 'invalid_argument' } })
    expect(await get(key)).toMatchObject({ status: 'in_review', needsHumanDecision: true })
    expect((await tick()).picked_up).toEqual([])
    const reopened = await call('ticket.reopen', { key, actor, reason: brief })
    expect(reopened.status).toBe('todo')
    expect(reopened.meta).not.toHaveProperty('awaiting_rework_details')
    expect(reopened.history.at(-1)).toMatchObject({ actor, reason: brief })
    expect((await tick()).picked_up).toEqual([key])
    const next = await call('ticket.runtime.get', { id: reopened.meta!.todo_id! })
    const prompt = readFileSync(join(dirname(next.worker.result_file), 'worker-prompt.md'), 'utf8')
    expect(prompt).toContain(`by ${actor}: ${brief}`)
  })

  // Source: Bot rework deadlock acceptance, ST-1.
  it.each([{ author: 'local', kind: 'user' }, { author: 'bot:sample-bot', kind: 'bot' }])(
    'resumes a ticket waiting for rework details when $author comments', async ({ author, kind }) => {
      const { key } = await awaitingReview()
      await call('ticket.instruct', { key, kind: 'rework' })
      expect((await expectRework(key)).meta?.awaiting_rework_details).toBe(true)
      expect(await thread(key)).toEqual(expect.arrayContaining([expect.objectContaining({ authorKind: 'bot', text: '请告诉我哪些地方需要修改。' })]))
      expect((await tick()).picked_up).toEqual([])
      const clarified = await call('ticket.comment', { key, author, body: brief })
      expect(clarified.meta).not.toHaveProperty('awaiting_rework_details')
      expect(clarified.meta).not.toHaveProperty('pending_instruction')
      expect(channelWarnings).toEqual([])
      expect((await thread(key)).filter(message => message.authorKind === kind && message.text === brief)).toHaveLength(1)
      expect((await tick()).picked_up).toEqual([key])
      const next = await call('ticket.runtime.get', { id: clarified.meta!.todo_id! })
      const prompt = readFileSync(join(dirname(next.worker.result_file), 'worker-prompt.md'), 'utf8')
      const comment = clarified.comments.at(-1)!
      expect(prompt.split('\n')).toContain(`- NEW Comment ${comment.id} by ${author} at ${comment.created_at}: ${brief}`)
    },
  )

  // Channel authors and local ticket rework spec, ST-1. E2E opt-in review policy spec, sections 1 and 3.
  it('routes incomplete video feedback from the ticket thread to the same worker without a channel report', async () => {
    const { key, meta } = await awaitingReview()
    const original = await call('ticket.runtime.get', { id: meta!.todo_id! })
    const inbox = join(dirname(original.worker.result_file), 'current')
    writeFileSync(join(inbox, 'previous.md'), 'Previous recording')
    const before = await channelFeed()
    expect(before).toContainEqual(expect.objectContaining({ authorKind: 'bot', cards: [expect.objectContaining({ kind: 'decision', ticketKey: key })] }))
    const feedback = '视频缺少信息，请补录并展示页脚上方的字幕。'
    await call('ticket.comment', { key, body: feedback })
    const queued = await expectRework(key)
    const launches = vi.spyOn(runtime, 'launch')
    expect(queued).toMatchObject({ e2e: [], meta: { rework: { verification: 'media' } } })
    expect(queued.comments.at(-1)?.body).toContain('record the complete preview showing the caption and footer')
    expect((await thread(key)).filter(message => message.authorKind === 'user' && message.text === feedback)).toHaveLength(1)
    expect(await channelFeed()).toEqual(before)
    expect(channelWarnings).toEqual([])
    expect((await tick()).picked_up).toEqual([key])
    const next = await call('ticket.runtime.get', { id: original.id })
    expect(next).toMatchObject({ worktree_path: original.worktree_path, branch: original.branch, attempt: 2 })
    const prompt = readFileSync(join(dirname(next.worker.result_file), 'worker-prompt.md'), 'utf8')
    expect(prompt).toContain('record the complete preview showing the caption and footer')
    expect(prompt).not.toContain('WRENYARD_EVIDENCE_DIR')
    const launch = launches.mock.calls.find(([spec]) => spec.runId === next.worker.run_id)?.[0]
    expect(launch?.env?.WRENYARD_EVIDENCE_DIR).toBe(inbox)
    expect(existsSync(join(inbox, 'previous.md'))).toBe(false)
    const system = launch?.systemPrompt
    expect(system).toContain('For media verification, capture fresh product media only if the human rework brief explicitly requests it.')
    expect(system).toContain('`evidence` tool')
    expect(system).toContain('Markdown description.')
    expect(system).toContain('The evidence tool creates the required description file and archive location automatically.')
    expect(system).not.toContain('Save any explicitly requested product media directly in $WRENYARD_EVIDENCE_DIR.')
    expect(system).not.toContain('/e2e/<id>/')
  })

  it('TFU_1c denies rework to a Bot outside an active human instruction', async () => {
    const { key } = await awaitingReview()
    await expect(call('ticket.instruct', { key, kind: 'rework', actor: 'ticket-bot' })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
    expect(await call('ticket.chat.send', { key, message: 'Describe the preview' })).toMatchObject({ authorKind: 'bot', text: 'Awaiting a human instruction.' })
    expect(await get(key)).toMatchObject({ status: 'in_review', needsHumanDecision: true, description })
  })

  it('delivers an automatically accepted ticket locally without notifying the inbox', async () => {
    const { key } = await create('Automatically verify the preview')
    await expect.poll(async () => {
      await tick()
      const row = await get(key)
      expect(row.needsHumanDecision).toBeFalsy()
      return row
    }, poll).toMatchObject({ status: 'done', meta: { review_summary: { decisionNeeded: false } } })
    expect(notices.some(notice => notice.url === `/needs-review?ticket=${key}` || notice.kind === 'in_review')).toBe(false)
    expect(readFileSync(join(checkout, 'preview.txt'), 'utf8')).toContain('visible caption')
  })
})
