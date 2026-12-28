import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  type AgentBotSummary,
  type BotAvatarConfig,
} from '@wrenyard/protocol/agent'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor } from '../lib/daemon/execution/index.mts'
import {
  createBotDirectory,
  formatIdentity,
  loadBotAgents,
  parseIdentity,
  writeIdentityFile,
} from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { createAgentToolRunner, type AgentToolContext } from '../lib/daemon/services/bot-agents/tools.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { parseMethodParams, parseMethodResult } from '../lib/protocol/validate.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

describe('agent avatar RPC schemas', () => {
  it('accepts all valid avatar shape and color enums on agent.create and agentBotSummary', () => {
    for (const shape of BOT_AVATAR_SHAPES) {
      const parsed = parseMethodParams('agent.create', {
        id: 'helper',
        name: 'Helper',
        avatar: { shape, color: 'slate' },
      })
      expect(parsed.avatar).toEqual({ shape, color: 'slate' })
    }
    for (const color of BOT_AVATAR_COLORS) {
      const parsed = parseMethodParams('agent.create', {
        id: 'helper',
        name: 'Helper',
        avatar: { shape: 'wren', color },
      })
      expect(parsed.avatar).toEqual({ shape: 'wren', color })
    }

    const withoutAvatar = parseMethodParams('agent.create', {
      id: 'legacy',
      name: 'Legacy',
      icon: '🔍',
    })
    expect(withoutAvatar.avatar).toBeUndefined()
    expect(withoutAvatar.icon).toBe('🔍')

    const summary: AgentBotSummary = {
      id: 'helper',
      name: 'Helper',
      avatar: { shape: 'compass', color: 'cobalt' },
      enabled: true,
      notifications: true,
      status: 'idle',
      location: 'workspace',
      primary: true,
      pinned: false,
      directory: '/workspace/bots/helper',
      tools: ['memory'],
      queued: 0,
    }
    expect(parseMethodResult('agent.list', { bots: [summary] })).toEqual({ bots: [summary] })
  })

  it('rejects invalid avatar shapes, colors, missing fields, and extra properties', () => {
    const invalidAvatars: unknown[] = [
      { shape: 'unknown-shape', color: 'slate' },
      { shape: 'wren', color: 'neon-pink' },
      { shape: 'wren' },
      { color: 'slate' },
      { shape: 'wren', color: 'slate', extra: true },
      'wren',
      null,
      ['wren', 'slate'],
    ]

    for (const avatar of invalidAvatars) {
      expect(() => parseMethodParams('agent.create', { id: 'helper', name: 'Helper', avatar })).toThrow()
      expect(() => parseMethodResult('agent.create', {
        bot: {
          id: 'helper',
          name: 'Helper',
          avatar,
          enabled: true,
          status: 'idle',
          location: 'workspace',
          primary: false,
          pinned: false,
          directory: '/workspace/bots/helper',
          tools: [],
          queued: 0,
        },
      })).toThrow()
    }
  })
})

describe('IDENTITY.md avatar persistence and backward compatibility', () => {
  it('formats and parses avatar alongside optional icon and description', () => {
    const avatar: BotAvatarConfig = { shape: 'owl', color: 'violet' }
    const text = formatIdentity({
      name: 'Night Watch',
      icon: '🦉',
      avatar,
      description: 'Monitors nightly checks',
      body: 'Keep watch over scheduled runs.',
    })

    expect(text).toContain('avatar:\n  shape: owl\n  color: violet')
    expect(parseIdentity(text)).toEqual({
      name: 'Night Watch',
      icon: '🦉',
      avatar,
      description: 'Monitors nightly checks',
      body: 'Keep watch over scheduled runs.',
    })
  })

  it('keeps legacy IDENTITY.md files with only icon or neither icon nor avatar loadable', () => {
    const legacyIconOnly = '---\nname: Scout\nicon: "🔍"\ndescription: Legacy bot\n---\n\nInvestigate issues.\n'
    expect(parseIdentity(legacyIconOnly)).toEqual({
      name: 'Scout',
      icon: '🔍',
      description: 'Legacy bot',
      body: 'Investigate issues.',
    })

    const minimal = '---\nname: Plain\n---\n\nAnswer briefly.\n'
    expect(parseIdentity(minimal)).toEqual({
      name: 'Plain',
      body: 'Answer briefly.',
    })
  })

  it('rejects malformed or out-of-enum avatar values in IDENTITY.md with clear errors', () => {
    expect(() => parseIdentity('---\nname: Bad\navatar: wren\n---\n\nBody.\n'))
      .toThrow(/avatar must be an object with shape and color/)
    expect(() => parseIdentity('---\nname: Bad\navatar:\n  shape: triangle\n  color: slate\n---\n\nBody.\n'))
      .toThrow(/avatar\.shape must be one of:/)
    expect(() => parseIdentity('---\nname: Bad\navatar:\n  shape: wren\n  color: magenta\n---\n\nBody.\n'))
      .toThrow(/avatar\.color must be one of:/)
    expect(() => parseIdentity('---\nname: Bad\navatar:\n  shape: wren\n---\n\nBody.\n'))
      .toThrow(/avatar\.color must be one of:/)
    expect(() => parseIdentity('---\nname: Bad\navatar:\n  color: slate\n---\n\nBody.\n'))
      .toThrow(/avatar\.shape must be one of:/)
    expect(() => parseIdentity('---\nname: Bad\navatar:\n  shape: wren\n  color: slate\n  extra: 1\n---\n\nBody.\n'))
      .toThrow(/avatar has unknown field: extra/)
  })

  it('isolates invalid avatar entries during scan and atomically rewrites avatar without temp residue', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'bot-avatar-config-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const workspaceBots = join(root, 'bots')
    const deviceBots = join(root, 'device')
    await mkdir(workspaceBots)

    const validDir = join(workspaceBots, 'valid')
    await createBotDirectory(validDir, {
      name: 'Valid',
      avatar: { shape: 'spark', color: 'amber' },
      body: 'Assist.',
    })

    const legacyDir = join(workspaceBots, 'legacy')
    await createBotDirectory(legacyDir, {
      name: 'Legacy',
      icon: '🤖',
      body: 'Legacy assistant.',
    })

    const brokenDir = join(workspaceBots, 'broken')
    await mkdir(join(brokenDir, 'memory'), { recursive: true })
    await writeFile(join(brokenDir, 'bot.json'), '{"enabled":true}\n')
    await writeFile(join(brokenDir, 'IDENTITY.md'), '---\nname: Broken\navatar:\n  shape: bad\n  color: slate\n---\n\nBody.\n')

    const { bots } = await loadBotAgents({ workspace: workspaceBots, device: deviceBots })
    expect(bots.map(bot => bot.id)).toEqual(['broken', 'legacy', 'valid'])

    const broken = bots.find(bot => bot.id === 'broken')!
    expect(broken.identity).toBeUndefined()
    expect(broken.error).toMatch(/avatar\.shape must be one of:/)

    const legacy = bots.find(bot => bot.id === 'legacy')!
    expect(legacy.error).toBeUndefined()
    expect(legacy.identity).toEqual({ name: 'Legacy', icon: '🤖', body: 'Legacy assistant.' })

    const valid = bots.find(bot => bot.id === 'valid')!
    expect(valid.error).toBeUndefined()
    expect(valid.identity?.avatar).toEqual({ shape: 'spark', color: 'amber' })

    // Atomic rewrite via writeIdentityFile leaves no .tmp file and updates avatar.
    const nextText = formatIdentity({
      name: 'Valid',
      avatar: { shape: 'prism', color: 'teal' },
      body: 'Assist.',
    })
    await writeIdentityFile(validDir, nextText)
    expect((await readdir(validDir)).sort()).toEqual(['IDENTITY.md', 'bot.json', 'memory'])
    expect(parseIdentity(await readFile(join(validDir, 'IDENTITY.md'), 'utf8')).avatar).toEqual({
      shape: 'prism',
      color: 'teal',
    })

    // Self-edit via memory identity tool preserves persisted avatar.
    const runner = createAgentToolRunner({ rpc: new RpcRouter() })
    const context = {
      botId: 'valid',
      directory: validDir,
      currentPermissions: async () => ['memory'],
      routinesDir: join(deviceBots, 'valid', 'routines'),
      refreshIdentity: () => {},
      watch: () => {},
      messageScope: () => ({ targets: [] }) as never,
      message: () => {},
    } as unknown as AgentToolContext
    const outcome = await runner(
      { id: 'call-1', name: 'memory', arguments: JSON.stringify({ op: 'identity', name: 'Renamed' }) },
      context,
    )
    expect(outcome.status).toBe('done')
    expect(parseIdentity(await readFile(join(validDir, 'IDENTITY.md'), 'utf8'))).toEqual({
      name: 'Renamed',
      avatar: { shape: 'prism', color: 'teal' },
      body: 'Assist.',
    })
  })
})

describe('agent RPC avatar passthrough', () => {
  it('persists avatar on agent.create, surfaces it in summaries, and preserves legacy icon bots', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'bot-avatar-rpc-'))
    const stateRoot = join(root, 'state')
    const workspaceBotsDir = join(root, 'bots')
    const deviceBotsDir = join(root, 'device')
    await mkdir(workspaceBotsDir, { recursive: true })
    await createBotDirectory(join(workspaceBotsDir, 'legacy'), {
      name: 'Legacy Bot',
      icon: '📌',
      body: 'Legacy role.',
    })

    const readConfig = () => normalizeWrenyardServiceConfig({ envName: 'Fixture', models: { default: { model: 'fixture/bot' } } }, { configDir: root })
    const runtime = new AgentExecutor({ readConfig })
    vi.spyOn(runtime, 'run').mockImplementation(async spec => ({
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
      log: () => {},
    })
    registerAgentHandlers(rpc, { kernel })
    await kernel.start()
    onTestFinished(async () => {
      await kernel.stop()
      await runtime.shutdown()
      await rm(root, { recursive: true, force: true })
    })

    const ipc = { transport: 'ipc' }
    const avatar: BotAvatarConfig = { shape: 'compass', color: 'cobalt' }

    const created = await rpc.invoke('agent.create', {
      id: 'navigator',
      name: 'Navigator',
      avatar,
    }, ipc) as { bot: AgentBotSummary }
    expect(created.bot).toMatchObject({
      id: 'navigator',
      name: 'Navigator',
      avatar,
    })

    const onDisk = parseIdentity(await readFile(join(workspaceBotsDir, 'navigator', 'IDENTITY.md'), 'utf8'))
    expect(onDisk.avatar).toEqual(avatar)

    const listed = await rpc.invoke('agent.list', {}, ipc) as { bots: AgentBotSummary[] }
    expect(listed.bots.find(bot => bot.id === 'navigator')?.avatar).toEqual(avatar)
    expect(listed.bots.find(bot => bot.id === 'legacy')).toMatchObject({
      id: 'legacy',
      icon: '📌',
    })
    expect(listed.bots.find(bot => bot.id === 'legacy')?.avatar).toBeUndefined()

    const fetched = await rpc.invoke('agent.get', { id: 'navigator' }, ipc) as { bot: AgentBotSummary; identity: string }
    expect(fetched.bot.avatar).toEqual(avatar)
    expect(fetched.identity).toContain('shape: compass')
    expect(fetched.identity).toContain('color: cobalt')

    const permissions = await rpc.invoke('agent.permissions.list', {}, ipc) as { bots: Array<{ bot: AgentBotSummary }> }
    expect(permissions.bots.find(item => item.bot.id === 'navigator')?.bot.avatar).toEqual(avatar)

    // Invalid avatar enum is rejected at the RPC schema boundary before any directory is created.
    await expect(rpc.invoke('agent.create', {
      id: 'bad-avatar',
      name: 'Bad Avatar',
      avatar: { shape: 'invalid', color: 'cobalt' },
    }, ipc)).rejects.toThrow()
    expect(await readdir(workspaceBotsDir)).not.toContain('bad-avatar')

    // Direct kernel.create also rejects an invalid avatar before touching disk.
    await expect(kernel.create({
      id: 'bad-direct',
      name: 'Bad Direct',
      avatar: { shape: 'wren', color: 'invalid' as never },
    })).rejects.toMatchObject({ code: 'agent_invalid' })
    expect(await readdir(workspaceBotsDir)).not.toContain('bad-direct')
  })
})
