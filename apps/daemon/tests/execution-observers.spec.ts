// Covers dual-driver Pi & ACP canonical AgentEvent observability parity across
// LiveTurns, Transcript pagination, Web Bot typing, ticket live-run cards, and Telegram typing)
// and ST-2 (ticket-session-summary decoupled from parsePiEntry and piDir scanning).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeAgent, messageChunk, outputText, thoughtChunk, toolCall, toolUpdate, type FakeAgentScript } from '@wrenyard/client-acp/testing'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import type { WrenyardServiceConfig } from '../lib/config/types.mts'
import type { TicketSessionRef, TicketView } from '../lib/core/ticket/types.mts'
import { AGENT_EVENT_SCHEMA_VERSION, type AgentEvent, type AgentEventListener } from '../lib/daemon/execution/contract.mts'
import { LiveTurns } from '../lib/daemon/execution/live-turn.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { createConnectorManager, type ConnectorManager } from '../lib/daemon/services/bot-agents/connectors/manager.mts'
import { createTelegramConnectorFactory, telegramTypingSignalForAgentEvent } from '../lib/daemon/services/bot-agents/connectors/telegram.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import { ticketBotToolActivityDetail } from '../lib/daemon/services/ticket-chat-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { endedSessionElapsedMs, SessionToolCalls } from '../lib/daemon/services/ticket-session-summary.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import type { TicketSessionEventPage } from '../lib/protocol/methods/ticket-session.mts'
import { installFakePi } from './fake-pi.ts'
import { fixedBudget } from './resource-fixtures.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

function ev<T extends AgentEvent>(event: T): T {
  return { v: AGENT_EVENT_SCHEMA_VERSION, ...event }
}

describe('ST-1 & ST-2: unified canonical AgentEvent observability across Pi and ACP', () => {
  let root: string
  let workspace: string
  const cleanups: (() => Promise<void> | void)[] = []

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'obs-canonical-')))
    workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true })
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi-agent'))
  })

  afterEach(async () => {
    vi.useRealTimers()
    for (const fn of cleanups.splice(0).reverse()) await fn()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('removes direct parsePiEntry and pi-session-transcript dependencies from all upper-layer observability modules', async () => {
    const targets = [
      '../lib/daemon/services/ticket-session-service.mts',
      '../lib/daemon/services/ticket-session-summary.mts',
      '../lib/daemon/execution/live-turn.mts',
      '../lib/daemon/services/ticket-chat-service.mts',
      '../lib/daemon/services/bot-agents/kernel.mts',
      '../lib/daemon/services/bot-agents/connectors/telegram.mts',
    ]
    for (const rel of targets) {
      const src = await readFile(join(HERE, rel), 'utf8')
      expect(src, rel).not.toContain('parsePiEntry')
      expect(src, rel).not.toContain('pi-session-transcript')
      expect(src, rel).not.toContain('piSessionFiles')
    }
    const summarySrc = await readFile(join(HERE, '../lib/daemon/services/ticket-session-summary.mts'), 'utf8')
    expect(summarySrc).toContain('canonical-log.mts')
    expect(summarySrc).not.toContain('readdir')
    expect(summarySrc).not.toContain('PI_CODING_AGENT_DIR')
  })

  it('ST-1: drives LiveTurns tail, live-run card, Transcript pagination, and session summary identically for Pi and ACP runs', async () => {
    const piExecutable = installFakePi(root)
    const scriptPath = join(root, 'pi-script.jsonl')
    const pushPi = (step: unknown) => appendFileSync(scriptPath, `${JSON.stringify(step)}\n`)

    const acpScript: FakeAgentScript = {
      sessionId: 'acp-obs-1',
      holdPrompt: true,
      prompt: [
        { update: thoughtChunk('Inspecting code') },
        { update: messageChunk('Running check') },
        { update: toolCall('tool-1', 'read', 'Read file', { path: 'README.md' }) },
        { update: toolUpdate('tool-1', 'in_progress', { content: [outputText('reading...')] }) },
        { update: toolUpdate('tool-1', 'completed', { content: [outputText('# Readme')] }) },
        { update: messageChunk('All verified.') },
      ],
    }
    let acpCallCount = 0
    const acpFake = fakeAgent(acpScript)
    const acpFakeSession = fakeAgent({ ...acpScript, sessionId: 'acp-obs-2', holdPrompt: false })

    let activeModel = 'scripted/worker'
    let activeReviewerModel = 'scripted/reviewer'
    const readConfig = () => normalizeWrenyardServiceConfig({
      workspace: { root: workspace },
      models: {
        default: { model: 'ok/default', reasoningEffort: 'low' },
        worker: { model: activeModel, reasoningEffort: 'low' },
        reviewer: { model: activeReviewerModel, reasoningEffort: 'low' },
      },
    }, { configDir: root }) as WrenyardServiceConfig

    const runtime = new AgentExecutor({
      readConfig,
      budget: await fixedBudget(),
      resolveExecutable: async () => piExecutable,
      resolveAcpClient: async client => client === 'fake'
        ? { id: 'fake', command: 'fake-acp', args: ['acp'], displayName: 'Fake ACP', source: 'custom' }
        : undefined,
      acpTransport: () => (++acpCallCount === 1 ? acpFake : acpFakeSession).transport(),
      env: { ...process.env, FAKE_PI_SCRIPT: scriptPath, FAKE_PI_SESSIONS: '1' },
    })
    cleanups.push(() => runtime.shutdown())

    const tickets = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    cleanups.push(() => tickets.stop())
    const rpc = new RpcRouter()
    const sessions = new TicketSessionService(workspace, tickets.engine.projects, runtime, readConfig)
    registerTicketHandlers(rpc, tickets, runtime, readConfig, undefined, sessions)

    const live = new LiveTurns()
    const unsub = runtime.subscribeAgentEvents(event => live.observe(event))
    cleanups.push(unsub)

    // 1) Pi run: live tail + live-run card + canonical transcript pagination + summary.
    const piEventsLog = join(root, 'pi-run', 'events.jsonl')
    const piHandle = await runtime.run({
      modelChain: [activeModel],
      cwd: workspace,
      prompt: 'Check README',
      streamLive: true,
      concurrency: { pool: 'compute', processWork: 'worker', budgetClass: 'worker' },
      retention: 'keep',
      meta: {
        runId: 'run-pi-1',
        workspace,
        owner: { kind: 'worker', ref: 'APP-1' },
        eventsLog: piEventsLog,
        resultFilePath: join(root, 'pi-run', 'result.json'),
      },
    })
    pushPi({ emit: { type: 'turn_start', timestamp: 1001 } })
    pushPi({ emit: { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Inspecting code' }, timestamp: 1002 } })
    pushPi({ emit: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Running check' }, timestamp: 1003 } })
    pushPi({ emit: { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: { path: 'README.md' }, timestamp: 1004 } })
    pushPi({ emit: { type: 'tool_execution_update', toolCallId: 'tool-1', toolName: 'read', partialResult: { content: 'reading...' }, timestamp: 1005 } })

    await expect.poll(() => live.tail('run-pi-1').some(e => e.type === 'tool_execution_update'), { timeout: 5_000 }).toBe(true)
    expect(live.liveRunCard('run-pi-1')).toMatchObject({
      kind: 'live-run',
      runId: 'run-pi-1',
      ticketKey: 'APP-1',
      actor: 'worker',
      status: 'running',
    })

    pushPi({ emit: { type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'read', result: { content: [{ type: 'text', text: '# Readme' }] }, isError: false, timestamp: 1006 } })
    pushPi({ emit: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'All verified.' }], stopReason: 'stop', timestamp: 1007 }, timestamp: 1007 } })
    pushPi({ emit: { type: 'turn_end', timestamp: 1008 } })
    pushPi({ emit: { type: 'agent_end', timestamp: 1009 } })
    pushPi({ exit: 0 })
    await piHandle.result

    expect(live.tail('run-pi-1')).toEqual([])
    expect(live.liveRunCard('run-pi-1')).toMatchObject({ kind: 'live-run', runId: 'run-pi-1', status: 'done' })

    // 2) ACP run: identical LiveTurns tail + live-run card + canonical transcript pagination + summary.
    activeModel = 'fake:test-model'
    const acpEventsLog = join(root, 'acp-run', 'events.jsonl')
    const acpHandle = await runtime.run({
      modelChain: [activeModel],
      cwd: workspace,
      prompt: 'Check README',
      streamLive: true,
      concurrency: { pool: 'compute', processWork: 'worker', budgetClass: 'worker' },
      retention: 'keep',
      meta: {
        runId: 'run-acp-1',
        workspace,
        owner: { kind: 'worker', ref: 'APP-1' },
        eventsLog: acpEventsLog,
        resultFilePath: join(root, 'acp-run', 'result.json'),
      },
    })
    await expect.poll(
      () => live.tail('run-acp-1').some(e => e.type === 'message_end' && (e.message as { role?: string })?.role === 'toolResult'),
      { timeout: 5_000 },
    ).toBe(true)

    const acpTail = live.tail('run-acp-1')
    expect(acpTail.every(e => e.provisional === true)).toBe(true)
    expect(live.liveRunCard('run-acp-1')).toMatchObject({
      kind: 'live-run',
      runId: 'run-acp-1',
      ticketKey: 'APP-1',
      actor: 'worker',
      status: 'running',
    })

    acpFake.agent.finishPrompt()
    await acpHandle.result
    expect(live.tail('run-acp-1')).toEqual([])
    expect(live.liveRunCard('run-acp-1')).toMatchObject({ kind: 'live-run', runId: 'run-acp-1', status: 'done' })

    // 3) Verify TicketSessionService Transcript pagination (single + multi-page forward/backward),
    // ticket live-run cards, and SessionToolCalls summary match for BOTH Pi and ACP sessions.
    const ticket = await rpc.invoke('ticket.create', { title: 'Dual driver parity' }) as TicketView
    await rpc.invoke('ticket.transition', { key: ticket.key, to: 'in_progress' })
    const summaryCounter = new SessionToolCalls(join(root, 'state'), 'ws')
    const piRef: TicketSessionRef = { sessionId: 'pi-s1', kind: 'manual', model: 'scripted/worker', status: 'completed', createdAt: '2026-12-25T10:00:00.000Z', updatedAt: '2026-12-25T10:01:00.000Z' }
    const acpRef: TicketSessionRef = { sessionId: 'acp-s1', kind: 'manual', model: 'fake:test-model', status: 'completed', createdAt: '2026-12-25T10:00:00.000Z', updatedAt: '2026-12-25T10:01:00.000Z' }
    const piStats = await summaryCounter.summarize(ticket.key, piRef, join(root, 'absent-pi'), piEventsLog)
    const acpStats = await summaryCounter.summarize(ticket.key, acpRef, join(root, 'absent-acp'), acpEventsLog)
    expect(piStats?.toolCalls).toBe(1)
    expect(acpStats?.toolCalls).toBe(1)
    expect(endedSessionElapsedMs(piRef, piStats?.elapsedMs)).toBe(60_000)
    expect(endedSessionElapsedMs(acpRef, acpStats?.elapsedMs)).toBe(60_000)

    const verifyTranscriptPagination = async (sessionId: string) => {
      const fwd = await rpc.invoke('ticket.session.events', { key: ticket.key, sessionId, direction: 'forward', view: 'transcript' }) as TicketSessionEventPage
      const bwd = await rpc.invoke('ticket.session.events', { key: ticket.key, sessionId, direction: 'backward', view: 'transcript' }) as TicketSessionEventPage
      expect(bwd.events).toEqual(fwd.events)
      expect(bwd.offsets).toEqual(fwd.offsets)
      expect(fwd.events.length).toBeGreaterThanOrEqual(4)
      expect(fwd.events.some(e => e.type === 'tool_execution_start' && e.toolCallId === 'tool-1')).toBe(true)
      expect(fwd.events.some(e => e.type === 'tool_execution_end' && e.toolCallId === 'tool-1')).toBe(true)
      expect(fwd.events.some(e => e.type === 'message_end' && (e.message as { role?: string })?.role === 'user')).toBe(true)

      // Walk forward in 2-event pages using nextCursor.
      const pagedForward: unknown[] = []
      let cursor = 0
      for (let i = 0; i < 20; i++) {
        const page = await rpc.invoke('ticket.session.events', { key: ticket.key, sessionId, direction: 'forward', view: 'transcript', cursor, limit: 2 }) as TicketSessionEventPage
        pagedForward.push(...page.events)
        if (!page.hasMore) break
        cursor = page.nextCursor
      }
      expect(pagedForward).toEqual(fwd.events)

      // Walk backward in 2-event pages using startCursor.
      const pagedBackward: unknown[] = []
      let backCursor: number | undefined
      for (let i = 0; i < 20; i++) {
        const page = await rpc.invoke('ticket.session.events', {
          key: ticket.key,
          sessionId,
          direction: 'backward',
          view: 'transcript',
          limit: 2,
          ...(backCursor !== undefined ? { cursor: backCursor } : {}),
        }) as TicketSessionEventPage
        pagedBackward.unshift(...page.events)
        if (page.atStart) break
        backCursor = page.startCursor
      }
      expect(pagedBackward).toEqual(fwd.events)
    }

    // Pi-backed ticket session (scripted fake Pi writes no piDir session file; transcript comes solely from canonical events.jsonl).
    activeReviewerModel = 'scripted/reviewer'
    const piSession = await rpc.invoke('ticket.session.start', { key: ticket.key, role: 'reviewer', focus: 'code', message: 'Check README' }) as TicketSessionRef
    await expect.poll(async () => (await sessions.list(ticket.key)).find(s => s.sessionId === piSession.sessionId)?.status, { timeout: 5_000 }).toBe('completed')
    await verifyTranscriptPagination(piSession.sessionId)

    // ACP-backed ticket session.
    activeReviewerModel = 'fake:test-model'
    const acpSession = await rpc.invoke('ticket.session.start', { key: ticket.key, role: 'reviewer', focus: 'code', message: 'Check README' }) as TicketSessionRef
    await expect.poll(async () => (await sessions.list(ticket.key)).find(s => s.sessionId === acpSession.sessionId)?.status, { timeout: 5_000 }).toBe('completed')
    await verifyTranscriptPagination(acpSession.sessionId)

    // TicketSessionService tracks live-run cards and canonical summaries for both Pi and ACP sessions on the ticket.
    expect(sessions.liveRunsForTicket(ticket.key)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'live-run', ticketKey: ticket.key, actor: 'reviewer', model: 'pi:scripted/reviewer', status: 'done', summary: 'All verified.' }),
      expect.objectContaining({ kind: 'live-run', ticketKey: ticket.key, actor: 'reviewer', model: 'fake:test-model', status: 'done', summary: 'All verified.' }),
    ]))
    const summaryList = await sessions.listSummary(ticket.key)
    expect(summaryList).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: piSession.sessionId, toolCalls: 1, elapsedMs: expect.any(Number) }),
      expect.objectContaining({ sessionId: acpSession.sessionId, toolCalls: 1, elapsedMs: expect.any(Number) }),
    ]))
  }, 20_000)

  it('ST-1: drives Web ticket Bot typing and live-run card state from standard AgentEvent broadcasts for both Pi and ACP', async () => {
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: root })
    const runtime = new AgentExecutor({ readConfig })
    cleanups.push(() => runtime.shutdown())
    const tickets = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    cleanups.push(() => tickets.stop())
    const rpc = new RpcRouter()
    registerTicketHandlers(rpc, tickets, runtime, readConfig)
    const ticket = await rpc.invoke('ticket.create', { title: 'Observe typing via AgentEvent' }) as TicketView
    const chat = tickets.chat!

    // Helper to broadcast canonical AgentEvent through runtime's standard event bus.
    const broadcast = (event: AgentEvent) => {
      (runtime as unknown as { broadcastAgentEvent(e: AgentEvent): void }).broadcastAgentEvent(event)
    }

    for (const driver of ['pi', 'acp'] as const) {
      const runId = `bot-turn-${driver}`
      broadcast(ev({ type: 'run.started', runId, attempt: 0, ts: 1000, driver, model: `${driver}:test/model`, owner: { kind: 'ticket-bot', ref: ticket.key } }))
      expect(chat.isTyping(ticket.key)).toBe(true)
      expect((await chat.list(ticket.key)).activeRuns).toEqual([
        expect.objectContaining({ botId: 'ticket-bot', status: 'typing' }),
      ])
      expect(chat.liveRunCard(runId)).toMatchObject({
        kind: 'live-run',
        runId,
        ticketKey: ticket.key,
        actor: 'ticket-bot',
        status: 'running',
      })

      broadcast(ev({ type: 'tool.started', runId, attempt: 0, ts: 1200, toolCallId: 'c1', toolName: 'ticket_inspect' }))
      expect(chat.isTyping(ticket.key)).toBe(true)
      expect((await rpc.invoke('ticket.chat.list', { key: ticket.key }))).toMatchObject({
        activeRuns: [expect.objectContaining({ botId: 'ticket-bot', status: 'typing', detail: '正在查看单据…' })],
      })
      expect(chat.liveRunCard(runId)).toMatchObject({ status: 'running', summary: expect.stringContaining('ticket_inspect') })

      broadcast(ev({ type: 'text.delta', runId, attempt: 0, ts: 1300, delta: 'Looks good.' }))
      expect((await chat.list(ticket.key)).activeRuns).toEqual([
        expect.objectContaining({ botId: 'ticket-bot', status: 'typing', detail: '正在输入…' }),
      ])

      broadcast(ev({ type: 'run.ended', runId, attempt: 0, ts: 1500, status: 'completed', finalText: 'Looks good.' }))
      expect(chat.isTyping(ticket.key)).toBe(false)
      expect((await chat.list(ticket.key)).activeRuns).toEqual([])
      expect(chat.liveRunCard(runId)).toMatchObject({ status: 'done', elapsedMs: 500 })
    }

    // Failure status also surfaces identically via AgentEvent.
    broadcast(ev({ type: 'run.started', runId: 'bot-turn-fail', attempt: 0, ts: 2000, driver: 'acp', model: 'acp:test/model', owner: { kind: 'ticket-bot', ref: ticket.key } }))
    broadcast(ev({ type: 'run.ended', runId: 'bot-turn-fail', attempt: 0, ts: 2300, status: 'failed', error: 'upstream error' }))
    expect(chat.isTyping(ticket.key)).toBe(false)
    expect((await chat.list(ticket.key)).activeRuns).toEqual([
      expect.objectContaining({ botId: 'ticket-bot', status: 'failed', error: 'upstream error' }),
    ])
    expect(chat.liveRunCard('bot-turn-fail')).toMatchObject({ status: 'failed', elapsedMs: 300 })
  })

  it('maps ticket-bot tool summaries and semantic actions safely and throttles rapid broadcasts', async () => {
    expect(ticketBotToolActivityDetail('bash', { summary: '运行单元测试', command: 'pnpm test' })).toBe('运行单元测试…')
    expect(ticketBotToolActivityDetail('bash', { toolSummary: '检查类型与构建...' })).toBe('检查类型与构建…')
    const syntheticHomePath = ['', 'Users', 'example', '.ssh', 'id_rsa'].join('/')
    expect(ticketBotToolActivityDetail('bash', { summary: `查看 ${syntheticHomePath}` })).toBe('正在执行命令…')
    expect(ticketBotToolActivityDetail('read', { summary: '读取 ~/Documents/secrets.env' })).toBe('正在阅读文档…')
    expect(ticketBotToolActivityDetail('bash', { summary: 'curl -H "Authorization: Bearer secret" https://api.example.com' })).toBe('正在执行命令…')
    expect(ticketBotToolActivityDetail('read', { summary: '查看 apps/daemon/lib/service.mts' })).toBe('正在阅读文档…')
    expect(ticketBotToolActivityDetail('bash', { summary: '{"command":"ls -la"}' })).toBe('正在执行命令…')
    expect(ticketBotToolActivityDetail('ticket_inspect')).toBe('正在查看单据…')
    expect(ticketBotToolActivityDetail('spec_read', { path: 'docs/specs/demo.md' })).toBe('正在阅读文档…')
    expect(ticketBotToolActivityDetail('read', { path: '/etc/hosts' })).toBe('正在阅读文档…')
    expect(ticketBotToolActivityDetail('grep', { pattern: 'secret' })).toBe('正在检索代码…')
    expect(ticketBotToolActivityDetail('find', { pattern: '*.ts' })).toBe('正在检索代码…')
    expect(ticketBotToolActivityDetail('glob', { pattern: '**/*.tsx' })).toBe('正在检索代码…')
    expect(ticketBotToolActivityDetail('bash', { command: 'pnpm check' })).toBe('正在执行命令…')
    expect(ticketBotToolActivityDetail('ticket_attachments_view', { id: 'a1' })).toBe('正在核验验收证据…')
    expect(ticketBotToolActivityDetail('evidence_view', { uri: 'state://evidence/x.png' })).toBe('正在核验验收证据…')
    expect(ticketBotToolActivityDetail('acceptance_verify')).toBe('正在核验验收证据…')
    expect(ticketBotToolActivityDetail('unknown_internal_rpc')).toBe('正在处理单据…')

    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: root })
    const runtime = new AgentExecutor({ readConfig })
    cleanups.push(() => runtime.shutdown())
    const tickets = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    cleanups.push(() => tickets.stop())
    const rpc = new RpcRouter()
    registerTicketHandlers(rpc, tickets, runtime, readConfig)
    const ticket = await rpc.invoke('ticket.create', { title: 'Throttle live bot activity' }) as TicketView
    const chat = tickets.chat!

    const boardEvents: string[] = []
    cleanups.push(getWrenyardEventBus().subscribe({
      handle(event) {
        if (event.kind === 'ticket.board_changed' && event.data?.key === ticket.key) {
          boardEvents.push(chat.isTyping(ticket.key) ? (event.data.key as string) : 'idle')
        }
      },
    }))
    const broadcast = (event: AgentEvent) => {
      (runtime as unknown as { broadcastAgentEvent(e: AgentEvent): void }).broadcastAgentEvent(event)
    }

    const flush = () => Promise.resolve().then(() => Promise.resolve())
    const runId = 'bot-turn-throttle'
    broadcast(ev({ type: 'run.started', runId, attempt: 0, ts: 10_000, driver: 'pi', model: 'pi:test/model', owner: { kind: 'ticket-bot', ref: ticket.key } }))
    await flush()
    expect(boardEvents).toHaveLength(1)

    // Leading detail change broadcasts immediately.
    broadcast(ev({ type: 'tool.started', runId, attempt: 0, ts: 10_010, toolCallId: 't1', toolName: 'ticket_inspect' }))
    await flush()
    expect(boardEvents).toHaveLength(2)
    expect((await chat.list(ticket.key)).activeRuns[0]?.detail).toBe('正在查看单据…')

    // Rapid follow-up changes within the throttle window update state immediately but coalesce into one trailing broadcast.
    vi.advanceTimersByTime(20)
    broadcast(ev({ type: 'tool.started', runId, attempt: 0, ts: 10_030, toolCallId: 't2', toolName: 'spec_read' }))
    vi.advanceTimersByTime(20)
    broadcast(ev({ type: 'tool.started', runId, attempt: 0, ts: 10_050, toolCallId: 't3', toolName: 'bash' }))
    vi.advanceTimersByTime(20)
    broadcast(ev({ type: 'tool.updated', runId, attempt: 0, ts: 10_070, toolCallId: 't3', args: { summary: '运行单测门禁' } }))
    // Partial output without a summary preserves the existing summary instead of downgrading.
    broadcast(ev({ type: 'tool.updated', runId, attempt: 0, ts: 10_080, toolCallId: 't3', partialOutput: 'running...' }))
    await flush()
    expect((await chat.list(ticket.key)).activeRuns[0]?.detail).toBe('运行单测门禁…')
    expect(boardEvents).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(250)
    await flush()
    expect(boardEvents).toHaveLength(3)

    // Whitespace-only text deltas do not switch away from the active tool phrase.
    broadcast(ev({ type: 'text.delta', runId, attempt: 0, ts: 10_400, delta: '  \n' }))
    await flush()
    expect((await chat.list(ticket.key)).activeRuns[0]?.detail).toBe('运行单测门禁…')
    expect(boardEvents).toHaveLength(3)

    // First non-empty text delta switches to typing and broadcasts once; subsequent deltas do not re-broadcast.
    await vi.advanceTimersByTimeAsync(300)
    broadcast(ev({ type: 'text.delta', runId, attempt: 0, ts: 10_700, delta: '已完成核查' }))
    await flush()
    expect((await chat.list(ticket.key)).activeRuns[0]?.detail).toBe('正在输入…')
    expect(boardEvents).toHaveLength(4)
    broadcast(ev({ type: 'text.delta', runId, attempt: 0, ts: 10_750, delta: '，准备交付。' }))
    await flush()
    expect(boardEvents).toHaveLength(4)

    broadcast(ev({ type: 'run.ended', runId, attempt: 0, ts: 10_900, status: 'completed', finalText: '已完成核查，准备交付。' }))
    await flush()
    expect((await chat.list(ticket.key)).activeRuns).toEqual([])
  })

  it('ST-1: maps canonical AgentEvent lifecycle to Telegram typing start/keepalive/stop identically for Pi and ACP', async () => {
    expect(telegramTypingSignalForAgentEvent(ev({ type: 'run.started', runId: 'r', attempt: 0, ts: 1 }))).toBe('start')
    expect(telegramTypingSignalForAgentEvent(ev({ type: 'text.delta', runId: 'r', attempt: 0, ts: 2, delta: 'hi' }))).toBe('keepalive')
    expect(telegramTypingSignalForAgentEvent(ev({ type: 'tool.started', runId: 'r', attempt: 0, ts: 3, toolCallId: 't1', toolName: 'read' }))).toBe('keepalive')
    expect(telegramTypingSignalForAgentEvent(ev({ type: 'run.ended', runId: 'r', attempt: 0, ts: 4, status: 'completed' }))).toBe('stop')

    // Spin up a minimal fake Telegram Bot API server to verify actual sendChatAction(typing) start/stop.
    const actions: Record<string, unknown>[] = []
    let nextUpdateId = 1
    const pendingUpdates: Record<string, unknown>[] = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const method = (req.url ?? '').split('/').at(-1) ?? ''
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {}
        if (method === 'getMe') {
          res.end(JSON.stringify({ ok: true, result: { id: 99, is_bot: true, username: 'helper_bot' } }))
        } else if (method === 'getUpdates') {
          const out = pendingUpdates.splice(0)
          res.end(JSON.stringify({ ok: true, result: out }))
        } else if (method === 'sendChatAction') {
          actions.push(body)
          res.end(JSON.stringify({ ok: true, result: true }))
        } else {
          res.end(JSON.stringify({ ok: true, result: { message_id: 42 } }))
        }
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))

    const workspaceBotsDir = join(workspace, 'bots')
    const configDir = join(root, 'config')
    const stateRoot = join(root, 'state')
    mkdirSync(workspaceBotsDir, { recursive: true })
    mkdirSync(configDir, { recursive: true })
    await createBotDirectory(join(workspaceBotsDir, 'helper'), { name: 'Helper', body: 'Assist.' }, true, {})
    const connectorsPath = join(configDir, 'connectors.json')
    writeFileSync(connectorsPath, JSON.stringify({
      version: 1,
      connectors: [{
        id: 'tg-main',
        platform: 'telegram',
        botId: 'helper',
        enabled: true,
        members: [{ id: '1001', displayName: 'Alice' }],
        credentials: { token: '123456:TESTTOKEN', apiBaseUrl: `http://127.0.0.1:${port}` },
      }],
    }))

    const agentListeners = new Set<AgentEventListener>()
    const emitCanonical = (event: AgentEvent) => {
      for (const listener of [...agentListeners]) listener(event)
    }

    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir })
    const runtime = new AgentExecutor({ readConfig })
    cleanups.push(() => runtime.shutdown())
    vi.spyOn(runtime, 'subscribe').mockImplementation(listener => {
      agentListeners.add(listener)
      return () => { agentListeners.delete(listener) }
    })

    let releaseTurn!: () => void
    let currentDriver: 'pi' | 'acp' = 'pi'
    vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
      const done = new Promise<void>(resolve => { releaseTurn = resolve })
      const startEvent = ev({
        type: 'run.started',
        runId: spec.meta.runId,
        attempt: 0,
        ts: Date.now(),
        driver: currentDriver,
        model: `${currentDriver}:stub/model`,
        owner: spec.meta.owner,
      })
      options?.onEvent?.(startEvent)
      emitCanonical(startEvent)
      return {
        runId: spec.meta.runId,
        pid: 0,
        model: `${currentDriver}:stub/model`,
        subscribe: () => () => {},
        cancel: async () => { releaseTurn() },
        result: (async () => {
          await done
          const textEvent = ev({ type: 'text.delta', runId: spec.meta.runId, attempt: 0, ts: Date.now(), delta: `ok-${currentDriver}` })
          const endEvent = ev({ type: 'run.ended', runId: spec.meta.runId, attempt: 0, ts: Date.now(), status: 'completed', finalText: `ok-${currentDriver}` })
          options?.onEvent?.(textEvent)
          emitCanonical(textEvent)
          options?.onEvent?.(endEvent)
          emitCanonical(endEvent)
          return {
            status: 'completed' as const,
            finalText: `ok-${currentDriver}`,
            exitCode: 0,
            model: `${currentDriver}:stub/model`,
            reasoningEffort: 'default' as const,
            outputStarted: true,
            timedOut: false,
            cancelled: false,
          }
        })(),
      }
    })

    const channels = new ChannelStore({ workspaceRoot: workspace, stateRoot })
    const rpc = new RpcRouter()
    registerProjectHandlers(rpc, { workspaceRoot: workspace })
    const kernel: BotAgentKernel = createBotAgentKernel({
      workspaceRoot: workspace,
      workspaceBotsDir,
      deviceBotsDir: join(configDir, 'bots'),
      stateDir: join(stateRoot, 'bots'),
      piRuntime: runtime,
      readConfig,
      rpc,
      channels,
      log: () => {},
    })
    const connectors: ConnectorManager = createConnectorManager({
      configPath: connectorsPath,
      stateDir: join(stateRoot, 'connectors'),
      platforms: { telegram: createTelegramConnectorFactory() },
      channels,
      wakeExternal: kernel.wakeExternal,
      log: () => {},
    })
    kernel.attachConnectors(connectors)
    await kernel.start()
    cleanups.push(async () => { await kernel.stop(); await connectors.stop() })

    for (const driver of ['pi', 'acp'] as const) {
      currentDriver = driver
      const beforeActions = actions.length
      pendingUpdates.push({
        update_id: nextUpdateId++,
        message: { message_id: nextUpdateId, from: { id: 1001, first_name: 'Alice' }, chat: { id: 1001, type: 'private' }, text: `hello ${driver}` },
      })
      await expect.poll(() => actions.length, { timeout: 5_000 }).toBeGreaterThan(beforeActions)
      expect(actions.at(-1)).toEqual({ chat_id: 1001, action: 'typing' })
      // Web channel activity also reports typing while the turn runs.
      const extChannels = (await channels.listExternalChannels()).filter(ch => ch.external?.connectorId === 'tg-main')
      expect(extChannels).toHaveLength(1)
      expect(kernel.channelActivity(extChannels[0]!.id)).toEqual([
        expect.objectContaining({ botId: 'helper', status: 'typing' }),
      ])
      releaseTurn()
      await expect.poll(() => kernel.channelActivity(extChannels[0]!.id), { timeout: 5_000 }).toEqual([])
      const afterStop = actions.length
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(actions.length).toBe(afterStop)
    }
  }, 20_000)
})
