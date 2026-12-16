// L3 half of web-local-device.spec.ts: these tests start real child processes (node). The in-process cases stay in
// web-local-device.spec.ts. docs/development.md describes the test tiers.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
// Source: 2026-12-07 multi-device environment management spec, sections A2 and B1.
import { Sandbox } from '../../../tests/spec/_sandbox.ts'
import type { DaemonStatusResult } from '../lib/protocol/methods/daemon.mts'

const suiteVersion: string = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version
const hostedOrigin = 'https://app.wrenyard.com'

afterEach(() => { vi.unstubAllEnvs() })

let box: Sandbox
async function startApiOnlyNode(extra: Record<string, unknown>) {
  box = new Sandbox()
  await box.init(extra)
  Object.assign(box.env, { WRENYARD_WEB_DIR: join(box.root, 'no-web-build') })
  await box.start()
  const { web } = await box.rpc<DaemonStatusResult>('daemon.status')
  return new URL(web!.url!)
}
afterEach(async () => { await box?.dispose(); box = undefined! })

it('reports the configured device name and the suite version through the status query and the health check', async () => {
  const url = await startApiOnlyNode({ envName: ' office-mac ' })
  expect(await box.rpc<DaemonStatusResult>('daemon.status')).toMatchObject({ envName: 'office-mac', version: suiteVersion })
  const health = await (await fetch(new URL('/api/health', url))).json()
  expect(health).toMatchObject({ ok: true, envName: 'office-mac', version: suiteVersion })
  const rpc = await fetch(new URL('/api/rpc', url), { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'daemon.status', params: {} }) }).then(response => response.json())
  expect(rpc.result).toMatchObject({ envName: 'office-mac', version: suiteVersion })
}, 45000)

it('runs as a pure API node when the Web directory is missing: the API stays available and the root points at the hosted Web App', async () => {
  const url = await startApiOnlyNode({})
  const health = await fetch(new URL('/api/health', url))
  expect(health.status).toBe(200)
  expect(await health.json()).toMatchObject({ ok: true, web: { enabled: true } })
  const root = await fetch(url)
  expect(root.status).toBe(200)
  expect(root.headers.get('content-type')).toBe('text/html; charset=utf-8')
  expect(await root.text()).toContain(`href="${hostedOrigin}"`)
  const head = await fetch(url, { method: 'HEAD' })
  expect(head.status).toBe(200)
  expect(await head.text()).toBe('')
  for (const path of ['/board/tickets', '/assets/app.js', '/manifest.webmanifest', '/api/missing']) {
    expect((await fetch(new URL(path, url))).status, path).toBe(404)
  }
  const rpc = await fetch(new URL('/api/rpc', url), { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'health.ping', params: {} }) }).then(response => response.json())
  expect(rpc.result).toMatchObject({ ok: true, identity: { version: suiteVersion } })
}, 45000)
