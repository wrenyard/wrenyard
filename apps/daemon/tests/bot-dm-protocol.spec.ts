import { setImmediate } from 'node:timers/promises'
import { toolRequest } from './bot-tool-transport.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LedgerEvent } from '@wrenyard/protocol/session'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { WrenyardClient } from '../lib/control/client.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import {
  createBotAgentKernel,
  formatDmCollaborationHint,
  resolveDmMentionIds,
  searchDmLedgerEvents,
  type BotAgentKernel,
} from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { isWrenyardMethod } from '../lib/protocol/registry.mts'
import { parseMethodParams, parseMethodResult } from '../lib/protocol/validate.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const IPC = { transport: 'ipc' } as const

function turnStarted(seq: number, text: string, at = `2026-12-27T00:00:${String(seq % 60).padStart(2, '0')}.000Z`): LedgerEvent {
  return {
    seq,
    at,
    type: 'turn.started',
    turn: seq,
    id: `w-${seq}`,
    text,
    model: { provider: 'pi', model: 'mock' },
  }
}

function replySent(seq: number, text: string, turn = seq, at = `2026-12-27T00:01:${String(seq % 60).padStart(2, '0')}.000Z`): LedgerEvent {
  return {
    seq,
    at,
    type: 'reply.sent',
    turn,
    text,
    kind: 'final',
    source: 'agent-text',
  }
}

describe('L1: agent DM search & mentions protocol schemas and helpers', () => {
  it('registers and validates agent.searchMessages params/result and agent.wake mentions', () => {
    expect(isWrenyardMethod('agent.searchMessages')).toBe(true)

    expect(parseMethodParams('agent.searchMessages', { id: 'helper', query: 'deploy' })).toEqual({
      id: 'helper',
      query: 'deploy',
    })
    expect(parseMethodParams('agent.searchMessages', { id: 'helper', query: '部署状态', limit: 25 })).toEqual({
      id: 'helper',
      query: '部署状态',
      limit: 25,
    })

    expect(() => parseMethodParams('agent.searchMessages', { id: 'helper', query: '' })).toThrow()
    expect(() => parseMethodParams('agent.searchMessages', { id: 'helper' })).toThrow()
    expect(() => parseMethodParams('agent.searchMessages', { id: 'helper', query: 'ok', limit: 0 })).toThrow()
    expect(() => parseMethodParams('agent.searchMessages', { id: 'helper', query: 'ok', limit: 501 })).toThrow()
    expect(() => parseMethodParams('agent.searchMessages', { id: 'BAD ID!', query: 'ok' })).toThrow()

    expect(parseMethodResult('agent.searchMessages', {
      matches: [{
        messageId: 'dm-seq:12',
        seq: 12,
        snippet: '检查部署状态完成',
        author: 'bot',
        at: '2026-12-27T00:00:00.000Z',
      }],
      total: 1,
    })).toEqual({
      matches: [{
        messageId: 'dm-seq:12',
        seq: 12,
        snippet: '检查部署状态完成',
        author: 'bot',
        at: '2026-12-27T00:00:00.000Z',
      }],
      total: 1,
    })
    expect(() => parseMethodResult('agent.searchMessages', {
      matches: [{ messageId: 'dm-seq:1', seq: 1, snippet: 'x', author: 'system', at: '2026-12-27T00:00:00.000Z' }],
      total: 1,
    })).toThrow()

    expect(parseMethodParams('agent.wake', {
      id: 'chief',
      text: 'Sync with helper',
      mentions: ['helper', 'reviewer'],
    })).toEqual({
      id: 'chief',
      text: 'Sync with helper',
      mentions: ['helper', 'reviewer'],
    })
    expect(() => parseMethodParams('agent.wake', { id: 'chief', text: 'Hi', mentions: 'helper' })).toThrow()
    expect(() => parseMethodParams('agent.wake', { id: 'chief', text: 'Hi', mentions: [123] })).toThrow()
  })

  it('searches only human-visible turn.started/reply.sent texts case-insensitively in reverse order', () => {
    const longPrefix = '前文上下文内容'.repeat(12)
    const longSuffix = '后文补充说明'.repeat(14)
    const events: LedgerEvent[] = [
      turnStarted(1, '[wake:user] Please check Gateway Latency', '2026-12-27T01:00:00.000Z'),
      {
        seq: 2,
        at: '2026-12-27T01:00:01.000Z',
        type: 'system.info',
        source: 'system',
        code: 'notice',
        message: 'gateway latency system notice must be ignored',
      },
      {
        seq: 3,
        at: '2026-12-27T01:00:02.000Z',
        type: 'action.started',
        id: 'a1',
        parent: 's1',
        action: { type: 'tool', prompt: 'gateway latency tool prompt' },
        input: { query: 'gateway latency' },
      },
      {
        seq: 4,
        at: '2026-12-27T01:00:03.000Z',
        type: 'action.finished',
        id: 'a1',
        action: { type: 'tool' },
        status: 'done',
        result: '{"tool":"probe","detail":"gateway latency raw json"}',
      },
      replySent(5, 'GATEWAY latency is nominal at 18ms.', 1, '2026-12-27T01:00:04.000Z'),
      turnStarted(6, '', '2026-12-27T01:00:05.000Z'),
      turnStarted(7, '[wake:onboarding] gateway latency onboarding', '2026-12-27T01:00:06.000Z'),
      turnStarted(8, '[wake:routine r1] gateway latency routine', '2026-12-27T01:00:07.000Z'),
      turnStarted(9, '{"tool":"ticket_show","arguments":{"query":"gateway latency"}}', '2026-12-27T01:00:08.000Z'),
      turnStarted(10, `${longPrefix}检查 Gateway 告警并同步发布${longSuffix}`, '2026-12-27T01:00:09.000Z'),
      replySent(11, '   ', 10, '2026-12-27T01:00:10.000Z'),
    ]

    const en = searchDmLedgerEvents(events, 'gateway')
    expect(en.total).toBe(3)
    expect(en.matches.map(m => ({ messageId: m.messageId, seq: m.seq, author: m.author, at: m.at }))).toEqual([
      { messageId: 'dm-seq:10', seq: 10, author: 'user', at: '2026-12-27T01:00:09.000Z' },
      { messageId: 'dm-seq:5', seq: 5, author: 'bot', at: '2026-12-27T01:00:04.000Z' },
      { messageId: 'dm-seq:1', seq: 1, author: 'user', at: '2026-12-27T01:00:00.000Z' },
    ])
    expect(en.matches[0]!.snippet).toMatch(/^….*Gateway.*…$/)
    expect(en.matches[2]!.snippet).toBe('Please check Gateway Latency')
    expect(en.matches[2]!.snippet).not.toContain('[wake:user]')

    // Stripped [wake:user] prefix must not match.
    expect(searchDmLedgerEvents(events, 'wake:user')).toEqual({ matches: [], total: 0 })

    // Chinese substring search.
    const zh = searchDmLedgerEvents(events, '告警并同步')
    expect(zh.total).toBe(1)
    expect(zh.matches[0]).toMatchObject({
      messageId: 'dm-seq:10',
      seq: 10,
      author: 'user',
    })
    expect(zh.matches[0]!.snippet).toContain('告警并同步')

    // Whitespace-only query returns empty result.
    expect(searchDmLedgerEvents(events, '   ')).toEqual({ matches: [], total: 0 })
  })

  it('caps default search results at 100 while reporting exact total and honoring custom limit', () => {
    const events: LedgerEvent[] = []
    for (let i = 1; i <= 125; i += 1) {
      events.push(turnStarted(i, `Message #${i} about release`))
    }

    const defaultResult = searchDmLedgerEvents(events, 'release')
    expect(defaultResult.total).toBe(125)
    expect(defaultResult.matches).toHaveLength(100)
    expect(defaultResult.matches[0]!.seq).toBe(125)
    expect(defaultResult.matches[0]!.messageId).toBe('dm-seq:125')
    expect(defaultResult.matches[99]!.seq).toBe(26)

    const limited = searchDmLedgerEvents(events, 'release', 5)
    expect(limited.total).toBe(125)
    expect(limited.matches).toHaveLength(5)
    expect(limited.matches.map(m => m.seq)).toEqual([125, 124, 123, 122, 121])
  })

  it('filters, deduplicates, and merges explicit mentions with plain-text @<name> resolution', () => {
    const roster = [
      { id: 'chief', name: '主控助手', enabled: true },
      { id: 'designer', name: '设计顾问', enabled: true },
      { id: 'reviewer', name: 'Code Reviewer', enabled: true },
      { id: 'paused', name: 'Paused Bot', enabled: false },
    ]

    expect(resolveDmMentionIds(
      'chief',
      '请帮我同步 @Code Reviewer 和 @主控助手 一起看',
      roster,
      ['designer', 'chief', 'paused', 'ghost', '', 'designer', 'invalid!id'],
    )).toEqual(['designer', 'reviewer'])

    expect(resolveDmMentionIds('chief', '请@设计顾问，确认一下配色', roster)).toEqual(['designer'])
    expect(resolveDmMentionIds('chief', '只和自己聊 @chief', roster, ['chief'])).toEqual([])

    const allowedHint = formatDmCollaborationHint([
      { id: 'designer', name: '设计顾问' },
      { id: 'reviewer', name: 'Code Reviewer' },
    ], true)
    expect(allowedHint).toContain('设计顾问 (@designer)')
    expect(allowedHint).toContain('Code Reviewer (@reviewer)')
    expect(allowedHint).toContain('message')
    expect(allowedHint).toContain('@designer')

    const deniedHint = formatDmCollaborationHint([{ id: 'designer', name: '设计顾问' }], false)
    expect(deniedHint).toContain('设计顾问 (@designer)')
    expect(deniedHint).toContain('disabled')
    expect(formatDmCollaborationHint([], true)).toBeUndefined()
  })
})

describe('L2: in-process BotAgentKernel + RpcRouter + WrenyardClient DM search and mentions', () => {
  let root: string | undefined
  let kernel: BotAgentKernel | undefined

  afterEach(async () => {
    await kernel?.stop()
    kernel = undefined
    if (root) {
      await rm(root, { force: true, recursive: true })
      root = undefined
    }
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  async function setupFixture(options: {
    bots?: Array<{ id: string; name: string; enabled?: boolean; tools?: { message?: boolean; agent?: boolean } }>
    respond?: (spec: AgentRunSpec) => string | Promise<string>
  } = {}) {
    root = await mkdtemp(join(tmpdir(), 'bot-dm-protocol-'))
    const stateRoot = join(root, 'state')
    const workspaceBotsDir = join(root, 'bots')
    vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
    await mkdir(workspaceBotsDir, { recursive: true })

    const botSpecs = options.bots ?? [
      { id: 'chief', name: '主控助手', enabled: true, tools: { message: true } },
      { id: 'designer', name: '设计顾问', enabled: true, tools: { message: true } },
      { id: 'reviewer', name: 'Code Reviewer', enabled: true, tools: { message: false } },
      { id: 'paused', name: '暂停助手', enabled: false, tools: { message: true } },
    ]
    for (const bot of botSpecs) {
      const dir = join(workspaceBotsDir, bot.id)
      await createBotDirectory(dir, { name: bot.name, body: `Handle requests for ${bot.id}.` }, false)
      await writeFile(join(dir, 'bot.json'), JSON.stringify({
        enabled: bot.enabled ?? true,
        tools: bot.tools ?? { message: true },
      }))
    }

    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: root! } }, { configDir: root! })
    const runtime = new AgentExecutor({ readConfig })
    const turns: AgentRunSpec[] = []
    let respondFn: (spec: AgentRunSpec) => string | Promise<string> = options.respond ?? (() => 'Acknowledged')

    vi.spyOn(runtime, 'run').mockImplementation(async (spec, runOptions) => {
      turns.push(spec)
      const answer = await respondFn(spec)
      runOptions?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: answer })
      return {
        runId: spec.meta.runId,
        pid: 0,
        model: 'mock-model',
        subscribe: () => () => {},
        cancel: async () => {},
        result: Promise.resolve({
          status: 'completed' as const,
          finalText: answer,
          exitCode: 0,
          model: 'mock-model',
          reasoningEffort: 'default',
          outputStarted: true,
          timedOut: false,
          cancelled: false,
        }),
      }
    })

    const rpc = new RpcRouter()
    const channels = new ChannelStore({ stateRoot, workspaceRoot: root })
    const logs: string[] = []
    const createKernel = () => createBotAgentKernel({
      workspaceRoot: root!,
      workspaceBotsDir,
      deviceBotsDir: join(root!, 'device'),
      stateDir: join(stateRoot, 'bots'),
      channels,
      rpc,
      piRuntime: runtime,
      log: (level, message) => { if (level === 'error') logs.push(message) },
    })

    kernel = createKernel()
    registerProjectHandlers(rpc, { workspaceRoot: root })
    registerAgentHandlers(rpc, { kernel })
    await kernel.start()

    const client = new WrenyardClient({
      request: <T,>(method: string, params?: unknown) => rpc.invoke(method, params, IPC) as Promise<T>,
      close: () => {},
      dispose: () => {},
    })

    const idle = async () => {
      while (kernel!.busy) await setImmediate()
    }

    const setRespond = (fn: (spec: AgentRunSpec) => string | Promise<string>) => {
      respondFn = fn
    }

    const restart = async () => {
      await kernel!.stop()
      kernel = createKernel()
      registerAgentHandlers(rpc, { kernel })
      await kernel.start()
    }

    const sessionPathOf = async (botId: string): Promise<string> => {
      const stateJson = JSON.parse(await readFile(join(stateRoot, 'bots', 'kernel.json'), 'utf8')) as {
        bots: Record<string, { sessionId?: string }>
      }
      const sessionId = stateJson.bots[botId]?.sessionId
      if (!sessionId) throw new Error(`missing sessionId for ${botId}`)
      const digest = createHash('sha256').update(root!).digest('hex')
      return join(stateRoot, 'bots', 'session', digest, 'sessions', `${sessionId}.jsonl`)
    }

    return { root, stateRoot, rpc, client, channels, turns, logs, idle, setRespond, restart, sessionPathOf }
  }

  it('searches private DM history via agent.searchMessages and enforces IPC/error boundaries', async () => {
    const fx = await setupFixture()

    // Non-IPC transport is rejected.
    await expect(fx.rpc.invoke('agent.searchMessages', { id: 'chief', query: 'hello' }, { transport: 'http' }))
      .rejects.toThrow(/only available over IPC/)

    // Unknown bot is rejected with agent_not_found.
    await expect(fx.client.agent.searchMessages({ id: 'nonexistent', query: 'hello' }))
      .rejects.toThrow(/unknown bot/)

    // Empty session returns zero matches.
    expect(await fx.client.agent.searchMessages({ id: 'chief', query: 'hello' })).toEqual({
      matches: [],
      total: 0,
    })

    const replies = [
      '已收到，开始排查 Canary 集群日志。',
      '发现 CANARY 节点内存飙升，建议回滚。',
      '其他无关对话回复。',
    ]
    let replyIndex = 0
    fx.setRespond(() => replies[replyIndex++] ?? 'Done')

    await fx.client.agent.wake({ id: 'chief', text: '请帮我看看 canary 发布状态' })
    await fx.idle()
    await fx.client.agent.wake({ id: 'chief', text: '有没有发现异常指标？' })
    await fx.idle()
    await fx.client.agent.wake({ id: 'chief', text: '顺便记录一下周报' })
    await fx.idle()

    // Inject internal noise events (system notice, tool action JSON, empty turn) directly into the JSONL ledger and restart.
    const ledgerFile = await fx.sessionPathOf('chief')
    const existingLines = (await readFile(ledgerFile, 'utf8')).trim().split('\n')
    const lastSeq = (JSON.parse(existingLines.at(-1)!) as { seq: number }).seq
    const noiseEvents: LedgerEvent[] = [
      { seq: lastSeq + 1, at: '2026-12-27T02:00:00.000Z', type: 'system.warning', source: 'system', code: 'canary', message: 'canary internal system warning' },
      { seq: lastSeq + 2, at: '2026-12-27T02:00:01.000Z', type: 'action.finished', id: 'act-1', action: { type: 'tool' }, status: 'done', result: '{"tool":"metrics","env":"canary"}' },
      { seq: lastSeq + 3, at: '2026-12-27T02:00:02.000Z', type: 'turn.started', turn: 99, id: 'noise-1', text: '[wake:onboarding] canary', model: { provider: 'pi', model: 'mock' } },
      { seq: lastSeq + 4, at: '2026-12-27T02:00:03.000Z', type: 'turn.started', turn: 100, id: 'legacy-1', text: '[wake:user] 再次复核 Canary 指标', model: { provider: 'pi', model: 'mock' } },
    ]
    await writeFile(ledgerFile, `${[...existingLines, ...noiseEvents.map(e => JSON.stringify(e))].join('\n')}\n`)
    await fx.restart()

    const res = await fx.client.agent.searchMessages({ id: 'chief', query: 'canary' })
    expect(res.total).toBe(4)
    expect(res.matches).toHaveLength(4)
    // Reverse chronological (newest seq first).
    expect(res.matches.map(m => m.seq)).toEqual([...res.matches.map(m => m.seq)].sort((a, b) => b - a))
    expect(res.matches.map(m => m.author)).toEqual(['user', 'bot', 'bot', 'user'])
    expect(res.matches[0]!.messageId).toBe(`dm-seq:${lastSeq + 4}`)
    expect(res.matches[0]!.snippet).toBe('再次复核 Canary 指标')
    expect(res.matches[0]!.snippet).not.toContain('[wake:user]')
    expect(res.matches.every(m => m.messageId === `dm-seq:${m.seq}`)).toBe(true)

    // Respects limit while keeping total intact.
    const topTwo = await fx.client.agent.searchMessages({ id: 'chief', query: 'canary', limit: 2 })
    expect(topTwo.total).toBe(4)
    expect(topTwo.matches).toHaveLength(2)
    expect(topTwo.matches[0]!.seq).toBe(res.matches[0]!.seq)
    expect(topTwo.matches[1]!.seq).toBe(res.matches[1]!.seq)

    // Chinese query search.
    const zhRes = await fx.client.agent.searchMessages({ id: 'chief', query: '内存飙升' })
    expect(zhRes.total).toBe(1)
    expect(zhRes.matches[0]!.author).toBe('bot')
    expect(zhRes.matches[0]!.snippet).toContain('内存飙升')

    // Missing/deleted session file clears stale sessionId and returns empty matches gracefully.
    await rm(ledgerFile)
    await fx.restart()
    expect(await fx.client.agent.searchMessages({ id: 'chief', query: 'canary' })).toEqual({
      matches: [],
      total: 0,
    })

    // Disabled bot without DM history is still recognized (returns empty matches rather than 404).
    expect(await fx.client.agent.searchMessages({ id: 'paused', query: 'canary' })).toEqual({
      matches: [],
      total: 0,
    })
  })

  it('injects structured cross-bot collaboration context for explicit mentions and plain-text @<name> without auto-waking peers', async () => {
    const fx = await setupFixture()

    // 1. Explicit mentions: filters self, disabled, unknown, duplicate; injects display name + @targetId.
    await fx.client.agent.wake({
      id: 'chief',
      text: '帮我同步一下视觉方案',
      mentions: ['designer', 'chief', 'paused', 'nonexistent', 'designer'],
    })
    await fx.idle()

    expect(fx.turns).toHaveLength(1)
    const firstPrompt = fx.turns[0]!.prompt
    expect(firstPrompt).toContain('设计顾问 (@designer)')
    expect(firstPrompt).toContain('message')
    expect(firstPrompt).not.toContain('@chief')
    expect(firstPrompt).not.toContain('@paused')
    expect(firstPrompt).not.toContain('@nonexistent')
    expect(firstPrompt).toContain('[wake:user] 帮我同步一下视觉方案')
    // Mentioned bot is NOT auto-woken by agent.wake.
    expect((await kernel!.events('designer', 0)).events).toEqual([])

    // 2. Backward-compatible plain-text @<name> without explicit mentions.
    await fx.client.agent.wake({
      id: 'chief',
      text: '请和 @Code Reviewer 核对一下接口变更',
    })
    await fx.idle()

    expect(fx.turns).toHaveLength(2)
    const secondPrompt = fx.turns[1]!.prompt
    expect(secondPrompt).toContain('Code Reviewer (@reviewer)')
    expect(secondPrompt).toContain('message')
    expect((await kernel!.events('reviewer', 0)).events).toEqual([])

    // 3. When current bot lacks message permission, hint notes permission disabled.
    await fx.client.agent.wake({
      id: 'reviewer',
      text: '请协调一下设计稿',
      mentions: ['designer'],
    })
    await fx.idle()

    expect(fx.turns).toHaveLength(3)
    const thirdPrompt = fx.turns[2]!.prompt
    expect(thirdPrompt).toContain('设计顾问 (@designer)')
    expect(thirdPrompt).toContain('disabled')

    // 4. Plain message without mentions keeps prompt clean (no collaboration header).
    await fx.client.agent.wake({
      id: 'designer',
      text: '今天天气不错',
    })
    await fx.idle()

    expect(fx.turns).toHaveLength(4)
    expect(fx.turns[3]!.prompt).toBe('[wake:user] 今天天气不错')
  })

  it('allows the addressed DM bot to collaborate with a mentioned bot via the message tool when permitted', async () => {
    const fx = await setupFixture()

    fx.setRespond(async spec => {
      if (spec.systemPrompt?.includes('"主控助手" (chief)')) {
        expect(spec.prompt).toContain('设计顾问 (@designer)')
        const res = await toolRequest(spec.env!.WRENYARD_BOT_TOOL_URL, {
          method: 'POST',
          headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
          body: JSON.stringify({
            id: randomUUID(),
            name: 'message',
            arguments: JSON.stringify({ to: '@designer', text: '请帮忙评审首页视觉稿' }),
          }),
        })
        expect(res.status).toBe(200)
        return '已联络设计顾问协助评审。'
      }
      return '收到，我会立即评审首页视觉稿。'
    })

    await fx.client.agent.wake({
      id: 'chief',
      text: '帮忙让设计看下首页',
      mentions: ['designer'],
    })
    await fx.idle()

    expect(fx.logs).toEqual([])
    const designerEvents = (await kernel!.events('designer', 0)).events
    expect(designerEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'turn.started', text: '[message from chief] 请帮忙评审首页视觉稿' }),
      expect.objectContaining({ type: 'reply.sent', text: '收到，我会立即评审首页视觉稿。' }),
    ]))
  })

  it('preserves queued DM mentions across a daemon kernel restart', async () => {
    const fx = await setupFixture()
    await kernel!.stop()

    const wake = {
      id: 'queued-mentions',
      botId: 'chief',
      source: 'user',
      text: '重启后同步设计稿',
      mentions: ['designer', 'paused', 'chief'],
    }
    await writeFile(
      join(fx.stateRoot, 'bots', 'kernel.json'),
      JSON.stringify({ version: 1, bots: { chief: { queue: [wake] } } }),
    )

    await fx.restart()
    await fx.idle()

    expect(fx.turns).toHaveLength(1)
    expect(fx.turns[0]!.prompt).toContain('设计顾问 (@designer)')
    expect(fx.turns[0]!.prompt).not.toContain('@paused')
    expect(fx.turns[0]!.prompt).not.toContain('@chief')
  })
})
