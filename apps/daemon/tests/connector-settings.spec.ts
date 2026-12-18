// Connector settings contract: the `connector.*` methods manage this device's `connectors.json`.
import type {
  ConnectorDeleteResult, ConnectorListResult, ConnectorRecord, ConnectorSaveResult, ConnectorSetEnabledResult,
} from '@wrenyard/protocol/agent'
import type { ProtocolError } from '@wrenyard/protocol/common'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { createConnectorManager } from '../lib/daemon/services/bot-agents/connectors/manager.mts'
import { createTelegramConnectorFactory } from '../lib/daemon/services/bot-agents/connectors/telegram.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { registerConnectorHandlers } from '../lib/server/handlers/connector.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const TOKEN = '7000000000:AAE-synthetic-telegram-token-never-leak'
const WRONG_TOKEN = '7000000000:AAE-expired-telegram-token-never-leak'
const ipc = { transport: 'ipc' }
const alice = { id: '1001', displayName: 'Alice' }
const bob = { id: '1002', displayName: 'Bob' }
const telegram = { platform: 'telegram', botId: 'helper' } as const

function reply(res: ServerResponse, status: number, payload: unknown): void {
  if (res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

/** The Bot API as far as these tests need it: one accepted token, and long polls held open like Telegram does. */
class TelegramPeer {
  private readonly server: Server = createServer((req, res) => { void this.handle(req, res) })
  private readonly held: ServerResponse[] = []
  base = ''

  async listen(): Promise<string> {
    await new Promise<void>(resolve => { this.server.listen(0, '127.0.0.1', resolve) })
    this.base = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`
    return this.base
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    req.resume()
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/u.exec(new URL(req.url ?? '/', 'http://telegram.invalid').pathname)
    if (!match) { reply(res, 404, { ok: false }); return }
    const [, token, method] = match
    if (method === 'getMe') {
      if (token !== TOKEN) { reply(res, 401, { ok: false, error_code: 401, description: `Unauthorized ${token}` }); return }
      reply(res, 200, { ok: true, result: { id: 900, is_bot: true, username: 'demo_bot' } })
    } else if (method === 'getUpdates') {
      this.held.push(res)
      res.on('close', () => { const at = this.held.indexOf(res); if (at >= 0) this.held.splice(at, 1) })
    } else reply(res, 200, { ok: true, result: true })
  }

  async close(): Promise<void> {
    for (const res of this.held.splice(0)) res.destroy()
    this.server.closeAllConnections()
    await new Promise<void>(resolve => { this.server.close(() => resolve()) })
  }
}

interface Harness {
  rpc: RpcRouter
  /** Where the simulated Bot API listens, to be saved as the connector's `apiBaseUrl`. */
  apiBaseUrl: string
  connectorsPath: string
  logs: string[]
  /** Every connector as `connector.list` returns it right now. */
  list(): Promise<ConnectorRecord[]>
  /** The saved entries of `connectors.json`. */
  file(): Promise<Record<string, unknown>[]>
}

async function createHarness(onFinished: (fn: () => Promise<void>) => void, connectorsJson?: (apiBaseUrl: string) => string): Promise<Harness> {
  const peer = new TelegramPeer()
  const apiBaseUrl = await peer.listen()
  const root = await mkdtemp(join(tmpdir(), 'connector-settings-'))
  const workspaceRoot = join(root, 'workspace')
  const configDir = join(root, 'config')
  const stateRoot = join(root, 'state')
  const connectorsPath = join(configDir, 'connectors.json')
  const logs: string[] = []
  const log = (level: string, message: string) => { logs.push(`${level} ${message}`) }

  await mkdir(join(workspaceRoot, 'bots'), { recursive: true })
  await mkdir(join(workspaceRoot, 'projects', 'demo'), { recursive: true })
  await writeFile(join(workspaceRoot, 'projects', 'demo', 'demo.wyproj'), JSON.stringify({
    name: 'demo', displayName: 'Demo', description: 'Synthetic project', hosts: { [hostname()]: join(root, 'checkouts', 'demo') },
  }))
  await createBotDirectory(join(workspaceRoot, 'bots', 'helper'), { name: 'Helper', body: 'Discuss requests.' }, true, {})
  await mkdir(configDir, { recursive: true })
  if (connectorsJson !== undefined) await writeFile(connectorsPath, connectorsJson(apiBaseUrl))

  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspaceRoot } }, { configDir })
  const channels = new ChannelStore({ workspaceRoot, stateRoot })
  const rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot })
  const kernel = createBotAgentKernel({
    workspaceRoot, workspaceBotsDir: join(workspaceRoot, 'bots'), deviceBotsDir: join(configDir, 'bots'), stateDir: join(stateRoot, 'bots'),
    piRuntime: new PiRuntimeService({ readConfig }), readConfig, rpc, channels, log,
  })
  // Only the Telegram adapter is registered, as in production: the simulated platform cannot be selected.
  const connectors = createConnectorManager({
    configPath: connectorsPath, stateDir: join(stateRoot, 'connectors'), platforms: { telegram: createTelegramConnectorFactory() },
    channels, wakeExternal: kernel.wakeExternal, log,
  })
  kernel.attachConnectors(connectors)
  registerConnectorHandlers(rpc, { connectors, configPath: join(configDir, 'config.json') })
  await kernel.ensureProjectBot('demo')
  await kernel.start()
  await connectors.start()

  onFinished(async () => {
    await connectors.stop()
    await kernel.stop()
    await peer.close()
    await rm(root, { recursive: true, force: true })
    // No status, reload or settings log line ever carries a token.
    expect(logs.join('\n')).not.toContain(TOKEN)
    expect(logs.join('\n')).not.toContain(WRONG_TOKEN)
  })
  return {
    rpc,
    apiBaseUrl,
    connectorsPath,
    logs,
    list: async () => (await rpc.invoke('connector.list', {}, ipc) as ConnectorListResult).connectors,
    file: async () => (JSON.parse(await readFile(connectorsPath, 'utf8')) as { connectors: Record<string, unknown>[] }).connectors,
  }
}

/** Invoke a method that must be refused and return its protocol error. */
async function refusal(harness: Harness, method: 'connector.save' | 'connector.setEnabled' | 'connector.delete', params: unknown): Promise<ProtocolError> {
  try {
    await harness.rpc.invoke(method, params, ipc)
  } catch (error) {
    return error as ProtocolError
  }
  throw new Error(`expected ${method} to be refused`)
}

describe('connector settings', () => {
  it('ST-1: saves a Telegram connector, lists only credential flags, keeps a blank token and writes the file as 0600', async ({ onTestFinished }) => {
    const harness = await createHarness(onTestFinished)

    // A wrong token is saved as typed; the adapter then says why it cannot connect.
    const saved = await harness.rpc.invoke('connector.save', {
      ...telegram, members: [], credentials: { token: WRONG_TOKEN, apiBaseUrl: harness.apiBaseUrl },
    }, ipc) as ConnectorSaveResult
    const id = saved.connector.id
    expect(id).toMatch(/^telegram-[0-9a-f]{8}$/u)
    expect(saved.connector).toMatchObject({ botId: 'helper', members: [], enabled: true, credentialsConfigured: { token: true, apiBaseUrl: true } })
    expect(saved.connector).not.toHaveProperty('access')
    expect(saved.connector).not.toHaveProperty('visibleProjects')
    await expect.poll(async () => (await harness.list())[0]).toMatchObject({
      id, status: 'error', reason: 'Bot Token 无效，已停止重试，请在设置页更新',
    })

    // A replaced token takes effect at once: the same connector comes up with the account it was given.
    await harness.rpc.invoke('connector.save', { ...telegram, id, members: [], credentials: { token: TOKEN } }, ipc)
    await expect.poll(async () => (await harness.list())[0]).toMatchObject({ id, status: 'connected', account: '@demo_bot' })

    // A blank token and an omitted one both keep the stored value; only the member list changes.
    for (const credentials of [{ token: '' }, undefined]) {
      await harness.rpc.invoke('connector.save', { ...telegram, id, members: [alice, bob], ...(credentials ? { credentials } : {}) }, ipc)
      expect(await harness.file()).toEqual([{
        id, platform: 'telegram', botId: 'helper', members: [alice, bob], enabled: true,
        credentials: { token: TOKEN, apiBaseUrl: harness.apiBaseUrl },
      }])
    }
    expect(await harness.list()).toEqual([{
      id, platform: 'telegram', botId: 'helper', members: [alice, bob], enabled: true,
      credentialsConfigured: { token: true, apiBaseUrl: true }, status: 'connected', account: '@demo_bot',
    }])
    if (process.platform !== 'win32') expect(((await lstat(harness.connectorsPath)).mode & 0o777).toString(8)).toBe('600')

    // The list answers with flags only: neither token appears in it.
    const listed = await harness.rpc.invoke('connector.list', {}, ipc)
    expect(JSON.stringify(listed)).not.toContain(TOKEN)
    expect(JSON.stringify(listed)).not.toContain(WRONG_TOKEN)
  })

  it('ST-2: keeps connections written by the earlier model online whatever their retired keys hold, and retires the keys of an entry once it is saved', async ({ onTestFinished }) => {
    // Keys of the earlier connector model, with values of every kind; one entry is bound to the project Bot.
    const legacy = { id: 'legacy-telegram', platform: 'telegram', botId: 'helper', access: 'discuss_only', visibleProjects: ['demo'],
      members: [alice], enabled: true }
    const harness = await createHarness(onTestFinished, apiBaseUrl => JSON.stringify({ version: 1, connectors: [
      { ...legacy, credentials: { token: TOKEN, apiBaseUrl } },
      { id: 'legacy-project', platform: 'telegram', botId: 'demo-bot', access: 'file_tickets', visibleProjects: 'not a list',
        members: [], credentials: { token: TOKEN, apiBaseUrl }, enabled: true },
    ] }, null, 2))

    // Both load without a configuration error and come online on the stored credentials.
    await expect.poll(async () => (await harness.list()).map(connector => [connector.id, connector.status, connector.reason])).toEqual([
      ['legacy-telegram', 'connected', undefined], ['legacy-project', 'connected', undefined],
    ])
    expect(harness.logs.join('\n')).not.toContain('external connector config')
    for (const connector of await harness.list()) {
      expect(connector).not.toHaveProperty('access')
      expect(connector).not.toHaveProperty('visibleProjects')
    }

    // Saving one entry rewrites it from the new fields alone; the other entry stays as written.
    const saved = await harness.rpc.invoke('connector.save', {
      id: 'legacy-telegram', platform: 'telegram', botId: 'helper', members: [alice, bob],
    }, ipc) as ConnectorSaveResult
    expect(saved.connector).toMatchObject({ id: 'legacy-telegram', members: [alice, bob], status: 'connected', account: '@demo_bot' })
    const [rewritten, untouched] = await harness.file()
    expect(rewritten).toEqual({
      id: 'legacy-telegram', platform: 'telegram', botId: 'helper', members: [alice, bob], enabled: true,
      credentials: { token: TOKEN, apiBaseUrl: harness.apiBaseUrl },
    })
    expect(untouched).toEqual({
      id: 'legacy-project', platform: 'telegram', botId: 'demo-bot', access: 'file_tickets', visibleProjects: 'not a list',
      members: [], credentials: { token: TOKEN, apiBaseUrl: harness.apiBaseUrl }, enabled: true,
    })

    // The project Bot's connection saves as any other, with an empty allowlist.
    const project = await harness.rpc.invoke('connector.save', {
      id: 'legacy-project', platform: 'telegram', botId: 'demo-bot', members: [],
    }, ipc) as ConnectorSaveResult
    expect(project.connector).toMatchObject({ id: 'legacy-project', botId: 'demo-bot', members: [], status: 'connected' })
    expect((await harness.file())[1]).toEqual({
      id: 'legacy-project', platform: 'telegram', botId: 'demo-bot', members: [], enabled: true, credentials: { token: TOKEN, apiBaseUrl: harness.apiBaseUrl },
    })
  })

  it('refuses the saves the config loader would refuse and leaves the file untouched', async ({ onTestFinished }) => {
    const harness = await createHarness(onTestFinished)
    const saved = await harness.rpc.invoke('connector.save', {
      ...telegram, members: [alice], credentials: { token: TOKEN, apiBaseUrl: harness.apiBaseUrl },
    }, ipc) as ConnectorSaveResult
    const before = await readFile(harness.connectorsPath, 'utf8')

    const errors: ProtocolError[] = []
    for (const params of [
      { platform: 'mock', botId: 'helper', members: [] },
      { platform: 'telegram', botId: 'helper', members: [{ id: ' ', displayName: 'Nobody' }] },
      { platform: 'telegram', botId: 'helper', members: [alice], id: 'missing' },
    ]) {
      errors.push(await refusal(harness, 'connector.save', { ...params, credentials: { token: WRONG_TOKEN } }))
    }
    expect(errors.map(error => error.data)).toEqual([
      { code: 'connector_invalid' }, { code: 'connector_invalid' }, { code: 'connector_not_found', statusCode: 404 },
    ])
    expect(errors.map(error => error.message)).toEqual([
      '不支持的外部平台：mock',
      'member id must be a non-empty single-line string',
      '连接不存在：missing',
    ])
    expect(await readFile(harness.connectorsPath, 'utf8')).toBe(before)
    expect((await harness.list()).map(connector => connector.id)).toEqual([saved.connector.id])
    for (const error of errors) {
      expect(error.message).not.toContain(WRONG_TOKEN)
      expect(JSON.stringify(error.data)).not.toContain(WRONG_TOKEN)
    }
  })

  it('switches a connector off and on, removes it, and refuses unknown ids and other transports', async ({ onTestFinished }) => {
    const harness = await createHarness(onTestFinished)
    const { connector } = await harness.rpc.invoke('connector.save', {
      ...telegram, members: [alice], credentials: { token: TOKEN, apiBaseUrl: harness.apiBaseUrl },
    }, ipc) as ConnectorSaveResult
    const id = connector.id

    const off = await harness.rpc.invoke('connector.setEnabled', { id, enabled: false }, ipc) as ConnectorSetEnabledResult
    expect(off.connector).toMatchObject({ id, enabled: false, status: 'disconnected', reason: '连接已停用' })
    expect((await harness.file())[0]!.enabled).toBe(false)
    const on = await harness.rpc.invoke('connector.setEnabled', { id, enabled: true }, ipc) as ConnectorSetEnabledResult
    expect(on.connector.enabled).toBe(true)
    expect((await harness.file())[0]!.enabled).toBe(true)

    expect(await harness.rpc.invoke('connector.delete', { id }, ipc)).toEqual({ deleted: true } satisfies ConnectorDeleteResult)
    expect(await harness.list()).toEqual([])
    expect(await harness.file()).toEqual([])

    expect((await refusal(harness, 'connector.setEnabled', { id, enabled: true })).data).toEqual({ code: 'connector_not_found', statusCode: 404 })
    expect((await refusal(harness, 'connector.delete', { id })).data).toEqual({ code: 'connector_not_found', statusCode: 404 })
    await expect(harness.rpc.invoke('connector.list', {}, { transport: 'web' })).rejects.toMatchObject({ data: { code: 'connector_forbidden', statusCode: 403 } })
  })
})
