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
  if (guard === 'pending' || guard === 'failed') {
    expect(wake).toHaveBeenCalledTimes(1)
    expect(wake).toHaveBeenCalledWith(
      expect.objectContaining({ rootProject: project }),
      expect.objectContaining({ storyKey: key, taskKey: task, criteria: ['ac1'] }),
    )
  } else {
    expect(wake).not.toHaveBeenCalled()
  }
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
  child(key, { title: 'Write CSV timestamp', story_ac_ids: ['ac2'] })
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

it('wakes and closes a Story once all non-cancelled unlinked tasks finish', async () => {
  const key = story({
    story_fields: {
      user_value: 'Verify exports',
      acceptance_criteria: [
        { given: 'Reports', when: 'Exported', then: 'CSV is available' },
        { given: 'Reports', when: 'Timed', then: 'Timestamp is shown' },
      ],
    },
  })
  const first = child(key, { title: 'Write CSV header' })
  const second = child(key, { title: 'Write CSV timestamp' })
  const cancelled = child(key, { title: 'Dropped CSV format' })
  board(b => b.move(cancelled, 'cancelled', 'local', 'Dropped'))

  await complete(first)
  expect(wake).not.toHaveBeenCalled()
  await expect(mark(key, 'passed')).rejects.toMatchObject({ code: 'story_ac_unmet' })

  await complete(second)
  expect(wake).toHaveBeenCalledTimes(1)
  expect(wake).toHaveBeenLastCalledWith(
    expect.objectContaining({ rootProject: project }),
    expect.objectContaining({ storyKey: key, taskKey: second, criteria: ['ac1', 'ac2'] }),
  )

  const afterFirst = await service.operations['ticket.ac.mark']({ key, id: 'ac1', status: 'passed', actor: 'bot:reports-bot', note: 'CSV checked' })
  expect(afterFirst.status).toBe('in_progress')
  const closed = await service.operations['ticket.ac.mark']({ key, id: 'ac2', status: 'passed', actor: 'bot:reports-bot', note: 'Timestamp checked' })
  expect(closed).toMatchObject({ status: 'done', resolution: 'done' })
  expect(closed.history.at(-1)).toMatchObject({ actor: 'system', reason: '全部子单已完成且 AC 核验通过，自动关闭' })
})

it('keeps explicit AC binding precision while falling back for unbound ACs after all children finish', async () => {
  const key = story({
    story_fields: {
      user_value: 'Verify exports',
      acceptance_criteria: [
        { given: 'Reports', when: 'Exported', then: 'CSV is available' },
        { given: 'Reports', when: 'Timed', then: 'Timestamp is shown' },
      ],
    },
  })
  const bound = child(key, { title: 'Write CSV', story_ac_ids: ['ac1'] })
  const unlinked = child(key, { title: 'Add timestamp' })

  await complete(bound)
  expect(wake).toHaveBeenCalledTimes(1)
  expect(wake).toHaveBeenLastCalledWith(
    expect.objectContaining({ rootProject: project }),
    expect.objectContaining({ storyKey: key, taskKey: bound, criteria: ['ac1'] }),
  )
  await expect(service.operations['ticket.ac.mark']({ key, id: 'ac2', status: 'passed', actor: 'bot:reports-bot', note: 'Too early' }))
    .rejects.toMatchObject({ code: 'story_ac_unmet' })
  const markedAc1 = await service.operations['ticket.ac.mark']({ key, id: 'ac1', status: 'passed', actor: 'bot:reports-bot', note: 'CSV verified' })
  expect(markedAc1.status).toBe('in_progress')

  await complete(unlinked)
  expect(wake).toHaveBeenCalledTimes(2)
  expect(wake).toHaveBeenLastCalledWith(
    expect.objectContaining({ rootProject: project }),
    expect.objectContaining({ storyKey: key, taskKey: unlinked, criteria: ['ac2'] }),
  )
  const closed = await service.operations['ticket.ac.mark']({ key, id: 'ac2', status: 'passed', actor: 'bot:reports-bot', note: 'Timestamp verified' })
  expect(closed).toMatchObject({ status: 'done', resolution: 'done' })
})

it('rejects passing unbound Story AC when no valid completed child exists', async () => {
  const emptyStory = story()
  await expect(mark(emptyStory, 'passed')).rejects.toMatchObject({ code: 'story_ac_unmet' })

  const cancelledOnly = story()
  const dropped = child(cancelledOnly)
  board(b => b.move(dropped, 'cancelled', 'local', 'Dropped'))
  await expect(mark(cancelledOnly, 'passed')).rejects.toMatchObject({ code: 'story_ac_unmet' })
})

it('bubbles child Story completion to wake parent Story AC verification and auto-closes parent Story', async () => {
  const parent = story({
    title: 'Parent reporting story',
    story_fields: {
      user_value: 'Verify full reporting flow',
      acceptance_criteria: [
        { given: 'Sub-stories', when: 'All done', then: 'Parent criteria can be verified' },
        { given: 'Sub-stories', when: 'Verified', then: 'Parent closes automatically' },
      ],
    },
  })
  const firstChild = story({ parent, title: 'Child story one' })
  const secondChild = story({ parent, title: 'Child story two' })
  const cancelledChild = story({ parent, title: 'Cancelled child story' })
  board(b => b.move(cancelledChild, 'cancelled', 'local', 'Out of scope'))

  const firstTask = child(firstChild, { title: 'Task for child one' })
  const secondTask = child(secondChild, { title: 'Task for child two' })

  await complete(firstTask)
  expect(wake).toHaveBeenCalledTimes(1)
  expect(wake).toHaveBeenLastCalledWith(
    expect.objectContaining({ rootProject: project }),
    expect.objectContaining({ storyKey: firstChild, taskKey: firstTask, criteria: ['ac1'] }),
  )
  expect((await mark(firstChild, 'passed')).status).toBe('done')
  expect((await view(parent)).status).toBe('in_progress')
  expect(wake).toHaveBeenCalledTimes(1)
  await expect(mark(parent, 'passed')).rejects.toMatchObject({ code: 'story_ac_unmet' })

  await complete(secondTask)
  expect(wake).toHaveBeenCalledTimes(2)
  expect(wake).toHaveBeenLastCalledWith(
    expect.objectContaining({ rootProject: project }),
    expect.objectContaining({ storyKey: secondChild, taskKey: secondTask, criteria: ['ac1'] }),
  )
  expect((await mark(secondChild, 'passed')).status).toBe('done')

  expect(wake).toHaveBeenCalledTimes(3)
  expect(wake).toHaveBeenLastCalledWith(
    expect.objectContaining({ rootProject: project }),
    expect.objectContaining({ storyKey: parent, taskKey: secondChild, criteria: ['ac1', 'ac2'] }),
  )

  const afterAc1 = await service.operations['ticket.ac.mark']({ key: parent, id: 'ac1', status: 'passed', actor: 'bot:reports-bot', note: 'First parent AC verified' })
  expect(afterAc1.status).toBe('in_progress')
  const closedParent = await service.operations['ticket.ac.mark']({ key: parent, id: 'ac2', status: 'passed', actor: 'bot:reports-bot', note: 'Second parent AC verified' })
  expect(closedParent).toMatchObject({ status: 'done', resolution: 'done' })
  expect(closedParent.history.at(-1)).toMatchObject({ actor: 'system', reason: '全部子单已完成且 AC 核验通过，自动关闭' })
})

it('bubbles auto-closed legacy child Story and manually closed child Story to parent Story verification', async () => {
  const parent = story({ title: 'Parent with legacy child' })
  const legacyChild = story({ parent, title: 'Legacy child story', story_fields: undefined })
  const task = child(legacyChild, { title: 'Finish legacy child' })

  await complete(task)
  expect((await view(legacyChild)).status).toBe('done')
  expect((await view(parent)).status).toBe('in_progress')
  expect(wake).toHaveBeenCalledTimes(1)
  expect(wake).toHaveBeenLastCalledWith(
    expect.objectContaining({ rootProject: project }),
    expect.objectContaining({ storyKey: parent, taskKey: legacyChild, criteria: ['ac1'] }),
  )
  expect((await mark(parent, 'passed')).status).toBe('done')

  const manualParent = story({ title: 'Parent with manually closed child' })
  const manualChild = story({ parent: manualParent, title: 'Manual child story' })
  await service.operations['ticket.close']({ key: manualChild, status: 'done', reason: 'Completed directly' })
  expect(wake).toHaveBeenCalledTimes(2)
  expect(wake).toHaveBeenLastCalledWith(
    expect.objectContaining({ rootProject: project }),
    expect.objectContaining({ storyKey: manualParent, taskKey: manualChild, criteria: ['ac1'] }),
  )
  expect((await mark(manualParent, 'passed')).status).toBe('done')
})
