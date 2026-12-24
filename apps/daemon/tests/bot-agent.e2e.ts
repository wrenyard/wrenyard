// L3 half of bot-agent.spec.ts: these tests start real child processes (git, sh, ps). The in-process cases stay in
// bot-agent.spec.ts. docs/development.md describes the test tiers.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { ChannelTicketBridge } from '../lib/daemon/services/channel-ticket-bridge.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { installFakePi, processAlive, waitFor } from './fake-pi.ts'
import { fixedBudget } from './resource-fixtures.ts'
import { HUMAN_REPLY_GUIDANCE } from '../lib/daemon/services/bot-agents/human-replies.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'

describe('planner failures after Story transition', () => {
  let cleanup: (() => Promise<void>) | undefined

  afterEach(async () => {
    vi.useRealTimers()
    await cleanup?.()
    cleanup = undefined
    vi.unstubAllEnvs()
  })

  async function startSync(model: string, turnTimeoutMs?: number, beforeSync?: (channels: ChannelStore) => void) {
    const root = mkdtempSync(join(tmpdir(), 'bot-sync-'))
    const stateRoot = join(root, 'state'), stateDir = join(stateRoot, 'bots')
    const projectDir = join(root, 'projects', 'reports')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'reports.fmproj'), JSON.stringify({ name: 'reports', description: 'Reports project', hosts: { [hostname()]: root } }))
    vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
    const pidFile = join(root, 'child.pid')
    const argvFile = join(root, 'pi-argv.jsonl')
    const readConfig = () => normalizeWrenyardServiceConfig({
      models: { reviewer: { model: 'ok/reports' }, default: { model, reasoningEffort: 'low' } }, router: { workerTimeoutMs: turnTimeoutMs },
    }, { configDir: root })
    const executable = installFakePi(root)
    const budget = await fixedBudget()
    const runtime = new PiRuntimeService({ readConfig, budget, resolveExecutable: async () => executable,
      env: { ...process.env, FAKE_PI_CHILD_PID: pidFile, FAKE_PI_ARGV_LOG: argvFile } })
    const channels = new ChannelStore({ workspaceRoot: root, stateRoot })
    const bridge = new ChannelTicketBridge(root, channels, error => { throw error })
    const rpc = new RpcRouter()
    const kernel = createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir: join(root, 'bots'), deviceBotsDir: join(root, 'device'),
      stateDir, piRuntime: runtime, readConfig, rpc, channels,
      log: () => {} })
    const service = new TicketRouterService(root, readConfig, budget, runtime, bridge)
    cleanup = async () => {
      await kernel.stop()
      await service.stop()
      await runtime.shutdown()
      rmSync(root, { recursive: true, force: true })
    }
    registerTicketHandlers(rpc, service, runtime, readConfig)
    registerChannelHandlers(rpc, channels, bridge, kernel.channelActivity)
    registerProjectHandlers(rpc, { workspaceRoot: root })
    await channels.reconcileProjectChannels(['reports'])
    await kernel.ensureProjectBot('reports')
    await kernel.start()
    bridge.wakeOwner = kernel.wakeOwner
    bridge.botRunnable = kernel.runnable
    beforeSync?.(channels)
    const story = await service.operations['ticket.create']({ title: 'Export report', type: 'story', project: 'reports' })
    const started = await rpc.invoke('ticket.transition', { key: story.key, to: 'in_progress' }) as TicketView
    const planner = started.sessions?.find(session => session.kind === 'planner' && session.status === 'queued') ?? started.sessions?.find(session => session.kind === 'planner')
    if (!planner) throw new Error(`No planner session for ${story.key}`)
    const syncThread = started.sync_thread
    if (!syncThread) throw new Error(`No planner thread for ${story.key}`)
    const thread = { channelId: syncThread.channel_id, threadRootId: syncThread.thread_root_id }
    return { channels, kernel, pidFile, argvFile, root, stateRoot, thread, story, rpc }
  }

  // Source: sync reliability audit, a turn failure outlives the channel activity indicator.
  it('keeps the model failure and retry instructions in the original thread after activity expires', async () => {
    const { channels, kernel, root, stateRoot, thread, rpc, story } = await startSync('fail-early/reports')
    await vi.waitFor(async () => {
      expect((await channels.listThread(thread)).replies).toMatchObject([{
        authorKind: 'system', threadRootId: thread.threadRootId,
        text: expect.stringContaining('可退回未启动后重新开始进行以重试'),
      }])
    }, { timeout: 4000 })
    expect(kernel.channelActivity(thread.channelId, thread.threadRootId)).toEqual([])
    const reopenedStore = new ChannelStore({ workspaceRoot: root, stateRoot })
    expect((await reopenedStore.listThread(thread)).replies).toMatchObject([{ authorKind: 'system', text: expect.stringContaining('拆单失败') }])
    expect(await rpc.invoke('ticket.tree', {})).toMatchObject({ roots: [{ key: story.key, syncing: false, syncIssue: 'failed' }] })
  })

  // Source: Unified Bot and Worker messaging spec, UBW_8a.
  it('starts a newly provisioned project Bot with business tools only', async () => {
    const { argvFile, root, kernel, channels, thread } = await startSync('fail-early/reports')
    await channels.postMessage({ channelId: thread.channelId, authorKind: 'user', authorId: 'user', text: 'Review exports' })
    const config = JSON.parse(readFileSync(join(root, 'bots', 'reports-bot', 'bot.json'), 'utf8'))
    expect(config.tools).toEqual({})
    const argv = await vi.waitFor(() => {
      const launches: string[][] = readFileSync(argvFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      const launch = launches.find(args => args.includes('fail-early/reports') && !args.includes('--append-system-prompt'))
      expect(launch).toBeDefined()
      return launch!
    }, { timeout: 4000 })
    expect(argv).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp', '--no-skills', '--no-context-files']))
    const extensions = argv.flatMap((arg, index) => arg === '--extension' ? [argv[index + 1]] : [])
    expect(extensions).toHaveLength(2)
    expect(extensions.some(path => path.endsWith('.compaction.mjs'))).toBe(true)
    expect(extensions.some(path => path.endsWith('tools.mjs'))).toBe(true)
    const names = argv[argv.indexOf('--tools') + 1].split(',')
    expect(names).toEqual(expect.arrayContaining(['ticket_show', 'message', 'memory', 'evidence_view']))
    expect(names.filter(name => ['read', 'ls', 'find', 'grep', 'bash', 'write', 'edit', 'session'].includes(name))).toEqual([])
    // Source: Concise Bot replies spec, section 5.1.
    expect(argv[argv.indexOf('--system-prompt') + 1].endsWith(HUMAN_REPLY_GUIDANCE)).toBe(true)
    await kernel.create({ id: 'helper', name: 'Helper' })
    kernel.wake('helper', 'How is the export?')
    await vi.waitFor(() => {
      const launches: string[][] = readFileSync(argvFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      const dm = launches.find(args => args.at(-1)?.endsWith('[wake:user] How is the export?'))
      expect(dm).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp', '--no-skills', '--no-context-files']))
      const dmTools = dm![dm!.indexOf('--tools') + 1].split(',')
      expect(dmTools.filter((name: string) => ['read', 'ls', 'find', 'grep', 'bash', 'write', 'edit'].includes(name))).toEqual([])
      expect(dmTools).not.toContain('agent')
      expect(dm![dm!.indexOf('--system-prompt') + 1].endsWith(HUMAN_REPLY_GUIDANCE)).toBe(true)
    }, { timeout: 4000 })
  })

  // Source: sync reliability audit, the failure is reported before its notice reaches the thread.
  it('reports a failed turn while its failure notice is still being posted', async () => {
    let announcePosting!: () => void
    const posting = new Promise<void>(resolve => { announcePosting = resolve })
    let finishPosting!: () => void
    const posted = new Promise<void>(resolve => { finishPosting = resolve })
    const { rpc, story } = await startSync('fail-early/reports', undefined, channels => {
      const replyInThread = channels.replyInThread.bind(channels)
      vi.spyOn(channels, 'replyInThread').mockImplementation(async (...args) => {
        if (args[0].authorKind === 'system') { announcePosting(); await posted }
        return replyInThread(...args)
      })
    })
    try {
      await posting
      expect(await rpc.invoke('ticket.tree', {})).toMatchObject({ roots: [{ key: story.key, syncing: false, syncIssue: 'failed' }] })
    } finally {
      finishPosting()
    }
  })

  // Source: sync reliability audit, the configured total deadline terminates a hung process group.
  it('terminates a hung planner and posts the timeout in the sync thread', async () => {
    const { channels, kernel, pidFile, thread, rpc, story } = await startSync('hang/reports', 800)
    expect(await waitFor(() => existsSync(pidFile))).toBe(true)
    const childPid = Number(readFileSync(pidFile, 'utf8'))
    await vi.waitFor(async () => {
      expect((await channels.listThread(thread)).replies).toMatchObject([{
        authorKind: 'system', text: expect.stringContaining('拆单超时'),
      }])
    }, { timeout: 4000 })
    expect(await waitFor(() => !processAlive(childPid))).toBe(true)
    expect(kernel.channelActivity(thread.channelId, thread.threadRootId)).toEqual([])
    expect(await rpc.invoke('ticket.tree', {})).toMatchObject({ roots: [{ key: story.key, syncing: false, syncIssue: 'timed_out' }] })
  })
})
