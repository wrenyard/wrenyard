import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, get } from 'node:http'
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
  const { token } = await channels.stageAttachment({ channelId, name: 'layout.png', data: (await renderTerminalPng(['Layout'])).toString('base64') })
  const message = await channels.postMessage({ channelId, authorId: 'user', authorKind: 'user', uploads: [token] })
  const mediaPath = channelAttachmentUrl(channelId, message.id, message.attachments![0].sha256)
  const server = await startWebServer({ web, workspace: () => root, channels: () => channels, ipcPath: join(root, 'unused.sock'), warn: () => {}, nodeId: '4a3b2c1d-0e9f-4a8b-8c7d-6e5f4a3b2c1d' })
  const status = (headers: Record<string, string>, path = '/api/push/vapid-public-key') => new Promise<number | undefined>((resolve, reject) => {
    get(`${server.status.url}${path}`, { headers }, res => { res.resume(); resolve(res.statusCode) }).on('error', reject)
  })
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
