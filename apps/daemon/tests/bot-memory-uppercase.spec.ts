import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService, type PiLaunchSpec } from '../lib/daemon/execution/pi-runtime-service.mts'
import {
  createBotDirectory,
  formatIdentity,
  loadBotAgents,
  resolveIdentityFile,
  writeIdentityFile,
} from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { createAgentToolRunner, type AgentToolContext } from '../lib/daemon/services/bot-agents/tools.mts'
import { createWorkspaceMemory } from '../lib/daemon/services/workspace-memory.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import { workspaceSnapshot } from '../lib/daemon/services/workspace-snapshot.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

// Source: Workspace 2.0 spec, bot directory files (2026-12-08 13:11): bots
// follow the root style with IDENTITY.md, optional AGENTS.md and MEMORY.md.
let root: string, stateRoot: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bot-uppercase-')))
  stateRoot = join(root, 'state')
  mkdirSync(join(root, 'bots'))
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

const identity = { name: 'Reviewer', icon: '🔍', description: 'Reviews new commits', body: 'You review commits.' }

function read(path: string): string {
  return readFileSync(join(root, path), 'utf8')
}

/** A bot directory holding one lowercase identity file and no bot.json. */
function legacyBotDirectory(id: string): string {
  const directory = join(root, 'bots', id)
  mkdirSync(join(directory, 'memory'), { recursive: true })
  writeFileSync(join(directory, 'identity.md'), formatIdentity(identity))
  return directory
}

describe('Bot identity file name', () => {
  it('creates a new bot with IDENTITY.md and no lowercase identity.md', async () => {
    const directory = join(root, 'bots', 'fresh')
    await createBotDirectory(directory, identity)
    expect(readdirSync(directory)).toEqual(['IDENTITY.md', 'bot.json', 'memory'])
    expect(read('bots/fresh/IDENTITY.md')).toBe(formatIdentity(identity))
  })

  it('loads a bot that still carries only the lowercase identity.md', async () => {
    legacyBotDirectory('legacy')
    writeFileSync(join(root, 'bots', 'legacy', 'bot.json'), '{"tools": {"memory": true}}\n')
    const { bots, warnings } = await loadBotAgents({ workspace: join(root, 'bots'), device: join(root, 'device') })
    expect(warnings).toEqual([])
    expect(bots).toHaveLength(1)
    expect(bots[0]!.error).toBeUndefined()
    expect(bots[0]).toMatchObject({ id: 'legacy', identity, identityPath: join(root, 'bots', 'legacy', 'IDENTITY.md') })
    expect(bots[0]!.identityText).toBe(formatIdentity(identity))
  })

  it('stores the identity as IDENTITY.md after a write, also on a case-insensitive filesystem', async () => {
    const directory = legacyBotDirectory('legacy')
    expect(await resolveIdentityFile(directory)).toBeTypeOf('string')
    await writeIdentityFile(directory, formatIdentity({ ...identity, body: 'You review diffs.' }))
    // The stored spelling is the uppercase one; the lowercase name no longer exists on disk.
    expect(readdirSync(directory)).toEqual(['IDENTITY.md', 'memory'])
    expect(readFileSync(join(directory, 'IDENTITY.md'), 'utf8')).toContain('You review diffs.')
  })

  it('migrates the lowercase identity file to IDENTITY.md through the identity tool', async () => {
    const directory = legacyBotDirectory('legacy')
    const runner = createAgentToolRunner({ rpc: new RpcRouter() })
    const context = { botId: 'legacy', directory, currentPermissions: async () => ['memory'], routinesDir: join(root, 'device', 'legacy', 'routines'),
      refreshIdentity: () => {}, watch: () => {}, messageScope: () => ({ targets: [] }) as never,
      message: () => {} } as unknown as AgentToolContext
    const call = (args: object) => runner({ id: crypto.randomUUID(), name: 'memory', arguments: JSON.stringify({ op: 'identity', ...args }) }, context)

    expect(await call({})).toMatchObject({ status: 'done', result: JSON.stringify(identity) })
    expect(await call({ name: 'Checker' })).toMatchObject({ status: 'done' })
    expect(readdirSync(directory)).toEqual(['IDENTITY.md', 'memory'])
    expect(read('bots/legacy/IDENTITY.md')).toContain('name: Checker')
  })

  // Source: independent review of this spec round: a definition without any
  // identity file must stay visibly invalid instead of looking idle.
  it('reports an error when neither IDENTITY.md nor identity.md exists', async () => {
    const directory = join(root, 'bots', 'owner')
    mkdirSync(join(directory, 'memory'), { recursive: true })
    writeFileSync(join(directory, 'bot.json'), '{"tools": {"memory": true}}\n')
    const { bots } = await loadBotAgents({ workspace: join(root, 'bots'), device: join(root, 'device') })
    expect(bots).toHaveLength(1)
    expect(bots[0]!.identity).toBeUndefined()
    expect(bots[0]!.error).toContain('IDENTITY.md')
    expect(bots[0]!.error).toContain('missing')
  })

  // Source: independent review of this spec round: loading never throws, also
  // when the only primary claimant has no identity file.
  it('resolves when the only primary private bot has no identity file', async () => {
    const directory = join(root, 'device', 'chief')
    mkdirSync(join(directory, 'memory'), { recursive: true })
    writeFileSync(join(directory, 'bot.json'), '{"primary": true, "tools": {"memory": true}}\n')
    const { bots, warnings } = await loadBotAgents({ workspace: join(root, 'bots'), device: join(root, 'device') })
    expect(warnings).toEqual([])
    expect(bots).toHaveLength(1)
    expect(bots[0]!.primary).toBe(false)
    expect(bots[0]!.identity).toBeUndefined()
    expect(bots[0]!.error).toContain('IDENTITY.md')
  })
})

describe('Bot AGENTS.md and change signature', () => {
  it('changes the bot signature when AGENTS.md, IDENTITY.md or MEMORY.md changes', async () => {
    const directory = join(root, 'bots', 'owner')
    await createBotDirectory(directory, identity)
    writeFileSync(join(directory, 'bot.json'), '{"tools": {"memory": true}}\n')
    const roots = { workspace: join(root, 'bots'), device: join(root, 'device') }
    const load = async () => (await loadBotAgents(roots)).bots[0]!

    const before = await load()
    expect(before.error).toBeUndefined()
    expect(before).toMatchObject({ agentsText: '', change: { agents: 'missing' } })
    expect((await loadBotAgents(roots, [before])).bots[0]).toBe(before)

    writeFileSync(join(directory, 'AGENTS.md'), '# Bot rules\nAlways answer in one sentence.\n')
    const withAgents = await load()
    expect(withAgents).not.toBe(before)
    expect(withAgents.signature).not.toBe(before.signature)
    expect(withAgents.agentsText).toBe('# Bot rules\nAlways answer in one sentence.\n')
    expect((await loadBotAgents(roots, [withAgents])).bots[0]).toBe(withAgents)

    writeFileSync(join(directory, 'IDENTITY.md'), formatIdentity({ ...identity, body: 'You review diffs.' }))
    const withIdentity = await load()
    expect(withIdentity.signature).not.toBe(withAgents.signature)
    expect(withIdentity.identity?.body).toBe('You review diffs.')

    writeFileSync(join(directory, 'MEMORY.md'), '# Bot memory\n- [preference](memory/preference.md) — Use the sample format.\n')
    const withMemory = await load()
    expect(withMemory.signature).not.toBe(withIdentity.signature)
    expect(withMemory.agentsText).toBe(withAgents.agentsText)
  })

  it('keeps a bot runnable when its AGENTS.md cannot be read', async () => {
    const directory = join(root, 'bots', 'owner')
    await createBotDirectory(directory, identity)
    writeFileSync(join(directory, 'bot.json'), '{"tools": {"memory": true}}\n')
    mkdirSync(join(directory, 'AGENTS.md'))
    const { bots } = await loadBotAgents({ workspace: join(root, 'bots'), device: join(root, 'device') })
    expect(bots[0]!.error).toBeUndefined()
    expect(bots[0]).toMatchObject({ agentsText: '' })
  })
})

describe('Bot session context', () => {
  it('carries the bot AGENTS.md and its MEMORY.md index into every bot turn', async () => {
    const workspaceBotsDir = join(root, 'bots')
    const directory = join(workspaceBotsDir, 'helper')
    const other = join(workspaceBotsDir, 'plain')
    await createBotDirectory(directory, identity)
    await createBotDirectory(other, { name: 'Plain', body: 'You answer briefly.' })
    writeFileSync(join(directory, 'AGENTS.md'), '# Bot rules\nAnswer with the shortest correct reply.\n')
    writeFileSync(join(directory, 'MEMORY.md'), '# Bot memory\n- [preference](memory/preference.md) — Use the sample format.\n')
    writeFileSync(join(directory, 'memory', 'preference.md'), '---\nname: preference\ndescription: Use the sample format.\nmetadata:\n  type: user\n---\n\nPrefer the sample format.\n')

    const config = () => normalizeWrenyardServiceConfig({ workspace: { root }, models: { default: { model: 'bot-model' } } }, { configDir: root })
    const runtime = new PiRuntimeService({ readConfig: config })
    const launches: PiLaunchSpec[] = []
    vi.spyOn(runtime, 'launch').mockImplementation(async (spec, options) => {
      launches.push(spec)
      options?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0, record: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Acknowledged' }] } } })
      return { runId: spec.runId, pid: 0, model: 'bot-model', subscribe: () => () => {}, kill: async () => {},
        wait: async () => ({ exitCode: 0, model: 'bot-model', reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false }) }
    })
    const persistence = createJsonlPersistence({ workspaceRoot: root, stateRoot })
    const docs = new WorkspaceDocService(root, createDocumentAuthority({ workspaceRoot: root, stateRoot, persistence }))
    const channels = new ChannelStore({ workspaceRoot: root, stateRoot })
    const rpc = new RpcRouter()
    registerProjectHandlers(rpc, { workspaceRoot: root })
    const kernel = createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir, deviceBotsDir: join(root, 'device'),
      stateDir: join(stateRoot, 'bots'), channels, rpc, piRuntime: runtime,
      log: () => {} })
    try {
      await kernel.start()
      expect(kernel.list().map(bot => bot.error).filter(Boolean)).toEqual([])
      kernel.wake('helper', 'Check the bot context')
      await expect.poll(() => launches.length).toBe(1)
      await expect.poll(() => kernel.busy || kernel.list().some(bot => bot.queued)).toBe(false)
      const system = launches.at(-1)?.bot?.system ?? ''
      expect(system).toContain('## AGENTS.md\n# Bot rules\nAnswer with the shortest correct reply.')
      expect(system).toContain('## memories\n# Bot memory\n- [preference](memory/preference.md) — Use the sample format.')

      // A bot without AGENTS.md carries no such section.
      kernel.wake('plain', 'Check the plain bot context')
      await expect.poll(() => launches.length).toBe(2)
      await expect.poll(() => kernel.busy || kernel.list().some(bot => bot.queued)).toBe(false)
      const plain = launches.at(-1)?.bot?.system ?? ''
      expect(plain).toContain('You are the Wrenyard bot "Plain" (plain).')
      expect(plain).not.toContain('## AGENTS.md')
      expect(plain).not.toContain('## memories')
    } finally {
      await kernel.stop()
      await runtime.shutdown()
    }
  })
})

// Windows compatibility audit: new names are portable, existing records remain readable.
it('rejects reserved memory names on save', async () => {
  const directory = legacyBotDirectory('helper')
  const memory = createWorkspaceMemory(directory, 'memory')
  const candidate = { name: 'lpt1', description: 'Style', type: 'feedback', content: 'Keep it short.' }
  await expect(memory.save(candidate, async () => {})).rejects.toThrow(/non-reserved/)
  expect(readdirSync(join(directory, 'memory'))).toEqual([])
  if (process.platform !== 'win32') {
    writeFileSync(join(directory, 'memory', 'lpt1.md'), 'Legacy note')
    expect(await memory.read('lpt1')).toMatchObject({ text: 'Legacy note' })
  }
})

describe('Legacy bot memory index', () => {
  it('reads memory/INDEX.md while it is the only index and writes MEMORY.md afterwards', async () => {
    const directory = join(root, 'bots', 'owner')
    await createBotDirectory(directory, identity)
    writeFileSync(join(directory, 'memory', 'preference.md'), '---\nname: preference\ndescription: Use the sample format.\nmetadata:\n  type: user\n---\n\nPrefer the sample format.\n')
    writeFileSync(join(directory, 'memory', 'INDEX.md'), '# Bot memory\n- [preference](preference.md) — Use the sample format.\n')
    const runner = createAgentToolRunner({ rpc: new RpcRouter() })
    const context = { botId: 'owner', directory, currentPermissions: async () => ['memory'], routinesDir: join(root, 'device', 'owner', 'routines'),
      refreshIdentity: () => {}, watch: () => {}, messageScope: () => ({ targets: [] }) as never,
      message: () => {} } as unknown as AgentToolContext
    const call = (args: object) => runner({ id: crypto.randomUUID(), name: 'memory', arguments: JSON.stringify(args) }, context)

    const memory = { name: 'style', description: 'Reply in one sentence.', type: 'feedback', content: 'Reply in one sentence.' }
    expect(await call({ op: 'save', ...memory })).toMatchObject({ status: 'done', result: JSON.stringify({ name: 'style' }) })
    // The legacy line is kept in place; the new entry carries the memory/ prefix.
    expect(read('bots/owner/MEMORY.md')).toBe('# Bot memory\n- [preference](preference.md) — Use the sample format.\n- [style](memory/style.md) — Reply in one sentence.\n')
    expect(readdirSync(join(directory, 'memory')).sort()).toEqual(['INDEX.md', 'preference.md', 'style.md'])

    // Consolidation normalizes every surviving row to the prefixed link form.
    const consolidation = await createWorkspaceMemory(directory, 'memory').consolidate()
    expect(consolidation).toMatchObject({ indexRebuilt: true })
    expect(read('bots/owner/MEMORY.md')).toBe('# Bot memory\n- [preference](memory/preference.md) — Use the sample format.\n- [style](memory/style.md) — Reply in one sentence.\n')
  })
})
