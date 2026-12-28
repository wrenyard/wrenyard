import { MANUAL_BOT_ID_PATTERN, type AgentBotSummary, type AgentCreateResult, type AgentListResult, type AgentUpdateResult } from '@wrenyard/protocol/agent'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import {
  createBotDirectory,
  resolveAvailableBotId,
  slugifyBotName,
  suffixedBotId,
  validateConfig,
} from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const MANUAL_ID_RE = new RegExp(MANUAL_BOT_ID_PATTERN)
const IPC = { transport: 'ipc' } as const

const sampleTrigger = {
  id: 'report-update',
  on: 'ticket.commented',
  filter: { project: 'reports' },
  channelId: 'reports',
  prompt: 'Read the report update',
}

async function startHarness(onTestFinished: (fn: () => Promise<void>) => void) {
  const root = await mkdtemp(join(tmpdir(), 'bot-list-create-'))
  const stateRoot = join(root, 'state')
  const workspaceBotsDir = join(root, 'bots')
  const deviceBotsDir = join(root, 'device-bots')
  await mkdir(workspaceBotsDir, { recursive: true })
  await mkdir(deviceBotsDir, { recursive: true })

  const helperDir = join(workspaceBotsDir, 'helper')
  await createBotDirectory(helperDir, { name: 'Helper', body: 'Assist with tasks.' }, true, { agent: true, message: true })
  const helperConfigPath = join(helperDir, 'bot.json')
  await writeFile(
    helperConfigPath,
    `${JSON.stringify({ primary: true, enabled: true, tools: { agent: true, message: true }, projects: ['reports'], triggers: [sampleTrigger] }, null, 2)}\n`,
  )

  const deviceOnlyDir = join(deviceBotsDir, 'local-note')
  await createBotDirectory(deviceOnlyDir, { name: 'Local Note', body: 'Local helper.' }, false, {})

  await mkdir(join(workspaceBotsDir, 'broken'))
  await writeFile(join(workspaceBotsDir, 'broken', 'bot.json'), '{"pinned":"yes"}')

  const projectDir = join(root, 'projects', 'reports')
  await mkdir(projectDir, { recursive: true })
  await writeFile(
    join(projectDir, 'reports.wyproj'),
    JSON.stringify({ name: 'reports', description: 'Reports project', hosts: { [hostname()]: root } }),
  )

  const readConfig = () => normalizeWrenyardServiceConfig(
    { envName: 'Fixture', workspace: { root }, models: { default: { model: 'fixture/bot' } } },
    { configDir: root },
  )
  const makeKernel = () => {
    const errors: string[] = []
    const runtime = new AgentExecutor({ readConfig })
    const channels = new ChannelStore({ workspaceRoot: root, stateRoot })
    const rpc = new RpcRouter()
    const kernel = createBotAgentKernel({
      workspaceRoot: root,
      workspaceBotsDir,
      deviceBotsDir,
      stateDir: join(stateRoot, 'bots'),
      piRuntime: runtime,
      readConfig,
      rpc,
      channels,
      log: (level, message) => { if (level === 'error') errors.push(message) },
    })
    registerProjectHandlers(rpc, { workspaceRoot: root })
    registerAgentHandlers(rpc, { kernel })
    return { kernel, rpc, runtime, errors }
  }

  const first = makeKernel()
  const activeKernels = [first.kernel]
  onTestFinished(async () => {
    for (const kernel of activeKernels) await kernel.stop()
    await rm(root, { recursive: true, force: true })
  })

  await first.kernel.ensureProjectBot('reports')
  await first.kernel.start()

  return {
    root,
    workspaceBotsDir,
    deviceBotsDir,
    helperDir,
    helperConfigPath,
    deviceOnlyDir,
    kernel: first.kernel,
    rpc: first.rpc,
    runtime: first.runtime,
    errors: first.errors,
    async restart() {
      await first.kernel.stop()
      const next = makeKernel()
      activeKernels.push(next.kernel)
      await next.kernel.start()
      return next
    },
  }
}

describe('bot config pinned field and auto-id helpers (L1)', () => {
  it('defaults pinned to false, parses booleans, and rejects invalid types', () => {
    expect(validateConfig('{}').pinned).toBe(false)
    expect(validateConfig('{"pinned":true}').pinned).toBe(true)
    expect(validateConfig('{"pinned":false}').pinned).toBe(false)
    expect(() => validateConfig('{"pinned":"true"}')).toThrow('pinned must be a boolean')
    expect(() => validateConfig('{"pinned":1}')).toThrow('pinned must be a boolean')
    expect(() => validateConfig('{"pinned":null}')).toThrow('pinned must be a boolean')
  })

  it('derives legal ASCII slugs, falls back to bot-<6hex> for non-ASCII names, and truncates suffixed ids to 32 chars', () => {
    expect(slugifyBotName('Design Lead')).toBe('design-lead')
    expect(slugifyBotName('  My_Super Bot!! 2  ')).toBe('my-super-bot-2')
    expect(slugifyBotName('Café Bot')).toBe('cafe-bot')
    expect(slugifyBotName('代码助手 v2')).toBe('v2')

    const longSlug = slugifyBotName('a-very-long-bot-name-that-exceeds-thirty-two-characters')
    expect(longSlug.length).toBeLessThanOrEqual(32)
    expect(longSlug).toMatch(MANUAL_ID_RE)
    expect(longSlug.endsWith('-')).toBe(false)

    expect(slugifyBotName('测试助手', () => 'a1b2c3')).toBe('bot-a1b2c3')
    expect(slugifyBotName('🤖✨', () => '0f9e8d')).toBe('bot-0f9e8d')
    expect(slugifyBotName('测试助手')).toMatch(/^bot-[0-9a-f]{6}$/)

    const suffixed = suffixedBotId('abcdefghijklmnopqrstuvwxyz-12345', '4a9f')
    expect(suffixed).toBe('abcdefghijklmnopqrstuvwxyz-4a9f')
    expect(suffixed.length).toBeLessThanOrEqual(32)
    expect(suffixed).toMatch(MANUAL_ID_RE)

    const exact32 = suffixedBotId('a'.repeat(32), 'dead')
    expect(exact32).toBe(`${'a'.repeat(27)}-dead`)
    expect(exact32.length).toBe(32)
    expect(exact32).toMatch(MANUAL_ID_RE)
  })

  it('resolves conflicts across workspace root, device root, and reserved ids', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'bot-id-resolve-'))
    const roots = { workspace: join(root, 'workspace'), device: join(root, 'device') }
    await mkdir(join(roots.workspace, 'helper'), { recursive: true })
    await mkdir(join(roots.device, 'helper-aaaa'), { recursive: true })
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })

    const hexes = ['aaaa', 'bbbb']
    const id = await resolveAvailableBotId(
      roots,
      'Helper',
      candidate => candidate === 'reports-bot',
      () => hexes.shift() ?? 'cccc',
    )
    expect(id).toBe('helper-bbbb')
    expect(id).toMatch(MANUAL_ID_RE)

    const projectClash = await resolveAvailableBotId(
      roots,
      'Reports Bot',
      candidate => candidate === 'reports-bot',
      () => '1234',
    )
    expect(projectClash).toBe('reports-bot-1234')
    expect(projectClash).toMatch(MANUAL_ID_RE)
  })
})

describe('agent.update and agent.create protocol behavior (L2)', () => {
  it('defaults pinned to false, atomically persists updates while preserving bot.json fields, and survives restart', async ({ onTestFinished }) => {
    const harness = await startHarness(onTestFinished)

    const initialList = await harness.rpc.invoke('agent.list', {}, IPC) as AgentListResult
    const initialHelper = initialList.bots.find(bot => bot.id === 'helper')
    const initialDevice = initialList.bots.find(bot => bot.id === 'local-note')
    const broken = initialList.bots.find(bot => bot.id === 'broken')
    expect(initialHelper?.pinned).toBe(false)
    expect(initialDevice?.pinned).toBe(false)
    expect(broken?.pinned).toBe(false)

    // Non-IPC transport is rejected.
    await expect(
      harness.rpc.invoke('agent.update', { id: 'helper', pinned: true }, { actor: 'bot:helper' }),
    ).rejects.toMatchObject({ data: { code: 'agent_forbidden', statusCode: 403 } })

    // Unknown or invalid bots return structured errors.
    await expect(
      harness.rpc.invoke('agent.update', { id: 'missing-bot', pinned: true }, IPC),
    ).rejects.toMatchObject({ data: { code: 'agent_not_found', statusCode: 404 } })
    await expect(
      harness.rpc.invoke('agent.update', { id: 'broken', pinned: true }, IPC),
    ).rejects.toMatchObject({ data: { code: 'agent_invalid', statusCode: 409 } })

    // Schema rejects invalid field types and unknown properties.
    await expect(
      harness.rpc.invoke('agent.update', { id: 'helper', pinned: 'yes' as unknown as boolean }, IPC),
    ).rejects.toThrow()
    await expect(
      harness.rpc.invoke('agent.update', { id: 'helper', extra: true } as unknown as { id: string }, IPC),
    ).rejects.toThrow()

    // Pinning updates memory and disk atomically while preserving every other bot.json key.
    const pinnedResult = await harness.rpc.invoke('agent.update', { id: 'helper', pinned: true }, IPC) as AgentUpdateResult
    expect(pinnedResult.bot).toMatchObject({ id: 'helper', pinned: true, primary: true, enabled: true })

    const saved = JSON.parse(await readFile(harness.helperConfigPath, 'utf8'))
    expect(saved).toEqual({
      primary: true,
      enabled: true,
      pinned: true,
      tools: { agent: true, message: true },
      projects: ['reports'],
      triggers: [sampleTrigger],
    })
    const helperFiles = await readdir(harness.helperDir)
    expect(helperFiles.some(name => name.endsWith('.tmp'))).toBe(false)

    const listedAfterPin = await harness.rpc.invoke('agent.list', {}, IPC) as AgentListResult
    expect(listedAfterPin.bots.find(bot => bot.id === 'helper')?.pinned).toBe(true)

    // Updating a device-only bot works too.
    const devicePinned = await harness.rpc.invoke('agent.update', { id: 'local-note', pinned: true }, IPC) as AgentUpdateResult
    expect(devicePinned.bot).toMatchObject({ id: 'local-note', location: 'device', pinned: true })

    // Restarting the kernel loads persisted pinned values from disk.
    const restarted = await harness.restart()
    const reloadedList = await restarted.rpc.invoke('agent.list', {}, IPC) as AgentListResult
    expect(reloadedList.bots.find(bot => bot.id === 'helper')?.pinned).toBe(true)
    expect(reloadedList.bots.find(bot => bot.id === 'local-note')?.pinned).toBe(true)

    // Unpinning persists false back to disk.
    const unpinned = await restarted.rpc.invoke('agent.update', { id: 'helper', pinned: false }, IPC) as AgentUpdateResult
    expect(unpinned.bot.pinned).toBe(false)
    expect(JSON.parse(await readFile(harness.helperConfigPath, 'utf8')).pinned).toBe(false)
  })

  it('does not restart the bot, interrupt an active turn, or clear its session on agent.update', async ({ onTestFinished }) => {
    const harness = await startHarness(onTestFinished)
    const launches: AgentRunSpec[] = []
    let releaseSecondTurn!: () => void
    let secondTurnStarted!: () => void
    const secondTurnRunning = new Promise<void>(resolve => { secondTurnStarted = resolve })
    const secondTurnDone = new Promise<void>(resolve => { releaseSecondTurn = resolve })

    const interruptSpy = vi.spyOn(harness.runtime, 'interrupt')
    const runSpy = vi.spyOn(harness.runtime, 'run').mockImplementation(async (spec, runOptions) => {
      launches.push(spec)
      const turnNumber = launches.length
      if (turnNumber === 2) secondTurnStarted()
      return {
        runId: spec.meta.runId,
        pid: 0,
        model: 'fixture/bot',
        subscribe: () => () => {},
        cancel: async () => { releaseSecondTurn() },
        result: (async () => {
          if (turnNumber === 2) await secondTurnDone
          const finalText = `Reply ${turnNumber}`
          runOptions?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText })
          return {
            status: 'completed' as const,
            finalText,
            exitCode: 0,
            model: 'fixture/bot',
            reasoningEffort: 'default',
            outputStarted: true,
            timedOut: false,
            cancelled: false,
          }
        })(),
      }
    })

    // First turn establishes the bot's sessionId and ledger history.
    await harness.rpc.invoke('agent.wake', { id: 'helper', text: 'First hello' }, IPC)
    await expect.poll(() => harness.kernel.busy || harness.kernel.list().some(bot => bot.queued > 0)).toBe(false)
    expect(harness.errors).toEqual([])

    const beforeBot = (await harness.rpc.invoke('agent.get', { id: 'helper' }, IPC) as { bot: AgentBotSummary }).bot
    const beforeEvents = await harness.rpc.invoke('agent.events', { id: 'helper', afterSeq: 0 }, IPC) as { events: { type: string }[]; lastSeq: number }
    expect(beforeBot.sessionId).toBeTruthy()
    expect(beforeEvents.events.length).toBeGreaterThan(0)

    // Start a second in-flight turn, then toggle pinned twice while it is running.
    await harness.rpc.invoke('agent.wake', { id: 'helper', text: 'Second turn' }, IPC)
    await secondTurnRunning

    try {
      const pinned = await harness.rpc.invoke('agent.update', { id: 'helper', pinned: true }, IPC) as AgentUpdateResult
      expect(pinned.bot.pinned).toBe(true)
      expect(pinned.bot.sessionId).toBe(beforeBot.sessionId)
      expect(pinned.bot.status).toBe('running')

      const unpinned = await harness.rpc.invoke('agent.update', { id: 'helper', pinned: false }, IPC) as AgentUpdateResult
      expect(unpinned.bot.pinned).toBe(false)
      expect(unpinned.bot.sessionId).toBe(beforeBot.sessionId)

      // Neither toggle interrupted or restarted the active run.
      expect(interruptSpy).not.toHaveBeenCalled()
      expect(runSpy).toHaveBeenCalledTimes(2)
    } finally {
      releaseSecondTurn()
    }

    await expect.poll(() => harness.kernel.busy || harness.kernel.list().some(bot => bot.queued > 0)).toBe(false)

    const afterBot = (await harness.rpc.invoke('agent.get', { id: 'helper' }, IPC) as { bot: AgentBotSummary }).bot
    const afterEvents = await harness.rpc.invoke('agent.events', { id: 'helper', afterSeq: 0 }, IPC) as { events: unknown[]; lastSeq: number }
    expect(afterBot.sessionId).toBe(beforeBot.sessionId)
    expect(afterEvents.events.length).toBeGreaterThan(beforeEvents.events.length)
  })

  it('auto-generates legal non-conflicting ids when agent.create omits id and keeps explicit id backward compatible', async ({ onTestFinished }) => {
    const harness = await startHarness(onTestFinished)
    // Stub runtime so onboarding wakes do not attempt to spawn real Pi processes.
    vi.spyOn(harness.runtime, 'run').mockImplementation(async spec => ({
      runId: spec.meta.runId,
      pid: 0,
      model: 'fixture/bot',
      subscribe: () => () => {},
      cancel: async () => {},
      result: Promise.resolve({
        status: 'completed' as const,
        finalText: '',
        exitCode: 0,
        model: 'fixture/bot',
        reasoningEffort: 'default',
        outputStarted: false,
        timedOut: false,
        cancelled: false,
      }),
    }))

    // English name without id -> ASCII slug, workspace default, pinned false.
    const first = await harness.rpc.invoke('agent.create', { name: 'Design Lead' }, IPC) as AgentCreateResult
    expect(first.bot.id).toBe('design-lead')
    expect(first.bot.location).toBe('workspace')
    expect(first.bot.pinned).toBe(false)

    // Duplicate English name without id -> appends -<4 lowercase hex>.
    const second = await harness.rpc.invoke('agent.create', { name: 'Design Lead' }, IPC) as AgentCreateResult
    expect(second.bot.id).toMatch(/^design-lead-[0-9a-f]{4}$/)
    expect(second.bot.id).not.toBe(first.bot.id)
    expect(second.bot.location).toBe('workspace')

    // Long duplicate name stays within 32 chars even with suffix.
    const longName = 'Enterprise Architecture Assistant Bot'
    const longFirst = await harness.rpc.invoke('agent.create', { name: longName }, IPC) as AgentCreateResult
    const longSecond = await harness.rpc.invoke('agent.create', { name: longName }, IPC) as AgentCreateResult
    expect(longFirst.bot.id.length).toBeLessThanOrEqual(32)
    expect(longSecond.bot.id.length).toBeLessThanOrEqual(32)
    expect(longFirst.bot.id).toMatch(MANUAL_ID_RE)
    expect(longSecond.bot.id).toMatch(MANUAL_ID_RE)
    expect(longSecond.bot.id).toMatch(/-[0-9a-f]{4}$/)
    expect(longSecond.bot.id).not.toBe(longFirst.bot.id)

    // Pure Chinese name without id -> bot-<6 lowercase hex>, repeated names never collide, and optional avatar passes through.
    const zhFirst = await harness.rpc.invoke(
      'agent.create',
      { name: '研发助手', avatar: { shape: 'compass', color: 'cobalt' } },
      IPC,
    ) as AgentCreateResult
    const zhSecond = await harness.rpc.invoke('agent.create', { name: '研发助手' }, IPC) as AgentCreateResult
    expect(zhFirst.bot.id).toMatch(/^bot-[0-9a-f]{6}$/)
    expect(zhFirst.bot.avatar).toEqual({ shape: 'compass', color: 'cobalt' })
    expect(zhSecond.bot.id).toMatch(/^bot-[0-9a-f]{6}$/)
    expect(zhSecond.bot.id).not.toBe(zhFirst.bot.id)

    // Conflict with existing device-only bot id -> appends -<4 lowercase hex> even though default target is workspace.
    const deviceClash = await harness.rpc.invoke('agent.create', { name: 'Local Note' }, IPC) as AgentCreateResult
    expect(deviceClash.bot.id).toMatch(/^local-note-[0-9a-f]{4}$/)
    expect(deviceClash.bot.location).toBe('workspace')

    // Conflict with project bot namespace (reports-bot, workspace-bot) -> appends -<4 lowercase hex>.
    const projectBotClash = await harness.rpc.invoke('agent.create', { name: 'Reports Bot' }, IPC) as AgentCreateResult
    expect(projectBotClash.bot.id).toMatch(/^reports-bot-[0-9a-f]{4}$/)
    const workspaceBotClash = await harness.rpc.invoke('agent.create', { name: 'Workspace Bot' }, IPC) as AgentCreateResult
    expect(workspaceBotClash.bot.id).toMatch(/^workspace-bot-[0-9a-f]{4}$/)

    // Windows reserved display name without id -> suffixed automatically to a portable id.
    const reservedName = await harness.rpc.invoke('agent.create', { name: 'CON' }, IPC) as AgentCreateResult
    expect(reservedName.bot.id).toMatch(/^con-[0-9a-f]{4}$/)

    // Explicit id remains backward compatible (including device location and icon).
    const explicit = await harness.rpc.invoke(
      'agent.create',
      { id: 'custom-ops', name: 'Custom Ops', icon: '⚡', location: 'device' },
      IPC,
    ) as AgentCreateResult
    expect(explicit.bot).toMatchObject({
      id: 'custom-ops',
      name: 'Custom Ops',
      icon: '⚡',
      location: 'device',
      pinned: false,
    })

    // Duplicate explicit id still fails cleanly.
    await expect(
      harness.rpc.invoke('agent.create', { id: 'custom-ops', name: 'Duplicate Explicit' }, IPC),
    ).rejects.toMatchObject({ data: { code: 'agent_invalid' } })
  })
})
