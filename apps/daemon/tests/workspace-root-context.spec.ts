import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { workerContext } from '../lib/core/router/worker-context.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import { createWorkspaceMemory, type MemoryChange } from '../lib/daemon/services/workspace-memory.mts'
import { workspaceSnapshot } from '../lib/daemon/services/workspace-snapshot.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { externalSessions } from './external-session-fixture.ts'
import { fixedBudget } from './resource-fixtures.ts'

// Source: Workspace 2.0 spec, sections A and B3.
let root: string, stateRoot: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-context-')))
  stateRoot = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function write(path: string, text: string): string {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

function read(path: string): string { return readFileSync(join(root, path), 'utf8') }

function workspaceDocuments() {
  const persistence = createJsonlPersistence({ workspaceRoot: root, stateRoot })
  const authority = createDocumentAuthority({ workspaceRoot: root, stateRoot, persistence })
  return { persistence, docs: new WorkspaceDocService(root, authority) }
}

const memory = { name: 'preference', description: 'Use the sample format.', type: 'user', content: 'Prefer the sample format.' }
function memoryChanges() {
  const changes: MemoryChange[] = []
  return { changes, record: async (change: MemoryChange) => { changes.push(change) } }
}

describe('Workspace memory index', () => {
  it.each([
    ['Root memory\n', 'Old memory\n', 'Root memory\n'],
    ['', 'Old memory\n', ''],
    [undefined, 'Old memory\n', 'Old memory\n'],
    [undefined, undefined, ''],
  ])('takes snapshot memory from the active index when root is %j and legacy is %j', async (current, legacy, expected) => {
    if (current !== undefined) write('MEMORY.md', current)
    if (legacy !== undefined) write('memories/INDEX.md', legacy)
    const { docs } = workspaceDocuments()
    expect((await workspaceSnapshot(root, docs)).memoryIndex).toBe(expected)
  })

  it('updates and deduplicates mixed link forms in the root index when saving a memory', async () => {
    const legacy = '# Legacy index\n'
    write('memories/INDEX.md', legacy)
    write('MEMORY.md', '# Workspace memory\n- [Old name](preference.md)\n- [Another name](./memories/preference.md)\n')
    const store = createWorkspaceMemory(root)
    const { record, changes } = memoryChanges()
    const line = '- [preference](memories/preference.md) — Use the sample format.'
    await store.save(memory, record)
    await store.save(memory, record)
    expect(await store.index()).toBe(`# Workspace memory\n${line}\n`)
    expect((await store.read('preference')).text).toContain(memory.content)
    expect(changes.filter(change => change.path.endsWith('MEMORY.md'))).toEqual([{ path: 'MEMORY.md', content: line }])
    expect(read('memories/INDEX.md')).toBe(legacy)
  })

  it('deletes both link forms from the active index and records the file actually changed', async () => {
    const store = createWorkspaceMemory(root)
    const { record, changes } = memoryChanges()
    await store.save(memory, record)
    const legacy = '- [preference](preference.md) — Use the sample format.\n'
    write('memories/INDEX.md', legacy)
    write('MEMORY.md', `# Workspace memory\n${legacy}- [Other caption](memories/preference.md)\n`)
    await expect(store.remove({ name: memory.name, previous: 'A stale body.' }, record)).rejects.toThrow('memory changed')
    expect(existsSync(join(root, 'memories/preference.md'))).toBe(true)
    expect(read('MEMORY.md')).toContain(legacy)
    await store.remove({ name: memory.name, previous: memory.content }, record)
    expect(await store.list()).toEqual([])
    expect(read('MEMORY.md')).toBe('# Workspace memory\n')
    expect(read('memories/INDEX.md')).toContain(legacy)
    expect(changes.slice(-2)).toEqual([
      { path: 'MEMORY.md', content: '' }, { path: 'memories/preference.md', content: '' },
    ])
  })

  it('rebuilds MEMORY.md from surviving memories and preserves headings and prose', async () => {
    const store = createWorkspaceMemory(root)
    await store.save(memory, memoryChanges().record)
    write('AGENTS.md', '# Workspace rules\n')
    const header = '# Workspace memory\n\nRead the guide before editing.\n- [Workspace rules](AGENTS.md)\n## Preferences\n'
    write('MEMORY.md', `${header}- [Stale](stale.md)\n- [Another stale](memories/missing.md)\n`)
    expect(await store.consolidate()).toMatchObject({ indexRebuilt: true })
    expect(read('MEMORY.md')).toBe(`${header}- [preference](memories/preference.md) — Use the sample format.\n`)
    expect(await store.consolidate()).toMatchObject({ indexRebuilt: false })
  })

  // Source: Workspace 2.0 spec, bot directory files (2026-12-08 13:11).
  it('reads a legacy Bot memory/INDEX.md and moves the index to MEMORY.md on the next write', async () => {
    const botRoot = join(root, 'bots', 'owner')
    write('bots/owner/memory/preference.md', '---\nname: preference\ndescription: Use the sample format.\nmetadata:\n  type: user\n---\n\nPrefer the sample format.\n')
    write('bots/owner/memory/INDEX.md', '# Bot memory\n- [preference](preference.md) — Use the sample format.\n')
    const store = createWorkspaceMemory(botRoot, 'memory')
    expect(await store.index()).toBe('# Bot memory\n- [preference](preference.md) — Use the sample format.\n')
    const { record, changes } = memoryChanges()
    await store.save({ ...memory, content: 'Prefer the sample format, always.' , previous: 'Prefer the sample format.' }, record)
    expect(read('bots/owner/MEMORY.md')).toBe('# Bot memory\n- [preference](memory/preference.md) — Use the sample format.\n')
    expect(read('bots/owner/memory/INDEX.md')).toBe('# Bot memory\n- [preference](preference.md) — Use the sample format.\n')
    expect(changes.at(-1)?.path).toBe('MEMORY.md')
    expect(await store.consolidate()).toMatchObject({ indexRebuilt: false })
  })

  // Source: Workspace 2.0 spec, bot directory files (2026-12-08 13:11).
  it('indexes private Bot memory in the Bot MEMORY.md and never creates memory/INDEX.md', async () => {
    write('MEMORY.md', '# Workspace memory\n')
    mkdirSync(join(root, 'bots', 'owner'), { recursive: true })
    const store = createWorkspaceMemory(join(root, 'bots', 'owner'), 'memory')
    const { record, changes } = memoryChanges()
    await store.save(memory, record)
    expect(read('bots/owner/MEMORY.md')).toContain('- [preference](memory/preference.md) — Use the sample format.')
    expect(changes.at(-1)?.path).toBe('MEMORY.md')
    expect(existsSync(join(root, 'bots/owner/memory/INDEX.md'))).toBe(false)
    await store.remove({ name: memory.name }, record)
    expect((await store.index()).trim()).toBe('')
    expect(read('bots/owner/MEMORY.md')).toBe('')
    expect(read('MEMORY.md')).toBe('# Workspace memory\n')
  })
})

describe('Workspace context delivered to agents', () => {
  it('does not expose the workspace root AGENTS.md in snapshots', async () => {
    write('AGENTS.md', '# Root rule\n')
    expect((await workspaceSnapshot(root, workspaceDocuments().docs)).agents).toBe('')
  })

  it('uses the same approved instruction set for Bot prompts and tool reads', async () => {
    write('AGENTS.md', '# Root rule\nFollow the workspace ground rules.\n')
    write('MEMORY.md', '# Root memory\nMemory index for this workspace.\n')
    write('memories/INDEX.md', '# Superseded memory index\n')
    write('projects/gol/gol.fmproj', 'name: gol\ndescription: Sample parent project\n')
    write('projects/gol/project/project.fmproj', JSON.stringify({ name: 'project', description: 'Sample child project', hosts: { [hostname()]: root } }))
    const skillBody = 'This sentence should only be visible when the file is opened.'
    const global = write('instructions/global.md', `# Use across the workspace\n${skillBody}\n`)
    const rules = write('instructions/project-rules.md', `---\nprojects: [gol]\ndescription: Use for this project\n---\n# Project rules\n${skillBody}\n`)
    const worker = write('instructions/build.md', '---\nroles: [worker]\nprojects: [gol/project]\n---\n# Build the project\n')
    const art = write('instructions/art.md', '---\nprojects: [gol/arts]\n---\n# Review art\n')
    const other = write('instructions/other.md', '---\nprojects: [app]\n---\n# Do other work\n')
    write('instructions/invalid.md', '---\nprojects: gol\n---\nInvalid scope\n')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const globalRow = '- global (Use across the workspace): Use across the workspace'
    const rulesRow = '- project-rules (Project rules): Use for this project'
    const buildRow = '- build (Build the project): Build the project'
    const artRow = '- art (Review art): Review art'
    const otherRow = '- other (Do other work): Do other work'
    const workspaceBotsDir = join(root, 'bots')
    mkdirSync(workspaceBotsDir)
    await createBotDirectory(join(workspaceBotsDir, 'helper'), { name: 'Helper', body: '' })
    await createBotDirectory(join(workspaceBotsDir, 'chief'), { name: 'Chief', body: '' })
    const config = () => normalizeWrenyardServiceConfig({ workspace: { root }, models: { default: { model: 'bot-model' } } }, { configDir: root })
    const runtime = new AgentExecutor({ readConfig: config })
    const launches: AgentRunSpec[] = []
    const toolResults = new Map<AgentRunSpec, Map<string, { status: number; text: string }>>()
    // Exercise both Bot pipelines and their real tool bridge with deterministic model calls.
    vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
      expect(spec.tools?.customTools?.map(t => t.name)).toContain('instruction')
      const results = new Map<string, { status: number; text: string }>()
      for (const name of ['global', 'project-rules', 'build', 'art', 'other', 'invalid', 'missing', '../AGENTS.md']) {
        const response = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST',
          headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
          body: JSON.stringify({ id: `instruction-${name}`, name: 'instruction', arguments: JSON.stringify({ name }) }) })
        results.set(name, { status: response.status, text: await response.text() })
      }
      toolResults.set(spec, results)
      launches.push(spec)
      options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: 'Acknowledged' })
      return { runId: spec.meta.runId, pid: 0, model: 'bot-model', subscribe: () => () => {}, cancel: async () => {},
        result: Promise.resolve({ status: 'completed' as const, finalText: 'Acknowledged', exitCode: 0, model: 'bot-model', reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false }) }
    })
    const { docs } = workspaceDocuments()
    const ticketSessions = externalSessions(root, runtime, config)
    const channels = new ChannelStore({ workspaceRoot: root, stateRoot })
    const tickets = new TicketRouterService(root, config, await fixedBudget(), runtime)
    const rpc = new RpcRouter()
    registerProjectHandlers(rpc, { workspaceRoot: root })
    const kernel = createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir, deviceBotsDir: join(root, 'device'),
      stateDir: join(stateRoot, 'bots'), channels, rpc, piRuntime: runtime, log: () => {} })
    registerTicketHandlers(rpc, tickets, runtime, config, undefined, ticketSessions)
    try {
      await kernel.start()
      await channels.reconcileProjectChannels(['gol'])
      expect(await kernel.ensureProjectBot('gol')).toBe(true)
      const channel = (await channels.getChannelByRootProject('gol'))!
      await channels.postMessage({ channelId: channel.id, authorId: 'human', authorKind: 'user', text: 'Check workspace context' })
      await expect.poll(() => launches.some(spec => spec.meta.owner?.kind === 'bot-wake')).toBe(true)
      await expect.poll(() => kernel.busy || kernel.list().some(bot => bot.queued)).toBe(false)
      expect(kernel.list().map(bot => bot.error).filter(Boolean)).toEqual([])
      const channelLaunch = launches.find(spec => spec.meta.owner?.kind === 'bot-wake')!
      expect(channelLaunch.systemPrompt).not.toContain('Follow the workspace ground rules.')

      const ticket = await tickets.operations['ticket.create']({ project: 'gol/project', title: 'Check the project workspace' })
      await expect(rpc.invoke('ticket.chat.send', { key: ticket.key, message: 'Check ticket context' })).resolves.toMatchObject({ text: 'Acknowledged' })
      const ticketLaunch = launches.find(spec => spec.meta.owner?.kind === 'ticket-bot')!
      const { systemPrompt, env } = await workerContext(root, ticket, join(stateRoot, 'evidence'))
      expect(systemPrompt).toContain(join(root, 'MEMORY.md'))
      expect(JSON.parse(env.WRENYARD_AGENT_FILES)).toEqual([
        join(root, 'projects/gol/AGENTS.md'), join(root, 'projects/gol/project/AGENTS.md'),
      ])
      expect((await workerContext(root, ticket, join(stateRoot, 'evidence'))).skills.map(skill => skill.name)).toContain('build')
      expect(env).not.toHaveProperty('WRENYARD_SKILL_FILES')
      expect(env).not.toHaveProperty('WRENYARD_INSTRUCTION_DIRS')

      rmSync(join(root, 'MEMORY.md'))
      kernel.wake('helper', 'Check private context')
      await expect.poll(() => launches.length).toBe(3)
      await expect.poll(() => kernel.busy || kernel.list().some(bot => bot.queued)).toBe(false)
      const privateLaunch = launches[2]!
      kernel.wake('chief', 'Check Chief context')
      await expect.poll(() => launches.length).toBe(4)
      await expect.poll(() => kernel.busy || kernel.list().some(bot => bot.queued)).toBe(false)
      const chiefLaunch = launches[3]!
      expect(chiefLaunch.systemPrompt).toContain(`${otherRow} [Projects: app]`)

      const rows = new Map([['global', globalRow], ['project-rules', rulesRow], ['build', buildRow], ['art', artRow], ['other', otherRow]])
      for (const [launch, approved] of [
        [channelLaunch, ['project-rules', 'build', 'art']],
        [ticketLaunch, ['project-rules', 'build']],
        [privateLaunch, ['global', 'project-rules', 'build', 'art', 'other']],
        [chiefLaunch, ['global', 'project-rules', 'build', 'art', 'other']],
      ] as const) {
        const system = launch.systemPrompt!
        expect(system).not.toContain('Memory index for this workspace.')
        expect(system).not.toContain('Superseded memory index')
        expect(system).toContain('## Instructions\nCall the `instruction` tool')
        for (const path of [global, rules, worker, art, other]) expect(system).not.toContain(path)
        expect(system).not.toContain(skillBody)
        for (const [name, result] of toolResults.get(launch)!) {
          const allowed = approved.some(item => item === name)
          if (rows.has(name)) expect(system.includes(rows.get(name)!)).toBe(allowed)
          expect(result.status).toBe(allowed ? 200 : 400)
          if (!allowed) expect(result.text).toContain('Unknown or unapproved instruction')
        }
        if ((approved as readonly string[]).includes('global')) expect(toolResults.get(launch)?.get('global')?.text).toBe(`# Use across the workspace\n${skillBody}\n`)
        else expect(toolResults.get(launch)?.get('global')?.text).toContain('Unknown or unapproved instruction')
      }
      expect(toolResults.get(ticketLaunch)?.get('project-rules')?.text).toBe(`# Project rules\n${skillBody}\n`)
      expect(toolResults.get(chiefLaunch)?.get('other')?.text).toBe('# Do other work\n')
    } finally {
      await tickets.stop()
      await kernel.stop()
      await runtime.shutdown()
    }
  })
})
