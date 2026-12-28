// L3 half of node-registry.spec.ts: these tests start real child processes (node). The in-process cases stay in
// node-registry.spec.ts. docs/development.md describes the test tiers.
// Source: Unified peer view and layered transport spec, sections 3.2, 3.3 and 4.4; self-hosted relay and daemon
// outbound tunnel spec, sections 5.2, 5.3 and 9; full peer-to-peer mesh spec, sections 4.1 to 4.5 and 9.
// Every address and credential below is synthetic.
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Sandbox } from '../../../tests/spec/_sandbox.ts'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
/** A synthetic shared credential of the mesh. It never leaves the daemon; only the subkeys derived from it do. */
const meshToken = 'mesh-spec-token-5e1d4c3b2a697887a6b5c4d3e2f1a0b9c'

/** Every WebSocket the tunnel opens, recorded instead of connected: `ws` is replaced for this file, so the relay is never reached. */
const { FakeWebSocket } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const sockets: FakeWebSocket[] = []
  class FakeWebSocket extends EventEmitter {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    readyState = FakeWebSocket.CONNECTING
    constructor(readonly url: string, readonly options?: { headers?: Record<string, string> }) { super(); sockets.push(this) }
    send(): void {}
    close(): void { this.readyState = FakeWebSocket.CLOSED; this.emit('close', 1000) }
    terminate(): void { this.readyState = FakeWebSocket.CLOSED; this.emit('close', 1006) }
  }
  return { sockets, FakeWebSocket }
})
vi.mock('ws', async importOriginal => ({ ...await importOriginal<typeof import('ws')>(), WebSocket: FakeWebSocket }))

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

let box: Sandbox
afterEach(async () => { await box?.dispose(); box = undefined! })

describe('Stable node identity of the daemon process', () => {
  async function health() {
    const { web } = await box.rpc<{ web: { url: string } }>('daemon.status')
    return await (await fetch(new URL('/api/health', web.url))).json() as { nodeId: string; envName: string }
  }

  // Source: Full peer-to-peer mesh spec, sections 4.1 and 4.5.
  it('creates the identity once, keeps it across a stop, a rename and a restart, and reports it on the health check', async () => {
    box = new Sandbox()
    await box.init({ envName: 'node-a' })
    await box.start()
    const file = join(box.env.WRENYARD_STATE_HOME, 'node-id')
    const first = await health()
    expect(first).toMatchObject({ envName: 'node-a', nodeId: expect.stringMatching(uuid) })
    expect(readFileSync(file, 'utf8').trim()).toBe(first.nodeId)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    await box.cli('daemon', 'stop', '--config', box.config, '--force')
    box.configure({ envName: 'node-b' })
    await box.start()
    expect(await health()).toMatchObject({ envName: 'node-b', nodeId: first.nodeId })
  }, 60_000)

  it('stops at startup on a damaged identity file instead of replacing the identity', async () => {
    box = new Sandbox()
    await box.init()
    mkdirSync(box.env.WRENYARD_STATE_HOME)
    const file = join(box.env.WRENYARD_STATE_HOME, 'node-id')
    writeFileSync(file, 'not-an-identity')
    await expect(box.start()).rejects.toThrow(/node identity file .* does not hold a lowercase UUID/u)
    expect(readFileSync(file, 'utf8')).toBe('not-an-identity')
  }, 60_000)

  // Source: duplicate offline ghost nodes of one device. A process that keeps a private state root but reads the
  // regular configuration is a temporary process of this device: with an identity of its own it must not join the mesh.
  it('stays off the mesh with a private state root and the regular configuration, and joins with both roots private', async () => {
    box = new Sandbox()
    await box.init({ nodes: { meshToken, lan: { enabled: false } } })
    // The regular configuration root is under the home directory of the sandbox, which stays private as well.
    const { WRENYARD_CONFIG_HOME: _regular, ...env } = box.env
    await box.start(undefined, { env })
    expect(await health()).not.toHaveProperty('mesh')
    expect(readFileSync(join(box.env.WRENYARD_STATE_HOME, 'logs', 'daemon.log'), 'utf8')).toContain('stays off the mesh and announces nothing')
    await box.cli('daemon', 'stop', '--config', box.config, '--force')
    await box.start()
    expect(await health()).toHaveProperty('mesh')
  }, 60_000)
})
