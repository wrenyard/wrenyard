import { recordMerge } from '../../../tests/spec/_ticket-delivery.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { ticketThreadFeed } from '../lib/core/ticket/thread-feed.mts'
import type { CreateInput } from '../lib/core/ticket/types.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { fixedBudget } from './resource-fixtures.ts'

const project = 'reports'
const story_fields = { user_value: 'Verify exports', acceptance_criteria: [{ given: 'Reports', when: 'Exported', then: 'CSV is available' }] }
let root: string, channels: ChannelStore, service: TicketRouterService, budget: Awaited<ReturnType<typeof fixedBudget>>
const wake = vi.fn(async () => true)
const board = <T,>(action: (b: TicketBoard) => T) => TicketBoard.run(root, false, action)
const view = (key: string) => TicketBoard.readLatest(root, b => b.view(key))
const story = (input: Partial<CreateInput> = {}) => board(b => {
  const ticket = b.create({ type: 'story', project, title: 'Export reports', story_fields, ...input })
  return b.move(ticket.key, 'in_progress', 'local').key
})
const child = (parent: string, input: Partial<CreateInput> = {}) => board(b => {
  const ticket = b.create({ type: 'task', project, title: 'Write CSV', parent, ...input })
  return b.move(ticket.key, 'in_progress', 'local').key
})
const mark = (key: string, status: 'passed' | 'failed' | 'skipped' = 'skipped', actor = 'bot:reports-bot') =>
  service.operations['ticket.ac.mark']({ key, id: 'ac1', status, actor, note: 'Reviewed the exported file' })
const complete = async (key: string) => {
  const done = board(b => recordMerge(b, key))
  await service.engine.verifyStoryAc!(done)
  return done
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'story-ac-'))
  const stateRoot = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  const config = normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir: root })
  channels = new ChannelStore({ workspaceRoot: root, stateRoot })
  await channels.reconcileProjectChannels([project])
  const bridge = new ChannelTicketBridge(root, channels, error => { throw error })
  bridge.wakeStoryAcVerification = wake.mockClear()
  budget = await fixedBudget()
  service = new TicketRouterService(root, () => config, budget, undefined, bridge, undefined, id => id === 'reports-bot')
})

afterEach(async () => {
  await service.stop()
  budget.close()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it('closes on the final AC mark in the original verification turn and publishes typed events', async ({ onTestFinished }) => {
  const key = story()
  const bug = child(key, { type: 'bug', story_ac_ids: ['ac1'] })
  const changes: unknown[] = []
  onTestFinished(getWrenyardEventBus().subscribe({ handle(event) {
    if (event.kind === 'ticket.status_changed' && event.data?.workspace === root && event.data.status === 'done') changes.push(event.data)
  } }))
  const done = await complete(bug)
  expect(wake).toHaveBeenCalledTimes(1)
  expect((await view(key)).status).toBe('in_progress')
  const result = await mark(key, 'passed')
  expect(result).toMatchObject({ status: 'done', resolution: 'done' })
  expect(result.history.at(-1)).toMatchObject({ reason: '全部子单已完成且 AC 核验通过，自动关闭', actor: 'system' })
  await service.engine.verifyStoryAc!(done)
  expect(wake).toHaveBeenCalledTimes(1)
  expect(changes).toEqual([
    expect.objectContaining({ key: bug, type: 'bug', ticketType: 'bug', storyKey: key, resolution: 'done' }),
    expect.objectContaining({ key, type: 'story', ticketType: 'story', resolution: 'done' }),
  ])
})

it('keeps legacy Story AC events readable alongside Agent decisions', async () => {
  const key = story()
  const ticket = await mark(key, 'failed')
  const decision = ticket.history.find(entry => entry.summary === 'AC ac1: failed')!
  ticket.history.unshift({ ...decision, id: 'old-mark', actor: 'local', summary: 'AC ac1: pending' })
  expect(ticketThreadFeed(ticket, { journal: [] }).map(event => event.text)).toEqual(expect.arrayContaining([
    'AC「CSV is available」待验收', 'AC「CSV is available」未通过',
  ]))
})

it('waits for the last unlinked child, cascades through a legacy Story and stops at the Epic', async () => {
  const epic = board(b => b.create({ type: 'epic', title: 'Reporting', project }).key)
  const parent = story({ parent: epic, story_fields: undefined })
  const key = story({ parent })
  const first = child(key, { story_ac_ids: ['ac1'] }), last = child(key)
  await mark(key)
  await complete(first)
  expect((await view(key)).status).toBe('in_progress')
  await complete(last)
  expect((await view(key)).status).toBe('done')
  expect((await view(parent)).history.at(-1)).toMatchObject({ to_status: 'done', reason: '全部子单已完成，自动关闭' })
  expect((await view(epic)).status).toBe('in_progress')
  expect(wake).not.toHaveBeenCalled()
})

it.each(['delivery', 'recovery'])('closes a legacy Story without a project channel on %s', async path => {
  const key = story({ project: null, story_fields: undefined })
  const task = child(key, { project: null })
  if (path === 'delivery') await complete(task)
  else await service.engine.verifyStoryAc!(board(b => recordMerge(b, task)))
  expect((await view(key)).status).toBe('done')
  expect(wake).not.toHaveBeenCalled()
})

it.each(['pending', 'failed', 'empty', 'cancelled', 'duplicate', 'wontfix', 'planning', 'blocked', 'decision'])('keeps the Story open with %s work', async guard => {
  const key = story()
  const task = guard === 'empty' ? undefined : child(key)
  if (guard === 'planning') board(b => b.sync(key, 'local'))
  if (guard === 'blocked') board(b => b.links(key, { blocked_by: [b.create({ title: 'Dependency', project }).key] }, false, 'local'))
  if (guard === 'decision') {
    const channel = (await channels.getChannelByRootProject(project))!
    await channels.postCard({ channelId: channel.id, authorId: channel.ownerBotId, authorKind: 'bot',
      card: { kind: 'decision', ticketKey: key, decisionId: 'approval', prompt: 'Approve?', options: [{ id: 'yes', label: 'Yes' }] } })
  }
  if (guard !== 'pending') await mark(key, guard === 'failed' ? 'failed' : 'skipped')
  if (task) {
    if (guard === 'duplicate' || guard === 'wontfix') await service.operations['ticket.close']({ key: task, resolution: guard, reason: guard })
    else if (guard === 'cancelled') {
      board(b => b.move(task, 'cancelled', 'local', 'Cancelled'))
      await mark(key)
    } else await complete(task)
  }
  expect((await view(key)).status).toBe('in_progress')
  expect(wake).not.toHaveBeenCalled()
})

it('skips waking until every non-cancelled execution ticket linked to the same AC is done', async () => {
  const key = story({
    story_fields: {
      user_value: 'Verify exports',
      acceptance_criteria: [
        { given: 'Reports', when: 'Exported', then: 'CSV is available' },
        { given: 'Reports', when: 'Timed', then: 'Timestamp is shown' },
      ],
    },
  })
  const first = child(key, { title: 'Write CSV header', story_ac_ids: ['ac1'] })
  const second = child(key, { title: 'Write CSV rows', story_ac_ids: ['ac1'] })
  const cancelled = child(key, { title: 'Cancelled CSV attempt', story_ac_ids: ['ac1'] })
  board(b => b.move(cancelled, 'cancelled', 'local', 'Superseded'))

  await complete(first)
  expect(wake).not.toHaveBeenCalled()

  await complete(second)
  expect(wake).toHaveBeenCalledTimes(1)
  expect(wake).toHaveBeenCalledWith(
    expect.objectContaining({ rootProject: project }),
    expect.objectContaining({ storyKey: key, taskKey: second, criteria: ['ac1'] }),
  )
})

it('wakes only for ACs whose linked non-cancelled sibling tasks are all done', async () => {
  const key = story({
    story_fields: {
      user_value: 'Verify exports',
      acceptance_criteria: [
        { given: 'Reports', when: 'Exported', then: 'CSV is available' },
        { given: 'Reports', when: 'Timed', then: 'Timestamp is shown' },
      ],
    },
  })
  const combined = child(key, { title: 'Header and timestamp', story_ac_ids: ['ac1', 'ac2'] })
  const remaining = child(key, { title: 'CSV body', story_ac_ids: ['ac1'] })
  const duplicate = child(key, { title: 'Duplicate CSV body', story_ac_ids: ['ac2'] })
  await service.operations['ticket.close']({ key: duplicate, resolution: 'duplicate', reason: 'Duplicate' })

  await complete(combined)
  expect(wake).toHaveBeenCalledTimes(1)
  expect(wake).toHaveBeenLastCalledWith(
    expect.objectContaining({ rootProject: project }),
    expect.objectContaining({ storyKey: key, taskKey: combined, criteria: ['ac2'] }),
  )

  await complete(remaining)
  expect(wake).toHaveBeenCalledTimes(2)
  expect(wake).toHaveBeenLastCalledWith(
    expect.objectContaining({ rootProject: project }),
    expect.objectContaining({ storyKey: key, taskKey: remaining, criteria: ['ac1'] }),
  )
})
