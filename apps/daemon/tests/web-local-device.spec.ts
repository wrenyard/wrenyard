import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
// Source: 2026-12-07 multi-device environment management spec, sections A2 and B1.
import { Sandbox } from '../../../tests/spec/_sandbox.ts'
import { normalizeWrenyardServiceConfig, resolveEnvName } from '../lib/config/index.mts'
import { registerCoreHandlers } from '../lib/server/handlers/core.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { startWebServer } from '../lib/server/web-server.mts'

const suiteVersion: string = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version
const hostedOrigin = 'https://app.wrenyard.com'
/** A fixed identity: these tests exercise the health answer, not how the identity comes about. */
const nodeId = '6d1f0a3c-2b7e-4f5a-9c8d-0e1f2a3b4c5d'

function send(url: URL, headers: Record<string, string>, method = 'GET') {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

const corsHeaders = (headers: IncomingHttpHeaders) => Object.keys(headers).filter(name => name.startsWith('access-control-'))

afterEach(() => { vi.unstubAllEnvs() })

let box: Sandbox
afterEach(async () => { await box?.dispose(); box = undefined! })

it('falls back to the host name when no device name is configured', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wy-device-'))
  vi.stubEnv('WRENYARD_WEB_PORT', '0'); vi.stubEnv('WRENYARD_STATE_HOME', root)
  const config = normalizeWrenyardServiceConfig({ envName: '   ' }, { configDir: root })
  expect(config).not.toHaveProperty('envName')
  expect(resolveEnvName(config)).toBe(hostname())
  const router = new RpcRouter()
  registerCoreHandlers(router, { startedAt: Date.now(), workspaceRoot: root, envName: resolveEnvName(config) })
  expect(await router.invoke('daemon.status', {})).toMatchObject({ envName: hostname(), version: suiteVersion })
  const server = await startWebServer({ ipcPath: join(root, 'unused.sock'), workspace: () => root, warn: () => {}, envName: config.envName, nodeId })
  try {
    expect(await (await fetch(`${server.status.url}/api/health`)).json()).toMatchObject({ ok: true, envName: hostname(), version: suiteVersion })
  } finally { await server.close(); rmSync(root, { recursive: true, force: true }) }
})

describe('Loopback cross-origin access for the hosted Web App', () => {
  const loopbackToken = 'synthetic-loopback-token-for-web-tests'
  const enabled = { allowedOrigins: [hostedOrigin], loopbackToken }
  let root: string
  let server: Awaited<ReturnType<typeof startWebServer>>
  afterEach(async () => { await server?.close(); if (root) await rm(root, { recursive: true, force: true }) })
  async function start(web?: Parameters<typeof startWebServer>[0]['web']) {
    root = await mkdtemp(join(tmpdir(), 'wy-cors-'))
    vi.stubEnv('WRENYARD_WEB_PORT', '0'); vi.stubEnv('WRENYARD_STATE_HOME', root)
    const config = normalizeWrenyardServiceConfig({ web }, { configDir: root })
    server = await startWebServer({ web: config.web, ipcPath: join(root, 'unused.sock'), workspace: () => root, warn: () => {}, envName: 'studio-pc', nodeId })
    return { url: new URL(server.status.url!), host: server.status.url!.slice('http://'.length) }
  }

  it('answers a credential-free preflight only after loopback access is enabled', async () => {
    const { url, host } = await start(enabled)
    const { status, headers } = await send(new URL('/api/rpc', url), { host, origin: hostedOrigin, 'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, authorization', 'access-control-request-private-network': 'true', 'sec-fetch-site': 'cross-site' }, 'OPTIONS')
    expect(status).toBe(204)
    expect(headers['access-control-allow-origin']).toBe(hostedOrigin)
    expect(headers.vary).toBe('Origin')
    expect(headers['access-control-allow-private-network']).toBe('true')
    expect(headers['access-control-allow-methods']).toBe('GET, HEAD, POST, DELETE, OPTIONS')
    expect(headers['access-control-allow-headers']).toBe('content-type, authorization, range')
    expect(headers['access-control-max-age']).toBe('600')
    expect(headers['access-control-allow-credentials']).toBe('true')
  })

  it.each<[string, Parameters<typeof start>[0], string]>([
    ['default settings', undefined, hostedOrigin],
    ['only an origin', { allowedOrigins: [hostedOrigin] }, hostedOrigin],
    ['only a token', { loopbackToken }, hostedOrigin],
    ['an unlisted origin', enabled, 'https://other.example.org'],
  ])('denies preflight and API access without CORS headers for %s', async (_, web, origin) => {
    const { url, host } = await start(web)
    const preflight = await send(new URL('/api/rpc', url), { host, origin, 'access-control-request-method': 'POST' }, 'OPTIONS')
    const request = await send(new URL('/api/health', url), { host, origin, authorization: `Bearer ${loopbackToken}` })
    for (const response of [preflight, request]) {
      expect(response.status).toBe(403)
      expect(corsHeaders(response.headers)).toEqual([])
    }
  })

  it('rejects loopback requests that carry forwarding headers even from the hosted origin', async () => {
    const { url, host } = await start(enabled)
    for (const forwarded of [{ 'x-forwarded-for': '203.0.113.7' }, { 'cf-ray': 'tunnel' }] as Record<string, string>[]) {
      for (const method of ['GET', 'OPTIONS']) {
        const { status, headers } = await send(new URL('/api/health', url), { host, origin: hostedOrigin, authorization: `Bearer ${loopbackToken}`, ...forwarded,
          ...(method === 'OPTIONS' ? { 'access-control-request-method': 'POST' } : {}) }, method)
        expect(status).toBe(403)
        expect(corsHeaders(headers)).toEqual([])
      }
    }
  })

  it('requires the correct bearer token for cross-origin API calls and leaves same-origin responses bare', async () => {
    const { url, host } = await start(enabled)
    const headers = { host, origin: hostedOrigin, 'sec-fetch-site': 'cross-site' }
    for (const authorization of ['', `Bearer ${loopbackToken.toUpperCase()}`]) {
      const denied = await send(new URL('/api/rpc', url), { ...headers, authorization, 'access-control-request-method': 'POST' }, 'POST')
      expect(denied.status).toBe(401)
      expect(corsHeaders(denied.headers)).toEqual([])
    }
    const cross = await send(new URL('/api/health', url), { ...headers, authorization: `Bearer ${loopbackToken}` })
    expect(cross.status).toBe(200)
    expect(cross.headers['access-control-allow-origin']).toBe(hostedOrigin)
    expect(cross.headers.vary).toBe('Origin')
    expect(cross.headers['access-control-expose-headers']).toBe('content-length, content-range, content-type')
    expect(cross.headers['access-control-allow-credentials']).toBe('true')
    expect(JSON.parse(cross.body)).toMatchObject({ envName: 'studio-pc' })
    const sameOrigin = await send(new URL('/api/health', url), { host, origin: url.origin })
    expect(sameOrigin.status).toBe(200)
    expect(corsHeaders(sameOrigin.headers)).toEqual([])
  })

  it('requires Access verification for a tunnel Host even when the browser origin is listed', async () => {
    const tunnel = 'wrenyard-tunnel.example.org'
    const { url } = await start({ allowedOrigins: [hostedOrigin, `https://${tunnel}`] })
    const forwarded = { host: tunnel, origin: hostedOrigin, 'x-forwarded-for': '203.0.113.7', 'cf-ray': 'tunnel', 'cf-connecting-ip': '203.0.113.7' }
    expect((await send(new URL('/api/health', url), forwarded)).status).toBe(401)
    expect((await send(new URL('/api/health', url), { ...forwarded, origin: 'https://other.example.org' })).status).toBe(403)
    expect((await send(new URL('/api/health', url), { ...forwarded, host: 'other.example.org' })).status).toBe(403)
  })
})
