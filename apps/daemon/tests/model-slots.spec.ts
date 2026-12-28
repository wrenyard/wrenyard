import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_REASONING_EFFORT } from '@wrenyard/models'
import { MODEL_CONFIG_SLOTS, MODEL_ROLE_SLOTS, type ModelSettingsSnapshot } from '@wrenyard/protocol'
import { loadWrenyardServiceConfig, normalizeWrenyardServiceConfig, resolveRoleLaunchModel, resolveRoleModel } from '../lib/config/index.mts'
import { writeModelSettings } from '../lib/config/model-settings.mts'
import { createPiModelDirectory } from '../lib/daemon/services/pi-model-directory.mts'
import { parsePiListModelsOutput } from '@wrenyard/client-pi'
import { isWrenyardMethod } from '../lib/protocol/registry.mts'
import { parseMethodResult } from '../lib/protocol/validate.mts'
import { registerModelSettingsHandlers } from '../lib/server/handlers/model-settings.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const general = { model: 'pi:example/default', reasoningEffort: 'low' } as const
const backup = { model: 'pi:example/backup', reasoningEffort: 'medium' } as const
const worker = { model: 'pi:example/worker', reasoningEffort: 'high', vision: true } as const
const bot = { model: 'pi:example/shared', reasoningEffort: 'low' } as const
const models = parsePiListModelsOutput(`magpie group/worker 1M 64K no no`)
let dir: string
let path: string
let router: RpcRouter

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'model-slots-'))
  path = join(dir, 'config.json')
  router = new RpcRouter()
  registerModelSettingsHandlers(router, path, { directory: createPiModelDirectory(async () => ({ available: false, status: 'no_auth', models: [] })) })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function write(config: unknown) { writeFileSync(path, JSON.stringify(config)) }
function load() { return loadWrenyardServiceConfig(path, { env: {} }) }
function read() { return router.invoke('config.models.get', {}, { transport: 'ipc' }) as Promise<ModelSettingsSnapshot> }
function set(models: unknown) { return router.invoke('config.models.set', { models }, { transport: 'ipc' }) as Promise<ModelSettingsSnapshot> }

describe('Historical endpoint compatibility', () => {
  it.each([null, 'invalid', { url: 1 }, { url: 'https://example.org/v1', token: 'old-credential' }])('ignores %j with one warning and preserves it on save', async endpoint => {
    const warnings: string[] = []
    const config = { endpoint, models: { default: { model: 'example/default', reasoningEffort: 'low' } } }
    write(config)
    const normalized = normalizeWrenyardServiceConfig(config, { configDir: dir, env: {}, warn: message => warnings.push(message) })
    expect(normalized).not.toHaveProperty('endpoint')
    expect(normalized.models?.default).toEqual(general)
    expect(warnings).toEqual([expect.stringMatching(/endpoint.*deprecated.*ignored/i)])
    expect(warnings[0]).not.toContain('old-credential')
    expect(await set({ worker: { model: 'example/worker', reasoningEffort: 'high', vision: true } })).toMatchObject({ piReady: false, piStatus: 'no_auth', availableModels: [] })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ endpoint, models: { worker } })
  })
})

// Unified Bot / Worker architecture §7, UBW_1a; planner slot and single Bot slot spec, part 1.
describe('Role model settings', () => {
  it.each(MODEL_CONFIG_SLOTS)('leaves %s to local Pi when its inheritance chain is empty', async role => {
    for (const data of [{}, { models: {} }, { models: { default: { model: ' ' } } }]) {
      write(data)
      expect((await read()).effective).toEqual({})
      expect(resolveRoleModel(load(), role).model).toBe('pi-default')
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
    expect(resolveRoleModel(load(), role)).toEqual({ model: 'pi:example/model', reasoningEffort: effort })
  })

  it('uses embedded :thinking-level when reasoningEffort is omitted on the slot', async () => {
    await set({ worker: { model: 'agy:gemini-3-pro:high' }, default: { model: 'pi:openai-codex/gpt-6.2-sol:low' } })
    expect(resolveRoleModel(load(), 'worker')).toEqual({ model: 'agy:gemini-3-pro:high', reasoningEffort: 'high' })
    expect(resolveRoleModel(load(), 'default')).toEqual({ model: 'pi:openai-codex/gpt-6.2-sol:low', reasoningEffort: 'low' })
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

    const next = { model: 'pi:example/next' }
    const saved = await set({ default: general, worker: { model: 'example/next' } })
    expect(JSON.parse(readFileSync(path, 'utf8')).models).toEqual({ default: general, worker: next })
    expect(saved.slots).toEqual({ default: general, worker: next })
    expect(saved.effective.worker).toEqual({ source: 'worker', primary: { ...next, reasoningEffort: DEFAULT_REASONING_EFFORT } })
    expect(saved.effective.planner).toEqual({ source: 'default', primary: { ...general, reasoningEffort: 'high' } })
  })

  it('uses the target role default when an inherited model omits its effort', () => {
    write({ models: { default: { model: 'example/default' }, bots: { model: 'example/shared' } } })
    expect(resolveRoleModel(load(), 'reviewer')).toEqual({ model: 'pi:example/shared', reasoningEffort: 'high' })
    expect(resolveRoleModel(load(), 'bots')).toEqual({ model: 'pi:example/shared', reasoningEffort: 'medium' })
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
    const reviewer = { model: 'pi:example/reviewer' }
    const planner = { model: 'pi:example/planner', reasoningEffort: 'none' }
    const ticket = { model: 'pi:example/ticket', reasoningEffort: 'high', vision: false }
    await set({ default: general, worker, reviewer, planner, bots: ticket })
    const config = load()
    expect(resolveRoleModel(config, 'default')).toEqual(general)
    expect(resolveRoleModel(config, 'worker')).toEqual(worker)
    expect(resolveRoleModel(config, 'reviewer')).toEqual({ ...reviewer, reasoningEffort: 'high' })
    expect(resolveRoleModel(config, 'planner')).toEqual(planner)
    expect(resolveRoleModel(config, 'bots')).toEqual(ticket)
  })

  it.each([
    ['the channel Bot key first', { channelBot: bot, ticketBot: { model: 'pi:example/ticket' } },
      bot, { source: 'bots', primary: bot }, true],
    ['the ticket Bot key without the channel one', { ticketBot: bot }, bot, { source: 'bots', primary: bot }, false],
    ['the Bot slot over both retired keys', { bots: bot, channelBot: { model: 'pi:example/channel' }, ticketBot: { model: 'pi:example/ticket' } },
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
    const chosen = { model: 'pi:example/next', reasoningEffort: DEFAULT_REASONING_EFFORT }
    expect(snapshot.effective).toEqual({ worker: { source: 'worker', primary: chosen } })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ ...historical, foreign, models: {
      futureRole: foreign, worker: { model: 'pi:example/next', budget: foreign },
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
    expect(resolveRoleLaunchModel(config, 'bots', { model: 'pi:example/chosen' })).toEqual({ ...backup, model: 'pi:example/chosen' })
  })

  it.each(['get', 'test', 'set'])('retires the endpoint %s method from the registry and router', async action => {
    const method = `config.models.endpoint.${action}`
    expect(isWrenyardMethod(method)).toBe(false)
    await expect(router.invoke(method, {})).rejects.toMatchObject({ code: -32601 })
  })

  it.each(['config.models.get', 'config.models.set'])('requires both Pi readiness fields in %s results', method => {
    const slots = { slots: {}, effective: {}, availableModels: [] }
    expect(() => parseMethodResult(method, { ...slots, piStatus: 'no_auth' })).toThrow()
    expect(() => parseMethodResult(method, { ...slots, piReady: false })).toThrow()
  })

  it('refreshes the cached Pi directory asynchronously after login with canonical IDs and reasoningEfforts', async () => {
    const model = { id: 'example/group/worker', provider: 'example', model: 'group/worker', displayName: 'Worker', input: ['text'] as ['text'], reasoning: true }
    let loggedIn = false
    const directory = createPiModelDirectory(async () => loggedIn
      ? { status: 'ready', available: true, defaultModel: model.id, models: [model, model] }
      : { status: 'no_auth', available: false, models: [] })
    registerModelSettingsHandlers(router, path, { directory })
    write({})
    expect(await read()).toMatchObject({ piReady: false, piStatus: 'no_auth', availableModels: [], refreshing: false })
    loggedIn = true
    expect((await read()).piReady).toBe(false)
    const expected = {
      piReady: true,
      piStatus: 'ready',
      piDefaultModel: 'pi:example/group/worker',
      availableModels: [{
        id: 'pi:example/group/worker',
        displayName: 'Pi · Worker',
        client: 'pi',
        source: 'pi',
        reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
      }],
      refreshing: false,
    }
    // Explicit refresh returns immediately with current snapshot + refreshing: true, updating in background.
    expect(await router.invoke('config.models.get', { refresh: true })).toMatchObject({ piReady: false, piStatus: 'no_auth', availableModels: [], refreshing: true })
    await directory.waitForIdle()
    expect(await read()).toMatchObject(expected)
    expect(await set({ worker })).toMatchObject(expected)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ models: { worker } })
  })
})

// Unified client model slots: `<client>:<model>` normalization, role capability matrix & zero ambiguous default enforcement.
describe('Canonical client model slots and server-side guards', () => {
  const acpWorker = { model: 'agy:gemini-3-pro', reasoningEffort: 'high' } as const
  const legacyChain = ['group/worker', 'acp:codex/gpt-5']
  const canonicalChain = ['pi:group/worker', 'codex:gpt-5']

  it.each(['worker', 'reviewer'] as const)('normalizes historical IDs on read and save, and returns disambiguated displayName and reasoningEfforts', async role => {
    const multiPi = parsePiListModelsOutput(`anthropic claude-sonnet-4-6 200K 32K yes yes
openrouter claude-sonnet-4-6 200K 32K yes yes
magpie group/worker 1M 64K no no`)
    registerModelSettingsHandlers(router, path, { directory: createPiModelDirectory(async () => ({ status: 'ready', available: true, models: multiPi }), {
      discoverAcp: async () => ({
        models: [{ id: 'agy:gemini-3-pro', displayName: 'gemini-3-pro', client: 'agy', clientDisplayName: 'Antigravity', reasoningEfforts: ['low', 'high'] }],
        clients: [{ id: 'agy', displayName: 'Antigravity', available: true, modelsCount: 1 }],
      }),
    }) })
    // Write legacy spellings through RPC -> persisted and returned in canonical format.
    const saved = await set({ default: { model: 'example/default', reasoningEffort: 'low' }, [role]: { model: 'acp:agy/gemini-3-pro', reasoningEffort: 'high', fallbacks: legacyChain } })
    expect(JSON.parse(readFileSync(path, 'utf8')).models).toEqual({ default: general, [role]: { ...acpWorker, fallbacks: canonicalChain } })
    expect(saved.slots[role]).toEqual({ ...acpWorker, fallbacks: canonicalChain })
    expect(saved.effective[role]).toEqual({ source: role, primary: { ...acpWorker, fallbacks: canonicalChain } })
    expect(saved.availableModels).toEqual([
      { id: 'pi:anthropic/claude-sonnet-4-6', displayName: 'Pi · Sonnet 4.6 (Anthropic)', client: 'pi', source: 'pi', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'] },
      { id: 'pi:openrouter/claude-sonnet-4-6', displayName: 'Pi · Sonnet 4.6 (OpenRouter)', client: 'pi', source: 'pi', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'] },
      { id: 'pi:magpie/group/worker', displayName: 'Pi · Worker', client: 'pi', source: 'pi', reasoningEfforts: ['none'] },
      { id: 'agy:gemini-3-pro', displayName: 'Antigravity · Gemini 3 Pro', client: 'agy', source: 'acp', reasoningEfforts: ['low', 'high'] },
    ])
    expect(saved.acpClients).toEqual([{ id: 'agy', displayName: 'Antigravity', available: true, modelsCount: 1 }])
    expect(resolveRoleModel(load(), role)).toEqual({ ...acpWorker, fallbacks: canonicalChain })
    // Reading a historical config.json file normalizes legacy IDs automatically.
    write({ models: { default: { model: 'example/default', reasoningEffort: 'low' }, [role]: { model: 'acp:agy/gemini-3-pro', reasoningEffort: 'high', fallbacks: ['group/worker', 'pi:group/worker', ' ', 'agy:default'] } } })
    expect(load().models?.[role]).toEqual({ ...acpWorker, fallbacks: ['pi:group/worker'] })
    const readBack = await read()
    expect(readBack.slots[role]).toMatchObject({ model: 'agy:gemini-3-pro' })
    expect(readBack.effective[role]).toEqual({ source: role, primary: { ...acpWorker, fallbacks: ['pi:group/worker'] } })
  })

  it.each(['worker', 'reviewer'] as const)('keeps a stored %s fallback chain when the settings page saves the model alone, and clears it only on an explicit empty list', async role => {
    write({ models: { default: general, worker: acpWorker, reviewer: { model: 'claude:opus' }, [role]: { ...acpWorker, fallbacks: canonicalChain } } })
    const saved = await set({ default: general, worker: acpWorker, reviewer: { model: 'claude:opus' }, [role]: { model: 'pi:example/next' }, planner: { model: 'pi:example/planner' }, bots: { model: 'pi:example/bot' } })
    expect(JSON.parse(readFileSync(path, 'utf8')).models[role]).toEqual({ model: 'pi:example/next', fallbacks: canonicalChain })
    expect(saved.slots[role]).toEqual({ model: 'pi:example/next', fallbacks: canonicalChain })
    expect(resolveRoleModel(load(), role)).toMatchObject({ model: 'pi:example/next', fallbacks: canonicalChain })
    await set({ default: general, worker: acpWorker, reviewer: { model: 'claude:opus' }, [role]: { model: 'pi:example/next', fallbacks: [] }, planner: { model: 'pi:example/planner' }, bots: { model: 'pi:example/bot' } })
    expect(JSON.parse(readFileSync(path, 'utf8')).models[role]).toEqual({ model: 'pi:example/next', fallbacks: [] })
    expect(resolveRoleModel(load(), role)).not.toHaveProperty('fallbacks')
  })

  it.each(['default', 'bots', 'planner'] as const)('rejects non-Pi client models and fallback chains on %s without touching the file', async role => {
    write({ models: { default: general } })
    const before = readFileSync(path, 'utf8')
    for (const choice of [
      { model: 'agy:gemini-3-pro' },
      { model: 'codex:gpt-5:high' },
      { model: 'acp:agy/gemini-3-pro' },
      { ...general, fallbacks: canonicalChain },
    ]) {
      await expect(set({ [role]: choice })).rejects.toMatchObject({ code: -32602 })
      expect(readFileSync(path, 'utf8')).toBe(before)
    }
    // The guard also sits in front of the schema, so a caller bypassing the RPC schema gets the same refusal.
    await expect(writeModelSettings(path, { models: { [role]: { model: 'agy:gemini-3-pro' } } })).rejects.toMatchObject({ code: 'invalid_model_slot' })
    await expect(writeModelSettings(path, { models: { [role]: { model: 'acp:agy/gemini-3-pro' } } })).rejects.toMatchObject({ code: 'invalid_model_slot' })
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it.each(MODEL_CONFIG_SLOTS)('strictly rejects ambiguous <client>:default and legacy default model ids on %s', async role => {
    write({ models: { default: general } })
    const before = readFileSync(path, 'utf8')
    for (const ambiguous of ['pi:default', 'agy:default', 'codex:default:high', 'acp:agy/default', 'default', 'pi-default']) {
      await expect(set({ [role]: { model: ambiguous } }), `RPC should reject ${ambiguous} on ${role}`).rejects.toMatchObject({ code: -32602 })
      await expect(writeModelSettings(path, { models: { [role]: { model: ambiguous } } }), `writeModelSettings should reject ${ambiguous} on ${role}`).rejects.toMatchObject({ code: 'invalid_model_slot' })
    }
    // Also reject default entries inside fallbacks on worker/reviewer.
    await expect(set({ worker: { model: 'agy:gemini-3-pro', fallbacks: ['codex:default'] } })).rejects.toMatchObject({ code: -32602 })
    await expect(writeModelSettings(path, { models: { worker: { model: 'agy:gemini-3-pro', fallbacks: ['pi:default'] } } })).rejects.toMatchObject({ code: 'invalid_model_slot' })
    await expect(writeModelSettings(path, { models: { worker: { model: 'pi:example/worker', fallbacks: [''] } } })).rejects.toMatchObject({ code: 'invalid_model_slot' })
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('reads historical files: an inherited default keeps feeding Worker and Reviewer, and a retired fallback object is still ignored', async () => {
    write({ models: { default: { model: 'example/default', reasoningEffort: 'low', fallback: backup, fallbacks: legacyChain }, worker: { model: 'acp:agy/gemini-3-pro', reasoningEffort: 'high', fallback: backup } } })
    expect(load().models).toEqual({ default: general, worker: acpWorker })
    const { slots, effective } = await read()
    expect(slots.default).toEqual({ ...general, fallbacks: canonicalChain })
    expect(slots.worker).toEqual(acpWorker)
    expect(effective.worker).toEqual({ source: 'worker', primary: acpWorker })
    expect(effective.reviewer).toEqual({ source: 'default', primary: { ...general, reasoningEffort: 'high' } })
    // Saving the five slots, as the settings page does, keeps the historical choices; the default loses the chain it cannot carry.
    const saved = await set({ default: general, worker: acpWorker, planner: { model: 'example/planner' } })
    expect(JSON.parse(readFileSync(path, 'utf8')).models).toEqual({ default: general, worker: acpWorker, planner: { model: 'pi:example/planner' } })
    expect(saved.slots.default).toEqual(general)
    expect(saved.effective.planner).toEqual({ source: 'planner', primary: { model: 'pi:example/planner', reasoningEffort: 'high' } })
    expect(saved.effective.worker).toEqual({ source: 'worker', primary: acpWorker })
  })

  it('normalizes acp.clients into the runtime config and warns once about skipped entries without naming commands', () => {
    const warnings: string[] = []
    const config = normalizeWrenyardServiceConfig({ acp: { clients: {
      custom: { command: 'my-agent', args: ['acp'], displayName: 'My Agent' }, bad: { args: ['acp'] },
    } } }, { configDir: dir, env: {}, warn: message => warnings.push(message) })
    expect(config.acp).toEqual({ clients: { custom: { command: 'my-agent', args: ['acp'], displayName: 'My Agent' } } })
    expect(warnings).toEqual(['acp.clients: 1 invalid entry was ignored'])
    expect(normalizeWrenyardServiceConfig({}, { configDir: dir, env: {} })).not.toHaveProperty('acp')
    expect(() => normalizeWrenyardServiceConfig({ acp: [] }, { configDir: dir, env: {} })).toThrow('acp must be an object')
  })

  it('requires ACP client rows and availableModels metadata to conform to schema in config.models results', () => {
    const slots = { slots: {}, effective: {}, availableModels: [] }
    expect(() => parseMethodResult('config.models.get', {
      ...slots,
      piReady: true,
      piStatus: 'ready',
      availableModels: [{ id: 'agy:gemini-3-pro', displayName: 'Antigravity · Gemini 3 Pro', client: 'agy', source: 'acp', reasoningEfforts: ['low', 'high'] }],
      acpClients: [{ id: 'agy', displayName: 'Antigravity', available: true, modelsCount: 1 }],
      refreshing: false,
    })).not.toThrow()
    expect(() => parseMethodResult('config.models.get', { ...slots, piReady: true, piStatus: 'ready', refreshing: 'yes' })).toThrow()
    expect(() => parseMethodResult('config.models.get', { ...slots, piReady: true, piStatus: 'ready', acpClients: [{ id: 'agy', available: true }] })).toThrow()
    expect(() => parseMethodResult('config.models.get', { ...slots, piReady: true, piStatus: 'ready', availableModels: [{ id: 'x', displayName: 'X', source: 'other' }] })).toThrow()
    expect(() => parseMethodResult('config.models.get', { ...slots, piReady: true, piStatus: 'ready', availableModels: [{ id: 'x', displayName: 'X', reasoningEfforts: ['invalid'] }] })).toThrow()
    expect(() => parseMethodResult('config.models.get', { ...slots, piReady: true, piStatus: 'ready', availableModels: [{ id: 'x', displayName: 'X', reasoningEfforts: ['default'] }] })).toThrow()
    expect(() => parseMethodResult('config.models.get', { ...slots, piReady: true, piStatus: 'ready', availableModels: [{ id: 'x', displayName: 'X', reasoningEfforts: ['low', 'default'] }] })).toThrow()
  })

  it('never emits the default sentinel in config.models.get availableModels[].reasoningEfforts', async () => {
    const piModels = parsePiListModelsOutput(`openai-codex gpt-6.2-sol 200K 32K yes yes
magpie group/worker 1M 64K no no`)
    registerModelSettingsHandlers(router, path, {
      directory: createPiModelDirectory(async () => ({ status: 'ready', available: true, models: piModels }), {
        discoverAcp: async () => ({
          models: [
            { id: 'agy:gemini-3-pro', displayName: 'Gemini 3 Pro', client: 'agy', clientDisplayName: 'Antigravity', reasoningEfforts: ['default', 'low', 'high'] },
          ],
          clients: [{ id: 'agy', displayName: 'Antigravity', available: true, modelsCount: 1 }],
        }),
      }),
    })
    write({})
    const snapshot = await read()
    expect(snapshot.availableModels.length).toBeGreaterThan(0)
    for (const model of snapshot.availableModels) {
      expect(model.reasoningEfforts).not.toContain('default')
    }
    expect(() => parseMethodResult('config.models.get', snapshot)).not.toThrow()
  })

  it('serves config.models.get (normal, stale, refresh: true) in < 50ms without waiting for a slow probe', async () => {
    let clock = 10_000
    let releaseSlow!: () => void
    let calls = 0
    const nextModel = { id: 'magpie/group/next', provider: 'magpie', model: 'group/next', displayName: 'Next', input: ['text'] as ['text'], reasoning: false }
    const directory = createPiModelDirectory(async () => {
      calls += 1
      if (calls === 1) return { status: 'ready', available: true, models }
      await new Promise<void>(resolve => { releaseSlow = resolve })
      return { status: 'ready', available: true, models: [nextModel] }
    }, { now: () => clock, ttlMs: 600_000 })
    registerModelSettingsHandlers(router, path, { directory })
    write({})

    // Seed memory snapshot.
    const initial = await read()
    expect(initial.availableModels.map(m => m.id)).toEqual(['pi:magpie/group/worker'])
    expect(initial.refreshing).toBe(false)

    // Expired snapshot read returns immediately (< 50ms) with refreshing: true.
    clock += 600_001
    const t0 = performance.now()
    const stale = await read()
    expect(performance.now() - t0).toBeLessThan(50)
    expect(stale.availableModels.map(m => m.id)).toEqual(['pi:magpie/group/worker'])
    expect(stale.refreshing).toBe(true)

    // Explicit refresh: true while slow probe is in-flight also returns immediately (< 50ms).
    const t1 = performance.now()
    const refreshing = await router.invoke('config.models.get', { refresh: true }, { transport: 'ipc' }) as ModelSettingsSnapshot
    expect(performance.now() - t1).toBeLessThan(50)
    expect(refreshing.refreshing).toBe(true)
    expect(calls).toBe(2)

    releaseSlow()
    await directory.waitForIdle()
    const updated = await read()
    expect(updated.refreshing).toBe(false)
    expect(updated.availableModels.map(m => m.id)).toEqual(['pi:magpie/group/next'])
  })
})
