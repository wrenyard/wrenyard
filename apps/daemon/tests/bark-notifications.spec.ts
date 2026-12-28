import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BotAlertSettings } from '@wrenyard/protocol/agent'
import type { ProtocolError } from '@wrenyard/protocol/common'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import {
  parseBarkUrl,
  redactBarkUrl,
  sendBarkNotification,
  testBark,
  type BarkLog,
} from '../lib/daemon/services/bark.mts'
import { sendBark } from '../lib/daemon/services/bot-agents/alerts.mts'
import type { ConnectorManager } from '../lib/daemon/services/bot-agents/connectors/manager.mts'
import { registerConnectorHandlers } from '../lib/server/handlers/connector.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const SECRET_KEY = 'MyUltraSecretBarkDeviceKey987654'
const VALID_URL = `https://bark.example.com/${SECRET_KEY}`
const INSECURE_URL = `http://bark.example.com/${SECRET_KEY}`
const CREDENTIAL_URL = (() => {
  const url = new URL(VALID_URL)
  url.username = 'alice'
  url.password = 'hunter2'
  return url.toString()
})()
const IPC = { transport: 'ipc' }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ST-1: Bark config normalization and redacted URL validation', () => {
  it('preserves enabled/url/minSeverity defaults and trims valid HTTPS or loopback URLs', () => {
    const emptyBark = normalizeWrenyardServiceConfig(
      { botAlerts: { bark: {} } },
      { configDir: '/tmp/wrenyard-config' },
    )
    expect(emptyBark.botAlerts?.bark).toEqual({
      enabled: false,
      url: '',
      minSeverity: 'warning',
    })

    const defaultSeverity = normalizeWrenyardServiceConfig(
      { botAlerts: { bark: { url: `  ${VALID_URL}  ` } } },
      { configDir: '/tmp/wrenyard-config' },
    )
    expect(defaultSeverity.botAlerts?.bark).toEqual({
      enabled: false,
      url: VALID_URL,
      minSeverity: 'warning',
    })

    const enabledCritical = normalizeWrenyardServiceConfig(
      { botAlerts: { bark: { enabled: true, url: VALID_URL, minSeverity: 'critical' } } },
      { configDir: '/tmp/wrenyard-config' },
    )
    expect(enabledCritical.botAlerts?.bark).toEqual({
      enabled: true,
      url: VALID_URL,
      minSeverity: 'critical',
    })

    // Cannot stay enabled when URL is empty.
    const enabledEmpty = normalizeWrenyardServiceConfig(
      { botAlerts: { bark: { enabled: true, url: '   ', minSeverity: 'invalid' } } },
      { configDir: '/tmp/wrenyard-config' },
    )
    expect(enabledEmpty.botAlerts?.bark).toEqual({
      enabled: false,
      url: '',
      minSeverity: 'warning',
    })

    for (const loopbackUrl of [
      `http://127.0.0.1:8080/${SECRET_KEY}`,
      `http://localhost:8080/${SECRET_KEY}`,
      `http://[::1]:8080/${SECRET_KEY}`,
    ]) {
      const normalized = normalizeWrenyardServiceConfig(
        { botAlerts: { bark: { enabled: true, url: loopbackUrl, minSeverity: 'info' } } },
        { configDir: '/tmp/wrenyard-config' },
      )
      expect(normalized.botAlerts?.bark).toEqual({
        enabled: true,
        url: loopbackUrl,
        minSeverity: 'info',
      })
    }
  })

  it('rejects non-HTTPS non-loopback, credentialed, and malformed URLs without leaking secrets', () => {
    const badUrls = [
      INSECURE_URL,
      `ftp://bark.example.com/${SECRET_KEY}`,
      CREDENTIAL_URL,
      `not-a-url/${SECRET_KEY}`,
      '',
    ]

    for (const bad of badUrls) {
      let caught: Error | undefined
      try {
        parseBarkUrl(bad)
      } catch (error) {
        caught = error as Error
      }
      expect(caught).toBeInstanceOf(Error)
      expect(caught!.message).not.toContain(SECRET_KEY)
      expect(caught!.message).not.toContain('hunter2')
      if (bad) expect(caught!.message).not.toContain(bad)
    }

    for (const bad of [INSECURE_URL, CREDENTIAL_URL, `not-a-url/${SECRET_KEY}`]) {
      let caught: Error | undefined
      try {
        normalizeWrenyardServiceConfig(
          { botAlerts: { bark: { enabled: true, url: bad } } },
          { configDir: '/tmp/wrenyard-config' },
        )
      } catch (error) {
        caught = error as Error
      }
      expect(caught).toBeInstanceOf(Error)
      expect(caught!.message).not.toContain(SECRET_KEY)
      expect(caught!.message).not.toContain('hunter2')
      expect(caught!.message).not.toContain(bad)
    }

    expect(redactBarkUrl(`${VALID_URL}?sound=alarm#frag`)).toBe('https://bark.example.com/[REDACTED]')
    expect(redactBarkUrl(CREDENTIAL_URL)).toBe('https://bark.example.com/[REDACTED]')
    expect(redactBarkUrl('not-a-url')).toBe('[INVALID_BARK_URL]')
  })
})

describe('ST-2: shared sendBarkNotification delivery, degradation, and log redaction', () => {
  it('sends group and level parameters and returns ok on 2xx without warning logs', async () => {
    const logs: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = []
    const log: BarkLog = (level, message, meta) => { logs.push({ level, message, meta }) }
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ code: 200, message: 'success' }))

    const result = await sendBarkNotification(
      {
        url: VALID_URL,
        title: '流水线已完成',
        body: '流水线验收通过',
        group: 'Wrenyard-Pipeline',
        level: 'timeSensitive',
      },
      { fetchImpl: fetchMock, log },
    )

    expect(result).toEqual({ ok: true, status: 200 })
    expect(logs).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl, init] = fetchMock.mock.calls[0]!
    expect(String(calledUrl)).toBe(VALID_URL)
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('error')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.parse(String(init?.body))).toEqual({
      title: '流水线已完成',
      body: '流水线验收通过',
      group: 'Wrenyard-Pipeline',
      level: 'timeSensitive',
    })
  })

  it('downgrades timeout, non-2xx, network error, and invalid URL to sanitized warn logs without throwing', async () => {
    const logs: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = []
    const log: BarkLog = (level, message, meta) => { logs.push({ level, message, meta }) }

    // 1. Timeout via real short AbortSignal.timeout
    const hangingFetch = vi.fn<typeof fetch>((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError')), { once: true })
    }))
    const timedOut = await sendBarkNotification(
      { url: VALID_URL, title: 'Timeout', body: 'Slow network' },
      { fetchImpl: hangingFetch, timeoutMs: 25, log },
    )
    expect(timedOut).toMatchObject({ ok: false, code: 'timeout' })
    expect(timedOut.ok ? '' : timedOut.reason).toContain('超时')

    // 2. Non-2xx status
    const http502 = vi.fn<typeof fetch>(async () => new Response(`upstream failed ${VALID_URL}`, { status: 502 }))
    const failedHttp = await sendBarkNotification(
      { url: VALID_URL, title: 'HTTP', body: 'Bad gateway' },
      { fetchImpl: http502, log },
    )
    expect(failedHttp).toEqual({ ok: false, code: 'http_error', status: 502, reason: 'Bark 服务返回 HTTP 502' })

    // 3. Network error whose message embeds the secret URL
    const networkFail = vi.fn<typeof fetch>(async () => {
      const cause = Object.assign(new Error(`connect ECONNREFUSED ${VALID_URL}`), { code: 'ECONNREFUSED' })
      throw new TypeError(`fetch failed for ${VALID_URL}`, { cause })
    })
    const failedNetwork = await sendBarkNotification(
      { url: VALID_URL, title: 'Network', body: 'Down' },
      { fetchImpl: networkFail, log },
    )
    expect(failedNetwork).toEqual({
      ok: false,
      code: 'network_error',
      reason: 'Bark 推送网络请求失败（ECONNREFUSED）',
    })

    // 4. Invalid URL inside sendBarkNotification never throws
    const invalidRes = await sendBarkNotification(
      { url: INSECURE_URL, title: 'Insecure', body: 'Blocked' },
      { fetchImpl: networkFail, log },
    )
    expect(invalidRes).toMatchObject({ ok: false, code: 'invalid_url' })

    // 5. sendBark wrapper also never throws on delivery failure
    vi.stubGlobal('fetch', networkFail)
    await expect(
      sendBark({ severity: 'critical', title: 'Alert', text: 'Check logs' }, { enabled: true, url: VALID_URL }, log),
    ).resolves.toMatchObject({ ok: false, code: 'network_error' })

    // Every warn log is sanitized and never contains the full Bark URL or device key.
    expect(logs.length).toBe(5)
    for (const entry of logs) {
      expect(entry.level).toBe('warn')
      const serialized = JSON.stringify(entry)
      expect(serialized).not.toContain(SECRET_KEY)
      expect(serialized).not.toContain(VALID_URL)
      expect(serialized).not.toContain(INSECURE_URL)
    }
    expect(JSON.stringify([timedOut, failedHttp, failedNetwork, invalidRes])).not.toContain(SECRET_KEY)
  })
})

describe('ST-3: Bark config persistence and testBark RPC with redacted errors/logs', () => {
  it('persists botAlerts.bark into config.json and returns sanitized testBark results', async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), 'bark-rpc-'))
    const configPath = join(dir, 'config.json')
    const logs: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = []
    const log: BarkLog = (level, message, meta) => { logs.push({ level, message, meta }) }
    const refreshConfig = vi.fn(async () => {})
    const connectors = { list: () => [] } as unknown as ConnectorManager
    const rpc = new RpcRouter()
    registerConnectorHandlers(rpc, { connectors, configPath, refreshConfig, log })

    onTestFinished(async () => {
      await rm(dir, { recursive: true, force: true })
    })

    // Initial state
    const initial = await rpc.invoke('agent.alerts.get', {}, IPC) as BotAlertSettings
    expect(initial).toEqual({
      app: true,
      connectors: {},
      barkConfigured: false,
      barkEnabled: false,
    })

    // Reject insecure URL without writing config.json or leaking secret
    let insecureErr: ProtocolError | undefined
    try {
      await rpc.invoke('agent.alerts.set', { barkUrl: INSECURE_URL }, IPC)
    } catch (error) {
      insecureErr = error as ProtocolError
    }
    expect(insecureErr).toBeDefined()
    expect(insecureErr!.message).toContain('HTTPS')
    expect(insecureErr!.message).not.toContain(SECRET_KEY)
    expect(JSON.stringify(insecureErr)).not.toContain(SECRET_KEY)

    // Save valid Bark URL -> persists to config.json, hides URL from RPC response
    const saved = await rpc.invoke('agent.alerts.set', { barkUrl: VALID_URL }, IPC) as BotAlertSettings
    expect(saved).toEqual({
      app: true,
      connectors: {},
      barkConfigured: true,
      barkEnabled: true,
    })
    expect(JSON.stringify(saved)).not.toContain(SECRET_KEY)
    expect(refreshConfig).toHaveBeenCalledTimes(1)

    const persisted = JSON.parse(await readFile(configPath, 'utf8')) as {
      botAlerts?: { bark?: { enabled: boolean; url: string; minSeverity: string } }
    }
    expect(persisted.botAlerts?.bark).toEqual({
      enabled: true,
      url: VALID_URL,
      minSeverity: 'warning',
    })

    // Toggle off keeps saved URL in config.json
    const disabled = await rpc.invoke('agent.alerts.set', { barkEnabled: false }, IPC) as BotAlertSettings
    expect(disabled).toMatchObject({ barkConfigured: true, barkEnabled: false })
    const afterDisable = JSON.parse(await readFile(configPath, 'utf8')) as {
      botAlerts?: { bark?: { enabled: boolean; url: string } }
    }
    expect(afterDisable.botAlerts?.bark?.url).toBe(VALID_URL)
    expect(afterDisable.botAlerts?.bark?.enabled).toBe(false)

    // testBark succeeds using stored URL when Bark confirms { code: 200 }
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ code: 200, message: 'success' })))
    const okResult = await rpc.invoke('agent.alerts.testBark', {}, IPC)
    expect(okResult).toEqual({ sent: true })
    expect(JSON.stringify(okResult)).not.toContain(SECRET_KEY)

    const invokeFailure = async (method: string, params: Record<string, unknown>): Promise<ProtocolError> => {
      try {
        await rpc.invoke(method, params, IPC)
      } catch (error) {
        return error as ProtocolError
      }
      throw new Error(`expected ${method} to fail`)
    }

    // testBark non-2xx -> sanitized ProtocolError, no secret leak
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(`fail ${VALID_URL}`, { status: 503 })))
    const non2xxError = await invokeFailure('agent.alerts.testBark', { url: VALID_URL })
    expect(non2xxError.message).toBe('Bark 服务返回 HTTP 503')
    expect(JSON.stringify(non2xxError)).not.toContain(SECRET_KEY)

    // testBark timeout -> sanitized ProtocolError, no secret leak
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => {
      throw new DOMException(`timeout calling ${VALID_URL}`, 'TimeoutError')
    }))
    const timeoutError = await invokeFailure('agent.alerts.testBark', {})
    expect(timeoutError.message).toContain('超时')
    expect(JSON.stringify(timeoutError)).not.toContain(SECRET_KEY)

    // testBark network error -> sanitized ProtocolError, no secret leak
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => {
      const cause = Object.assign(new Error(`getaddrinfo ENOTFOUND ${VALID_URL}`), { code: 'ENOTFOUND' })
      throw new TypeError(`fetch failed ${VALID_URL}`, { cause })
    }))
    const networkError = await invokeFailure('agent.alerts.testBark', {})
    expect(networkError.message).toBe('Bark 推送网络请求失败（ENOTFOUND）')
    expect(JSON.stringify(networkError)).not.toContain(SECRET_KEY)

    // testBark unconfirmed delivery -> sanitized ProtocolError, no secret leak
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ code: 400, message: `bad device ${SECRET_KEY}` })))
    const unconfirmedError = await invokeFailure('agent.alerts.testBark', {})
    expect(unconfirmedError.message).toBe('Bark 服务未确认送达（状态码 400）')
    expect(JSON.stringify(unconfirmedError)).not.toContain(SECRET_KEY)

    // testBark direct helper also throws sanitized error
    await expect(testBark(INSECURE_URL, { log })).rejects.toThrow('HTTPS')

    // None of the recorded warn logs contain the Bark URL or device key
    expect(logs.length).toBeGreaterThanOrEqual(4)
    const allLogs = JSON.stringify(logs)
    expect(allLogs).not.toContain(SECRET_KEY)
    expect(allLogs).not.toContain(VALID_URL)
    expect(allLogs).not.toContain(INSECURE_URL)
  })
})
