import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_ENDPOINT_TOKEN, DEFAULT_ENDPOINT_URL, DEFAULT_REASONING_EFFORT } from '@wrenyard/models'
import { MODEL_CONFIG_SLOTS, MODEL_ROLE_SLOTS, type ModelSettingsSnapshot } from '@wrenyard/protocol'
import { loadWrenyardServiceConfig, normalizeWrenyardServiceConfig, resolveRoleLaunchModel, resolveRoleModel } from '../lib/config/index.mts'
import { watchServiceConfig } from '../lib/config/manager.mts'
import type { EndpointFetch } from '../lib/daemon/services/endpoint-models.mts'
import { registerModelSettingsHandlers } from '../lib/server/handlers/model-settings.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const general = { model: 'example/default', reasoningEffort: 'low' } as const
const backup = { model: 'example/backup', reasoningEffort: 'medium' } as const
const worker = { model: 'example/worker', reasoningEffort: 'high', vision: true } as const
const bot = { model: 'example/shared', reasoningEffort: 'low' } as const
let dir: string
let path: string
let router: RpcRouter

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'model-slots-'))
  path = join(dir, 'config.json')
  router = new RpcRouter()
  registerModelSettingsHandlers(router, path)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function write(config: unknown) { writeFileSync(path, JSON.stringify(config)) }
function load() { return loadWrenyardServiceConfig(path, { env: {} }) }
function read() { return router.invoke('config.models.get', {}, { transport: 'ipc' }) as Promise<ModelSettingsSnapshot> }
function set(models: unknown) { return router.invoke('config.models.set', { models }, { transport: 'ipc' }) as Promise<ModelSettingsSnapshot> }

describe('Model endpoint settings', () => {
  const ipc = { transport: 'ipc' }
  const url = 'https://example.org/v1'
  const token = 'example-credential'

  it('limits all endpoint operations to owner IPC', async () => {
    for (const method of ['get', 'test', 'set']) {
      const params = method === 'get' ? {} : { url, token }
      const name = `config.models.endpoint.${method}`
      await expect(router.invoke(name, params, { transport: 'session' })).rejects.toMatchObject({ data: { code: 'endpoint_forbidden' } })
      await expect(router.invoke(name, params, { ...ipc, actor: 'bot:helper' })).rejects.toMatchObject({ data: { code: 'forbidden_actor' } })
    }
  })

  it('probes without saving, then publishes the endpoint to the live config without returning the key', async () => {
    const config = { models: { default: general }, endpoint: { url, token }, extra: true }
    write(config)
    const live = watchServiceConfig(path, load())
    const requests: unknown[] = []
    registerModelSettingsHandlers(router, path, { refresh: live.refresh, fetch: async (target, init) => {
      requests.push([target, new Headers(init?.headers).get('Authorization'), init?.redirect])
      return Response.json({ data: [{ id: 'example/model' }, { id: token }, { id: 'another', name: `Bearer ${token}` }] })
    } })
    try {
      const summary = { url, tokenConfigured: true }
      expect(await router.invoke('config.models.endpoint.get', {}, ipc)).toEqual(summary)
      expect(await router.invoke('config.models.endpoint.test', { url: `${url}/` }, ipc)).toEqual([
        { id: 'example/model', displayName: 'example/model' },
      ])
      expect(requests).toEqual([[`${url}/models`, `Bearer ${token}`, 'error']])
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(config)
      const replacement = { url: 'https://new.example/v1', token: 'replacement-credential' }
      expect(await router.invoke('config.models.endpoint.set', replacement, ipc)).toEqual({ url: replacement.url, tokenConfigured: true })
      await router.invoke('config.models.endpoint.set', { url: replacement.url }, ipc)
      expect(live.read().endpoint).toEqual(replacement)
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ ...config, endpoint: replacement })
    } finally { live.close() }
  })

  it('rejects insecure URLs and never reuses a key at another base URL', async () => {
    const config = { endpoint: { url, token } }
    write(config)
    let calls = 0
    registerModelSettingsHandlers(router, path, { fetch: async () => { calls++; throw new Error(token) } })
    for (const method of ['config.models.endpoint.test', 'config.models.endpoint.set']) {
      for (const bad of ['http://example.org', 'http://127.0.0.1.example.org', 'ftp://localhost', 'https://user@example.org', `${url}?key=secret`, `${url}#fragment`]) {
        await expect(router.invoke(method, { url: bad, token }, ipc)).rejects.toMatchObject({ data: { code: 'invalid_endpoint_url' } })
      }
      await expect(router.invoke(method, { url: `${url}/other` }, ipc)).rejects.toMatchObject({ data: { code: 'endpoint_token_required' } })
    }
    expect(calls).toBe(0)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(config)
    const response = await router.handleMessage({ jsonrpc: '2.0', id: 1, method: 'config.models.endpoint.test', params: { url } }, ipc)
    expect(response).toMatchObject({ error: { data: { code: 'endpoint_test_failed' } } })
    expect(JSON.stringify(response)).not.toContain(token)
  })

  it('allows token-free HTTP only on loopback and clears the previous provider credential', async () => {
    write({ endpoint: { url, token } })
    for (const host of ['127.0.0.1', '[::1]', 'localhost']) {
      const local = `http://${host}:11434/v1`
      expect(await router.invoke('config.models.endpoint.set', { url: local }, ipc)).toEqual({ url: local, tokenConfigured: false })
      expect(load().endpoint).toEqual({ url: local, token: '' })
    }
  })
})

// Unified Bot / Worker architecture §7, UBW_1a; planner slot and single Bot slot spec, part 1.
describe('Role model settings', () => {
  // Missing-model acceptance: each requested role must fail closed on empty config and name its configurable keys.
  it.each([
    ['default', 'models.default'], ['worker', 'models.worker or models.default'], ['reviewer', 'models.reviewer, models.bots, or models.default'],
    ['planner', 'models.planner or models.default'], ['bots', 'models.bots, models.channelBot, models.ticketBot, or models.default'],
  ] as const)('rejects dispatch with no valid model for %s', async (role, keys) => {
    for (const data of [{}, { models: {} }, { models: { default: { model: ' ' } } }]) {
      write(data)
      expect((await read()).effective).toEqual({})
      expect(() => resolveRoleModel(load(), role)).toThrow(`Missing model configuration for ${role}. Configure ${keys}.`)
    }
    expect(MODEL_ROLE_SLOTS).toEqual(['worker', 'reviewer', 'planner', 'bots'])
  })

  it('inherits the default model independently for each role', async () => {
    for (const role of MODEL_ROLE_SLOTS) {
      write({ models: { default: general } })
      const inherited = { ...general, reasoningEffort: role === 'reviewer' || role === 'planner' ? 'high' : 'medium' } as const
      expect((await read()).effective[role]).toEqual({ source: 'default', primary: inherited })
      write({ models: { default: general, [role]: worker } })
      expect((await read()).effective[role]).toEqual({ source: role, primary: worker })
      expect(resolveRoleLaunchModel(load(), role)).toEqual(worker)
    }
  })

  it.each([
    ['default', 'medium'], ['worker', 'medium'], ['reviewer', 'high'], ['planner', 'high'], ['bots', 'medium'],
  ] as const)('uses the role default reasoning effort for %s when the slot omits it', (role, effort) => {
    write({ models: { default: { model: 'example/model' } } })
    expect(resolveRoleModel(load(), role)).toEqual({ model: 'example/model', reasoningEffort: effort })
  })
  // Model slot settings without a fallback (user decision 2026-12-12): one model per slot, multi-level routing belongs to the endpoint.
  it('ignores the fallback an older file left in a slot and does not write it back', async () => {
    const legacy = { ...general, fallback: { ...backup, extra: 2 } }
    write({ models: { default: legacy, worker } })
    expect(load().models).toEqual({ default: general, worker })
    const { slots, effective } = await read()
    expect(slots.default).toEqual(general)
    expect(effective.default).toEqual({ source: 'default', primary: general })
    expect(effective.worker).toEqual({ source: 'worker', primary: worker })
    expect(resolveRoleLaunchModel(load(), 'worker')).toEqual(worker)

    const next = { model: 'example/next' }
    const saved = await set({ default: general, worker: next })
    expect(JSON.parse(readFileSync(path, 'utf8')).models).toEqual({ default: general, worker: next })
    expect(saved.slots).toEqual({ default: general, worker: next })
    expect(saved.effective.worker).toEqual({ source: 'worker', primary: { ...next, reasoningEffort: DEFAULT_REASONING_EFFORT } })
    expect(saved.effective.planner).toEqual({ source: 'default', primary: { ...general, reasoningEffort: 'high' } })
  })

  it('uses the target role default when an inherited model omits its effort', () => {
    write({ models: { default: { model: 'example/default' }, bots: { model: 'example/shared' } } })
    expect(resolveRoleModel(load(), 'reviewer')).toEqual({ model: 'example/shared', reasoningEffort: 'high' })
    expect(resolveRoleModel(load(), 'bots')).toEqual({ model: 'example/shared', reasoningEffort: 'medium' })
  })
  // Inheritance table of the planner slot and single Bot slot spec, part 1.
  it.each([
    ['worker', { bots: bot }, { source: 'default', primary: { ...general, reasoningEffort: 'medium' } }],
    ['planner', { bots: bot }, { source: 'default', primary: { ...general, reasoningEffort: 'high' } }],
    ['reviewer', { bots: bot }, { source: 'bots', primary: { ...bot, reasoningEffort: 'high' } }],
    ['bots', { worker }, { source: 'default', primary: { ...general, reasoningEffort: 'medium' } }],
  ] as const)('%s without its own model resolves to %j', async (role, models, expected) => {
    write({ models: { default: general, ...models } })
    expect((await read()).effective[role]).toEqual(expected)
    expect(resolveRoleModel(load(), role)).toEqual(expected.primary)
  })

  it('uses an explicit role without redirecting other roles', async () => {
    const reviewer = { model: 'example/reviewer' }
    const planner = { model: 'example/planner', reasoningEffort: 'none' }
    const ticket = { model: 'example/ticket', reasoningEffort: 'high', vision: false }
    await set({ default: general, worker, reviewer, planner, bots: ticket })
    const config = load()
    expect(resolveRoleModel(config, 'default')).toEqual(general)
    expect(resolveRoleModel(config, 'worker')).toEqual(worker)
    expect(resolveRoleModel(config, 'reviewer')).toEqual({ ...reviewer, reasoningEffort: 'high' })
    expect(resolveRoleModel(config, 'planner')).toEqual(planner)
    expect(resolveRoleModel(config, 'bots')).toEqual(ticket)
  })

  it.each([
    ['the channel Bot key first', { channelBot: bot, ticketBot: { model: 'example/ticket' } },
      bot, { source: 'bots', primary: bot }, true],
    ['the ticket Bot key without the channel one', { ticketBot: bot }, bot, { source: 'bots', primary: bot }, false],
    ['the Bot slot over both retired keys', { bots: bot, channelBot: { model: 'example/channel' }, ticketBot: { model: 'example/ticket' } },
      bot, { source: 'bots', primary: bot }, false],
  ] as const)('merges retired Bot keys on read, preferring %s', async (_case, botKeys, merged, expected, differs) => {
    const warnings: string[] = []
    const models = { default: general, ...botKeys }
    expect(normalizeWrenyardServiceConfig({ models }, { configDir: dir, env: {}, warn: message => warnings.push(message) }).models?.bots).toEqual(merged)
    expect(warnings).toEqual(differs ? ['models.channelBot and models.ticketBot select different models; models.channelBot applies to every Bot until the model settings are saved'] : [])
    write({ models })
    const before = readFileSync(path, 'utf8')
    const { slots, effective } = await read()
    expect(slots).toEqual(models)
    expect(effective.planner).toEqual({ source: 'default', primary: { ...general, reasoningEffort: 'high' } })
    expect(effective.bots).toEqual(expected)
    // The reviewer keeps the Bot model but uses the reviewer's own default effort.
    const botEffective = effective.bots!
    expect(effective.reviewer).toEqual({ source: 'bots', primary: { ...botEffective.primary, reasoningEffort: 'high' } })
    expect(effective.worker).toEqual({ source: 'default', primary: { ...general, reasoningEffort: 'medium' } })
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('keeps the effective Bot model through a save that removes the retired keys', async () => {
    const channel = { ...bot, note: 'channel' }
    const foreign = { schema: 7 }
    write({ models: { default: general, worker, channelBot: { ...channel, fallback: backup }, ticketBot: { model: 'example/ticket' }, futureRole: foreign } })
    const { effective } = await read()

    // A retired key in the request is ignored, and a request without the Bot slot saves the merged model as the Bot slot.
    const saved = await set({ default: general, worker, channelBot: { model: 'example/ignored' } })
    expect(JSON.parse(readFileSync(path, 'utf8')).models).toEqual({ default: general, worker, bots: channel, futureRole: foreign })
    expect(saved.slots).toEqual({ default: general, worker, bots: channel })
    expect(saved.effective.bots).toEqual(effective.bots)
    expect(saved.effective.reviewer).toEqual(effective.reviewer)
    expect((await read()).effective).toEqual(saved.effective)
  })

  it('ignores invalid historical choices and retired slots during resolution', async () => {
    const models = { orchestrator: general, auxiliary: backup, router: worker,
      default: { ...general, fallback: { ...backup, reasoningEffort: 'invalid' } },
      worker: { model: ' ', reasoningEffort: 'high' }, bots: { model: 'example/shared', reasoningEffort: '' } }
    write({ models })
    expect(load().models).toEqual({ default: general })
    expect((await read()).slots.worker).toEqual(models.worker)
    for (const role of MODEL_ROLE_SLOTS) {
      const effort = role === 'reviewer' || role === 'planner' ? 'high' : 'medium'
      expect(resolveRoleModel(load(), role)).toEqual({ ...general, reasoningEffort: effort })
    }
  })

  // Legacy-retirement spec, R9. Model updates leave retired and future keys intact.
  it('preserves unknown fields and removes omitted known choices in an atomic replacement', async () => {
    const foreign = { schema: 7, enabled: false }
    const historical = {
      tasks: { settings: { global: { dispatch: { enabled: false } } } },
      providerMigration: true,
      routing: ['example/legacy'],
      gateway: { portMode: 'fixed', port: 'invalid', token: 'example-legacy-token' },
      daily_session: { workspace: 'old-workspace' },
    }
    write({ ...historical, foreign, models: { futureRole: foreign, default: general, worker: { ...worker, budget: foreign, fallback: { ...backup, extra: 2 } } } })
    const original = readFileSync(path, 'utf8')
    expect(load()).toEqual({ service: { enabled: true }, workspaceRoot: dir, workspaceFallback: true, models: { default: general, worker } })
    expect(readFileSync(path, 'utf8')).toBe(original)
    const snapshot = await set({ worker: { model: 'example/next' } })
    const chosen = { model: 'example/next', reasoningEffort: DEFAULT_REASONING_EFFORT }
    expect(snapshot.effective).toEqual({ worker: { source: 'worker', primary: chosen } })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ ...historical, foreign, models: {
      futureRole: foreign, worker: { model: 'example/next', budget: foreign },
    } })
    expect(resolveRoleModel(load(), 'worker')).toEqual(chosen)
  })

  it.each([{ worker: { model: '  ' } }, { reviewer: { model: 'review', reasoningEffort: 'wrong' } },
    { default: { model: 'general', vision: 'false' } }, { worker: { ...worker, fallback: backup } }, { bots: [] }])(
    'rejects %j without modifying the persisted document', async (models) => {
      write({ models: { default: general } })
      const before = readFileSync(path, 'utf8')
      await expect(set(models)).rejects.toMatchObject({ code: -32602 })
      expect(readFileSync(path, 'utf8')).toBe(before)
    },
  )

  it('keeps the role model under an override and pins an explicit model selection', () => {
    write({ models: { default: general, worker, bots: backup } })
    const config = load()
    expect(resolveRoleLaunchModel(config, 'worker', { reasoningEffort: 'low' })).toEqual({ ...worker, reasoningEffort: 'low' })
    expect(resolveRoleLaunchModel(config, 'bots', { model: 'example/chosen' })).toEqual({ ...backup, model: 'example/chosen' })
  })

  it('returns deduplicated available models from the configured endpoint on read and save', async () => {
    const requests: Array<{ url: string; auth: string | null }> = []
    const endpointFetch: EndpointFetch = async (url, init) => {
      requests.push({ url, auth: new Headers(init?.headers).get('authorization') })
      return Response.json({
        data: [
          { id: 'group/coding', display_name: 'Coding Group' },
          { id: 'group/coding', display_name: 'Duplicate Entry' },
          { id: 'claude-opus-5-5' },
          { id: 'custom/plain' },
        ],
      })
    }
    const endpointRouter = new RpcRouter()
    registerModelSettingsHandlers(endpointRouter, path, { fetch: endpointFetch })
    write({ endpoint: { url: 'https://models.example/v1/', token: 'example-token' }, models: { default: general } })

    const expectedModels = [
      { id: 'group/coding', displayName: 'Coding Group' },
      { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
      { id: 'custom/plain', displayName: 'custom/plain' },
    ]
    const readSnapshot = await endpointRouter.invoke('config.models.get', {}, { transport: 'ipc' }) as ModelSettingsSnapshot
    expect(readSnapshot.availableModels).toEqual(expectedModels)
    expect(requests).toEqual([{ url: 'https://models.example/v1/models', auth: 'Bearer example-token' }])

    const savedSnapshot = await endpointRouter.invoke(
      'config.models.set',
      { models: { default: general, worker: { model: 'group/coding' } } },
      { transport: 'ipc' },
    ) as ModelSettingsSnapshot
    expect(savedSnapshot.availableModels).toEqual(expectedModels)
    expect(savedSnapshot.effective.worker?.primary.model).toBe('group/coding')
  })

  it('falls back to the default endpoint when config.json omits endpoint settings', async () => {
    const requests: Array<{ url: string; auth: string | null }> = []
    const endpointFetch: EndpointFetch = async (url, init) => {
      requests.push({ url, auth: new Headers(init?.headers).get('authorization') })
      return Response.json({ models: [{ id: 'example/default', name: 'Default Model' }] })
    }
    const endpointRouter = new RpcRouter()
    registerModelSettingsHandlers(endpointRouter, path, { fetch: endpointFetch })
    write({ models: { default: general } })

    const snapshot = await endpointRouter.invoke('config.models.get', {}, { transport: 'ipc' }) as ModelSettingsSnapshot
    expect(snapshot.endpointConfigured).toBe(false)
    expect(snapshot.availableModels).toEqual([{ id: 'example/default', displayName: 'Default Model' }])
    expect(requests).toEqual([{ url: `${DEFAULT_ENDPOINT_URL}/models`, auth: `Bearer ${DEFAULT_ENDPOINT_TOKEN}` }])
  })

  it.each([
    ['network error', async () => { throw new Error('ECONNREFUSED') }],
    ['HTTP 503', async () => new Response(null, { status: 503 })],
    ['invalid JSON', async () => new Response('not-json', { status: 200 })],
  ] as Array<[string, EndpointFetch]>)('degrades to an empty available model list on %s without blocking reads or writes', async (_case, endpointFetch) => {
    const endpointRouter = new RpcRouter()
    registerModelSettingsHandlers(endpointRouter, path, { fetch: endpointFetch })
    write({ endpoint: { url: 'https://offline.example/v1', token: 'example-token' }, models: { default: general } })

    const readSnapshot = await endpointRouter.invoke('config.models.get', {}, { transport: 'ipc' }) as ModelSettingsSnapshot
    expect(readSnapshot.endpointConfigured).toBe(true)
    expect(readSnapshot.availableModels).toEqual([])
    expect(readSnapshot.effective.default?.primary).toEqual(general)

    const savedSnapshot = await endpointRouter.invoke(
      'config.models.set',
      { models: { default: general, worker } },
      { transport: 'ipc' },
    ) as ModelSettingsSnapshot
    expect(savedSnapshot.availableModels).toEqual([])
    expect(savedSnapshot.effective.worker?.primary).toEqual(worker)
  })
})
