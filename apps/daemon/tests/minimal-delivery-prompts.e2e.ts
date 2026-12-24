// Source: Unified Bot, Worker, Messaging and Review Architecture, section 5 (minimal delivery).
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { parseReviewerReport, readReviewerOutcome, type ReviewerReport } from '../lib/daemon/execution/ticket-reviewer.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { HUMAN_REPLY_GUIDANCE } from '../lib/daemon/services/bot-agents/human-replies.mts'
import { plannerSystem } from '../lib/daemon/services/planner-context.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { ticketChannelKernel } from './ticket-pi-sandbox.ts'

const model = String.raw`
const { execFileSync } = require('node:child_process')
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const argv = process.argv.slice(2)
const arg = name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined
const prompt = argv.at(-1)
const focus = /^Review focus: (\w+)/m.exec(prompt)?.[1]
const batch = prompt.startsWith('[ticket-trigger-batch ') ? JSON.parse(prompt.split('\n')[1]) : undefined
const role = focus ? 'reviewer' : batch ? 'ticketBot' : arg('--system-prompt') ? 'channelBot' : 'worker'
const system = arg('--system-prompt') ?? arg('--append-system-prompt')
const emit = record => console.log(JSON.stringify(record))
const log = record => appendFileSync(process.env.DELIVERY_TEST_LOG, JSON.stringify(record) + '\n')
async function tool(name, args, status = 200) {
  const response = await fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST',
    headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id: name + '-' + status, name, arguments: JSON.stringify(args) }) })
  const body = await response.text()
  if (response.status !== status) throw new Error(body)
  return body
}
async function run() {
  log({ role, system, prompt })
  let text = 'Checked the ticket scope.'
  if (role === 'worker') {
    writeFileSync('caption.txt', 'Caption\n')
    execFileSync('git', ['add', 'caption.txt'])
    execFileSync('git', ['commit', '-qm', 'feat: export the caption'])
  } else if (role === 'reviewer') {
    const path = /^Fact pack: (.+)$/m.exec(prompt)[1]
    const { sections } = JSON.parse(readFileSync(path, 'utf8'))
    const met = sections.diff.content.text.includes('+Caption') && readFileSync('caption.txt', 'utf8') === 'Caption\n'
    const findings = met ? [{ severity: 'minor', summary: 'Optional style cleanup.' }, { severity: 'minor', summary: 'JSON export is outside this ticket.' }]
      : [{ severity: 'major', summary: 'The exported caption is missing.' }]
    const report = { focus, verdict: met ? 'concerns' : 'fail', findings, summary: met ? 'Caption export works.' : 'Caption export fails.',
      criteria: [{ criterion: 'Export the caption', status: met ? 'met' : 'unmet', evidence: 'Checked the candidate file and diff.' }] }
    text = '\x60\x60\x60json\n' + JSON.stringify(report) + '\n\x60\x60\x60'
  } else if (batch?.triggers.some(trigger => trigger.kind === 'worker.finished')) {
    text = await tool('pi_session', { op: 'start', role: 'reviewer', focus: 'code', prompt: 'Check the caption export.' })
  } else {
    const review = batch?.triggers.find(trigger => trigger.kind === 'reviewer.reported')?.report
    if (review?.verdict === 'pass') {
      const summary = { whatChanged: 'Exported the caption.', whatVerified: review.summary, reason: 'The acceptance criterion is met.' }
      const error = await tool('ticket_approve_done', { ...summary, whatVerified: '字'.repeat(121) }, 400)
      if (!error.includes('whatVerified is 121 characters; the limit is 120.')) throw new Error(error)
      text = await tool('ticket_approve_done', summary)
    }
  }
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } })
}
run().catch(error => { console.error(error); process.exitCode = 1 })
`

type Role = 'ticketBot' | 'reviewer' | 'worker' | 'channelBot'
type Launch = { role: Role; system: string; prompt: string }
let root: string, checkout: string, log: string, rpc: RpcRouter, tickets: TicketRouterService, runtime: PiRuntimeService
let stopKernel: (() => Promise<void>) | undefined
const poll = { timeout: 10_000, interval: 30 }
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const launches = (): Launch[] => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
const system = (role: Role) => launches().find(launch => launch.role === role)?.system
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })

// Regression: nested shell quoting turned a recursive deletion target into a drive root.
function expectWorkerDeletionSafety() {
  const worker = launches().find(launch => launch.role === 'worker')!
  expect(worker.system).toContain('one simple, direct command in a single shell with the exact literal path')
  expect(worker.system).toContain("rm -rf -- '<exact path>'")
  expect(worker.system).toContain("Remove-Item -LiteralPath '<exact path>' -Recurse -Force")
  expect(worker.system).toContain('Never use nested shells')
  expect(worker.system).toContain('dynamically assembled code or escaped scripts for recursive deletion')
  expect(worker.system).toContain('non-empty, is not a drive or filesystem root, and resolves strictly inside the intended directory')
  expect(worker.prompt).not.toContain('Remove-Item -LiteralPath')
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'minimal-delivery-')))
  const workspace = join(root, 'workspace')
  const state = join(root, 'state')
  const project = join(workspace, 'projects', 'sample')
  checkout = join(root, 'checkout')
  log = join(root, 'launches.jsonl')
  stopKernel = undefined
  mkdirSync(project, { recursive: true })
  git(root, 'init', '-q', '-b', 'main', checkout)
  git(checkout, 'config', 'user.name', 'Fixture')
  git(checkout, 'config', 'user.email', 'noreply@example.org')
  git(checkout, 'commit', '--allow-empty', '-qm', 'chore: initialize repository')
  writeFileSync(join(project, 'sample.fmproj'), JSON.stringify({ name: 'sample', description: 'Sample project',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' }, automation: { ci: [{ command: 'git diff --check' }] } }))
  const executable = join(root, 'pi')
  writeFileSync(executable, `#!${process.execPath}\n${model}`, { mode: 0o700 })
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'agent'))
  vi.stubEnv('DELIVERY_TEST_LOG', log)
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { default: { model: 'fixture/model' } } }, { configDir: root })
  const budget = await fixedBudget()
  runtime = new PiRuntimeService({ readConfig: config, budget, resolveExecutable: async () => executable })
  tickets = new TicketRouterService(workspace, config, budget, runtime)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, tickets, runtime, config)
})

afterEach(async () => {
  await stopKernel?.()
  await tickets?.stop()
  await runtime?.shutdown()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

it('delivers a gate-verified change after a review returns only non-blocking suggestions', async () => {
  const { key } = await call('ticket.create', { title: 'Export the caption', description: 'Acceptance: export Caption on its own line.', project: 'sample',
    acceptance: { mode: 'cli-render', command: 'cat caption.txt', expect_output: ['Caption'] },
    spec_tests: [{ feature: 'Export', rule: 'Caption', example: 'The export contains the caption.', kind: 'example', status: 'pending', command: 'grep -qx Caption caption.txt' }] })
  await expect.poll(async () => {
    await call('router.tick', {})
    return (await call('ticket.get', { key })).status
  }, poll).toBe('done')

  const ticket = await call('ticket.get', { key })
  expect(ticket).toMatchObject({ spec_summary: { passed: 1, total: 1 }, meta: { review_summary: { whatVerified: 'Caption export works.' } } })
  expect(ticket.comments.filter(comment => comment.body.startsWith('**验收报告**'))).toMatchObject([
    { body: '**验收报告**\n\nExported the caption.\n\nCaption export works.\n\nThe acceptance criterion is met.' },
  ])
  expect(readFileSync(join(checkout, 'caption.txt'), 'utf8')).toBe('Caption\n')
  expectWorkerDeletionSafety()
  expect(system('worker')).toContain('complete the ticket’s declared requirements and pass its acceptance criteria')
  expect(system('worker')).toContain('Make the smallest change that satisfies the ticket')
  expect(system('worker')).toContain('run only the smallest checks needed for your changes')
  expect(system('worker')).toContain('before merge and will notify you of failures')
  expect(system('worker')).toContain('automation.ci: git diff --check')
  expect(system('worker')).toContain('spec_tests ST-1: grep -qx Caption caption.txt')
  expect(system('worker')).toContain('acceptance: cat caption.txt')
  expect(system('worker')).not.toMatch(/Run each specified command|Run the spec tests|Run the verification gates again/)
  expect(system('reviewer')).toContain('explicit requirements in the linked specs, including functional correctness, main-path usability, and security and privacy boundaries')
  expect(system('reviewer')).toContain('Use blocker or major only for an unmet acceptance criterion or explicit spec requirement, a material regression')
  expect(system('reviewer')).toContain('Minor style or edge-case suggestions are non-blocking')
  expect(system('reviewer')).toContain('Use a pragmatic acceptance bar')
  expect(system('reviewer')).toContain('Identical hashes or reuse of existing screenshot or video evidence across adjacent rounds are acceptable')
  expect(system('reviewer')).toContain('a matching hash alone is never a reason to reject or escalate')
  expect(system('reviewer')).toContain('Do not turn a non-blocking detail into a blocker or major finding')
  expect(system('reviewer')).toContain('Return a pass verdict when there is no material defect or unresolved acceptance criterion, even if you include minor findings')
  expect(system('ticketBot')).toContain('Use a pragmatic acceptance bar')
  expect(system('ticketBot')).toContain('Approve when the delivery basically satisfies the ticket requirements and core acceptance items')
  expect(system('ticketBot')).toContain('A repeated screenshot or video hash across adjacent rounds is acceptable')
  expect(system('ticketBot')).toContain('Never rework or escalate on that detail alone')
  expect(system('ticketBot')).toContain('Call ticket_approve_done immediately for the verified candidate')
  expect(system('ticketBot')).toContain('any declared E2E items with their evidence are satisfied and there is no main-path regression')
  expect(system('ticketBot')).toContain('Minor findings, style preferences, and out-of-scope suggestions never block delivery')
  expect(system('ticketBot')).toContain('List only the minimum fixes and checks needed to pass acceptance')
  // Source: Concise Bot replies spec, section 5.1.
  expect(system('ticketBot')?.endsWith(HUMAN_REPLY_GUIDANCE)).toBe(true)
  expect(system('reviewer')).not.toContain(HUMAN_REPLY_GUIDANCE)
  expect(launches().filter(launch => launch.role === 'worker')).toHaveLength(1)
})

it('gives a separately started coding session the same minimal delivery instructions as the Router worker', async () => {
  const { key } = await call('ticket.create', { title: 'Export the caption', project: 'sample' })
  const tree = await tickets.engine.projects.createWorktree('sample')
  await call('ticket.update', { key, worktree_id: tree.worktree_id })
  await call('ticket.transition', { key, to: 'in_progress' })
  const session = await call('ticket.session.start', { key, role: 'worker', message: 'Export only the caption.' })
  await expect.poll(async () => (await call('ticket.session.list', { key })).find(ref => ref.sessionId === session.sessionId)?.status, poll).toBe('completed')
  expect(system('worker')).toContain('complete the ticket’s declared requirements and pass its acceptance criteria')
  expect(system('worker')).toContain('Make the smallest change that satisfies the ticket')
  expect(system('worker')).toContain('Leave unrelated cleanup, speculative safeguards, and follow-up improvements out of the current ticket')
  expectWorkerDeletionSafety()
  expect(readFileSync(join(tree.path, 'caption.txt'), 'utf8')).toBe('Caption\n')
})

it('asks the project channel to accept minimal verified deliveries and keep optional work out of Story sync tasks', async () => {
  const workspace = tickets.workspace
  const state = join(root, 'state')
  const channels = new ChannelStore({ workspaceRoot: workspace, stateRoot: state })
  await channels.reconcileProjectChannels(['sample'])
  const config = () => normalizeWrenyardServiceConfig({}, { configDir: root })
  const kernel = await ticketChannelKernel(tickets, channels, rpc, runtime, config, state, 'sample')
  stopKernel = kernel.stop
  registerChannelHandlers(rpc, channels)
  const channel = (await channels.getChannelByRootProject('sample'))!
  await call('channel.message.post', { channelId: channel.id, authorId: 'user', authorKind: 'user', text: 'Review the caption export.' })
  await expect.poll(async () => (await channels.listMessages({ channelId: channel.id })).messages.some(message => message.authorKind === 'bot'), poll).toBe(true)
  expect(system('channelBot')).toContain('prioritize completing the declared requirements and passing the acceptance criteria with the smallest change')
  expect(system('channelBot')).toContain('Use a pragmatic acceptance bar')
  expect(system('channelBot')).toContain('Approve when the delivery basically satisfies the ticket requirements and core acceptance items')
  expect(system('channelBot')).toContain('Identical hashes or reuse of existing screenshot or video evidence across adjacent rounds are acceptable')
  expect(system('channelBot')).toContain('Accept a verified delivery that meets those criteria without a material defect')
  expect(system('channelBot')).toContain('Keep minor suggestions and out-of-scope improvements out of active tickets')
  expect(system('channelBot')).toContain('separate follow-up work without delaying delivery')
  expect(system('channelBot')?.endsWith(HUMAN_REPLY_GUIDANCE)).toBe(true)

  expect(plannerSystem).toContain('scope it to the smallest change that closes the gap. Keep optional improvements out of the tasks in this sync plan.')
})

const advisory: ReviewerReport = { focus: 'code', verdict: 'concerns', summary: 'Optional improvement.',
  findings: [{ severity: 'minor', summary: 'Optional style cleanup.' }] }
const parse = (report: ReviewerReport) => parseReviewerReport(report.focus, '```json\n' + JSON.stringify(report) + '\n```')

it('restores a saved advisory-only report as a pass and preserves its findings', () => {
  expect(readReviewerOutcome({ ...advisory, run: 'prior-run' })).toEqual({ report: { ...advisory, verdict: 'pass' }, run: 'prior-run' })
})

it.each(['blocker', 'major'] as const)('preserves a non-pass verdict with a %s finding alongside minor advice', severity => {
  const report = { ...advisory, verdict: 'fail' as const, findings: [...advisory.findings, { severity, summary: 'The main path loses data.' }] }
  expect(parse(report)).toEqual(report)
})

it.each(['unmet', 'unclear'] as const)('preserves a non-pass verdict when a declared criterion is %s even if findings are minor', status => {
  const report = { ...advisory, criteria: [{ criterion: 'Caption remains visible', status, evidence: 'No usable E2E evidence.' }] }
  expect(parse(report)).toEqual(report)
})
