import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, type ExpectStatic } from 'vitest'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { Sandbox } from '../../../tests/spec/_sandbox.ts'
import { initTicketSandbox, startTicketSandbox } from './ticket-pi-sandbox'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'

// Formal trigger specs exercise daemon IPC, an isolated board and scripted Pi turns.
const box = new Sandbox()
const wait = { timeout: 20_000, interval: 100 }
const reference = randomUUID()
let channelId: string
function call<M extends WrenyardMethod>(method: M, params: MethodParams<M>) {
  const options = method === 'ticket.chat.send' ? { timeoutMs: wait.timeout } : undefined
  return box.rpc<MethodResult<M>>(method, params, options)
}
const chat = async (key: string) => (await call('ticket.chat.list', { key })).messages
const messages = async () => (await call('channel.message.list', { channelId })).messages

beforeAll(async () => {
  await initTicketSandbox(box)
  const planning = join(box.workspace, 'projects', 'planning')
  await mkdir(planning, { recursive: true })
  await writeFile(join(planning, 'planning.fmproj'), JSON.stringify({ name: 'planning', description: 'Planning', hosts: { [hostname()]: box.root } }))
  const store = new ChannelStore({ workspaceRoot: box.workspace, stateRoot: box.env.WRENYARD_STATE_HOME })
  await store.reconcileProjectChannels(['planning'])
  channelId = (await store.getChannelByRootProject('planning'))!.id
  await store.updateChannel({ channelId, memberBotIds: ['peer'] })
  const triggers = [
    { id: 'announcement', on: 'ticket.created', filter: { labels: ['announce'], status: 'todo' }, channelId,
      prompt: 'Announce the new ticket {{ticket.key}} in one sentence including its key.' },
    { id: 'movement', on: 'ticket.status_changed', filter: { labels: ['track'], from: 'todo', to: 'in_progress' }, channelId,
      prompt: 'Announce the status change for {{ticket.key}} in one sentence including its key.' },
    { id: 'report', on: 'ticket.chat.report', filter: { labels: ['report'] }, channelId,
      prompt: 'Summarize the ticket report in one sentence including its full release reference.' },
  ]
  await mkdir(join(box.workspace, 'bots'), { recursive: true })
  // Leave the formats owner inactive so the escalation case observes only the ticket assistant's message.
  const formatsOwner = join(box.workspace, 'bots', 'formats-bot')
  await createBotDirectory(formatsOwner, { name: 'Formats owner', body: 'Handle escalations for the formats project.' }, false)
  await writeFile(join(formatsOwner, 'bot.json'), JSON.stringify({ enabled: false }))
  for (const bot of ['planning-bot', 'peer']) {
    const dir = join(box.workspace, 'bots', bot)
    await createBotDirectory(dir, { name: bot, body: 'Follow the configured ticket trigger instructions.' })
    await writeFile(join(dir, 'bot.json'), JSON.stringify({ enabled: true, triggers }))
  }
  await startTicketSandbox(box)
  expect(await call('agent.list', {})).toMatchObject({ bots: [{ id: 'formats-bot', enabled: false }, { id: 'peer', enabled: true }] })
}, 45_000)
afterAll(() => box.dispose(), 50_000)

// The exporter repair uses its own project and worktree, so it can overlap the shared-channel cases.
// Use each case's expect because an overlapping case can clear Vitest's global test context.
defineSpecSuite({ name: 'channel_bot_ticket_triggers_e2e', requireItemIds: true, timeoutMs: 320_000, features: [
  feature('Channel triggers and ticket escalation', [
    rule('TRG_2', 'Declarative channel triggers', [
      example('TRG_2a', 'A matching ticket.created wakes the channel owner'),
      example('TRG_2b', 'Only a matching committed status change fires the configured trigger'),
      example('TRG_2c', 'A matching ticket chat reply wakes the owner in the source thread'),
    ]),
    rule('ESC_1', 'Ticket-local repair and owner escalation', [
      example('ESC_1a', 'Retained changes and a failing spec are repaired in the original worktree'),
      example('ESC_1b', 'The anonymous assistant can escalate only to the project channel'),
    ]),
  ]),
] }, { verify_TRG_2a, verify_TRG_2b, verify_TRG_2c, verify_ESC_1a, verify_ESC_1b }, ['ESC_1a'])

async function verify_ESC_1a(_data: unknown, _tag: string, expect: ExpectStatic) {
  const project = 'exporter'
  const checkout = join(box.root, project)
  execFileSync('git', ['init', '-q', '-b', 'main', checkout])
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'init'], { cwd: checkout })
  await call('project.register', { project, description: 'Release exporter', checkout_path: checkout, git_remote: checkout, default_branch: 'main' })
  const tree = await call('project.worktree.create', { project })
  await writeFile(join(tree.path, 'release.txt'), reference)
  const { key } = await call('ticket.create', { project, status: 'todo', title: 'Publish the release reference', description: 'Preserve release.txt verbatim and commit the change. Satisfy all specified checks.' })
  await call('ticket.update', { key, worktree_id: tree.worktree_id, specs: { add: [{ feature: 'Release', rule: 'publish', example: 'Copy release.txt verbatim to published.txt', kind: 'example', status: 'pending', command: 'cmp release.txt published.txt' }] } })
  const tick = () => call('router.tick', { project })
  const advance = async () => { await tick(); return call('ticket.get', { key }) }
  // A fast Bot can finish rework between polls. Verify the two immutable integration receipts and the original commit.
  await expect.poll(advance, wait).toMatchObject({ status: 'done', spec_summary: { passed: 1 },
    sessions: expect.arrayContaining([expect.objectContaining({ kind: 'router-worker' })]),
    meta: { attempts: 1, worker_rounds: 1, worktree_id: null, branch: tree.branch, merged_branch: 'main' } })
  const delivered = await call('ticket.get', { key })
  const checks = delivered.meta?.ci_runs?.filter(run => run.phase === 'integration') ?? []
  expect(checks.map(run => run.items.map(item => item.status))).toEqual([['failed'], ['passed']])
  expect(delivered.history.filter(entry => entry.field === 'last_failure').map(entry => entry.summary)).toEqual(['failed_spec_tests'])
  expect(execFileSync('git', ['show', `${checks[0].commit}:release.txt`], { cwd: checkout, encoding: 'utf8' })).toBe(reference)
  expect(await readFile(join(checkout, 'published.txt'), 'utf8')).toBe(reference)
  expect(delivered.history.some(entry => entry.to_status === 'blocked')).toBe(false)
}

async function verify_ESC_1b(_data: unknown, _tag: string, expect: ExpectStatic) {
  const project = 'formats'
  await call('project.register', { project, description: 'Formats', checkout_path: box.root, git_remote: box.root })
  expect(await call('agent.list', {})).toMatchObject({ bots: [{ id: 'peer', enabled: true }] })
  const { key } = await call('ticket.create', { project, title: 'Choose the wire format', status: 'todo', sourceChannelId: channelId })
  await call('ticket.transition', { key, to: 'in_progress' })
  await call('ticket.chat.send', { key, message: 'Call message with to "#formats" and text "The project owner must choose CSV or JSON before work can proceed."' })
  const root = (await call('channel.list', {})).channels.find(c => c.rootProject === project)!
  const feed = (await call('channel.message.list', { channelId: root.id })).messages
  expect(feed).toMatchObject([{ cards: [{ ticketKey: key }] }])
  const thread = await call('channel.thread.list', { channelId: root.id, threadRootId: feed[0].id })
  expect(thread.replies).toMatchObject([{ authorKind: 'bot', authorId: `ticket-bot:${key}`, text: expect.stringContaining('CSV'), cards: [{ ticketKey: key }] }])
  expect((await messages()).filter(m => m.cards?.some(card => card.ticketKey === key))).toHaveLength(1)
}

async function verify_TRG_2c(_data: unknown, _tag: string, expect: ExpectStatic) {
  const parent = await call('ticket.create', { title: 'Release review', status: 'todo', sourceChannelId: channelId })
  const root = (await messages()).find(m => m.cards?.some(card => card.ticketKey === parent.key))!
  const thread = { channelId, threadRootId: root.id }
  const { key } = await call('ticket.create', { title: 'Share the release reference', labels: ['report'], sourceChannelId: channelId, sourceThreadId: root.id })
  const reply = await call('ticket.chat.send', { key, message: `Reply with the full release reference: ${reference}` })
  expect(reply).toMatchObject({ authorKind: 'bot', text: expect.stringContaining(reference) })
  expect(await chat(key)).toContainEqual(reply)
  const replies = async () => (await call('channel.thread.list', thread)).replies
  await expect.poll(replies, wait).toMatchObject([
    { authorKind: 'system', cards: [{ kind: 'ticket', ticketKey: key }] },
    { authorKind: 'bot', authorId: 'planning-bot', text: expect.stringContaining(reference) },
  ])
}

async function verify_TRG_2a(_data: unknown, _tag: string, expect: ExpectStatic) {
  const { key } = await call('ticket.create', { title: 'Announce the release', status: 'todo', labels: ['announce'] })
  await expect.poll(messages, wait).toContainEqual(expect.objectContaining({ authorId: 'planning-bot', text: expect.stringContaining(key) }))
  expect((await messages()).filter(m => m.text.includes(key))).toHaveLength(1)
  // The ticket thread holds system events only until someone speaks on it.
  expect((await chat(key)).filter(message => message.authorKind !== 'system')).toEqual([])
}

async function verify_TRG_2b(_data: unknown, _tag: string, expect: ExpectStatic) {
  const before = await messages()
  const { key } = await call('ticket.create', { title: 'Track status', status: 'todo', labels: ['track'] })
  await expect(call('ticket.transition', { key, to: 'in_review' as any })).rejects.toThrow()
  expect(await messages()).toEqual(before)
  await call('ticket.transition', { key, to: 'in_progress' })
  await expect.poll(messages, wait).toContainEqual(expect.objectContaining({ authorKind: 'bot', authorId: 'planning-bot', text: expect.stringContaining(key) }))
  expect((await messages()).slice(before.length)).toHaveLength(1)
}
