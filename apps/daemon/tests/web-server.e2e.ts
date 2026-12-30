import { createHash } from 'node:crypto'
import { mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { afterEach, expect, it } from 'vitest'
import { Sandbox, closeServer, listen } from '../../../tests/spec/_sandbox.ts'
import { channelAttachmentUrl, MAX_CHANNEL_ATTACHMENT_BYTES, type ChannelMessagePostResult, type ChannelRecord } from '@wrenyard/protocol/channel'
import { recordTestDelivery } from '../../../tests/spec/_web-daemon.ts'
import { workspaceHash } from '@wrenyard/paths'
import { renderTerminalPng } from '../lib/core/router/acceptance.mts'
import type { DaemonStatusResult } from '../lib/protocol/methods/daemon.mts'

/** Uncompressed solid-color RGB PNG built without an image library. */
function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const row = Buffer.alloc(1 + width * 3)
  for (let x = 0; x < width; x++) row.set(rgb, 1 + x * 3)
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 0 })), chunk('IEND', Buffer.alloc(0))])
}

let box: Sandbox
async function start(occupiedPort?: number) {
  box = new Sandbox()
  await box.init()
  const dir = join(box.root, 'web')
  await mkdir(dir)
  const html = await readFile(new URL('../../web/src/renderer/index.html', import.meta.url), 'utf8')
  await writeFile(join(dir, 'index.html'), html)
  Object.assign(box.env, { WRENYARD_WEB_DIR: dir })
  if (occupiedPort !== undefined) box.env.WRENYARD_WEB_PORT = String(occupiedPort)
  await box.start(undefined, { waitForReady: true })
  const { web } = await box.rpc<DaemonStatusResult>('daemon.status')
  return { web, html }
}
afterEach(async () => { await box?.dispose() })

it('serves the SPA and dispatches RPC, SSE and verified evidence through the running daemon', async () => {
  const { web, html } = await start()
  expect(box.env.WRENYARD_WEB_PORT).toBe('0')
  expect(web?.enabled).toBe(true)
  expect(web!.port).toBeGreaterThan(0)
  expect(web!.port).not.toBe(47821)
  const url = `http://127.0.0.1:${web!.port}`
  expect(web!.url).toBe(url)
  const { version } = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'))
  expect(await (await fetch(url + '/api/health')).json()).toEqual({ ok: true, web, nodeId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f-]{27}$/u), envName: hostname(), version })
  expect(await (await fetch(url + '/board/tickets')).text()).toBe(html)
  for (const path of ['/assets/missing.js', '/api/missing']) expect((await fetch(url + path)).status).toBe(404)
  const rpc = (method: string, params = {}) => fetch(url + '/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }) }).then(response => response.json())
  expect((await rpc('daemon.status')).result.web).toEqual(web)
  expect((await rpc('missing.method')).error.code).toBe(-32601)
  expect((await rpc('ticket.get', {})).error).toHaveProperty('code')
  expect((await fetch(url + '/api/rpc', { method: 'POST', body: '{}' })).status).toBe(415)
  expect((await fetch(url + '/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status).toBe(400)
  expect((await fetch(url + '/api/rpc', { headers: { Origin: 'https://example.com' } })).status).toBe(403)
  const abort = new AbortController()
  const stream = await fetch(url + '/api/events', { signal: abort.signal })
  expect(stream.headers.get('content-type')).toBe('text/event-stream')
  const reader = stream.body!.getReader()
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(': connected')
    const { key } = await box.rpc<{ key: string }>('ticket.create', { title: 'Browser acceptance', status: 'todo' })
    let text = ''
    while (!text.includes('ticket.create')) text += new TextDecoder().decode((await reader.read()).value)
    expect(text).toContain('workspace.changed')
    expect((await rpc('ticket.get', { key })).result).toMatchObject({ title: 'Browser acceptance', delivery_target: null })
    expect((await rpc('ticket.update', { key, deliver_to: null })).result.delivery_target).toBeNull()
    expect((await rpc('ticket.update', { key, deliver_to: 'main' })).error).toHaveProperty('code')
    expect((await rpc('ticket.get', { key })).result.delivery_target).toBeNull()
    await box.rpc('ticket.transition', { key, to: 'in_progress' })
    const folder = join(box.env.WRENYARD_STATE_HOME, 'evidence', key)
    await mkdir(folder, { recursive: true })
    const file = join(folder, 'acceptance.png')
    const bytes = await renderTerminalPng(['Browser acceptance'])
    const sha = createHash('sha256').update(bytes).digest('hex')
    await writeFile(file, bytes)
    await recordTestDelivery(box.workspace, key, [file])
    const resource = `${url}/api/evidence/${key}/${sha}`
    const whole = await fetch(resource)
    expect(whole.headers.get('content-type')).toBe('image/png')
    expect(whole.headers.get('content-disposition')).toBe('inline; filename="acceptance.png"; filename*=UTF-8\'\'acceptance.png')
    expect(Buffer.from(await whole.arrayBuffer())).toEqual(bytes)
    const crossSiteDownload = await fetch(resource, { headers: { 'sec-fetch-site': 'cross-site' } })
    expect(crossSiteDownload.status).toBe(200)
    expect(crossSiteDownload.headers.get('content-disposition')).toBe('inline; filename="acceptance.png"; filename*=UTF-8\'\'acceptance.png')
    const partial = await fetch(resource, { headers: { range: 'bytes=2-9' } })
    expect(partial.status).toBe(206)
    expect(Buffer.from(await partial.arrayBuffer())).toEqual(bytes.subarray(2, 10))
    expect((await fetch(resource, { headers: { range: 'bytes=-0' } })).status).toBe(416)
    await writeFile(file, 'changed')
    expect((await fetch(resource)).status).toBe(404)
  } finally { abort.abort() }
}, 45000)

// Source: Channel image uploads, storage and verified media acceptance.
it('accepts staged images through HTTP and IPC and serves only intact message attachments', async () => {
  const { web } = await start()
  const channel = (await box.rpc<{ channel: ChannelRecord }>('channel.create', { name: 'screenshots', ownerBotId: 'owner' })).channel
  const other = (await box.rpc<{ channel: ChannelRecord }>('channel.create', { name: 'other', ownerBotId: 'owner' })).channel
  const bytes = solidPng(16, 20, [12, 34, 56])
  const digest = createHash('sha256').update(bytes).digest('hex')
  const author = { authorId: 'user', authorKind: 'user' }
  const stage = (data: Buffer) => box.rpc<{ token: string }>('channel.attachment.upload', { channelId: channel.id, name: 'screen.png', data: data.toString('base64') })
  await expect(stage(Buffer.from('<svg/>'))).rejects.toThrow(/invalid channel attachment/)
  await expect(stage(Buffer.alloc(MAX_CHANNEL_ATTACHMENT_BYTES + 1))).rejects.toThrow(/20 MiB/)
  await expect(box.rpc('channel.attachment.upload', { channelId: '../other', name: 'screen.png', data: bytes.toString('base64') })).rejects.toThrow(/No channel/)
  const response = await fetch(`${web!.url}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'channel.attachment.upload', params: { channelId: channel.id, name: 'capture.png', data: bytes.toString('base64') } }) })
  expect(response.status).toBe(200)
  const { result: { token } } = await response.json()
  await expect(box.rpc('channel.message.post', { channelId: other.id, ...author, uploads: [token] })).rejects.toThrow(/Upload the channel attachment again/)
  await expect(box.rpc('channel.message.post', { channelId: channel.id, ...author, attachments: [{ sha256: digest }] })).rejects.toThrow()
  const { message } = await box.rpc<ChannelMessagePostResult>('channel.message.post', { channelId: channel.id, ...author, uploads: [token] })
  expect(message).toMatchObject({ text: '', attachments: [{ name: 'capture.png', mime: 'image/png', width: 16, height: 20, bytes: bytes.length, sha256: digest }] })
  await expect(box.rpc('channel.message.post', { channelId: channel.id, ...author, uploads: [token] })).rejects.toThrow(/Upload the channel attachment again/)
  const reply = { channelId: channel.id, ...author, text: 'See the outline', uploads: [(await stage(bytes)).token] }
  await expect(box.rpc('channel.thread.reply', { ...reply, threadRootId: 'absent' })).rejects.toThrow(/No message absent/)
  const { message: postedReply } = await box.rpc<ChannelMessagePostResult>('channel.thread.reply', { ...reply, threadRootId: message.id })
  expect(postedReply).toMatchObject({ text: reply.text, threadRootId: message.id, attachments: [{ sha256: digest }] })
  const get = (id: string, channelId = channel.id, hash = digest, init?: RequestInit) =>
    fetch(`${web!.url}${channelAttachmentUrl(channelId, id, hash)}`, init)
  const image = await get(postedReply.id)
  expect(image.status).toBe(200)
  expect(image.headers.get('Content-Type')).toBe('image/png')
  expect(image.headers.get('Content-Disposition')).toBe('inline; filename="screen.png"; filename*=UTF-8\'\'screen.png')
  expect(image.headers.get('Cache-Control')).toBe('private, max-age=31536000, immutable')
  expect(Buffer.from(await image.arrayBuffer())).toEqual(bytes)
  expect((await get(message.id, channel.id, digest, { method: 'HEAD' })).status).toBe(200)
  expect((await get('missing')).status).toBe(404)
  expect((await get(message.id, other.id)).status).toBe(404)
  expect((await get(message.id, channel.id, '0'.repeat(64))).status).toBe(404)
  expect((await get(message.id, channel.id, digest, { headers: { Origin: 'https://example.org' } })).status).toBe(403)
  const path = join(box.env.WRENYARD_STATE_HOME, 'channels', workspaceHash(box.workspace), 'images', channel.id, digest)
  await writeFile(path, Buffer.alloc(bytes.length))
  expect((await get(message.id)).status).toBe(404)
  await unlink(path)
  const external = join(box.root, 'external.png')
  await writeFile(external, bytes)
  await symlink(external, path)
  expect((await get(message.id)).status).toBe(404)
}, 45000)

it('keeps serving verified evidence after clients disconnect before and during full and ranged transfers', async () => {
  const { web } = await start()
  const { key } = await box.rpc<{ key: string }>('ticket.create', { title: 'Media disconnect', status: 'todo' })
  await box.rpc('ticket.transition', { key, to: 'in_progress' })
  const folder = join(box.env.WRENYARD_STATE_HOME, 'evidence', key)
  await mkdir(folder, { recursive: true })
  const file = join(folder, 'preview.png')
  // An uncompressed image keeps the transfer larger than the socket buffers.
  const bytes = solidPng(2048, 2048, [0, 0, 128])
  await writeFile(file, bytes)
  await recordTestDelivery(box.workspace, key, [file])
  const path = `/api/evidence/${key}/${createHash('sha256').update(bytes).digest('hex')}`
  const url = `${web!.url}${path}`

  for (const range of [undefined, 'bytes=128-']) {
    const socket = connect(web!.port!, '127.0.0.1')
    await once(socket, 'connect')
    const closed = once(socket, 'close')
    const host = `127.0.0.1:${web!.port}`
    socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\n${range ? `Range: ${range}\r\n` : ''}\r\n`, () => socket.destroy())
    await closed

    const abort = new AbortController()
    const res = await fetch(url, { headers: range ? { range } : {}, signal: abort.signal })
    expect(res.status).toBe(range ? 206 : 200)
    const reader = res.body!.getReader()
    try {
      const { value } = await reader.read()
      expect(value!.length).toBeGreaterThan(0)
      expect(value!.length).toBeLessThan(Number(res.headers.get('content-length')))
    } finally { abort.abort(); reader.releaseLock() }

    const probe = await fetch(url, { headers: { range: 'bytes=0-7' } })
    expect(probe.status).toBe(206)
    expect(Buffer.from(await probe.arrayBuffer())).toEqual(bytes.subarray(0, 8))
  }
  expect(await box.rpc('health.ping')).toMatchObject({ ok: true })
}, 45000)

it('keeps IPC available when another listener owns the configured port', async () => {
  const occupied = createServer()
  try {
    const { web } = await start(await listen(occupied))
    expect(web).toEqual({ enabled: false, port: null, url: null })
    expect(await box.rpc('health.ping')).toMatchObject({ ok: true })
  } finally { await closeServer(occupied) }
}, 45000)
