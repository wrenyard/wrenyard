// Source: Self-hosted VPS relay and daemon outbound tunnel spec, sections 6, 7 and 8. Every address,
// name and credential in this file is synthetic.
import { Agent } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  RELAY_CHUNK_BYTES, RELAY_CLOSE_PROTOCOL_ERROR, RELAY_CLOSE_REPLACED, RELAY_CONNECT_PATH, RELAY_HEARTBEAT_MS, RELAY_IDLE_TIMEOUT_MS,
  RELAY_MAX_STREAMS, RELAY_PROTOCOL_VERSION, RELAY_STREAM_WINDOW_BYTES,
} from '@wrenyard/protocol/relay'
import { readRelayEnv } from '../lib/main.mts'
import { createRelayServer, type RelayServer } from '../lib/server.mts'
import { exchange, openStream, openUpload, type Reply } from './fake-browser.ts'
import { FakeDevice } from './fake-device.ts'

const token = 'relay-spec-token-6f1c2d3e4a5b6c7d8e9f0a1b2c3d'
const allowedOrigin = 'https://app.wrenyard.com'
const sleep = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms) })

let relay: RelayServer | undefined
let base = ''
let logs: string[]
const devices: FakeDevice[] = []
/** The relay API of a device; `node-a` matches a device that announced itself as `Node-A`. */
const api = (path: string, device = 'node-a') => `${base}/n/${device}/api/${path}`

async function start(options: { allowedOrigins?: string[] } = {}) {
  logs = []
  relay = await createRelayServer({ token, allowedOrigins: options.allowedOrigins ?? [allowedOrigin], host: '127.0.0.1', port: 0, log: line => { logs.push(line) } })
  base = `http://127.0.0.1:${relay.port}`
}
async function online(name = 'Node-A') {
  const device = await FakeDevice.connect(base, token, name)
  devices.push(device)
  return device
}
const health = async () => JSON.parse((await exchange(`${base}/_relay/health`)).text)
/** The same headers with lowercase names, as a browser and a device both read them. */
const lower = (headers: Record<string, string>) => Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]))
/** A buffer whose bytes follow a position-dependent pattern, so a lost or reordered chunk cannot pass unnoticed. */
function pattern(size: number): Buffer {
  const bytes = Buffer.allocUnsafe(size)
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + (index >> 8)) % 251
  return bytes
}

afterEach(async () => {
  for (const device of devices.splice(0)) await device.close()
  await relay?.close()
  relay = undefined
  vi.useRealTimers()
})

describe('Relay environment', () => {
  it('requires a shared credential of at least 32 characters and exact HTTPS web origins to start', () => {
    expect(() => readRelayEnv({})).toThrow('WRENYARD_RELAY_TOKEN')
    expect(() => readRelayEnv({ WRENYARD_RELAY_TOKEN: 'relay-spec-token-too-short' })).toThrow('WRENYARD_RELAY_TOKEN')
    expect(readRelayEnv({ WRENYARD_RELAY_TOKEN: ` ${token} ` })).toEqual({ token, host: '127.0.0.1', port: 47900, allowedOrigins: [allowedOrigin] })
    const custom = { WRENYARD_RELAY_TOKEN: token, WRENYARD_RELAY_HOST: '::1', WRENYARD_RELAY_PORT: '48100',
      WRENYARD_RELAY_ALLOWED_ORIGINS: ' https://a.example, https://b.example ' }
    expect(readRelayEnv(custom)).toEqual({ token, host: '::1', port: 48100, allowedOrigins: ['https://a.example', 'https://b.example'] })
    for (const invalid of [{ WRENYARD_RELAY_PORT: 'http' }, { WRENYARD_RELAY_PORT: '70000' }, { WRENYARD_RELAY_ALLOWED_ORIGINS: 'https://a.example/board' },
      { WRENYARD_RELAY_ALLOWED_ORIGINS: 'http://a.example' }, { WRENYARD_RELAY_ALLOWED_ORIGINS: ' ' }]) {
      expect(() => readRelayEnv({ WRENYARD_RELAY_TOKEN: token, ...invalid }), JSON.stringify(invalid)).toThrow(/^WRENYARD_RELAY_(PORT|ALLOWED_ORIGINS)/u)
    }
  })
})

describe('Device access', () => {
  it('refuses a device that presents a wrong credential before the WebSocket handshake', async () => {
    await start()
    await expect(FakeDevice.connect(base, `${token}x`, 'node-a')).rejects.toMatchObject({ status: 401 })
    expect(logs).toEqual(['relay: upgrade rejected status=401'])
    expect(await health()).toEqual({ ok: true, protocol: RELAY_PROTOCOL_VERSION, nodes: [] })
  })

  it('refuses a device with another protocol version or without a usable name', async () => {
    await start()
    await expect(FakeDevice.connect(base, token, 'node-a', { path: `${RELAY_CONNECT_PATH}?v=2` })).rejects.toMatchObject({ status: 426 })
    await expect(FakeDevice.connect(base, token, 'node-a', { path: '/_relay/other?v=1' })).rejects.toMatchObject({ status: 426 })
    for (const announced of ['', 'x'.repeat(129), '%E0%A4%A']) {
      await expect(FakeDevice.connect(base, token, 'node-a', { announced }), announced).rejects.toMatchObject({ status: 400 })
    }
    expect(logs).toEqual(['relay: upgrade rejected status=400', 'relay: upgrade rejected status=400', 'relay: upgrade rejected status=400'])
    expect(await health()).toMatchObject({ nodes: [] })
  })

  it('answers the ping of a device and takes a device offline after 60 seconds without a frame from it', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    await start()
    const device = await online()
    device.send({ type: 'ping', at: 7 })
    expect(await device.waitFor('pong')).toEqual({ type: 'pong', at: 7 })
    await vi.advanceTimersByTimeAsync(RELAY_HEARTBEAT_MS)
    expect(await device.waitFor('ping')).toMatchObject({ type: 'ping' })
    // The device answers nothing from here on.
    await vi.advanceTimersByTimeAsync(RELAY_IDLE_TIMEOUT_MS)
    await device.closed
    expect(logs).toContain('relay: device offline name="Node-A" reason=idle')
    expect(await exchange(api('health'))).toMatchObject({ status: 503, text: '{"error":"node_offline"}' })
  })

  it('closes the earlier connection of a device that connects again with code 4001 and fails the requests it carried', async () => {
    await start()
    const first = await online()
    const pending = exchange(api('health'))
    await first.waitFor('req')
    const stream = openStream(api('events'))
    const events = await first.waitFor('req', frame => frame.id !== 1)
    first.sendHeaders(events.id, 200, { 'Content-Type': 'text/event-stream' })
    expect((await stream.response).status).toBe(200)

    const second = await online('node-a')
    expect(await first.closed).toBe(RELAY_CLOSE_REPLACED)
    expect(await pending).toMatchObject({ status: 502, text: '{"error":"node_disconnected"}' })
    expect(await stream.ended).toBe('dropped')
    expect(logs).toContain('relay: device replaced name="node-a"')
    expect(await health()).toEqual({ ok: true, protocol: RELAY_PROTOCOL_VERSION, nodes: ['node-a'] })
    // The new connection serves the device from now on.
    const next = exchange(api('health'))
    const forwarded = await second.waitFor('req')
    second.respond(forwarded.id, 200, { 'Content-Type': 'application/json' }, Buffer.from('{"ok":true}'))
    expect(await next).toMatchObject({ status: 200, text: '{"ok":true}' })
  })

  it('answers a malformed frame with abort(protocol_error), fails the browser exchange it belonged to, and closes a device after ten', async () => {
    await start()
    const device = await online()
    device.sendChunk(99, Buffer.from('stray'))
    expect(await device.waitFor('abort', frame => frame.id === 99)).toEqual({ type: 'abort', id: 99, reason: 'protocol_error' })
    // A second status for one stream is malformed too: its browser exchange is dropped right away.
    const stream = openStream(api('events'))
    const req = await device.waitFor('req')
    device.sendHeaders(req.id, 200, { 'Content-Type': 'text/event-stream' })
    await stream.response
    device.sendHeaders(req.id, 200, {})
    expect(await device.waitFor('abort', frame => frame.id === req.id)).toEqual({ type: 'abort', id: req.id, reason: 'protocol_error' })
    expect(await stream.ended).toBe('dropped')
    for (let count = 0; count < 8; count += 1) device.socket.send('not a frame')
    expect(await device.closed).toBe(RELAY_CLOSE_PROTOCOL_ERROR)
    expect(logs).toContain('relay: device offline name="Node-A" reason=protocol_error')
  })
})

describe('Tunnel forwarding', () => {
  it.each(['GET', 'POST', 'DELETE', 'OPTIONS'])('hands a browser %s to the device and returns its status, headers and body as they are', async method => {
    await start()
    const device = await online()
    const preflight: Record<string, string> = method === 'OPTIONS' ? { 'Access-Control-Request-Method': 'DELETE', 'Access-Control-Request-Headers': 'content-type, range' } : {}
    const body = method === 'POST' ? Buffer.from('{"title":"Through the relay"}') : undefined
    const pending = exchange(api('evidence/WY-1/0f3b?download=1'), { method, body, headers: {
      Accept: 'application/json', Origin: allowedOrigin, 'Cf-Access-Jwt-Assertion': 'jwt-header.payload.signature', Cookie: 'CF_Authorization=opaque-cookie', ...preflight,
    } })
    const req = await device.waitFor('req')
    expect(req).toMatchObject({ type: 'req', method, path: '/api/evidence/WY-1/0f3b?download=1', body: body !== undefined })
    expect(Object.fromEntries(req.headers)).toMatchObject({ accept: 'application/json', origin: allowedOrigin,
      'cf-access-jwt-assertion': 'jwt-header.payload.signature', cookie: 'CF_Authorization=opaque-cookie', ...lower(preflight) })
    if (body) expect(device.body(req.id)).toEqual(body)
    expect(await device.waitFor('end', frame => frame.id === req.id)).toEqual({ type: 'end', id: req.id })

    const headers: Record<string, string> = method === 'OPTIONS'
      ? { 'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS', 'Access-Control-Allow-Credentials': 'true' }
      : { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' }
    device.respond(req.id, method === 'OPTIONS' ? 204 : 200, headers, method === 'OPTIONS' ? undefined : Buffer.from('{"ok":true}'))
    const reply = await pending
    expect(reply.status).toBe(method === 'OPTIONS' ? 204 : 200)
    expect(reply.headers).toMatchObject(lower(headers))
    expect(reply.text).toBe(method === 'OPTIONS' ? '' : '{"ok":true}')
  })

  it('delivers every event of a stream at once, before the device ends it', async () => {
    await start()
    const device = await online()
    const stream = openStream(api('events'))
    const req = await device.waitFor('req')
    device.sendHeaders(req.id, 200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
    device.sendChunk(req.id, Buffer.from('data: {"kind":"first"}\n\n'))
    expect(await stream.response).toMatchObject({ status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } })
    expect((await stream.next())?.toString()).toBe('data: {"kind":"first"}\n\n')
    // The stream stays open: the next event follows later and arrives on its own.
    device.sendChunk(req.id, Buffer.from('data: {"kind":"second"}\n\n'))
    expect((await stream.next())?.toString()).toBe('data: {"kind":"second"}\n\n')
    device.send({ type: 'end', id: req.id })
    expect(await stream.ended).toBe('complete')
  })

  it('passes a 206 range response with its Content-Range through and streams a large body under the credit window', async () => {
    await start()
    const device = await online()
    const bytes = pattern(8 * 1024 * 1024)
    const stream = openStream(api('evidence/WY-1/7d2c'), { headers: { Range: 'bytes=1024-' } })
    const req = await device.waitFor('req')
    const range = { 'Content-Type': 'image/png', 'Content-Range': `bytes 1024-${bytes.length + 1023}/${bytes.length + 4096}`,
      'Content-Length': String(bytes.length), 'Accept-Ranges': 'bytes' }
    device.sendHeaders(req.id, 206, range)
    const head = await stream.response
    expect(head.status).toBe(206)
    expect(head.headers).toMatchObject(lower(range))
    // A slow browser stops reading while the device keeps sending.
    stream.pause()
    await sleep(100)
    stream.resume()
    await device.sendBody(req.id, bytes)
    device.send({ type: 'end', id: req.id })
    const received: Buffer[] = []
    for (let chunk = await stream.next(); chunk; chunk = await stream.next()) received.push(chunk)
    expect(await stream.ended).toBe('complete')
    expect(Buffer.concat(received).equals(bytes)).toBe(true)
    // The relay returned credit along the way: without it the device would have stopped after one window.
    expect(device.credited.get(req.id)).toBeGreaterThanOrEqual(bytes.length - RELAY_STREAM_WINDOW_BYTES)
  }, 30000)

  it('holds a browser upload to the stream window until the device grants credit', async () => {
    await start()
    const device = await online()
    const upload = pattern(3 * RELAY_STREAM_WINDOW_BYTES)
    const pending = exchange(api('rpc'), { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(upload.length) }, body: upload })
    const req = await device.waitFor('req')
    await device.until(() => device.body(req.id).length >= RELAY_STREAM_WINDOW_BYTES)
    // However much the browser already sent, one window is all that leaves the relay without credit.
    await sleep(100)
    expect(device.body(req.id).equals(upload.subarray(0, RELAY_STREAM_WINDOW_BYTES))).toBe(true)
    expect(device.frames).not.toContainEqual({ type: 'end', id: req.id })
    // From here on the device takes every chunk it is sent: the credit it grants lets the rest through.
    device.autoCredit = true
    device.send({ type: 'credit', id: req.id, bytes: RELAY_STREAM_WINDOW_BYTES })
    await device.waitFor('end', frame => frame.id === req.id)
    expect(device.body(req.id).equals(upload)).toBe(true)
    device.respond(req.id, 200, { 'Content-Type': 'application/json' }, Buffer.from('{"result":{}}'))
    expect(await pending).toMatchObject({ status: 200, text: '{"result":{}}' })
  })

  // Regression: credit that arrived while nothing was held was dropped, which held every long upload to one chunk per round trip.
  it('counts the credit a device grants while the relay holds nothing back', async () => {
    await start()
    const device = await online()
    const first = pattern(RELAY_CHUNK_BYTES)
    const rest = pattern(RELAY_STREAM_WINDOW_BYTES)
    const upload = openUpload(api('rpc'), { 'Content-Type': 'application/octet-stream', 'Content-Length': String(first.length + rest.length) })
    upload.write(first)
    const req = await device.waitFor('req')
    await device.until(() => device.body(req.id).length === first.length)
    device.send({ type: 'credit', id: req.id, bytes: first.length })
    // The pong tells that the relay dealt with the credit; nothing else follows it but one more window.
    device.send({ type: 'ping', at: 1 })
    await device.waitFor('pong')
    upload.write(rest)
    const pending = upload.end()
    await device.waitFor('end', frame => frame.id === req.id)
    device.respond(req.id, 200, {}, Buffer.from('stored'))
    expect((await pending).text).toBe('stored')
    expect(device.body(req.id).equals(Buffer.concat([first, rest]))).toBe(true)
  })

  it('answers 503 relay_busy once a device carries 256 requests at the same time', async () => {
    await start()
    const device = await online()
    // The requests arrive in waves, so the listening backlog of the host never overflows.
    const pending: Promise<Reply>[] = []
    while (pending.length < RELAY_MAX_STREAMS) {
      for (let count = 0; count < 32 && pending.length < RELAY_MAX_STREAMS; count += 1) pending.push(exchange(api('rpc'), { method: 'POST', body: Buffer.from('{}') }))
      const opened = pending.length
      await device.until(() => device.requests().length === opened)
    }
    expect(await exchange(api('health'))).toMatchObject({ status: 503, text: '{"error":"relay_busy"}' })
    for (const req of device.requests()) device.respond(req.id, 200, {}, Buffer.from('done'))
    const replies = await Promise.all(pending)
    expect(replies.filter(reply => reply.status === 200 && reply.text === 'done')).toHaveLength(RELAY_MAX_STREAMS)
  }, 30000)

  it('answers 503 node_offline at once for a device that is not connected', async () => {
    await start()
    const reply = await exchange(api('health', 'node-b'))
    expect(reply.status).toBe(503)
    expect(reply.text).toBe('{"error":"node_offline"}')
    expect(reply.headers['cache-control']).toBe('no-store')
  })

  // Regression: every exchange of a kept-open connection left its close listener behind on the connection.
  it('serves more requests of one kept-open browser connection than Node warns about, leaving nothing behind on it', async () => {
    await start()
    const device = await online()
    const warnings: string[] = []
    const onWarning = (warning: Error) => { warnings.push(warning.name) }
    process.on('warning', onWarning)
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    try {
      for (let count = 0; count < 20; count += 1) {
        const pending = exchange(api('health'), { agent })
        const req = await device.waitFor('req', frame => frame.id === count + 1)
        device.respond(req.id, 200, { 'Content-Type': 'text/plain' }, Buffer.from('ok'))
        expect((await pending).text).toBe('ok')
      }
      expect(device.requests()).toHaveLength(20)
      expect(warnings).not.toContain('MaxListenersExceededWarning')
    } finally { process.off('warning', onWarning); agent.destroy() }
  })

  it('refuses every path of a device outside its API, whether the device is connected or not', async () => {
    await start()
    await online()
    for (const path of ['/n/node-a', '/n/node-a/', '/n/node-a/board/tickets', '/n/node-a/api', '/n//api/health', '/n/node-b/board/tickets', '/', '/api/health', '/_relay/unknown']) {
      const reply = await exchange(base + path)
      expect({ path, status: reply.status, text: reply.text }, path).toEqual({ path, status: 404, text: '{"error":"not_found"}' })
    }
  })

  it('hands the identity headers of a browser request to the device and leaves out the headers of one connection', async () => {
    await start()
    const device = await online()
    const pending = exchange(api('rpc'), { method: 'POST', headers: {
      Origin: allowedOrigin, 'Cf-Access-Jwt-Assertion': 'jwt-header.payload.signature', Cookie: 'CF_Authorization=opaque-cookie',
      Authorization: 'Bearer browser-token', 'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'cors', Accept: 'application/json',
      'Content-Type': 'application/json', Range: 'bytes=0-1', 'Last-Event-ID': '4',
      Connection: 'keep-alive, x-hop-by-hop', 'X-Hop-By-Hop': '1', 'Keep-Alive': 'timeout=5', 'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
      TE: 'trailers', Trailer: 'X-Checksum',
    } })
    const req = await device.waitFor('req')
    const sent = Object.fromEntries(req.headers)
    expect(sent).toEqual({ origin: allowedOrigin, 'cf-access-jwt-assertion': 'jwt-header.payload.signature', cookie: 'CF_Authorization=opaque-cookie',
      authorization: 'Bearer browser-token', 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', accept: 'application/json', 'content-type': 'application/json',
      range: 'bytes=0-1', 'last-event-id': '4' })

    device.sendHeaders(req.id, 200, { Connection: 'close, x-private', 'Keep-Alive': 'timeout=5', 'Transfer-Encoding': 'chunked', Upgrade: 'websocket', TE: 'trailers',
      Trailer: 'X-Checksum', 'Proxy-Authenticate': 'Basic realm="relay"', 'Content-Type': 'application/json', 'X-End-To-End': 'kept', 'X-Private': 'named by connection' })
    device.sendChunk(req.id, Buffer.from('{"ok":true}'))
    device.send({ type: 'end', id: req.id })
    const reply = await pending
    const names = reply.rawHeaders.filter((_, index) => index % 2 === 0).map(name => name.toLowerCase())
    expect(names).toEqual(expect.arrayContaining(['content-type', 'x-end-to-end']))
    for (const name of ['upgrade', 'te', 'trailer', 'proxy-authenticate', 'x-private']) expect(names, name).not.toContain(name)
    expect(names.filter(name => name === 'transfer-encoding')).toHaveLength(1)
    expect(reply.text).toBe('{"ok":true}')
  })
})

describe('Interrupted exchanges', () => {
  it('tells the device to abort when the browser disconnects before the response is over', async () => {
    await start()
    const device = await online()
    const stream = openStream(api('events'))
    const req = await device.waitFor('req')
    device.sendHeaders(req.id, 200, { 'Content-Type': 'text/event-stream' })
    device.sendChunk(req.id, Buffer.from('data: first\n\n'))
    await stream.response
    await stream.next()
    stream.drop()
    expect(await device.waitFor('abort', frame => frame.id === req.id)).toEqual({ type: 'abort', id: req.id, reason: 'client_closed' })
  })

  // Regression: after an early answer only the closing socket reported that the browser left, so the device never heard about it.
  it('tells the device to abort as well when the browser leaves after an early answer, before its upload is over', async () => {
    await start()
    const device = await online()
    const stream = openStream(api('rpc'), { method: 'POST', headers: { 'Content-Length': String(RELAY_STREAM_WINDOW_BYTES + 1024) }, body: pattern(RELAY_STREAM_WINDOW_BYTES + 1024) })
    const req = await device.waitFor('req')
    device.respond(req.id, 413, { 'Content-Type': 'text/plain' }, Buffer.from('too big'))
    expect((await stream.response).status).toBe(413)
    expect(await stream.ended).toBe('complete')
    // The relay still holds the rest of the upload, which the device never credited.
    expect(device.frames).not.toContainEqual({ type: 'end', id: req.id })
    stream.drop()
    expect(await device.waitFor('abort', frame => frame.id === req.id)).toEqual({ type: 'abort', id: req.id, reason: 'client_closed' })
  })

  it('answers 502 upstream_failed when the device aborts a request before its headers, and drops the connection after them', async () => {
    await start()
    const device = await online()
    const pending = exchange(api('health'))
    const req = await device.waitFor('req')
    device.send({ type: 'abort', id: req.id, reason: 'local_unavailable' })
    expect(await pending).toMatchObject({ status: 502, text: '{"error":"upstream_failed"}' })

    const stream = openStream(api('events'))
    const events = await device.waitFor('req', frame => frame.id !== req.id)
    device.sendHeaders(events.id, 200, { 'Content-Type': 'text/event-stream' })
    expect((await stream.response).status).toBe(200)
    device.send({ type: 'abort', id: events.id, reason: 'upstream_failed' })
    expect(await stream.ended).toBe('dropped')
  })

  it('answers 502 node_disconnected for the pending requests of a device whose connection is lost', async () => {
    await start()
    const device = await online()
    const pending = exchange(api('health'))
    await device.waitFor('req')
    const stream = openStream(api('events'))
    const events = await device.waitFor('req', frame => frame.id !== 1)
    device.sendHeaders(events.id, 200, { 'Content-Type': 'text/event-stream' })
    await stream.response
    await device.crash()
    expect(await pending).toMatchObject({ status: 502, text: '{"error":"node_disconnected"}' })
    expect(await stream.ended).toBe('dropped')
    expect(logs).toContain('relay: device offline name="Node-A" reason=closed')
    expect(await exchange(api('health'))).toMatchObject({ status: 503, text: '{"error":"node_offline"}' })
  })
})

describe('Relay endpoints', () => {
  it('lets an allowed web origin read the errors of the relay itself and hides them from any other origin', async () => {
    await start()
    const allowed = await exchange(api('health', 'node-b'), { headers: { Origin: allowedOrigin } })
    expect(allowed.headers).toMatchObject({ 'access-control-allow-origin': allowedOrigin, 'access-control-allow-credentials': 'true', vary: 'Origin',
      'cache-control': 'no-store', 'content-type': 'application/json' })
    for (const origin of ['https://evil.example', 'http://app.wrenyard.com']) {
      expect((await exchange(api('health', 'node-b'), { headers: { Origin: origin } })).headers).not.toHaveProperty('access-control-allow-origin')
    }
    expect((await exchange(api('health', 'node-b'))).headers).not.toHaveProperty('access-control-allow-origin')
  })

  it('returns a login only to an allowed web origin and otherwise to the default page', async () => {
    await start({ allowedOrigins: ['https://app.example.org', 'https://alt.example.org'] })
    const location = async (to?: string) => {
      const reply = await exchange(`${base}/_relay/auth-return${to === undefined ? '' : `?to=${encodeURIComponent(to)}`}`)
      expect(reply.status).toBe(302)
      expect(reply.headers['cache-control']).toBe('no-store')
      return reply.headers.location
    }
    expect(await location('https://alt.example.org/board?project=wrenyard#T-1')).toBe('https://alt.example.org/board?project=wrenyard#T-1')
    for (const to of ['https://evil.example/', 'https://app.example.org.evil.example/', 'https://app.example.org@evil.example/', 'http://app.example.org/',
      'javascript:alert(1)', '/board', '']) {
      expect(await location(to), to).toBe('https://app.example.org')
    }
    expect(await location()).toBe('https://app.example.org')
  })

  it('logs device connections, refusals and departures without credentials, tokens or request content', async () => {
    await start()
    await expect(FakeDevice.connect(base, `${token}x`, 'node-a')).rejects.toMatchObject({ status: 401 })
    const device = await online('Workshop-2.local')
    const pending = exchange(`${api('rpc', 'Workshop-2.local')}?access_token=query-secret`, { method: 'POST', headers: {
      Origin: allowedOrigin, 'Cf-Access-Jwt-Assertion': 'jwt-secret', Cookie: 'CF_Authorization=cookie-secret', Authorization: 'Bearer api-secret',
    }, body: Buffer.from('{"text":"body-secret"}') })
    const req = await device.waitFor('req')
    device.respond(req.id, 500, { 'Set-Cookie': 'response-secret=1' }, Buffer.from('response-body-secret'))
    await pending
    await device.close()
    await vi.waitFor(() => { expect(logs).toContain('relay: device offline name="Workshop-2.local" reason=closed') })
    expect(logs).toContain('relay: device online name="Workshop-2.local" version="2.0.0"')
    const text = logs.join('\n')
    for (const secret of [token, 'query-secret', 'jwt-secret', 'cookie-secret', 'api-secret', 'body-secret', 'response-secret', 'response-body-secret']) {
      expect(text, secret).not.toContain(secret)
    }
  })
})
