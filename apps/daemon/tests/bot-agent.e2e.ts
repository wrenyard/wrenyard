// L3 half of bot-agent.spec.ts: these tests start real child processes (git, sh, ps). The in-process cases stay in
// bot-agent.spec.ts. docs/development.md describes the test tiers.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { WORKSPACE_SYNC_PATHS } from '../lib/daemon/services/workspace-sync.mts'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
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

  async function startBot(model: string, turnTimeoutMs?: number, pi?: string) {
    const root = mkdtempSync(join(tmpdir(), 'bot-sync-'))
    const stateRoot = join(root, 'state'), stateDir = join(stateRoot, 'bots')
    const projectDir = join(root, 'projects', 'reports')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'reports.wyproj'), JSON.stringify({ name: 'reports', description: 'Reports project', hosts: { [hostname()]: root } }))
    vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
    const pidFile = join(root, 'child.pid')
    const argvFile = join(root, 'pi-argv.jsonl')
    const readConfig = () => normalizeWrenyardServiceConfig({
      models: { reviewer: { model: 'ok/reports' }, default: { model, reasoningEffort: 'low' } }, router: { workerTimeoutMs: turnTimeoutMs },
    }, { configDir: root })
    const executable = pi ?? installFakePi(root)
    const budget = await fixedBudget()
    const runtime = new AgentExecutor({ readConfig, budget, resolveExecutable: async () => executable,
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
    return { channels, kernel, pidFile, argvFile, root, stateRoot, rpc, service }
  }

  async function startSync(model: string, turnTimeoutMs?: number, beforeSync?: (channels: ChannelStore) => void) {
    const bot = await startBot(model, turnTimeoutMs)
    const { channels, service, rpc } = bot
    const channel = (await channels.getChannelByRootProject('reports'))!
    beforeSync?.(channels)
    const story = await service.operations['ticket.create']({ title: 'Export report', type: 'story', project: 'reports' })
    const started = await rpc.invoke('ticket.transition', { key: story.key, to: 'in_progress' }) as TicketView
    const planner = started.sessions?.find(session => session.kind === 'planner' && session.status === 'queued') ?? started.sessions?.find(session => session.kind === 'planner')
    if (!planner) throw new Error(`No planner session for ${story.key}`)
    expect(started.sync_thread).toBeUndefined()
    return { ...bot, channel, story }
  }

  it('runs project file calls through the extension before native I/O and exposes changes to workspace sync', async () => {
    const { root, channels } = await startBot('fixture/files', undefined, fileURLToPath(new URL('./bot-workspace-pi.mjs', import.meta.url)))
    const channel = (await channels.getChannelByRootProject('reports'))!
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
    const agents = 'projects/reports/AGENTS.md', project = 'projects/reports/reports.wyproj'
    const rules = 'instructions/export.md', doc = 'docs/specs/export.md', report = 'docs/reports/export.md'
    const hidden = ['projects/other/AGENTS.md', 'instructions/global.md', 'AGENTS.md', 'MEMORY.md', 'tickets/private.md']
    const header = '---\nprojects: [reports]\n---\n'
    for (const dir of ['projects/other', 'instructions', 'docs/specs', 'docs/reports', 'tickets']) mkdirSync(join(root, dir), { recursive: true })
    for (const path of hidden) writeFileSync(join(root, path), 'Private')
    for (const path of [agents, rules, doc]) writeFileSync(join(root, path), header + 'Old')
    symlinkSync(join(root, 'projects/other'), join(root, 'projects/reports/link'), 'junction')
    git('init', '-q')
    git('add', '--', agents, project, rules, doc)
    const edit = (path: string, oldText = 'Old', newText = 'New') => ({ name: 'edit', input: { path, edits: [{ oldText, newText }] } })
    const write = (path: string) => ({ name: 'write', input: { path, content: header + 'New' } })
    const read = (path: string) => ({ name: 'read', input: { path } })
    const blocked = [...hidden, 'projects/reports/../other/AGENTS.md', 'projects/reports/link/AGENTS.md', join(root, agents)]
      .flatMap(path => [read(path), edit(path, 'Private'), write(path)])
    blocked.push(edit(rules, '[reports]', '[other]'))
    writeFileSync(join(root, 'calls.json'), JSON.stringify([
      { name: 'load_tools', input: { groups: ['docs_read', 'docs_write'] } }, { name: 'workspace_files_list', input: {} },
      read(agents), edit(agents), edit(project, 'Reports project', 'Updated project'), edit(rules), write(report), ...blocked,
    ]))
    await channels.postMessage({ channelId: channel.id, authorKind: 'user', authorId: 'user', text: 'Update export guidance' })
    await vi.waitFor(() => expect(existsSync(join(root, 'results.json'))).toBe(true), { timeout: 4000 })
    const [loaded, listed, original, ...results] = JSON.parse(readFileSync(join(root, 'results.json'), 'utf8'))
    expect(loaded.tools).toEqual(expect.arrayContaining(['workspace_files_list', 'read', 'edit', 'write']))
    expect(listed.files).toEqual([doc, rules, agents, project])
    expect(original).toBe(header + 'Old')
    expect(results.slice(4)).toEqual(blocked.map(() => ({ block: true, reason: expect.any(String) })))
    for (const path of hidden) expect(readFileSync(join(root, path), 'utf8')).toBe('Private')
    for (const path of [agents, rules, report]) expect(readFileSync(join(root, path), 'utf8')).toBe(header + 'New')
    expect(JSON.parse(readFileSync(join(root, project), 'utf8')).description).toBe('Updated project')
    const changes = git('status', '--porcelain=v1', '--untracked-files=all', '--', ...WORKSPACE_SYNC_PATHS).trimEnd().split('\n')
    expect(changes).toEqual(expect.arrayContaining([`AM ${agents}`, `AM ${project}`, `AM ${rules}`, `?? ${report}`]))
  })

  // Source: sync reliability audit, a turn failure is recorded on the Story without echoing to the project channel.
  it('records the model failure and retry instructions on the Story without posting to the project channel', async () => {
    const { channels, kernel, root, stateRoot, channel, rpc, story } = await startSync('fail-early/reports')
    await vi.waitFor(async () => {
      expect(await rpc.invoke('ticket.get', { key: story.key })).toMatchObject({
        sessions: [{ kind: 'planner', status: 'failed' }],
        comments: [{
          author: `planner:${story.key}`,
          body: expect.stringContaining('可退回未启动后重新开始进行以重试'),
        }],
      })
    }, { timeout: 4000 })
    expect(await rpc.invoke('ticket.get', { key: story.key })).toMatchObject({
      comments: [{ author: `planner:${story.key}`, body: expect.stringContaining('拆单失败') }],
    })
    expect(kernel.channelActivity(channel.id)).toEqual([])
    const reopenedStore = new ChannelStore({ workspaceRoot: root, stateRoot })
    expect((await channels.listMessages({ channelId: channel.id })).messages).toEqual([])
    expect((await reopenedStore.listMessages({ channelId: channel.id })).messages).toEqual([])
    expect(await rpc.invoke('ticket.tree', {})).toMatchObject({ roots: [{ key: story.key, syncing: false, syncIssue: 'failed' }] })
  })

  // Source: Unified Bot and Worker messaging spec, UBW_8a.
  it('starts both project and custom Bots with guarded native files and no workspace_doc_* tools', async () => {
    const { argvFile, root, kernel, channels, channel } = await startSync('fail-early/reports')
    await channels.postMessage({ channelId: channel.id, authorKind: 'user', authorId: 'user', text: 'Review exports' })
    const config = JSON.parse(readFileSync(join(root, 'bots', 'reports-bot', 'bot.json'), 'utf8'))
    expect(config.tools).toEqual({})
    const argv = await vi.waitFor(() => {
      const launches: string[][] = readFileSync(argvFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      const launch = launches.find(args => args.includes('fail-early/reports') && args.at(-1)?.includes('Review exports'))
      expect(launch).toBeDefined()
      return launch!
    }, { timeout: 4000 })
    expect(argv).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp', '--no-skills', '--no-context-files']))
    const extensions = argv.flatMap((arg, index) => arg === '--extension' ? [argv[index + 1]] : [])
    expect(extensions).toHaveLength(1)
    expect(extensions[0]).toMatch(/tools\.mjs$/)
    const names = argv[argv.indexOf('--tools') + 1].split(',')
    expect(names).toEqual(expect.arrayContaining(['ticket_show', 'message', 'memory', 'evidence_view', 'workspace_files_list', 'read', 'edit', 'write']))
    expect(names.filter(name => ['ls', 'find', 'grep', 'bash', 'session'].includes(name) || name.startsWith('workspace_doc_'))).toEqual([])
    // Source: Concise Bot replies spec, section 5.1.
    expect(argv[argv.indexOf('--system-prompt') + 1].endsWith(HUMAN_REPLY_GUIDANCE)).toBe(true)
    await kernel.create({ id: 'helper', name: 'Helper' })
    kernel.wake('helper', 'How is the export?')
    await vi.waitFor(() => {
      const launches: string[][] = readFileSync(argvFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      const dm = launches.find(args => args.at(-1)?.endsWith('[wake:user] How is the export?'))
      expect(dm).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp', '--no-skills', '--no-context-files']))
      const dmTools = dm![dm!.indexOf('--tools') + 1].split(',')
      expect(dmTools.filter((name: string) => ['ls', 'find', 'grep', 'bash', 'session'].includes(name) || name.startsWith('workspace_doc_'))).toEqual([])
      expect(dmTools).toEqual(expect.arrayContaining(['workspace_files_list', 'read', 'edit', 'write']))
      expect(dmTools).not.toContain('agent')
      expect(dm![dm!.indexOf('--system-prompt') + 1].endsWith(HUMAN_REPLY_GUIDANCE)).toBe(true)
    }, { timeout: 4000 })
  })

  // Source: silent planning, a failed planner settles on the board without posting system channel messages.
  it('reports a failed turn on the board without posting system messages to the channel', async () => {
    let postMessageSpy!: ReturnType<typeof vi.spyOn>
    let replyInThreadSpy!: ReturnType<typeof vi.spyOn>
    const { channels, channel, rpc, story } = await startSync('fail-early/reports', undefined, store => {
      postMessageSpy = vi.spyOn(store, 'postMessage')
      replyInThreadSpy = vi.spyOn(store, 'replyInThread')
    })
    await vi.waitFor(async () => {
      expect(await rpc.invoke('ticket.tree', {})).toMatchObject({ roots: [{ key: story.key, syncing: false, syncIssue: 'failed' }] })
    }, { timeout: 4000 })
    expect(postMessageSpy).not.toHaveBeenCalled()
    expect(replyInThreadSpy).not.toHaveBeenCalled()
    expect((await channels.listMessages({ channelId: channel.id })).messages).toEqual([])
  })

  // Source: sync reliability audit, the configured total deadline terminates a hung process group.
  it('terminates a hung planner and records the timeout on the Story without posting to the channel', async () => {
    const { channels, kernel, pidFile, channel, rpc, story } = await startSync('hang/reports', 800)
    expect(await waitFor(() => existsSync(pidFile))).toBe(true)
    const childPid = Number(readFileSync(pidFile, 'utf8'))
    await vi.waitFor(async () => {
      expect(await rpc.invoke('ticket.get', { key: story.key })).toMatchObject({
        sessions: [{ kind: 'planner', status: 'failed' }],
        comments: [{ author: `planner:${story.key}`, body: expect.stringContaining('拆单超时') }],
      })
    }, { timeout: 4000 })
    expect(await waitFor(() => !processAlive(childPid))).toBe(true)
    expect(kernel.channelActivity(channel.id)).toEqual([])
    expect((await channels.listMessages({ channelId: channel.id })).messages).toEqual([])
    expect(await rpc.invoke('ticket.tree', {})).toMatchObject({ roots: [{ key: story.key, syncing: false, syncIssue: 'timed_out' }] })
  })
})
