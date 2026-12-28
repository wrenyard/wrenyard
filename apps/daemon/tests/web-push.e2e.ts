import { execFileSync } from 'node:child_process'
import { createECDH, createHash, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { createServer } from 'node:http'
import { Agent, createServer as tlsServer } from 'node:https'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { importJWK, jwtVerify } from 'jose'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaultNotificationKinds, notificationKindGroups, notificationKinds } from '@wrenyard/protocol/web-push'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { pushTransport } from '../lib/server/web-push.mts'
import { closeServer, listen } from '../../../tests/spec/_sandbox.ts'
import { publishWrenyardEvent } from '../lib/events/event-bus.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { startWebServer } from '../lib/server/web-server.mts'

vi.mock('node:fs/promises', async original => {
  const real = await original<typeof fsPromises>()
  return { ...real, rename: vi.fn(real.rename) }
})
const realFsPromises = await vi.importActual<typeof fsPromises>('node:fs/promises')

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

// Act as the receiving user agent and authenticate/decrypt the RFC 8291 record.
function decrypt(record: Buffer) {
  const salt = record.subarray(0, 16)
  const sender = record.subarray(21, 21 + record[20]!)
  const ikm = hkdfSync('sha256', deviceKey.computeSecret(sender), auth, Buffer.concat([Buffer.from('WebPush: info\0'), publicKey, sender]), 32)
  const derive = (name: string, length: number) => Buffer.from(hkdfSync('sha256', Buffer.from(ikm), salt, `Content-Encoding: ${name}\0`, length))
  const cipher = createDecipheriv('aes-128-gcm', derive('aes128gcm', 16), derive('nonce', 12))
  cipher.setAuthTag(record.subarray(-16))
  const plain = Buffer.concat([cipher.update(record.subarray(21 + sender.length, -16)), cipher.final()])
  expect(plain.at(-1)).toBe(2)
  return JSON.parse(plain.subarray(0, -1).toString())
}

async function verify_PUSH_1b() {
  const keyFile = join(root, 'key.pem'), certFile = join(root, 'cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=fcm.googleapis.com',
    '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' })
  const cert = readFileSync(certFile, 'utf8')
  const previous = getCACertificates()
  setDefaultCACertificates([...previous, cert])
  const requests: { path: string; encoding?: string | string[]; authorization?: string; bytes: Buffer }[] = []
  const provider = tlsServer({ cert, key: readFileSync(keyFile) }, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({ path: req.url!, encoding: req.headers['content-encoding'],
      authorization: req.headers.authorization, bytes: Buffer.concat(chunks) })
    res.writeHead(Number(req.url!.split('/').at(-1)) || 201, { Connection: 'close' }).end()
  })
  const proxy = createServer()
  let rejectProxy = false
  proxy.on('connect', (req, socket) => {
    if (rejectProxy) { socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'); return }
    if (req.url !== 'fcm.googleapis.com:443') { socket.destroy(); return }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    provider.emit('connection', socket)
  })
  try {
    vi.stubEnv('HTTPS_PROXY', `http://127.0.0.1:${await listen(proxy)}`)
    const direct = new Agent()
    expect(pushTransport('https://web.push.apple.com/example', direct)).toEqual({ agent: direct })
    direct.destroy()
    for (const suffix of ['device', '404', '410', '503']) {
      expect((await subscribe('POST', { keys, endpoint: endpoint.replace('device', suffix), filters: notificationKinds })).status).toBe(204)
    }
    const ticket = TicketBoard.run(root, false, board => board.create({ title: 'Delivery', project: 'exporter', status: 'todo' }))
    TicketBoard.run(root, false, board => board.claim(ticket.key, { todo_id: '12345678', worktree_id: 'export', branch: 'export' }))
    TicketBoard.run(root, false, board => board.handoff(ticket.key, 'abcd1234'))
    // December 4 notification decision: neither starting work nor a handoff awaiting a verdict sends a push.
    // A managed ticket stays in progress for the human decision, so only the Owner escalation notifies.
    TicketBoard.run(root, false, board => board.recordReview(ticket.key, 'abcd1234', reviewIntentHash(board.view(ticket.key)), {
      decisionNeeded: true, whatChanged: 'Export updated', whatVerified: 'Gates completed', reason: 'Confirm the export format',
    }, []))
    await vi.waitFor(() => expect(devices().map((d: { endpoint: string }) => d.endpoint)).toEqual([endpoint, endpoint.replace('device', '503')]))
    await vi.waitFor(() => expect(requests.filter(item => item.path.endsWith('device'))).toHaveLength(1))
    expect(requests.filter(item => item.path.endsWith('device')).map(item => decrypt(item.bytes).kind)).toEqual(['ticket.escalated'])
    expect((await subscribe('POST', { keys, endpoint, filters: notificationKindGroups.tickets, filtersVersion: 7 })).status).toBe(204)
    TicketBoard.run(root, false, board => board.completeDelivery(ticket.key, { actor: 'router' }, { candidate: 'abcd1234', commit: 'abcd1234', released: false, evidence: [] }))
    await vi.waitFor(() => expect(requests.filter(item => item.path.endsWith('device'))).toHaveLength(2))
    expect((await subscribe('POST', { keys, endpoint, filters: notificationKinds })).status).toBe(204)
    // Human To-Do spec: a project channel reply reaches the device independently of decisions.
    const channels = new ChannelStore({ stateRoot: root, workspaceRoot: root, botName: () => 'Export assistant' })
    await channels.reconcileProjectChannels(['exporter'])
    const channel = (await channels.getChannelByRootProject('exporter'))!
    const parent = await channels.postMessage({ channelId: channel.id, authorKind: 'user', authorId: 'local', text: 'Status?' })
    const reply = await channels.replyInThread({ channelId: channel.id, threadRootId: parent.id, authorKind: 'bot', authorId: channel.ownerBotId, text: '好'.repeat(125) })
    await vi.waitFor(() => expect(requests.filter(item => item.path.endsWith('device'))).toHaveLength(3))
    const escalation = await channels.postCard({ channelId: channel.id, authorKind: 'system', authorId: 'ticket-board', text: 'failed_spec_tests',
      card: { kind: 'ticket', ticketKey: ticket.key, project: 'exporter', title: 'Export', status: 'blocked', specSummary: { passed: 0, total: 1 },
        escalation: { reason: 'failed_spec_tests', summary: 'Export validation failed' } } }, undefined, 'export-check')
    await vi.waitFor(() => expect(requests.filter(item => item.path.endsWith('device'))).toHaveLength(4))
    expect(await channels.listStandaloneDecisions([channel])).toEqual([])
    const decision = await channels.postCard({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', decisionId: 'approval', prompt: 'Approve export?', options: [{ id: 'approve', label: 'Approve' }] } })
    await vi.waitFor(() => expect(requests.filter(item => item.path.endsWith('device'))).toHaveLength(5))
    expect((await subscribe('POST', { endpoint, keys })).status).toBe(204)
    for (const [kind, data] of [['ticket.status_changed', { status: 'blocked', key: ticket.key }], ['ticket.escalated', { key: ticket.key }],
      ['rsi_update.failed', { channelId: 'updates' }], ['ticket.status_changed', { status: 'done', key: ticket.key }]] as const) {
      await publishWrenyardEvent({ kind, data, id: kind, refs: {}, source: 'test', occurredAt: new Date().toISOString(), severity: 'warning' })
    }
    const device = createHash('sha256').update(endpoint).digest('hex')
    const stream = await fetch(`${server.status.url}/api/events?device=${device}`)
    try {
      await publishWrenyardEvent({ kind: 'ticket.escalated', data: { key: ticket.key }, id: 'online-only', refs: {}, source: 'test', occurredAt: new Date().toISOString(), severity: 'warning' })
      const reader = stream.body!.getReader()
      let frame = ''
      while (!frame.includes('web.notification')) frame += new TextDecoder().decode((await reader.read()).value)
      expect(frame).toContain(`ticket:${ticket.key}`)
      reader.releaseLock()
    } finally { await stream.body!.cancel() }
    const delivered = requests.filter(item => item.path.endsWith('device'))
    expect(delivered.map(item => decrypt(item.bytes).kind)).toEqual(['ticket.escalated', 'done', 'channel.bot_message', 'channel.bot_message', 'review', 'ticket.escalated', 'rsi_update.failed'])
    const raw = Buffer.from(await key(), 'base64url')
    const vapid = await importJWK({ kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, 'ES256')
    for (const item of delivered) {
      expect(item.encoding).toBe('aes128gcm')
      const token = /^vapid t=([^,]+)/.exec(item.authorization!)![1]!
      await jwtVerify(token, vapid, { audience: 'https://fcm.googleapis.com', algorithms: ['ES256'] })
      const message = decrypt(item.bytes)
      if (message.kind === 'rsi_update.failed') expect(message.url).toBe('/channel?id=updates')
      else if (message.id === escalation.id) expect(message).toMatchObject({ body: 'Export validation failed',
        url: `/channel?id=${channel.id}&thread=${escalation.id}&message=${escalation.id}` })
      else if (message.id === decision.id) expect(message).toMatchObject({ title: `需要关注 · #${channel.name}`, body: 'Approve export?',
        url: `/channel?id=${channel.id}&thread=${decision.id}&message=${decision.id}` })
      else if (message.kind === 'channel.bot_message') expect(message).toMatchObject({ id: reply.id, title: `#${channel.name}`,
        body: '好'.repeat(120), url: `/channel?id=${channel.id}&thread=${parent.id}&message=${reply.id}` })
      else if (message.tag === `review:${ticket.key}`) expect(message).toMatchObject({ title: '需要你验收：Delivery', body: '请到频道话题回复，告诉项目 Bot 如何处理。',
        url: `/needs-review?ticket=${ticket.key}` })
      else if (message.kind === 'in_progress') expect(message).toMatchObject({ title: `${ticket.key} · 待验收`, body: 'Delivery',
        tag: `ticket:${ticket.key}`, url: `/tasks?ticket=${ticket.key}` })
      else if (message.kind === 'done') expect(message).toMatchObject({
        title: `任务已完成 · ${ticket.key}`, ticketType: 'task', body: 'Delivery', tag: `ticket:${ticket.key}`, url: `/tasks?ticket=${ticket.key}` })
      else expect(message).toMatchObject({ tag: `ticket:${ticket.key}`, url: `/board?ticket=${ticket.key}` })
    }
    await subscribe('POST', { endpoint, keys, filters: [] })
    const statusBeforeTest = await pushStatus(endpoint)
    expect(statusBeforeTest).toMatchObject({ registered: true, lastDelivery: { kind: 'ticket.escalated', outcome: 'online' } })
    const testStream = await fetch(`${server.status.url}/api/events?device=${device}`)
    try {
      const result = await (await pushRequest('test', 'POST', { endpoint })).json()
      expect(result).toMatchObject({ registered: true, lastDelivery: { kind: 'test', outcome: 'accepted', status: 201 } })
      expect(await pushStatus(endpoint)).toEqual(result)
      expect(decrypt(requests.at(-1)!.bytes)).toMatchObject({ kind: 'test', url: '/settings' })
    } finally { await testStream.body!.cancel() }

    const unavailable = endpoint.replace('device', '503')
    const failed = await (await pushRequest('test', 'POST', { endpoint: unavailable })).json()
    expect(failed).toMatchObject({ registered: true, lastDelivery: { outcome: 'failed', status: 503 } })
    expect(log).toHaveBeenCalledWith('warn', 'Web Push delivery', expect.objectContaining({ outcome: 'failed', status: 503, kind: 'test' }))
    expect(log).toHaveBeenCalledWith('warn', 'Web Push delivery', expect.objectContaining({ outcome: 'expired', status: 410 }))
    expect(log).toHaveBeenCalledWith('info', 'Web Push delivery', expect.objectContaining({ outcome: 'accepted', status: 201, kind: 'test' }))
    rejectProxy = true
    const proxyFailure = await (await pushRequest('test', 'POST', { endpoint })).json()
    expect(proxyFailure).toMatchObject({ registered: true, lastDelivery: { kind: 'test', outcome: 'failed', status: 407 } })
    expect(log).toHaveBeenCalledWith('warn', 'Web Push delivery', expect.objectContaining({ outcome: 'failed', status: 407 }))
    expect(JSON.stringify(log.mock.calls)).not.toContain(endpoint)
  } finally { setDefaultCACertificates(previous); await closeServer(proxy) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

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

defineSpecSuite({ name: 'Daemon Web Push', features: [feature('Device notifications', [
  rule('subscriptions', 'Subscription state survives restart', [example('PUSH_1a', 'Persists VAPID keys and supports idempotent subscription CRUD')]),
  rule('delivery', 'Ticket events reach eligible devices', [example('PUSH_1b', 'Verifies transport, encrypted payloads, deep links and expired endpoint cleanup')]),
])] }, { verify_PUSH_1a, verify_PUSH_1b })
