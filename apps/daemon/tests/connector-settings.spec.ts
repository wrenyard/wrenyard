// Connector settings contract: the `connector.*` methods manage this device's `connectors.json`.
import type {
  ConnectorDeleteResult, ConnectorListResult, ConnectorRecord, ConnectorSaveResult, ConnectorSetEnabledResult,
  ConnectorTestResult,
} from '@wrenyard/protocol/agent'
import type { ProtocolError } from '@wrenyard/protocol/common'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { maskCredentialHint, sanitizeConnectorText } from '../lib/daemon/services/bot-agents/connectors/config.mts'
import { createConnectorManager } from '../lib/daemon/services/bot-agents/connectors/manager.mts'
import { createTelegramConnectorFactory } from '../lib/daemon/services/bot-agents/connectors/telegram.mts'
import { CONNECTOR_TEST_TIMEOUT_MS, type ConnectorFactory } from '../lib/daemon/services/bot-agents/connectors/types.mts'
import { createWeComConnectorFactory, testWeComConnector } from '../lib/daemon/services/bot-agents/connectors/wecom.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { registerConnectorHandlers } from '../lib/server/handlers/connector.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const TOKEN = '7000000000:AAE-synthetic-telegram-token-never-leak'
const WRONG_TOKEN = '7000000000:AAE-expired-telegram-token-never-leak'
const WECOM_BOT_ID = 'wecom-robot-id-synthetic-9876'
const WECOM_SECRET = 'wecom-secret-synthetic-never-leak-4321'
const WECOM_WRONG_SECRET = 'wecom-wrong-secret-never-leak-0000'
const SHORT_SECRET = 'short-9char'
const ipc = { transport: 'ipc' }
const alice = { id: '1001', displayName: 'Alice' }
const bob = { id: '1002', displayName: 'Bob' }
const telegram = { platform: 'telegram', botId: 'helper' } as const
const wecom = { platform: 'wecom', botId: 'helper' } as const

function reply(res: ServerResponse, status: number, payload: unknown): void {
  if (res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

/** The Bot API as far as these tests need it: one accepted token, and long polls held open like Telegram does. */
class TelegramPeer {
  private readonly server: Server = createServer((req, res) => { void this.handle(req, res) })
  private readonly held: ServerResponse[] = []
  private readonly pendingUpdates: unknown[] = []
  readonly calls: string[] = []
  hangGetMe = false
  base = ''

  get heldPollCount(): number {
    return this.held.length
  }

  pushUpdate(update: unknown): void {
    const waiter = this.held.shift()
    if (waiter) reply(waiter, 200, { ok: true, result: [update] })
    else this.pendingUpdates.push(update)
  }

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
    this.calls.push(method!)
    if (method === 'getMe') {
      if (this.hangGetMe) {
        this.held.push(res)
        res.on('close', () => { const at = this.held.indexOf(res); if (at >= 0) this.held.splice(at, 1) })
        return
      }
      if (token !== TOKEN) { reply(res, 401, { ok: false, error_code: 401, description: `Unauthorized ${token}` }); return }
      reply(res, 200, { ok: true, result: { id: 900, is_bot: true, username: 'demo_bot' } })
    } else if (method === 'getUpdates') {
      if (this.pendingUpdates.length > 0) {
        reply(res, 200, { ok: true, result: this.pendingUpdates.splice(0) })
        return
      }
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

/** Loopback WeCom WebSocket peer for `aibot_subscribe` handshake tests. */
class WeComPeer {
  readonly server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  readonly subscriptions: { bot_id?: string; secret?: string }[] = []
  openSockets = 0
  connectionCount = 0
  silent = false

  async listen(): Promise<string> {
    await once(this.server, 'listening')
    this.server.on('connection', socket => {
      this.connectionCount += 1
      this.openSockets += 1
      socket.on('close', () => { this.openSockets = Math.max(0, this.openSockets - 1) })
      socket.on('message', raw => {
        const frame = JSON.parse(raw.toString()) as { cmd?: string; headers?: { req_id?: string }; body?: { bot_id?: string; secret?: string } }
        if (frame.cmd !== 'aibot_subscribe') return
        this.subscriptions.push(frame.body ?? {})
        if (this.silent) return
        if (frame.body?.bot_id === WECOM_BOT_ID && frame.body?.secret === WECOM_SECRET) {
          socket.send(JSON.stringify({ headers: frame.headers, errcode: 0, errmsg: 'ok' }))
        } else {
          socket.send(JSON.stringify({
            headers: frame.headers,
            errcode: 40001,
            errmsg: `invalid credentials ${frame.body?.bot_id ?? ''} ${frame.body?.secret ?? ''}`,
          }))
        }
      })
    })
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async close(): Promise<void> {
    for (const client of this.server.clients) client.terminate()
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }
}

interface Harness {
  rpc: RpcRouter
  peer: TelegramPeer
  wecomPeer: WeComPeer
  /** Where the simulated Bot API listens, to be saved as the connector's `apiBaseUrl`. */
  apiBaseUrl: string
  /** Where the simulated WeCom WebSocket server listens. */
  wecomUrl: string
  connectorsPath: string
  statePath: string
  logs: string[]
  /** Every connector as `connector.list` returns it right now. */
  list(): Promise<ConnectorRecord[]>
  /** The saved entries of `connectors.json`. */
  file(): Promise<Record<string, unknown>[]>
}

interface HarnessOptions {
  connectorsJson?: (apiBaseUrl: string) => string
  testTimeoutMs?: number
  extraPlatforms?: Record<string, ConnectorFactory>
}

async function createHarness(
  onFinished: (fn: () => Promise<void>) => void,
  input?: ((apiBaseUrl: string) => string) | HarnessOptions,
): Promise<Harness> {
  const opts: HarnessOptions = typeof input === 'function' ? { connectorsJson: input } : (input ?? {})
  const peer = new TelegramPeer()
  const apiBaseUrl = await peer.listen()
  const wecomPeer = new WeComPeer()
  const wecomUrl = await wecomPeer.listen()
  const root = await mkdtemp(join(tmpdir(), 'connector-settings-'))
  const workspaceRoot = join(root, 'workspace')
  const configDir = join(root, 'config')
  const stateRoot = join(root, 'state')
  const connectorsPath = join(configDir, 'connectors.json')
  const statePath = join(stateRoot, 'connectors', 'state.json')
  const logs: string[] = []
  const log = (level: string, message: string) => { logs.push(`${level} ${message}`) }

  await mkdir(join(workspaceRoot, 'bots'), { recursive: true })
  await mkdir(join(workspaceRoot, 'projects', 'demo'), { recursive: true })
  await writeFile(join(workspaceRoot, 'projects', 'demo', 'demo.wyproj'), JSON.stringify({
    name: 'demo', displayName: 'Demo', description: 'Synthetic project', hosts: { [hostname()]: join(root, 'checkouts', 'demo') },
  }))
  await createBotDirectory(join(workspaceRoot, 'bots', 'helper'), { name: 'Helper', body: 'Discuss requests.' }, true, {})
  await mkdir(configDir, { recursive: true })
  if (opts.connectorsJson !== undefined) await writeFile(connectorsPath, opts.connectorsJson(apiBaseUrl))

  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspaceRoot } }, { configDir })
  const channels = new ChannelStore({ workspaceRoot, stateRoot })
  const rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot })
  const kernel = createBotAgentKernel({
    workspaceRoot, workspaceBotsDir: join(workspaceRoot, 'bots'), deviceBotsDir: join(configDir, 'bots'), stateDir: join(stateRoot, 'bots'),
    piRuntime: new AgentExecutor({ readConfig }), readConfig, rpc, channels, log,
  })
  // Only production platforms (Telegram & WeCom) are registered by default: the simulated mock platform cannot be selected.
  const connectors = createConnectorManager({
    configPath: connectorsPath,
    stateDir: join(stateRoot, 'connectors'),
    platforms: {
      telegram: createTelegramConnectorFactory(),
      wecom: createWeComConnectorFactory({ url: wecomUrl }),
      ...(opts.extraPlatforms ?? {}),
    },
    ...(opts.testTimeoutMs !== undefined ? { testTimeoutMs: opts.testTimeoutMs } : {}),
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
    await wecomPeer.close()
    await rm(root, { recursive: true, force: true })
    // No status, reload, test or settings log line ever carries a credential.
    const joined = logs.join('\n')
    expect(joined).not.toContain(TOKEN)
    expect(joined).not.toContain(WRONG_TOKEN)
    expect(joined).not.toContain(WECOM_BOT_ID)
    expect(joined).not.toContain(WECOM_SECRET)
    expect(joined).not.toContain(WECOM_WRONG_SECRET)
  })
  return {
    rpc,
    peer,
    wecomPeer,
    apiBaseUrl,
    wecomUrl,
    connectorsPath,
    statePath,
    logs,
    list: async () => (await rpc.invoke('connector.list', {}, ipc) as ConnectorListResult).connectors,
    file: async () => (JSON.parse(await readFile(connectorsPath, 'utf8')) as { connectors: Record<string, unknown>[] }).connectors,
  }
}

/** Invoke a method that must be refused and return its protocol error. */
async function refusal(harness: Harness, method: 'connector.save' | 'connector.setEnabled' | 'connector.delete' | 'connector.test', params: unknown): Promise<ProtocolError> {
  try {
    await harness.rpc.invoke(method, params, ipc)
  } catch (error) {
    return error as ProtocolError
  }
  throw new Error(`expected ${method} to be refused`)
}

describe('connector credentialsHint and redaction helpers (L1)', () => {
  it('masks credentials >= 12 chars as •••• + last 4 chars and shorter or non-string values as 已配置', () => {
    expect(maskCredentialHint('123456789012')).toBe('••••9012')
    expect(maskCredentialHint(`  ${TOKEN}  `)).toBe('••••leak')
    expect(maskCredentialHint('12345678901')).toBe('已配置')
    expect(maskCredentialHint(SHORT_SECRET)).toBe('已配置')
    expect(maskCredentialHint('a')).toBe('已配置')
    expect(maskCredentialHint(123456789012)).toBe('已配置')
  })

  it('scrubs both raw and URL-encoded secrets from diagnostic text and caps test timeout at 10s', () => {
    expect(CONNECTOR_TEST_TIMEOUT_MS).toBe(10_000)
    const rawError = `request failed for ${TOKEN} and ${encodeURIComponent(TOKEN)}`
    const cleaned = sanitizeConnectorText(rawError, [TOKEN])
    expect(cleaned).not.toContain(TOKEN)
    expect(cleaned).not.toContain(encodeURIComponent(TOKEN))
    expect(cleaned).toBe('request failed for [REDACTED] and [REDACTED]')
  })

  it('does not throw on unpaired UTF-16 surrogates and still scrubs raw secrets', () => {
    const loneHigh = 'secret-\uD800-never-leak'
    const loneLow = 'secret-\uDC00-never-leak'
    const wellFormed = Buffer.from(loneHigh, 'utf8').toString('utf8')
    const raw = `auth failed for ${loneHigh}, ${loneLow} and ${encodeURIComponent(wellFormed)}`
    const cleaned = sanitizeConnectorText(raw, [loneHigh, loneLow])
    expect(cleaned).not.toContain(loneHigh)
    expect(cleaned).not.toContain(loneLow)
    expect(cleaned).not.toContain(encodeURIComponent(wellFormed))
    expect(cleaned).toBe('auth failed for [REDACTED], [REDACTED] and [REDACTED]')
  })

  it('validates WeCom credential format before opening a socket', async () => {
    const missing = await testWeComConnector({ botId: WECOM_BOT_ID })
    expect(missing).toEqual({ ok: false, message: '请配置企业微信机器人 BotID 和长连接 Secret' })
    const malformed = await testWeComConnector({ botId: 'bad id', secret: `${WECOM_SECRET}\n` })
    expect(malformed.ok).toBe(false)
    expect(malformed.message).toContain('格式无效')
    expect(malformed.message).not.toContain(WECOM_SECRET)
  })
})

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
      credentialsConfigured: { token: true, apiBaseUrl: true },
      credentialsHint: { token: '••••leak', apiBaseUrl: maskCredentialHint(harness.apiBaseUrl) },
      status: 'connected', account: '@demo_bot',
    }])
    if (process.platform !== 'win32') expect(((await lstat(harness.connectorsPath)).mode & 0o777).toString(8)).toBe('600')

    // The list answers with flags and masked hints only: neither token nor base URL appears in plaintext.
    const listed = await harness.rpc.invoke('connector.list', {}, ipc)
    expect(JSON.stringify(listed)).not.toContain(TOKEN)
    expect(JSON.stringify(listed)).not.toContain(WRONG_TOKEN)
    expect(JSON.stringify(listed)).not.toContain(harness.apiBaseUrl)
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
    await expect(harness.rpc.invoke('connector.test', { platform: 'telegram' }, { transport: 'web' })).rejects.toMatchObject({ data: { code: 'connector_forbidden', statusCode: 403 } })
  })

  it('connector-backend-contract: lists masked credentialsHint for long and short secrets without leaking plaintext', async ({ onTestFinished }) => {
    const harness = await createHarness(onTestFinished)
    await harness.rpc.invoke('connector.save', {
      ...wecom, members: [], credentials: { botId: SHORT_SECRET, secret: WECOM_SECRET }, enabled: false,
    }, ipc)

    const listed = await harness.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      platform: 'wecom',
      credentialsConfigured: { botId: true, secret: true },
      credentialsHint: { botId: '已配置', secret: '••••4321' },
    })
    const serialized = JSON.stringify(listed)
    expect(serialized).not.toContain(SHORT_SECRET)
    expect(serialized).not.toContain(WECOM_SECRET)
  })

  it('connector-backend-contract: probes Telegram via read-only getMe (pre-save, saved id, overrides), enforces timeout and redacts errors', async ({ onTestFinished }) => {
    const leakyFactory: ConnectorFactory = () => { throw new Error('unused') }
    leakyFactory.test = async credentials => {
      throw new Error(`upstream rejected token=${String(credentials.token)}`)
    }
    const harness = await createHarness(onTestFinished, {
      testTimeoutMs: 150,
      extraPlatforms: { leaky: leakyFactory },
    })

    // Pre-save probe with valid credentials calls only getMe and does not write connectors.json.
    const preSaveOk = await harness.rpc.invoke('connector.test', {
      platform: 'telegram',
      credentials: { token: TOKEN, apiBaseUrl: harness.apiBaseUrl },
    }, ipc) as ConnectorTestResult
    expect(preSaveOk).toMatchObject({ ok: true, account: '@demo_bot' })
    expect(harness.peer.calls).toEqual(['getMe'])
    await expect(readFile(harness.connectorsPath, 'utf8')).rejects.toThrow()

    // Pre-save probe with wrong token redacts the echoed token from Telegram's 401 response.
    const preSaveBad = await harness.rpc.invoke('connector.test', {
      platform: 'telegram',
      credentials: { token: WRONG_TOKEN, apiBaseUrl: harness.apiBaseUrl },
    }, ipc) as ConnectorTestResult
    expect(preSaveBad.ok).toBe(false)
    expect(preSaveBad.message).toBeTruthy()
    expect(preSaveBad.message).not.toContain(WRONG_TOKEN)

    // Save the connector, then probe by id: omitted and blank overrides reuse stored credentials; non-blank override is applied read-only.
    const saved = await harness.rpc.invoke('connector.save', {
      ...telegram, members: [alice], credentials: { token: TOKEN, apiBaseUrl: harness.apiBaseUrl },
    }, ipc) as ConnectorSaveResult
    const id = saved.connector.id
    const beforeFile = await readFile(harness.connectorsPath, 'utf8')

    expect(await harness.rpc.invoke('connector.test', { id, platform: 'telegram' }, ipc)).toMatchObject({ ok: true, account: '@demo_bot' })
    expect(await harness.rpc.invoke('connector.test', { id, platform: 'telegram', credentials: { token: '' } }, ipc)).toMatchObject({ ok: true, account: '@demo_bot' })

    const overrideBad = await harness.rpc.invoke('connector.test', {
      id, platform: 'telegram', credentials: { token: WRONG_TOKEN },
    }, ipc) as ConnectorTestResult
    expect(overrideBad.ok).toBe(false)
    expect(overrideBad.message).not.toContain(WRONG_TOKEN)
    expect(overrideBad.message).not.toContain(TOKEN)
    expect(await readFile(harness.connectorsPath, 'utf8')).toBe(beforeFile)

    // Timeout aborts a hung getMe cleanly within the configured cap.
    harness.peer.hangGetMe = true
    const timedOut = await harness.rpc.invoke('connector.test', { id, platform: 'telegram' }, ipc) as ConnectorTestResult
    harness.peer.hangGetMe = false
    expect(timedOut.ok).toBe(false)
    expect(timedOut.message).toContain('超时')

    // Unexpected thrown errors containing plaintext secrets are still scrubbed by sanitizeConnectorText.
    const scrubbed = await harness.rpc.invoke('connector.test', {
      platform: 'leaky', credentials: { token: WRONG_TOKEN },
    }, ipc) as ConnectorTestResult
    expect(scrubbed.ok).toBe(false)
    expect(scrubbed.message).toContain('[REDACTED]')
    expect(scrubbed.message).not.toContain(WRONG_TOKEN)

    // Invalid platform, unknown id and platform mismatch are refused cleanly.
    expect((await refusal(harness, 'connector.test', { id: 'missing', platform: 'telegram' })).data).toEqual({ code: 'connector_not_found', statusCode: 404 })
    expect((await refusal(harness, 'connector.test', { platform: 'mock' })).data).toEqual({ code: 'connector_invalid' })
    expect((await refusal(harness, 'connector.test', { id, platform: 'wecom' })).data).toEqual({ code: 'connector_invalid' })
  })

  it('connector-backend-contract: probes WeCom via aibot_subscribe handshake, closes socket immediately, supports id merge and timeout', async ({ onTestFinished }) => {
    const harness = await createHarness(onTestFinished, { testTimeoutMs: 150 })

    // Malformed credentials fail validation before opening a socket.
    const invalidFormat = await harness.rpc.invoke('connector.test', {
      platform: 'wecom', credentials: { botId: 'bad id', secret: WECOM_SECRET },
    }, ipc) as ConnectorTestResult
    expect(invalidFormat.ok).toBe(false)
    expect(invalidFormat.message).toContain('格式无效')
    expect(invalidFormat.message).not.toContain(WECOM_SECRET)
    expect(harness.wecomPeer.connectionCount).toBe(0)

    // Valid pre-save probe completes aibot_subscribe and closes the socket immediately.
    const okResult = await harness.rpc.invoke('connector.test', {
      platform: 'wecom', credentials: { botId: WECOM_BOT_ID, secret: WECOM_SECRET },
    }, ipc) as ConnectorTestResult
    expect(okResult.ok).toBe(true)
    expect(JSON.stringify(okResult)).not.toContain(WECOM_BOT_ID)
    expect(JSON.stringify(okResult)).not.toContain(WECOM_SECRET)
    expect(harness.wecomPeer.subscriptions).toEqual([{ bot_id: WECOM_BOT_ID, secret: WECOM_SECRET }])
    await expect.poll(() => harness.wecomPeer.openSockets).toBe(0)

    // Rejected subscribe returns sanitized error and closes the socket.
    const badResult = await harness.rpc.invoke('connector.test', {
      platform: 'wecom', credentials: { botId: WECOM_BOT_ID, secret: WECOM_WRONG_SECRET },
    }, ipc) as ConnectorTestResult
    expect(badResult.ok).toBe(false)
    expect(badResult.message).toContain('40001')
    expect(badResult.message).not.toContain(WECOM_BOT_ID)
    expect(badResult.message).not.toContain(WECOM_WRONG_SECRET)
    await expect.poll(() => harness.wecomPeer.openSockets).toBe(0)

    // Saved disabled WeCom connector can be probed by id with stored credentials and with override.
    const saved = await harness.rpc.invoke('connector.save', {
      ...wecom, members: [], enabled: false, credentials: { botId: WECOM_BOT_ID, secret: WECOM_SECRET },
    }, ipc) as ConnectorSaveResult
    const id = saved.connector.id
    expect(await harness.rpc.invoke('connector.test', { id, platform: 'wecom' }, ipc)).toMatchObject({ ok: true })
    await expect.poll(() => harness.wecomPeer.openSockets).toBe(0)

    const overrideWrong = await harness.rpc.invoke('connector.test', {
      id, platform: 'wecom', credentials: { secret: WECOM_WRONG_SECRET },
    }, ipc) as ConnectorTestResult
    expect(overrideWrong.ok).toBe(false)
    expect(overrideWrong.message).not.toContain(WECOM_WRONG_SECRET)
    expect(overrideWrong.message).not.toContain(WECOM_SECRET)
    await expect.poll(() => harness.wecomPeer.openSockets).toBe(0)

    // Silent peer triggers timeout and closes the socket.
    harness.wecomPeer.silent = true
    const timedOut = await harness.rpc.invoke('connector.test', { id, platform: 'wecom' }, ipc) as ConnectorTestResult
    harness.wecomPeer.silent = false
    expect(timedOut.ok).toBe(false)
    expect(timedOut.message).toContain('超时')
    await expect.poll(() => harness.wecomPeer.openSockets).toBe(0)

    // Secrets containing unpaired UTF-16 surrogates never crash redaction or hang the WeCom/Telegram probes.
    const surrogateSecret = 'wecom-secret-\uD800-never-leak'
    const surrogateWeCom = await harness.rpc.invoke('connector.test', {
      platform: 'wecom',
      credentials: { botId: WECOM_BOT_ID, secret: surrogateSecret },
    }, ipc) as ConnectorTestResult
    expect(surrogateWeCom.ok).toBe(false)
    expect(surrogateWeCom.message).toContain('40001')
    expect(surrogateWeCom.message).not.toContain(surrogateSecret)
    expect(surrogateWeCom.message).not.toContain(WECOM_BOT_ID)
    await expect.poll(() => harness.wecomPeer.openSockets).toBe(0)

    const surrogateToken = '7000000000:AAE-\uD800-never-leak'
    const surrogateTelegram = await harness.rpc.invoke('connector.test', {
      platform: 'telegram',
      credentials: { token: surrogateToken, apiBaseUrl: harness.apiBaseUrl },
    }, ipc) as ConnectorTestResult
    expect(surrogateTelegram.ok).toBe(false)
    expect(surrogateTelegram.message).toBeTruthy()
    expect(surrogateTelegram.message).not.toContain(surrogateToken)

    // Even if sanitization throws inside the WeCom completion callback, the probe resolves cleanly and closes the socket.
    const throwingSanitize = () => { throw new URIError('URI malformed') }
    const fallbackOk = await testWeComConnector(
      { botId: WECOM_BOT_ID, secret: WECOM_SECRET },
      { url: harness.wecomUrl, timeoutMs: 150, sanitize: throwingSanitize },
    )
    expect(fallbackOk).toEqual({ ok: true, message: '企业微信鉴权握手成功' })
    await expect.poll(() => harness.wecomPeer.openSockets).toBe(0)

    const fallbackErr = await testWeComConnector(
      { botId: WECOM_BOT_ID, secret: WECOM_WRONG_SECRET },
      { url: harness.wecomUrl, timeoutMs: 150, sanitize: throwingSanitize },
    )
    expect(fallbackErr).toEqual({ ok: false, message: '企业微信连通性测试失败' })
    await expect.poll(() => harness.wecomPeer.openSockets).toBe(0)
  })

  it('connector-backend-contract: deleting a connector stops its adapter, purges credentials from 0600 file and clears persisted lastRejectedMemberId', async ({ onTestFinished }) => {
    const harness = await createHarness(onTestFinished)
    const { connector } = await harness.rpc.invoke('connector.save', {
      ...telegram, members: [alice], credentials: { token: TOKEN, apiBaseUrl: harness.apiBaseUrl },
    }, ipc) as ConnectorSaveResult
    const id = connector.id

    // Wait until the adapter is connected and holding an active getUpdates long poll.
    await expect.poll(async () => (await harness.list())[0]).toMatchObject({ id, status: 'connected', account: '@demo_bot' })
    await expect.poll(() => harness.peer.heldPollCount).toBe(1)

    // Trigger an unauthorized member message so lastRejectedMemberId is persisted to state.json.
    harness.peer.pushUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        from: { id: 9999, is_bot: false, first_name: 'Stranger' },
        chat: { id: 9999, type: 'private' },
        text: 'hello',
      },
    })
    await expect.poll(async () => (await harness.list())[0]?.lastRejectedMemberId).toBe('9999')
    const stateBefore = JSON.parse(await readFile(harness.statePath, 'utf8')) as { lastRejectedMemberId: Record<string, string> }
    expect(stateBefore.lastRejectedMemberId[id]).toBe('9999')

    // Delete the connector: adapter stops immediately, connectors.json stays 0600 without credentials, and state.json drops lastRejectedMemberId.
    expect(await harness.rpc.invoke('connector.delete', { id }, ipc)).toEqual({ deleted: true } satisfies ConnectorDeleteResult)
    await expect.poll(() => harness.peer.heldPollCount).toBe(0)
    expect(await harness.list()).toEqual([])
    expect(await harness.file()).toEqual([])

    const rawConnectors = await readFile(harness.connectorsPath, 'utf8')
    expect(rawConnectors).not.toContain(TOKEN)
    expect(rawConnectors).not.toContain(id)
    if (process.platform !== 'win32') expect(((await lstat(harness.connectorsPath)).mode & 0o777).toString(8)).toBe('600')

    const stateAfter = JSON.parse(await readFile(harness.statePath, 'utf8')) as {
      lastRejectedMemberId: Record<string, string>
      rejectedNoticeAt: Record<string, number>
    }
    expect(stateAfter.lastRejectedMemberId[id]).toBeUndefined()
    expect(Object.keys(stateAfter.rejectedNoticeAt).some(key => key.startsWith(`${id}\n`))).toBe(false)
  })
})
