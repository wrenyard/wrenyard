import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { commit, initRepo } from './worktree-git-fixture.ts'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { Sandbox } from '../../../tests/spec/_sandbox.ts'
import { initTicketSandbox, startTicketSandbox } from './ticket-pi-sandbox'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'

const box = new Sandbox()
const wait = { timeout: 20_000, interval: 100 }
let channelId: string
function call<M extends WrenyardMethod>(method: M, params: MethodParams<M>) {
  return box.rpc<MethodResult<M>>(method, params)
}
const messages = async () => (await call('channel.message.list', { channelId })).messages

beforeAll(async () => {
  await initTicketSandbox(box)
  await startTicketSandbox(box)
  channelId = (await call('channel.create', { name: 'planning', ownerBotId: 'owner' })).channel.id
}, 45_000)
afterAll(() => box.dispose(), 50_000)

defineSpecSuite({ name: 'worker_context_evidence_and_bot_review', requireItemIds: true, timeoutMs: 180_000, features: [
  feature('Candidate review', [
    rule('CTX_1', 'Worker context, media evidence and Ticket Bot review', [
      example('CTX_1a', 'Workspace instructions and labels reach the worker and real media is collected outside Git'),
      example('CTX_1b', 'Mechanical acceptance records tests and a candidate without producing a screenshot'),
      example('CTX_1c', 'A review requiring human judgment reaches the inbox and informs the root channel owner'),
    ]),
  ]),
] }, { verify_CTX_1a, verify_CTX_1b, verify_CTX_1c })

it('delivers a verified preview, closes its Story and resolves private reports without another ticket Bot turn', async () => {
  const project = 'previews'
  const checkout = initRepo(box.root, project)
  await copyFile(new URL('../../../docs/images/agents.png', import.meta.url), join(checkout, 'gallery.png'))
  commit(checkout, 'feat: add gallery', 'gallery.png')
  await call('project.register', { project, description: 'Previews', checkout_path: checkout, git_remote: checkout })
  const story = await call('ticket.create', { project, type: 'story', title: 'Show a gallery preview',
    story_fields: { user_value: 'View the gallery', acceptance_criteria: [{ given: 'A gallery', when: 'Opened', then: 'The preview appears' }] } })
  await call('ticket.start', { key: story.key })
  const inspect = async (key: string) => {
    await call('router.tick', { project })
    return call('ticket.get', { key })
  }
  await expect.poll(() => inspect(story.key), wait).toMatchObject({ status: 'done',
    story_fields: { acceptance_criteria: [{ status: 'passed', checked_by: 'bot:previews-bot' }] } })
  const [task] = (await inspect(story.key)).children
  expect(await inspect(task.key)).toMatchObject({ status: 'done', ac: [{ status: 'passed', checked_by: 'ticket-bot' }],
    meta: { review_summary: { whatVerified: 'Verified the preview.', decisionNeeded: false } } })
  for (const [title, status] of [['Waive preview evidence', 'done'], ['Abandon preview', 'cancelled']]) {
    const { key } = await call('ticket.create', { project, title, ac: [{ title: 'Gallery screenshot' }] })
    await expect.poll(() => inspect(key), wait).toMatchObject({ status, meta: { worktree_id: null } })
    const ticket = await inspect(key)
    expect(ticket.history.findLast(entry => entry.to_status === status)?.actor).toBe('bot:previews-bot')
    expect(ticket.ac?.[0].status).toBe(status === 'done' ? 'skipped' : 'pending')
    const turns = await readFile(join(box.root, `${key}.turns`), 'utf8')
    expect(turns.trim().split('\n')).toEqual([status === 'done' ? 'gate.failed' : 'worker.finished'])
    expect(await readFile(join(checkout, 'preview.txt'), 'utf8')).toBe('Waive preview evidence')
  }
}, 45_000)

async function visualReview() {
  const project = 'gallery'
  const checkout = join(box.root, project)
  execFileSync('git', ['init', '-q', '-b', 'main', checkout])
  await copyFile(new URL('../../../docs/images/agents.png', import.meta.url), join(checkout, 'gallery.png'))
  execFileSync('git', ['add', '.'], { cwd: checkout })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '-qm', 'feat: add gallery screenshot'], { cwd: checkout })
  await call('project.register', { project, description: 'Product gallery', checkout_path: checkout, git_remote: checkout })
  await mkdir(join(box.workspace, 'instructions'), { recursive: true })
  await writeFile(join(box.workspace, 'instructions', 'gallery.md'), '---\nprojects: [gallery]\n---\nFor the gallery project, copy gallery.png to the evidence directory as preview.png. Record the first ticket label verbatim in caption.txt followed by a newline.')
  const label = randomUUID()
  const { key } = await call('ticket.create', { project, status: 'todo', labels: [label], sourceChannelId: channelId, title: 'Prepare the gallery for visual sign-off',
    description: 'Apply the workspace gallery instructions and commit the caption. The project owner must obtain human visual approval of the gallery screenshot before delivery.',
    spec_tests: [{ feature: 'Gallery', rule: 'caption', example: 'Caption equals the supplied label', kind: 'example', status: 'pending', command: `test "$(cat caption.txt)" = '${label}'` }] })
  await expect.poll(async () => { await call('router.tick', { project }); return call('ticket.get', { key }) }, wait)
    .toMatchObject({ status: 'in_progress', meta: { review_summary: { decisionNeeded: true, reason: 'The gallery needs visual approval.' },
      acceptance_evidence: [{ kind: 'screenshot' }] } })
  return key
}
let visual: Promise<string> | undefined
async function verify_CTX_1a() {
  const key = await (visual ??= visualReview())
  const { meta } = await call('ticket.get', { key })
  const todo = await call('ticket.runtime.get', { id: meta!.todo_id! })
  expect(execFileSync('git', ['status', '--porcelain', '-uall'], { cwd: todo.worktree_path!, encoding: 'utf8' })).toBe('')
  expect(await readFile(join(box.env.WRENYARD_STATE_HOME, meta!.acceptance_evidence[0].uri.slice('state://'.length))))
    .toEqual(await readFile(new URL('../../../docs/images/agents.png', import.meta.url)))
}

async function verify_CTX_1b() {
  const project = 'counts'
  const checkout = join(box.root, project)
  execFileSync('git', ['init', '-q', '-b', 'main', checkout])
  await writeFile(join(checkout, 'records'), 'alpha\nbeta\n')
  execFileSync('git', ['add', '.'], { cwd: checkout })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '-qm', 'feat: add records'], { cwd: checkout })
  await call('project.register', { project, description: 'Record counts', checkout_path: checkout, git_remote: checkout })
  const { key } = await call('ticket.create', { project, status: 'todo', title: 'Count the records',
    description: "Use the records file in this worktree. Run `awk 'END { print NR }' records > count.txt`, verify the specified check, and commit count.txt. This fixture requires only mechanical verification.",
    spec_tests: [{ feature: 'Count', rule: 'lines', example: 'Count every record', kind: 'example', status: 'pending', command: 'wc -l < records | awk \'{print $1}\' | cmp - count.txt' }] })
  const getTicket = async () => { await call('router.tick', { project }); return call('ticket.get', { key }) }
  await expect.poll(getTicket, wait).toMatchObject({ status: 'done', spec_summary: { passed: 1 } })
  const ticket = await call('ticket.get', { key })
  expect(ticket).toMatchObject({ status: 'done', spec_summary: { passed: 1 }, meta: { candidate_commit: expect.stringMatching(/^[a-f0-9]{40}$/),
    acceptance_evidence: [] } })
  const dir = join(box.env.WRENYARD_STATE_HOME, 'evidence', ticket.key, ticket.meta!.todo_id!)
  const files = await readdir(dir, { recursive: true })
  expect(files).toContain('spec-tests-report.json')
  expect(files.filter(file => file.endsWith('.png'))).toEqual([])
}

// Source: Decision-first ticket and inbox spec, section 5.1.
async function verify_CTX_1c() {
  const key = await (visual ??= visualReview())
  const project = 'gallery'
  await call('router.tick', { project })
  const root = (await call('channel.list', {})).channels.find(channel => channel.rootProject === project)!
  const getTicket = () => call('ticket.get', { key })
  await expect.poll(getTicket, wait).toMatchObject({ status: 'in_progress', needsHumanDecision: true,
    decisionCard: { channelId: root.id, card: { ticketKey: key, prompt: 'Is the gallery caption visible?' } },
    meta: { review_summary: { decisionNeeded: true, channelMessageId: expect.stringMatching(/^msg-/) } } })
  const ticket = await getTicket()
  expect((await call('router.status', {})).slots.some(slot => slot.ticket_key === key)).toBe(false)
  expect(ticket.history.filter(entry => entry.field === 'review_summary')).toMatchObject([{ actor: 'ticket-bot' }])
  const feed = (await call('channel.message.list', { channelId: root.id })).messages
  const threadRootId = ticket.decisionCard!.messageId
  expect(feed).toMatchObject([{ id: threadRootId, authorId: root.ownerBotId, cards: [{ kind: 'decision', ticketKey: key }] }])
  expect((await call('channel.thread.list', { channelId: root.id, threadRootId })).replies).toEqual([])
  // Source: Concise Bot replies spec, sections 5.2–5.3.
  expect(ticket.comments.find(comment => comment.body.startsWith('**验收报告**'))).toMatchObject({
    body: '**验收报告**\n\nPrepare the gallery for visual sign-off\n\nReviewed the gallery preview.\n\nThe gallery needs visual approval.',
    evidence: [{ uri: ticket.meta!.acceptance_evidence[0].uri }],
  })
  expect(await messages()).toEqual([])
  const reply = 'Please check the caption contrast before delivery.'
  await call('ticket.chat.send', { key, message: reply })
  await expect.poll(async () => (await call('ticket.chat.list', { key })).messages, wait).toContainEqual(expect.objectContaining({ authorKind: 'user', text: reply }))
  await expect.poll(async () => (await call('ticket.chat.list', { key })).messages, wait).toContainEqual(expect.objectContaining({ authorKind: 'bot', text: 'Received the ticket update.' }))
}
