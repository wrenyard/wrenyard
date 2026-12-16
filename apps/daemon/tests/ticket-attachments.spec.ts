import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { resolveWrenyardAttachmentsDir } from '@wrenyard/paths'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { installFakePi } from './fake-pi.ts'

const png = readFileSync(new URL('../../../docs/images/agents.png', import.meta.url))
const sha = createHash('sha256').update(png).digest('hex')

// Source: Decision-first ticket spec, ATT_1a–ATT_1d.
describe('Ticket attachments', () => {
  let root: string
  let workspace: string
  let rpc: RpcRouter
  let runtime: PiRuntimeService
  let service: TicketRouterService
  const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
  const upload = (name = 'screen.png', bytes = png) => call('ticket.attachment.upload', { name, data: bytes.toString('base64') })
  // Attachments live below the state root, keyed by workspace hash; the workspace keeps no attachment bytes.
  const stored = (...parts: string[]) => join(resolveWrenyardAttachmentsDir(workspace), ...parts)

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ticket-attachments-')))
    workspace = join(root, 'workspace')
    mkdirSync(workspace)
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { default: { model: 'ok/fixture', reasoningEffort: 'low' } } }, { configDir: root })
    const executable = installFakePi(root)
    runtime = new PiRuntimeService({ readConfig, resolveExecutable: async () => executable, env: { ...process.env, FAKE_PI_ARGV_LOG: join(root, 'argv.jsonl') } })
    service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    rpc = new RpcRouter()
    registerTicketHandlers(rpc, service, runtime, readConfig)
  })

  afterEach(async () => {
    await service.stop()
    await runtime.shutdown()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('ATT_1a stores one copy per digest with relative paths and rejects symlink destinations', async () => {
    const { token } = await upload('../screen.png')
    const ticket = await call('ticket.create', { title: 'Inspect the report layout', uploads: [token] })
    const duplicate = await upload('renamed.png')
    await call('ticket.update', { key: ticket.key, uploads: [duplicate.token] })
    const raw = readFileSync(join(workspace, 'tickets', `${ticket.key}.json`), 'utf8')
    const { attachments } = JSON.parse(raw) as typeof ticket
    const path = `attachments/${ticket.key}/${sha.slice(0, 8)}-screen.png`
    expect(attachments).toEqual([{ id: sha, sha256: sha, path, name: 'screen.png', mime: 'image/png', width: 5760,
      height: 3600, bytes: png.length, added_by: 'local', added_at: expect.any(String) }])
    expect(isAbsolute(attachments![0].path)).toBe(false)
    expect(raw).not.toContain(root)
    expect(readdirSync(stored(ticket.key))).toEqual([path.split('/').at(-1)])
    expect(readFileSync(stored(ticket.key, path.split('/').at(-1)!))).toEqual(png)
    expect(existsSync(join(workspace, 'tickets', 'attachments'))).toBe(false)

    const other = await call('ticket.create', { title: 'Check the exported page' })
    const outside = join(root, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, stored(other.key), 'junction')
    await expect(call('ticket.update', { key: other.key, uploads: [(await upload()).token] })).rejects.toMatchObject({ data: { code: 'invalid_attachment' } })
    expect(readdirSync(outside)).toEqual([])
    expect((await call('ticket.get', { key: other.key })).attachments).toBeUndefined()
  })
})
