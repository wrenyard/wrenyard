import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { expect, vi } from 'vitest'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { closeServer, listen } from '../../../tests/spec/_sandbox.ts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { channelAttachmentUrl } from '@wrenyard/protocol/channel'
import { renderTerminalPng } from '../lib/core/router/acceptance.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { startWebServer } from '../lib/server/web-server.mts'
import { recordTestDelivery, reviewClipPath } from '../../../tests/spec/_web-daemon.ts'
import { TicketBoard } from '../lib/core/ticket/store.mts'

async function verify_PUSH_1d() {
  const root = mkdtempSync(join(tmpdir(), 'access-spec-'))
  const host = 'app.example.org', origin = `https://${host}`
  const issuer = 'https://example.cloudflareaccess.com', aud = 'web-app'
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = { ...await exportJWK(publicKey), kid: 'current', alg: 'RS256' }
  const certs = createServer((_req, res) => res.end(JSON.stringify({ keys: [jwk] })))
  const port = await listen(certs)
  const fetchRemote = globalThis.fetch
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => {
    if (String(url) !== `${issuer}/cdn-cgi/access/certs`) throw new Error('Unexpected certificate URL')
    return fetchRemote(`http://127.0.0.1:${port}`, options)
  })
  vi.stubEnv('WRENYARD_WEB_PORT', '0'); vi.stubEnv('WRENYARD_STATE_HOME', root)
  const config = { web: { allowedOrigins: [origin], cfAccess: { teamDomain: issuer, aud } } }
  const { web } = normalizeWrenyardServiceConfig(config, { configDir: root })
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>Test Web App</title>')
  copyFileSync(new URL('../../web/web-public/manifest.webmanifest', import.meta.url), join(root, 'manifest.webmanifest'))
  vi.stubEnv('WRENYARD_WEB_DIR', root)
  const channels = new ChannelStore({ workspaceRoot: root, stateRoot: root })
  const { id: channelId } = await channels.createChannel({ name: 'design', ownerBotId: 'owner' })
  const pngBytes = await renderTerminalPng(['Layout'])
  const { token } = await channels.stageAttachment({ channelId, name: 'layout.png', data: pngBytes.toString('base64') })
  const message = await channels.postMessage({ channelId, authorId: 'user', authorKind: 'user', uploads: [token] })
  const mediaPath = channelAttachmentUrl(channelId, message.id, message.attachments![0].sha256)

  // Also prepare verified ticket video evidence so both /api/evidence/ and /n/<nodeId>/api/evidence/ are exercised.
  const ticket = await TicketBoard.run(root, false, board => {
    const created = board.create({ title: 'Native download', status: 'todo' })
    board.move(created.key, 'in_progress', 'local')
    return created.key
  })
  const evidenceDir = join(root, 'evidence', ticket)
  mkdirSync(evidenceDir, { recursive: true })
  const videoPath = join(evidenceDir, 'capture-demo.webm')
  copyFileSync(reviewClipPath(), videoPath)
  const videoSha = createHash('sha256').update(readFileSync(videoPath)).digest('hex')
  await recordTestDelivery(root, ticket, [videoPath])
  const evidencePath = `/api/evidence/${ticket}/${videoSha}`
  const forwardedPaths: string[] = []
  const peerNodeId = '7b6c5d4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f'

  const server = await startWebServer({
    web,
    workspace: () => root,
    channels: () => channels,
    ipcPath: join(root, 'unused.sock'),
    warn: () => {},
    nodeId: '4a3b2c1d-0e9f-4a8b-8c7d-6e5f4a3b2c1d',
    mesh: {
      health: () => ({ self: '4a3b2c1d-0e9f-4a8b-8c7d-6e5f4a3b2c1d', nodes: [] }),
      lan: {
        start: async () => {},
        subscribe: () => {},
        forward: (_req, res, _nodeId, path, answerHeaders) => {
          forwardedPaths.push(path)
          res.writeHead(200, {
            ...answerHeaders,
            'Content-Type': 'video/webm',
            'Content-Disposition': 'inline; filename="capture-demo.webm"; filename*=UTF-8\'\'capture-demo.webm',
          })
          res.end()
          return true
        },
      },
    },
  })
  const send = (headers: Record<string, string>, path = '/api/push/vapid-public-key', method = 'GET') =>
    new Promise<{ status: number | undefined; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
      const req = httpRequest(`${server.status.url}${path}`, { method, headers }, res => {
        res.resume()
        resolve({ status: res.statusCode, headers: res.headers })
      })
      req.on('error', reject)
      req.end()
    })
  const status = async (headers: Record<string, string>, path = '/api/push/vapid-public-key', method = 'GET') => (await send(headers, path, method)).status
  const sign = (iss: string, audience: string, expiry: string, signer = privateKey) => new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .setIssuer(iss).setAudience(audience).setExpirationTime(expiry).sign(signer)
  try {
    expect(await status({})).toBe(200)
    expect(await status({ 'cf-ray': 'tunnel' })).toBe(403)
    expect(await status({ host, origin })).toBe(401)
    const jwt = await sign(issuer, aud, '5m')
    const headers = { host, origin, 'cf-access-jwt-assertion': jwt }
    expect(await status(headers)).toBe(200)
    // Source: Channel image uploads, authenticated PWA media acceptance.
    expect(await status({ host, origin }, mediaPath)).toBe(401)
    expect(await status(headers, mediaPath)).toBe(200)
    expect(await status({ ...headers, 'sec-fetch-site': 'cross-site' }, mediaPath)).toBe(403)
    expect(await status({ host, 'cf-access-jwt-assertion': jwt, 'sec-fetch-site': 'cross-site' }, evidencePath)).toBe(403)

    // Direct loopback read-only media downloads (no Origin, sec-fetch-site: cross-site) succeed with original inline filename.
    for (const target of [
      { path: evidencePath, filename: 'capture-demo.webm' },
      { path: mediaPath, filename: 'layout.png' },
      { path: `/n/${peerNodeId}${evidencePath}`, filename: 'capture-demo.webm' },
      { path: `/n/${peerNodeId}${mediaPath}`, filename: 'capture-demo.webm' },
    ]) {
      for (const method of ['GET', 'HEAD'] as const) {
        const res = await send({ 'sec-fetch-site': 'cross-site' }, target.path, method)
        expect(res.status).toBe(200)
        expect(res.headers['content-disposition']).toBe(`inline; filename="${target.filename}"; filename*=UTF-8''${target.filename}`)
      }
    }
    expect(forwardedPaths).toEqual([evidencePath, evidencePath, mediaPath, mediaPath])

    // Allowed CORS origin receives content-disposition in Access-Control-Expose-Headers.
    const corsMedia = await send({ origin, 'sec-fetch-site': 'cross-site' }, evidencePath)
    expect(corsMedia.status).toBe(200)
    expect(corsMedia.headers['access-control-expose-headers']).toContain('content-disposition')
    expect(corsMedia.headers['content-disposition']).toBe('inline; filename="capture-demo.webm"; filename*=UTF-8\'\'capture-demo.webm')

    // Illegal Origin, forwarded loopback, write methods, non-media APIs, and traversal attempts still return 403.
    expect(await status({ origin: 'https://other.example.org', 'sec-fetch-site': 'cross-site' }, evidencePath)).toBe(403)
    expect(await status({ origin: 'https://other.example.org', 'sec-fetch-site': 'cross-site' }, mediaPath)).toBe(403)
    expect(await status({ origin: 'https://other.example.org', 'sec-fetch-site': 'cross-site' }, `/n/${peerNodeId}${evidencePath}`)).toBe(403)
    expect(await status({ 'cf-ray': 'tunnel', 'sec-fetch-site': 'cross-site' }, evidencePath)).toBe(403)
    expect(await status({ 'x-forwarded-for': '203.0.113.1', 'sec-fetch-site': 'cross-site' }, evidencePath)).toBe(403)
    expect(await status({ 'sec-fetch-site': 'cross-site' }, evidencePath, 'POST')).toBe(403)
    expect(await status({ 'sec-fetch-site': 'cross-site' }, '/api/health')).toBe(403)
    expect(await status({ 'sec-fetch-site': 'cross-site' }, '/api/push/vapid-public-key')).toBe(403)
    expect(await status({ 'sec-fetch-site': 'cross-site' }, `/n/${peerNodeId}/api/health`)).toBe(403)
    expect(await status({ 'sec-fetch-site': 'cross-site' }, `/n/${peerNodeId}/api/evidence/../../api/health`)).toBe(403)

    const navigation = { host, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }
    expect(await status(navigation, '/manifest.webmanifest')).toBe(401)
    expect(await status({ ...navigation, 'cf-access-jwt-assertion': jwt }, '/manifest.webmanifest')).toBe(200)
    expect(await status({ ...navigation, 'cf-access-jwt-assertion': jwt })).toBe(403)
    expect(await status({ ...headers, origin: 'https://other.example.org' })).toBe(403)
    expect(await status({ ...headers, 'sec-fetch-site': 'cross-site' })).toBe(403)
    expect(await status({ host: 'other.example.org' })).toBe(403)
    for (const token of [await sign(issuer, 'other', '5m'), await sign('other', aud, '5m'), await sign(issuer, aud, '-1s'),
      await sign(issuer, aud, '5m', (await generateKeyPair('RS256')).privateKey)]) {
      expect(await status({ ...headers, 'cf-access-jwt-assertion': token })).toBe(401)
    }
    expect(() => normalizeWrenyardServiceConfig({ web: { cfAccess: {} } }, { configDir: root })).toThrow()
  } finally {
    await server.close(); await closeServer(certs); vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true })
  }
}

defineSpecSuite({ name: 'Web Access regression gate', features: [feature('Authenticated tunnel', [
  rule('origin', 'Apply Access to configured public origins', [example('PUSH_1d', 'Verifies signature, issuer, audience, expiry and the direct loopback exception')]),
])] }, { verify_PUSH_1d })
