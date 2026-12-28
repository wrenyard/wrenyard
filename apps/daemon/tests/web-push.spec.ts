import { createECDH, createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaultNotificationKinds, notificationKindGroups } from '@wrenyard/protocol/web-push'
import { eventNotification, sendOutcomeBark, WebPushStore } from '../lib/server/web-push.mts'

vi.mock('node:fs/promises', async original => {
  const real = await original<typeof fsPromises>()
  return { ...real, rename: vi.fn(real.rename) }
})
const realFsPromises = await vi.importActual<typeof fsPromises>('node:fs/promises')

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

let root: string
const log = vi.fn()
const deviceKey = createECDH('prime256v1')
const publicKey = deviceKey.generateKeys()
const auth = randomBytes(16)
const keys = { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') }
const endpoint = 'https://fcm.googleapis.com/fcm/send/device'
const devices = () => JSON.parse(readFileSync(join(root, 'web-push-subscriptions.json'), 'utf8')).devices

beforeEach(async () => {
  log.mockClear()
  root = mkdtempSync(join(tmpdir(), 'push-spec-'))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
})
afterEach(async () => {
  vi.mocked(fsPromises.rename).mockReset().mockImplementation(realFsPromises.rename)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

// Notification filtering specification NTQ_1a.
it('classifies an unresolved decision as review and a normal bot message by its own kind', () => {
  const event = { kind: 'channel.bot_message', id: 'message', source: 'test', refs: {}, severity: 'info' as const, occurredAt: '',
    data: { channelId: 'channel', channelName: 'Design', botName: 'Design assistant', threadRootId: 'thread', summary: 'Design update' } }
  expect(eventNotification({ ...event, data: { ...event.data, decision: true } })?.kind).toBe('review')
  expect(eventNotification({ ...event, data: { ...event.data, decision: false } })?.kind).toBe('channel.bot_message')
})

it('guides review notifications to the project channel topic', () => {
  const event = { kind: 'ticket.escalated', id: 'review', source: 'test', refs: {}, severity: 'info' as const, occurredAt: '',
    data: { key: 'TKT-1', title: 'Review export', reason: 'review_requested' } }
  expect(eventNotification(event)).toMatchObject({ title: '需要你验收：Review export', body: '请到频道话题回复，告诉项目 Bot 如何处理。', url: '/needs-review?ticket=TKT-1' })
})
it('migrates v6 subscriptions before dispatch and persists grouped opt-ins across restarts', async () => {
  const customized = endpoint + '-partial'
  const optedOut = endpoint + '-empty'
  writeFileSync(join(root, 'web-push-subscriptions.json'), JSON.stringify({ version: 6, devices: [
    { endpoint, keys, filters: ['review', 'ticket.escalated', 'rsi_update.failed', 'done'] },
    { endpoint: customized, keys, filters: ['blocked', 'channel.bot_message'] }, { endpoint: optedOut, keys, filters: [] },
  ] }))
  const online = new Set([endpoint, customized, optedOut].map(url => createHash('sha256').update(url).digest('hex')))
  const flow = { id: 'done', kind: 'done', title: 'Done', body: 'Export', tag: 'ticket:TKT-1', url: '/tasks?ticket=TKT-1' } as const
  const review = { id: 'review', kind: 'review', title: 'Review', body: 'Export', tag: 'review:TKT-1', url: '/needs-review?ticket=TKT-1' } as const
  let store = await WebPushStore.open(root, log)
  try {
    expect(devices().map((device: { filters: string[] }) => device.filters)).toEqual([defaultNotificationKinds, ['done', 'blocked', 'channel.bot_message'], []])
    expect(JSON.parse(readFileSync(join(root, 'web-push-subscriptions.json'), 'utf8')).version).toBe(9)
    await store.dispatch(review, online)
    expect(store.status(endpoint).lastDelivery).toMatchObject({ kind: 'review', outcome: 'online' })
    expect(store.status(customized).lastDelivery).toBeUndefined()
    await store.dispatch(flow, online)
    expect(store.status(endpoint).lastDelivery?.kind).toBe('review')
    expect(store.status(optedOut).lastDelivery).toBeUndefined()
    expect(store.status(customized).lastDelivery?.kind).toBe('done')
    const alertEvent = { id: 'alert', kind: 'bot.alert', source: 'bot', refs: {}, severity: 'warning' as const, occurredAt: '',
      data: { botId: 'helper', title: 'Queue blocked', detail: 'Check the export.' } }
    const alert = eventNotification(alertEvent)!
    expect(alert).toMatchObject({ kind: 'bot.alert', url: '/dm?id=helper', body: 'Check the export.' })
    expect(eventNotification({ ...alertEvent, data: { ...alertEvent.data, messageId: 'alert:w1' } }))
      .toMatchObject({ kind: 'bot.alert', url: '/dm?id=helper&message=alert%3Aw1' })
    expect(eventNotification({ ...alertEvent, data: { ...alertEvent.data, channelId: 'ch_proj', messageId: 'alert:w2' } }))
      .toMatchObject({ kind: 'bot.alert', url: '/channel?id=ch_proj&message=alert%3Aw2' })
    expect(eventNotification({ ...alertEvent, data: { ...alertEvent.data, channelId: 'ch_proj', threadRootId: 'msg_root', messageId: 'alert:w3' } }))
      .toMatchObject({ kind: 'bot.alert', url: '/channel?id=ch_proj&thread=msg_root&message=alert%3Aw3' })
    await store.dispatch(alert, online)
    expect(store.status(optedOut).lastDelivery).toBeUndefined()
    expect(store.status(endpoint).lastDelivery).toMatchObject({ kind: 'bot.alert', outcome: 'online' })
    expect(eventNotification({ ...alertEvent, data: { ...alertEvent.data, app: false } })).toBeUndefined()
    await store.subscribe({ endpoint, keys, filters: [...notificationKindGroups.tickets] })
    await store.close()
    store = await WebPushStore.open(root, log)
    await store.dispatch(review, online)
    expect(store.status(endpoint).lastDelivery).toBeUndefined()
    await store.dispatch(flow, online)
    expect(store.status(endpoint).lastDelivery?.kind).toBe('done')
  } finally { await store.close() }
})

it('drains in-flight subscription writes on store close and rejects writes after close without touching disk', async () => {
  const store = await WebPushStore.open(root, log)
  const paused = deferred<void>()
  const release = deferred<void>()
  vi.mocked(fsPromises.rename).mockImplementationOnce(async (from, to) => {
    paused.resolve()
    await release.promise
    return realFsPromises.rename(from, to)
  })
  const device = { endpoint, keys, filters: [...defaultNotificationKinds] }
  const saving = store.subscribe(device)
  let queued: Promise<void> | undefined
  let closed = false
  let closing: Promise<void> | undefined
  try {
    await paused.promise
    queued = store.subscribe({ ...device, filters: [] })
    void queued.catch(() => undefined)
    closing = store.close().then(() => { closed = true })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(closed).toBe(false)
  } finally {
    release.resolve()
  }
  await Promise.all([saving, closing])
  await expect(queued).rejects.toMatchObject({ code: 'store_closed' })
  expect(devices()).toEqual([device])
  rmSync(root, { recursive: true, force: true })
  await expect(store.subscribe({ ...device, filters: [] })).rejects.toMatchObject({ code: 'store_closed' })
  await expect(store.remove(endpoint)).rejects.toMatchObject({ code: 'store_closed' })
  await expect(store.remove(endpoint, device)).resolves.toBeUndefined()
  expect(existsSync(root)).toBe(false)
})

const change = { kind: 'ticket.status_changed', id: 'change', source: 'test', refs: {}, severity: 'info' as const, occurredAt: '' }
const bark = { enabled: true, url: 'https://bark.example.com/device' }

it.each([
  ['story', undefined, '用户故事已完成', 'story.done', 'board', true],
  ['bug', undefined, '缺陷已修复', 'bug.done', 'tasks', true],
  ['bug', 'TKT-2', '缺陷已修复', 'done', 'tasks', false],
  ['task', undefined, '任务已完成', 'done', 'tasks', false],
  ['subtask', 'TKT-2', '任务已完成', 'done', 'tasks', false],
  ['epic', undefined, '史诗已完成', 'done', 'board', false],
] as const)('routes %s under %s to the right page and alert tier', async (ticketType, storyKey, label, kind, page, active) => {
  const data = { ticketType, storyKey, status: 'done', resolution: 'done', key: 'TKT-1', title: 'Export' }
  const notification = eventNotification({ ...change, data })!
  const title = `${label} · TKT-1`
  expect(notification).toMatchObject({ ticketType, kind, title, body: data.title, url: `/${page}?ticket=TKT-1` })
  expect(new Set<string>(defaultNotificationKinds).has(notification.kind)).toBe(active)
  const post = vi.fn(async (_url: URL, _options: RequestInit) => new Response())
  vi.stubGlobal('fetch', post)
  await sendOutcomeBark(notification, data.resolution, bark)
  expect(post).toHaveBeenCalledTimes(active ? 1 : 0)
  if (active) expect(JSON.parse(String(post.mock.calls[0]![1].body))).toEqual({ title, body: data.title })
})

it('keeps exceptional closes and disabled or critical-only Bark silent', async () => {
  const post = vi.fn()
  vi.stubGlobal('fetch', post)
  const data = { ticketType: 'bug', key: 'TKT-1', title: 'Export', status: 'done' }
  for (const resolution of ['duplicate', 'wontfix']) {
    const notification = eventNotification({ ...change, data: { ...data, resolution } })!
    expect(notification.title).toBe('缺陷已关闭 · TKT-1')
    await sendOutcomeBark(notification, resolution, bark)
  }
  const notification = eventNotification({ ...change, data })!
  await sendOutcomeBark(notification, 'done', { ...bark, enabled: false })
  await sendOutcomeBark(notification, 'done', { ...bark, minSeverity: 'critical' })
  expect(post).not.toHaveBeenCalled()
})

it('maps legacy task flow to the ticket page and ignores the retired review status', () => {
  const notify = (type: string, status: string) => eventNotification({ ...change, data: { key: 'TKT-1', title: 'Review export', type, status } })
  for (const [status, label] of Object.entries({ blocked: '已阻塞', done: '已完成' })) {
    for (const type of ['task', 'bug', 'subtask']) {
      expect(notify(type, status)).toMatchObject({ kind: status, title: `TKT-1 · ${label}`, body: 'Review export', url: '/tasks?ticket=TKT-1' })
    }
    expect(notify('story', status)).toMatchObject({ kind: status, title: `TKT-1 · ${label}`, body: 'Review export', url: '/board?ticket=TKT-1' })
    expect(notify('epic', status)).toBeUndefined()
  }
  expect(notify('task', 'todo')).toBeUndefined()
  expect(notify('task', 'in_progress')).toBeUndefined()
  expect(notify('task', 'in_review')).toBeUndefined()
})
