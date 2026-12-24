import { createECDH, createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaultNotificationKinds, notificationKindGroups, notificationKinds } from '@wrenyard/protocol/web-push'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { eventNotification, WebPushStore } from '../lib/server/web-push.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { startWebServer } from '../lib/server/web-server.mts'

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
let server: Awaited<ReturnType<typeof startWebServer>>
const log = vi.fn()
const start = () => startWebServer({ ipcPath: join(root, 'unused.sock'), workspace: () => root, warn: error => { throw error }, logPush: log, nodeId: '4a3b2c1d-0e9f-4a8b-8c7d-6e5f4a3b2c1d' })
const key = async () => (await (await fetch(`${server.status.url}/api/push/vapid-public-key`)).json()).publicKey as string
const deviceKey = createECDH('prime256v1')
const publicKey = deviceKey.generateKeys()
const auth = randomBytes(16)
const keys = { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') }
const endpoint = 'https://fcm.googleapis.com/fcm/send/device'
const pushRequest = (path: string, method: string, body: unknown) => fetch(`${server.status.url}/api/push/${path}`, {
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})
const subscribe = (method: string, body: unknown) => pushRequest('subscribe', method, body)
const pushStatus = async (endpoint: string) => (await pushRequest('status', 'POST', { endpoint })).json()
const devices = () => JSON.parse(readFileSync(join(root, 'web-push-subscriptions.json'), 'utf8')).devices

beforeEach(async () => {
  log.mockClear()
  root = mkdtempSync(join(tmpdir(), 'push-spec-'))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  vi.stubEnv('WRENYARD_WEB_PORT', '0')
  server = await start()
  expect(server.status.enabled).toBe(true)
})
afterEach(async () => {
  vi.mocked(fsPromises.rename).mockReset().mockImplementation(realFsPromises.rename)
  await server?.close()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function verify_PUSH_1a() {
  const initial = await key()
  expect(Buffer.from(initial, 'base64url')).toHaveLength(65)
  expect(await (await fetch(`${server.status.url}/api/push/vapid-public-key`)).json()).toEqual({ publicKey: initial })
  const invalidSubscriptions = [{ endpoint }, { keys, endpoint: 'https://localhost/private' }, { endpoint, keys: { ...keys, auth: '' } },
    { endpoint, keys: { ...keys, auth: [keys.auth] } }, { endpoint, keys, filters: ['unknown'] }]
  for (const invalid of invalidSubscriptions) {
    expect((await subscribe('POST', invalid)).status).toBe(400)
  }
  expect(await pushStatus(endpoint)).toEqual({ registered: false })
  expect(await (await pushRequest('test', 'POST', { endpoint })).json()).toEqual({ registered: false })
  const file = join(root, 'web-push-subscriptions.json')
  mkdirSync(file)
  expect((await subscribe('POST', { endpoint, keys })).status).toBe(500)
  expect(await pushStatus(endpoint)).toEqual({ registered: false })
  expect(log).toHaveBeenCalledWith('warn', 'Web Push subscription write failed', expect.objectContaining({ host: 'fcm.googleapis.com' }))
  rmSync(file, { recursive: true })
  const apple = 'https://web.push.apple.com/device'
  expect((await subscribe('POST', { endpoint: apple, keys: { auth: `${keys.auth}==`, p256dh: `${keys.p256dh}=` } })).status).toBe(204)
  expect(devices()).toEqual([{ endpoint: apple, keys, filters: defaultNotificationKinds }])
  expect((await subscribe('DELETE', { endpoint: apple })).status).toBe(204)
  expect((await subscribe('POST', { endpoint, keys })).status).toBe(204)
  // A v6 page can re-register its default filters after the daemon upgrades.
  expect((await subscribe('POST', { endpoint, keys, filters: ['review', 'ticket.escalated', 'rsi_update.failed', 'done'] })).status).toBe(204)
  expect(devices()).toEqual([{ endpoint, keys, filters: defaultNotificationKinds }])
  // A subscriber from an older client can still save its other filters.
  expect((await subscribe('POST', { endpoint, keys, filters: ['in_progress', 'resource.peak', 'done'] })).status).toBe(204)
  expect(devices()).toEqual([{ endpoint, keys, filters: notificationKindGroups.tickets }])
  await server.close()
  server = await start()
  expect(await key()).toBe(initial)
  expect(await pushStatus(endpoint)).toEqual({ registered: true })
  for (let i = 0; i < 2; i++) expect((await subscribe('DELETE', { endpoint })).status).toBe(204)
  expect(devices()).toEqual([])
}

// Source: Multi-device environment management spec, F2 (ticket updates and notifications).
it('refreshes visible remote execution tickets without sending their approval reminders', async () => {
  for (const [name, host] of [['shared', hostname()], ['hidden', 'remote-device.invalid']]) {
    const dir = join(root, 'projects', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${name}.wyproj`), JSON.stringify({ name, description: 'Project fixture', hosts: { [host]: root, 'remote-execution-device': root } }))
  }
  const { local, remote, hidden } = TicketBoard.run(root, false, board => ({
    local: board.create({ project: 'shared', title: 'Local task' }),
    remote: board.create({ project: 'shared', title: 'Remote task', env: 'remote-execution-device' }),
    hidden: board.create({ project: 'hidden', title: 'Hidden task' }),
  }))
  expect((await subscribe('POST', { endpoint, keys, filters: notificationKinds })).status).toBe(204)
  const device = createHash('sha256').update(endpoint).digest('hex')
  const stream = await fetch(`${server.status.url}/api/events?device=${device}`, { signal: AbortSignal.timeout(5000) })
  const reader = stream.body!.getReader()
  const decoder = new TextDecoder()
  try {
    TicketBoard.run(root, false, board => {
      for (const [ticket, id] of [[remote, 'abcd1234'], [hidden, 'abcd1235']] as const) {
        const commit = 'a'.repeat(40)
        board.claim(ticket.key, { todo_id: id, worktree_id: id, branch: 'fixture/review' })
        board.handoff(ticket.key, commit)
        board.recordReview(ticket.key, commit, reviewIntentHash(board.view(ticket.key)), {
          whatChanged: 'Updated export', whatVerified: 'Export spec', decisionNeeded: true, reason: 'Approve the export',
        }, [])
      }
      board.move(local.key, 'in_progress', 'worker')
    })
    const events: { kind: string; data?: { key?: string } }[] = []
    let pending = ''
    while (!events.some(event => event.data?.key === local.key)) {
      const { value, done } = await reader.read()
      if (done) break
      const frames = (pending + decoder.decode(value, { stream: true })).split('\n\n')
      pending = frames.pop()!
      for (const frame of frames) if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6)))
    }
    expect(events).toEqual([
      { kind: 'workspace.changed' }, { kind: 'workspace.changed' },
      expect.objectContaining({ kind: 'ticket.status_changed', data: expect.objectContaining({ key: local.key }) }),
    ])
    expect(await pushStatus(endpoint)).toEqual({ registered: true })
  } finally { await reader.cancel() }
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
    expect(JSON.parse(readFileSync(join(root, 'web-push-subscriptions.json'), 'utf8')).version).toBe(8)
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

// Regression: closing the web server or push store must drain in-flight atomic renames before directory cleanup.
it('waits for in-flight push store initialization before closing so directory cleanup cannot race rename', async () => {
  expect(existsSync(join(root, 'web-push-vapid.json'))).toBe(false)
  const paused = deferred<void>()
  const release = deferred<void>()
  vi.mocked(fsPromises.rename).mockImplementationOnce(async (from, to) => {
    paused.resolve()
    await release.promise
    return realFsPromises.rename(from, to)
  })
  const request = fetch(`${server.status.url}/api/push/vapid-public-key`).catch(() => undefined)
  let closed = false
  let closing: Promise<void> | undefined
  try {
    await paused.promise
    closing = server.close().then(() => { closed = true })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(closed).toBe(false)
  } finally {
    release.resolve()
  }
  await closing
  await request
  rmSync(root, { recursive: true, force: true })
  expect(existsSync(root)).toBe(false)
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

it('maps task flow to the ticket page and ignores the retired review status', () => {
  const event = { kind: 'ticket.status_changed', id: 'change', source: 'test', refs: {}, severity: 'info' as const, occurredAt: '' }
  const notify = (type: string, status: string) => eventNotification({ ...event, data: { key: 'TKT-1', title: 'Review export', type, status } })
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

// PUSH_1b issues a TLS certificate with openssl in a child process: see web-push.e2e.ts.
defineSpecSuite({ name: 'Daemon Web Push', features: [feature('Device notifications', [
  rule('subscriptions', 'Subscription state survives restart', [example('PUSH_1a', 'Persists VAPID keys and supports idempotent subscription CRUD')]),
])] }, { verify_PUSH_1a })
