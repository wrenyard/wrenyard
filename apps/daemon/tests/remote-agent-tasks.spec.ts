// Source: Bot Harness permissions and connectors spec, sections 5.4 and 13.4 G.
import type { ChannelMessage } from '@wrenyard/protocol/channel'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveRoleModel } from '../lib/config/endpoint.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { AgentExecutor, type AgentRunOutcome, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { buildPiArgs } from '../lib/daemon/execution/drivers/pi/pi-args.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import {
  registerRemoteAgentTaskCalls,
  REMOTE_POLL_INTERVAL_MS,
  REMOTE_POLL_MAX_BACKOFF_MS,
  REMOTE_TASK_METHODS,
  remotePollDelayMs,
  selectTaskDevice,
} from '../lib/daemon/services/bot-agents/remote-agent-tasks.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { meshFor, type MeshRuntime } from '../lib/mesh/index.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { startWebServer } from '../lib/server/web-server.mts'

const token = 'synthetic-shared-token-for-remote-agent-tasks'
const gatewayOrigin = 'https://gateway.example.org'
const poll = { interval: 10, timeout: 3_000 }
const ids = {
  a: '11111111-1111-4111-8111-111111111111',
  b: '22222222-2222-4222-8222-222222222222',
  c: '33333333-3333-4333-8333-333333333333',
}
const acknowledgement = 'I will look into it and report back.'
const findings = 'Retry ceiling is 4 in transport.ts:28.'
const summary = 'Transport retries up to four times.'
const current = (spec: AgentRunSpec) => spec.prompt.split('\nCurrent message: ').at(-1)!

const ports = new Map<string, string>()
const cleanup: Array<() => Promise<void>> = []
let root: string
let workspaceDir: string
let checkoutAlpha: string
let checkoutBeta: string
let checkoutSharedA: string
let checkoutSharedB: string
let clock: ReturnType<typeof createVirtualClock>

function createVirtualClock(initial = Date.now()) {
  let time = initial
  const pending: Array<{ at: number; ms: number; resolve: () => void; cleanup: () => void }> = []
  const waits: number[] = []
  return {
    now: () => time,
    waits,
    pendingCount: () => pending.length,
    wait(ms: number, signal: AbortSignal): Promise<void> {
      if (signal.aborted || ms <= 0) return Promise.resolve()
      waits.push(ms)
      return new Promise(resolve => {
        const entry = {
          at: time + ms,
          ms,
          resolve,
          cleanup: () => { signal.removeEventListener('abort', onAbort) },
        }
        const onAbort = () => {
          const index = pending.indexOf(entry)
          if (index >= 0) pending.splice(index, 1)
          resolve()
        }
        pending.push(entry)
        signal.addEventListener('abort', onAbort, { once: true })
      })
    },
    advance(ms: number) {
      time += ms
      const due = pending.filter(entry => entry.at <= time).sort((a, b) => a.at - b.at)
      for (const entry of due) {
        const index = pending.indexOf(entry)
        if (index >= 0) pending.splice(index, 1)
        entry.cleanup()
        entry.resolve()
      }
    },
  }
}

async function callTool(spec: AgentRunSpec, name: string, args: object, id = name) {
  const result = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL, {
    method: 'POST',
    headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id, name, arguments: JSON.stringify(args) }),
  })
  return { status: result.status, text: await result.text() }
}

interface NodeHarnessOptions {
  name: 'a' | 'b'
  envName: string
  hostname: string
  model: string
  workerTimeoutMs?: number
  agentTasks?: boolean
  gateway?: boolean
  seed?: boolean
  lan?: boolean
  respond?: (spec: AgentRunSpec) => string | Promise<string>
}

async function startNode(opts: NodeHarnessOptions) {
  const nodeId = ids[opts.name]
  const stateRoot = join(root, `state-${opts.name}`)
  const stateDir = join(stateRoot, 'bots')
  let currentEnvName = opts.envName
  let acceptsAgentTasks = opts.agentTasks
  let workerTimeoutMs = opts.workerTimeoutMs ?? 60_000
  const readConfig = () => normalizeWrenyardServiceConfig({
    workspace: { root: workspaceDir },
    envName: currentEnvName,
    models: { bots: { model: opts.model, reasoningEffort: 'default' } },
    router: { workerTimeoutMs },
    web: opts.gateway ? { cfAccess: { teamDomain: 'example.cloudflareaccess.com', aud: 'web-app' } } : {},
    nodes: {
      meshToken: token,
      lan: { enabled: opts.lan ?? false },
      ...(opts.gateway && { publicUrl: gatewayOrigin }),
      seeds: opts.seed ? [gatewayOrigin] : [],
      ...(acceptsAgentTasks !== undefined && { agentTasks: acceptsAgentTasks }),
    },
  }, { configDir: root })

  const initialConfig = readConfig()
  if (initialConfig.nodes?.mesh) initialConfig.nodes.mesh.lan.port = 0
  const mesh: MeshRuntime = meshFor(initialConfig.nodes, {
    nodeId,
    stateRoot,
    web: initialConfig.web,
    envName: () => currentEnvName,
    version: '2.0.0',
    now: clock.now,
    log: () => {},
    interfaces: () => [{ address: '127.0.0.1', netmask: '255.0.0.0' }],
    reach: origin => ports.get(origin) ?? 'http://127.0.0.1:9',
  })!

  const runtime = new AgentExecutor({ readConfig })
  const launches: Array<{ spec: AgentRunSpec; model: string }> = []
  const background = new Map<string, (outcome?: Partial<AgentRunOutcome>, text?: string) => void>()
  let respond: (spec: AgentRunSpec) => string | Promise<string> = opts.respond ?? (async () => 'ok')

  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    const firstCandidate = spec.modelChain[0]
    const selectedModel = (typeof firstCandidate === 'string' ? firstCandidate : firstCandidate?.model) ?? resolveRoleModel(readConfig(), 'default').model
    launches.push({ spec, model: selectedModel })
    const emit = (text: string) => options?.onEvent?.({
      type: 'turn.finished',
      runId: spec.meta.runId,
      attempt: 0,
      ts: Date.now(),
      finalText: text,
    })
    const successful: AgentRunOutcome = {
      status: 'completed', finalText: '', model: selectedModel, exitCode: 0, outputStarted: true, timedOut: false,
      cancelled: false, reasoningEffort: 'default',
    }
    const result = spec.meta.owner?.kind === 'bot-task'
      ? new Promise<AgentRunOutcome>(resolve => {
          background.set(spec.meta.runId, (outcome = {}, text = findings) => {
            const ok = !outcome.exitCode && !outcome.cancelled && !outcome.timedOut
            if (ok) emit(text)
            resolve({ ...successful, status: outcome.cancelled ? 'cancelled' : outcome.timedOut ? 'timed_out' : outcome.exitCode ? 'failed' : 'completed', finalText: ok ? text : '', ...outcome })
          })
        })
      : Promise.resolve(respond(spec)).then(text => { emit(text); return { ...successful, finalText: text } })
    return {
      runId: spec.meta.runId,
      pid: 0,
      model: selectedModel,
      subscribe: () => () => {},
      result,
      cancel: async cancelReason => { background.get(spec.meta.runId)?.({ cancelled: true, cancelReason }) },
    }
  })
  vi.spyOn(runtime, 'cancel').mockImplementation(async (id, cancelReason) => { background.get(id)?.({ cancelled: true, cancelReason }) })
  vi.spyOn(runtime, 'interrupt').mockImplementation(async id => { background.get(id)?.({ cancelled: true, cancelReason: 'shutdown' }) })

  const channels = new ChannelStore({ workspaceRoot: workspaceDir, stateRoot })
  const rpc = new RpcRouter()
  registerChannelHandlers(rpc, channels)
  registerProjectHandlers(rpc, { workspaceRoot: workspaceDir }, new ProjectManager({ workspaceRoot: workspaceDir, hostname: opts.hostname }))

  let kernel!: BotAgentKernel
  const startKernel = async () => {
    kernel = createBotAgentKernel({
      workspaceRoot: workspaceDir,
      stateDir,
      workspaceBotsDir: join(workspaceDir, 'bots'),
      deviceBotsDir: join(stateRoot, 'device'),
      channels,
      rpc,
      piRuntime: runtime,
      nodeId,
      mesh,
      now: clock.now,
      wait: clock.wait,
      readConfig,
      log: () => {},
    })
    registerAgentHandlers(rpc, { kernel })
    await kernel.start()
  }
  await startKernel()
  registerRemoteAgentTaskCalls(mesh.calls, () => kernel.remoteTasks)

  const server = await startWebServer({
    web: initialConfig.web,
    mesh,
    nodeId,
    envName: currentEnvName,
    workspace: () => workspaceDir,
    ipcPath: join(stateRoot, 'unused.sock'),
    warn: error => { throw error },
  })
  if (opts.gateway) ports.set(gatewayOrigin, server.status.url!)
  mesh.start(server.status)

  let closed = false
  async function stop() {
    if (closed) return
    closed = true
    await kernel.stop()
    await mesh.close()
    await server.close()
    await runtime.shutdown()
  }
  cleanup.push(stop)

  return {
    nodeId,
    stateDir,
    mesh,
    rpc,
    channels,
    get kernel() { return kernel },
    launches,
    background,
    taskRuns: () => launches.filter(entry => entry.spec.meta.owner?.kind === 'bot-task'),
    botTurns: () => launches.filter(entry => entry.spec.meta.owner?.kind === 'bot-wake'),
    setRespond: (fn: (spec: AgentRunSpec) => string | Promise<string>) => { respond = fn },
    setAcceptsAgentTasks: (value: boolean | undefined) => { acceptsAgentTasks = value },
    setWorkerTimeoutMs: (value: number) => { workerTimeoutMs = value },
    rename: (next: string) => {
      currentEnvName = next
      mesh.publish({})
    },
    restartKernel: async () => {
      await kernel.stop()
      await startKernel()
    },
    state: async () => JSON.parse(await readFile(join(stateDir, 'kernel.json'), 'utf8')),
    stop,
  }
}

type TestNode = Awaited<ReturnType<typeof startNode>>

async function openThread(node: TestNode, channelId?: string) {
  channelId ??= (await node.channels.createChannel({ name: 'Planning', ownerBotId: 'helper' })).id
  const parent = await node.channels.postMessage({ channelId, text: 'Investigations', authorKind: 'system', authorId: 'system' })
  const threadRootId = parent.id
  return {
    channelId,
    threadRootId,
    send: (text: string) => node.rpc.invoke('channel.thread.reply', { channelId, threadRootId, text, authorKind: 'user', authorId: 'local' }),
    replies: async () => (await node.rpc.invoke('channel.thread.list', { channelId, threadRootId }) as { replies: ChannelMessage[] }).replies
      .filter(message => message.authorKind === 'bot')
      .map(message => message.text),
  }
}

async function connectGateway(gateway: TestNode, peer: TestNode) {
  await expect.poll(() => gateway.mesh.gateway?.online(peer.nodeId), poll).toBe(true)
  await expect.poll(() => gateway.mesh.directory.entries().some(entry => entry.nodeId === peer.nodeId), poll).toBe(true)
}

async function introduceLan(a: TestNode, b: TestNode) {
  a.mesh.directory.merge([{ ...b.mesh.directory.self(), ageMs: 0 }])
  b.mesh.directory.merge([{ ...a.mesh.directory.self(), ageMs: 0 }])
  await expect.poll(() => a.mesh.lan?.online(b.nodeId), poll).toBe(true)
}

beforeEach(async () => {
  clock = createVirtualClock()
  root = await mkdtemp(join(tmpdir(), 'wy-remote-agent-tasks-'))
  workspaceDir = join(root, 'workspace')
  checkoutAlpha = join(root, 'checkout-alpha')
  checkoutBeta = join(root, 'checkout-beta')
  checkoutSharedA = join(root, 'checkout-shared-a')
  checkoutSharedB = join(root, 'checkout-shared-b')
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'global-state')); vi.stubEnv('WRENYARD_CONFIG_HOME', join(root, 'config'))
  vi.stubEnv('WRENYARD_WEB_PORT', '0')
  await Promise.all([
    mkdir(join(workspaceDir, 'projects', 'alpha'), { recursive: true }),
    mkdir(join(workspaceDir, 'projects', 'beta'), { recursive: true }),
    mkdir(join(workspaceDir, 'projects', 'shared'), { recursive: true }),
    mkdir(join(workspaceDir, 'projects', 'orphan'), { recursive: true }),
    mkdir(join(workspaceDir, 'bots'), { recursive: true }),
    mkdir(checkoutAlpha),
    mkdir(checkoutBeta),
    mkdir(checkoutSharedA),
    mkdir(checkoutSharedB),
  ])
  await Promise.all([
    writeFile(join(workspaceDir, 'projects', 'alpha', 'alpha.wyproj'), JSON.stringify({
      name: 'alpha', description: 'Alpha service', hosts: { 'node-a': checkoutAlpha },
    })),
    writeFile(join(workspaceDir, 'projects', 'beta', 'beta.wyproj'), JSON.stringify({
      name: 'beta', description: 'Beta service', hosts: { 'NODE-B.local': checkoutBeta },
    })),
    writeFile(join(workspaceDir, 'projects', 'shared', 'shared.wyproj'), JSON.stringify({
      name: 'shared', description: 'Shared service', hosts: { 'node-a': checkoutSharedA, 'node-b': checkoutSharedB },
    })),
    writeFile(join(workspaceDir, 'projects', 'orphan', 'orphan.wyproj'), JSON.stringify({
      name: 'orphan', description: 'Orphan service', hosts: { 'ghost-box': '/nonexistent' },
    })),
    createBotDirectory(join(workspaceDir, 'bots', 'helper'), { name: 'Helper', body: '' }, false, { agent: true }),
  ])
  invalidateProjectCache()
})

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  ports.clear()
  invalidateProjectCache()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

describe('Device selection and configuration rules', () => {
  it('validates nodes.agentTasks in service config normalization', () => {
    expect(normalizeWrenyardServiceConfig({ nodes: { meshToken: token } }, { configDir: root }).nodes?.agentTasks).toBeUndefined()
    expect(normalizeWrenyardServiceConfig({ nodes: { meshToken: token, agentTasks: false } }, { configDir: root }).nodes?.agentTasks).toBe(false)
    expect(normalizeWrenyardServiceConfig({ nodes: { meshToken: token, agentTasks: true } }, { configDir: root }).nodes?.agentTasks).toBe(true)
    expect(() => normalizeWrenyardServiceConfig({ nodes: { meshToken: token, agentTasks: 'no' } }, { configDir: root })).toThrow('Invalid nodes.agentTasks')
  })

  it('backs off remote polling from 5s up to 30s on consecutive failures', () => {
    expect(remotePollDelayMs(0)).toBe(REMOTE_POLL_INTERVAL_MS)
    expect(remotePollDelayMs(1)).toBe(10_000)
    expect(remotePollDelayMs(2)).toBe(20_000)
    expect(remotePollDelayMs(3)).toBe(REMOTE_POLL_MAX_BACKOFF_MS)
    expect(remotePollDelayMs(6)).toBe(REMOTE_POLL_MAX_BACKOFF_MS)
  })

  it('explains duplicate names, multiple project holders and unknown devices without guessing', () => {
    const devices = [
      { nodeId: ids.a, envName: 'desk' },
      { nodeId: ids.b, envName: 'studio' },
      { nodeId: ids.c, envName: 'studio' },
    ]
    expect(selectTaskDevice({ node: 'studio', localNodeId: ids.a, localEnvName: 'desk', devices })).toEqual({
      ok: false,
      candidates: [devices[1], devices[2]],
      reason: expect.stringContaining(ids.b),
    })
    expect(selectTaskDevice({ node: 'studio', localNodeId: ids.a, localEnvName: 'desk', devices })).toMatchObject({
      ok: false,
      reason: expect.stringContaining(ids.c),
    })
    expect(selectTaskDevice({ node: 'unknown', localNodeId: ids.a, localEnvName: 'desk', devices })).toMatchObject({
      ok: false,
      reason: 'Device "unknown" was not found.',
    })
    const missingId = '44444444-4444-4444-8444-444444444444'
    expect(selectTaskDevice({ node: missingId, localNodeId: ids.a, localEnvName: 'desk', devices })).toMatchObject({
      ok: false,
      reason: `Device "${missingId}" was not found.`,
    })
    expect(selectTaskDevice({ node: ids.b, localNodeId: ids.a, localEnvName: 'desk', devices })).toEqual({
      ok: true,
      nodeId: ids.b,
      envName: 'studio',
      local: false,
    })
    expect(selectTaskDevice({
      project: 'beta', localNodeId: ids.a, localEnvName: 'desk', projectRegistered: true,
      projectHosts: { 'studio.local': '/beta' }, devices,
    })).toEqual({
      ok: false,
      candidates: [devices[1], devices[2]],
      reason: expect.stringContaining('Multiple devices hold project "beta"'),
    })
  })
})

describe('ST-1: Device selection across in-process nodes', () => {
  it('selects by project with hostname normalization, prefers local when present, honors explicit name, and lists candidates on duplicate names', async () => {
    const a = await startNode({ name: 'a', envName: 'node-a', hostname: 'node-a', model: 'fixture/node-a-bot', gateway: true })
    const b = await startNode({ name: 'b', envName: 'node-b', hostname: 'node-b', model: 'fixture/node-b-bot', seed: true })
    await connectGateway(a, b)

    const toolResponses: Record<string, { status: number; text: string }> = {}
    a.setRespond(async spec => {
      if (current(spec).startsWith('[wake:agent-task ')) return `${summary} (${current(spec).split('\n')[0]})`
      await callTool(spec, 'load_tools', { groups: ['agent'] })
      if (current(spec).includes('check-beta')) {
        toolResponses.beta = await callTool(spec, 'agent', { op: 'start', task: 'Inspect beta retries', project: 'beta' }, 'call-beta')
        return acknowledgement
      }
      if (current(spec).includes('check-shared-local')) {
        toolResponses.sharedLocal = await callTool(spec, 'agent', { op: 'start', task: 'Inspect shared locally', project: 'shared' }, 'call-shared-local')
        return acknowledgement
      }
      if (current(spec).includes('check-shared-remote')) {
        toolResponses.sharedRemote = await callTool(spec, 'agent', { op: 'start', task: 'Inspect shared on B', project: 'shared', node: 'node-b' }, 'call-shared-remote')
        return acknowledgement
      }
      if (current(spec).includes('check-workspace-by-id')) {
        toolResponses.workspaceById = await callTool(spec, 'agent', { op: 'start', task: 'Inspect workspace on B', node: ids.b }, 'call-workspace-by-id')
        return acknowledgement
      }
      if (current(spec).includes('check-remote-missing-project')) {
        toolResponses.remoteMissingProject = await callTool(spec, 'agent', { op: 'start', task: 'Inspect alpha on B', project: 'alpha', node: 'node-b' }, 'call-remote-missing-project')
        return toolResponses.remoteMissingProject.text
      }
      if (current(spec).includes('check-missing-node')) {
        toolResponses.missingNode = await callTool(spec, 'agent', { op: 'start', task: 'Inspect unknown', node: 'no-such-node' }, 'call-missing-node')
        return toolResponses.missingNode.text
      }
      if (current(spec).includes('check-orphan-project')) {
        toolResponses.orphan = await callTool(spec, 'agent', { op: 'start', task: 'Inspect orphan', project: 'orphan' }, 'call-orphan')
        return toolResponses.orphan.text
      }
      if (current(spec).includes('check-duplicate')) {
        toolResponses.duplicate = await callTool(spec, 'agent', { op: 'start', task: 'Inspect duplicate', node: 'node-b' }, 'call-duplicate')
        return toolResponses.duplicate.text
      }
      return 'done'
    })

    const thread = await openThread(a)

    // 1. Project exists only on B (matched via NODE-B.local -> node-b normalization).
    await thread.send('check-beta')
    await expect.poll(thread.replies, poll).toEqual([acknowledgement])
    expect(toolResponses.beta.status).toBe(200)
    const betaStart = JSON.parse(toolResponses.beta.text) as { taskId: string; nodeId: string }
    expect(betaStart).toEqual({ taskId: expect.stringMatching(/^task-/), nodeId: ids.b })
    await expect.poll(() => b.taskRuns().length, poll).toBe(1)
    expect(a.taskRuns()).toHaveLength(0)
    expect(b.botTurns()).toHaveLength(0)

    // Target uses its own checkout directory and its own model configuration, with no bot credentials.
    const remoteRun = b.taskRuns()[0]
    expect(remoteRun.model).toBe('pi:fixture/node-b-bot')
    expect(remoteRun.spec).toMatchObject({ cwd: checkoutBeta, prompt: 'Inspect beta retries' })
    expect(remoteRun.spec).not.toHaveProperty('role')
    expect(remoteRun.spec.tools?.customTools).toBeUndefined()
    expect(remoteRun.spec.env).toBeUndefined()
    expect(buildPiArgs({ spec: remoteRun.spec, candidate: { model: remoteRun.model, reasoningEffort: 'default' }, prompt: remoteRun.spec.prompt, systemPrompt: remoteRun.spec.systemPrompt, sessionDir: remoteRun.spec.session?.storageDir }))
      .toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp', '--no-context-files', '--no-skills']))

    // Status payload returns only status and conclusion text, never local checkout paths or model config.
    b.background.get(remoteRun.spec.meta.runId)!()
    await expect.poll(async () => (await b.state()).remoteTasks[betaStart.taskId]?.status, poll).toBe('completed')
    const statusProbe = await a.mesh.calls.call(ids.b, REMOTE_TASK_METHODS.status, { taskId: betaStart.taskId })
    expect(statusProbe).toEqual({
      ok: true,
      result: { ok: true, taskId: betaStart.taskId, status: 'completed', conclusion: findings },
    })

    // Advance 5s poll interval -> conclusion arrives in A's original thread.
    await expect.poll(() => clock.pendingCount(), poll).toBe(1)
    clock.advance(REMOTE_POLL_INTERVAL_MS)
    await expect.poll(thread.replies, poll).toEqual([acknowledgement, `${summary} ([wake:agent-task ${betaStart.taskId} completed])`])
    expect(b.botTurns()).toHaveLength(0)

    // 2. Shared project with no explicit node prefers local checkout on A.
    await thread.send('check-shared-local')
    await expect.poll(() => a.taskRuns().length, poll).toBe(1)
    await expect.poll(() => toolResponses.sharedLocal, poll).toBeDefined()
    expect(JSON.parse(toolResponses.sharedLocal.text)).toMatchObject({ nodeId: ids.a })
    expect(a.taskRuns()[0].spec.cwd).toBe(checkoutSharedA)
    expect(a.taskRuns()[0].model).toBe('pi:fixture/node-a-bot')
    a.background.get(a.taskRuns()[0].spec.meta.runId)!()
    await expect.poll(async () => (await thread.replies()).length, poll).toBe(4)

    // 3. Explicit device name overrides local checkout and dispatches to B.
    await thread.send('check-shared-remote')
    await expect.poll(() => b.taskRuns().length, poll).toBe(2)
    await expect.poll(() => toolResponses.sharedRemote, poll).toBeDefined()
    const sharedRemote = JSON.parse(toolResponses.sharedRemote.text) as { taskId: string; nodeId: string }
    expect(sharedRemote.nodeId).toBe(ids.b)
    expect(b.taskRuns()[1].spec.cwd).toBe(checkoutSharedB)
    b.background.get(b.taskRuns()[1].spec.meta.runId)!()
    await expect.poll(async () => (await b.state()).remoteTasks[sharedRemote.taskId]?.status, poll).toBe('completed')
    await expect.poll(() => clock.pendingCount(), poll).toBe(1)
    clock.advance(REMOTE_POLL_INTERVAL_MS)
    await expect.poll(async () => (await thread.replies()).length, poll).toBe(6)

    // 3b. Explicit nodeId without project runs in B's workspace root; missing project on B returns a clear refusal.
    await thread.send('check-workspace-by-id')
    await expect.poll(() => b.taskRuns().length, poll).toBe(3)
    await expect.poll(() => toolResponses.workspaceById, poll).toBeDefined()
    const workspaceRun = JSON.parse(toolResponses.workspaceById.text) as { taskId: string; nodeId: string }
    expect(workspaceRun.nodeId).toBe(ids.b)
    expect(b.taskRuns()[2].spec.cwd).toBe(workspaceDir)
    b.background.get(b.taskRuns()[2].spec.meta.runId)!()
    await expect.poll(async () => (await b.state()).remoteTasks[workspaceRun.taskId]?.status, poll).toBe('completed')
    await expect.poll(() => clock.pendingCount(), poll).toBe(1)
    clock.advance(REMOTE_POLL_INTERVAL_MS)
    await expect.poll(async () => (await thread.replies()).length, poll).toBe(8)

    await thread.send('check-remote-missing-project')
    await expect.poll(() => toolResponses.remoteMissingProject, poll).toBeDefined()
    expect(toolResponses.remoteMissingProject.status).toBe(400)
    expect(toolResponses.remoteMissingProject.text).toContain('alpha')
    expect(b.taskRuns()).toHaveLength(3)

    // 4. Unknown device and unmatched project hosts explain the cause without guessing.
    await thread.send('check-missing-node')
    await expect.poll(() => toolResponses.missingNode, poll).toEqual({ status: 400, text: 'Device "no-such-node" was not found.' })

    await thread.send('check-orphan-project')
    await expect.poll(() => toolResponses.orphan, poll).toBeDefined()
    expect(toolResponses.orphan.status).toBe(400)
    expect(toolResponses.orphan.text).toContain('orphan')
    expect(toolResponses.orphan.text).toContain('ghost-box')

    // 5. Duplicate device name refuses to guess and returns both candidates.
    a.mesh.directory.merge([{
      nodeId: ids.c, envName: 'node-b', version: '2.0.0', revision: clock.now() + 10, lanUrls: [], ageMs: 0,
    }])
    await thread.send('check-duplicate')
    await expect.poll(() => toolResponses.duplicate, poll).toBeDefined()
    expect(toolResponses.duplicate.status).toBe(400)
    expect(toolResponses.duplicate.text).toContain(`node-b (${ids.b})`)
    expect(toolResponses.duplicate.text).toContain(`node-b (${ids.c})`)
    expect(b.taskRuns()).toHaveLength(3)
  })
})

describe('ST-2: Idempotent start, rename resilience and initiator restart recovery', () => {
  it('runs a duplicated start once, survives a target rename and initiator restart, and delivers one summary to the original thread', async () => {
    const a = await startNode({ name: 'a', envName: 'node-a', hostname: 'node-a', model: 'fixture/node-a-bot', lan: true })
    const b = await startNode({ name: 'b', envName: 'node-b', hostname: 'node-b', model: 'fixture/node-b-bot', lan: true })
    await introduceLan(a, b)

    let taskId = ''
    const respondOnA = async (spec: AgentRunSpec) => {
      if (current(spec).startsWith('[wake:agent-task ')) return summary
      await callTool(spec, 'load_tools', { groups: ['agent'] })
      const res = await callTool(spec, 'agent', { op: 'start', task: 'Check beta retries', project: 'beta', node: 'node-b' }, 'call-dedup')
      expect(res.status).toBe(200)
      taskId = (JSON.parse(res.text) as { taskId: string }).taskId
      return acknowledgement
    }
    a.setRespond(respondOnA)

    const thread = await openThread(a)
    await thread.send('Start remote check')
    await expect.poll(thread.replies, poll).toEqual([acknowledgement])
    await expect.poll(() => b.taskRuns().length, poll).toBe(1)

    // Initiator persists only stable nodeId (no envName or remote cwd).
    const persisted = await a.state()
    expect(persisted.tasks[taskId]).toMatchObject({ id: taskId, nodeId: ids.b, remote: true, status: 'running' })
    expect(persisted.tasks[taskId]).not.toHaveProperty('cwd')
    expect(persisted.tasks[taskId]).not.toHaveProperty('envName')

    // Duplicate network start requests (concurrent and repeated) never start a second run on B.
    const [retry1, retry2] = await Promise.all([
      a.mesh.calls.call(ids.b, REMOTE_TASK_METHODS.start, { taskId, task: 'Check beta retries', project: 'beta' }),
      a.mesh.calls.call(ids.b, REMOTE_TASK_METHODS.start, { taskId, task: 'Check beta retries', project: 'beta' }),
    ])
    expect(retry1).toMatchObject({ ok: true, result: { ok: true, taskId } })
    expect(retry2).toMatchObject({ ok: true, result: { ok: true, taskId } })
    expect(b.taskRuns()).toHaveLength(1)

    // Renaming B while the task is running does not affect the in-flight task.
    b.rename('node-b-renamed')
    a.mesh.directory.merge([{ ...b.mesh.directory.self(), ageMs: 0 }])
    expect(a.mesh.directory.entries().find(entry => entry.nodeId === ids.b)?.envName).toBe('node-b-renamed')

    // Stop the initiator node while B finishes the task.
    await a.stop()
    b.background.get(b.taskRuns()[0].spec.meta.runId)!()
    await expect.poll(async () => (await b.state()).remoteTasks[taskId]?.status, poll).toBe('completed')

    // Restart the initiator node; reconnect LAN and verify a late duplicate start still does not re-run.
    const restartedA = await startNode({
      name: 'a', envName: 'node-a', hostname: 'node-a', model: 'fixture/node-a-bot', lan: true, respond: respondOnA,
    })
    await introduceLan(restartedA, b)
    const lateRetry = await restartedA.mesh.calls.call(ids.b, REMOTE_TASK_METHODS.start, { taskId, task: 'Check beta retries', project: 'beta' })
    expect(lateRetry).toMatchObject({ ok: true, result: { ok: true, taskId, status: 'completed' } })
    expect(b.taskRuns()).toHaveLength(1)

    // If recovery polled before LAN came online, advance to the next retry poll; either way it retrieves the conclusion once.
    const repliesAfterRestart = async () => (await restartedA.rpc.invoke('channel.thread.list', {
      channelId: thread.channelId, threadRootId: thread.threadRootId,
    }) as { replies: ChannelMessage[] }).replies.filter(message => message.authorKind === 'bot').map(message => message.text)

    if (clock.pendingCount() > 0) clock.advance(REMOTE_POLL_MAX_BACKOFF_MS)
    await expect.poll(repliesAfterRestart, poll).toEqual([acknowledgement, summary])
    expect((await restartedA.state()).tasks[taskId]).toMatchObject({ status: 'completed', delivered: true })

    // A second restart never delivers a duplicate conclusion.
    await restartedA.restartKernel()
    clock.advance(REMOTE_POLL_INTERVAL_MS)
    expect(await repliesAfterRestart()).toEqual([acknowledgement, summary])
    expect(b.taskRuns()).toHaveLength(1)
    expect(b.botTurns()).toHaveLength(0)
  })
})

describe('ST-3: Offline, refusal, mid-run disconnect and local independence', () => {
  it('reports offline immediately, reports target refusal, waits until timeout on mid-run disconnect, and keeps local tasks working', async () => {
    const a = await startNode({ name: 'a', envName: 'node-a', hostname: 'node-a', model: 'fixture/node-a-bot', gateway: true })
    const b = await startNode({
      name: 'b', envName: 'node-b', hostname: 'node-b', model: 'fixture/node-b-bot',
      seed: true, agentTasks: false, workerTimeoutMs: 80_000,
    })
    await connectGateway(a, b)

    const outcomes: Record<string, { status: number; text: string }> = {}
    let disconnectTaskId = ''
    let cancelTaskId = ''
    a.setRespond(async spec => {
      if (current(spec).startsWith('[wake:agent-task ')) return current(spec)
      await callTool(spec, 'load_tools', { groups: ['agent'] })
      if (current(spec).includes('try-refused')) {
        outcomes.refused = await callTool(spec, 'agent', { op: 'start', task: 'Check beta', project: 'beta' }, 'call-refused')
        return outcomes.refused.text
      }
      if (current(spec).includes('try-offline')) {
        outcomes.offline = await callTool(spec, 'agent', { op: 'start', task: 'Check beta', project: 'beta' }, 'call-offline')
        return outcomes.offline.text
      }
      if (current(spec).includes('start-disconnect')) {
        const res = await callTool(spec, 'agent', { op: 'start', task: 'Long check on beta', project: 'beta' }, 'call-disconnect')
        expect(res.status).toBe(200)
        disconnectTaskId = (JSON.parse(res.text) as { taskId: string }).taskId
        return acknowledgement
      }
      if (current(spec).includes('start-cancel')) {
        const res = await callTool(spec, 'agent', { op: 'start', task: 'Cancelable check', project: 'beta' }, 'call-cancel-start')
        expect(res.status).toBe(200)
        cancelTaskId = (JSON.parse(res.text) as { taskId: string }).taskId
        return acknowledgement
      }
      if (current(spec).includes('do-cancel')) {
        outcomes.cancelled = await callTool(spec, 'agent', { op: 'cancel', taskId: cancelTaskId }, 'call-cancel-do')
        return 'Cancel requested.'
      }
      if (current(spec).includes('local-alpha')) {
        const res = await callTool(spec, 'agent', { op: 'start', task: 'Local alpha check', project: 'alpha' }, 'call-local-alpha')
        expect(res.status).toBe(200)
        outcomes.localAlpha = res
        return acknowledgement
      }
      return 'done'
    })

    const thread = await openThread(a)

    // 1. Target refuses remote tasks via nodes.agentTasks: false.
    await thread.send('try-refused')
    await expect.poll(() => outcomes.refused, poll).toBeDefined()
    expect(outcomes.refused.status).toBe(400)
    expect(outcomes.refused.text).toContain('does not accept background tasks')
    expect(b.taskRuns()).toHaveLength(0)

    // B's own local background task still works while nodes.agentTasks is false.
    b.setRespond(async spec => {
      if (current(spec).startsWith('[wake:agent-task ')) return 'Local on B finished.'
      await callTool(spec, 'load_tools', { groups: ['agent'] })
      const res = await callTool(spec, 'agent', { op: 'start', task: 'Local check on B', project: 'beta' }, 'call-local-b')
      expect(res.status).toBe(200)
      return acknowledgement
    })
    const bThread = await openThread(b)
    await bThread.send('Run locally on B')
    await expect.poll(() => b.taskRuns().length, poll).toBe(1)
    b.background.get(b.taskRuns()[0].spec.meta.runId)!()
    await expect.poll(bThread.replies, poll).toEqual([acknowledgement, 'Local on B finished.'])

    // 2. Re-enable remote tasks on B; verify remote cancel works cleanly.
    b.setAcceptsAgentTasks(true)
    await thread.send('start-cancel')
    await expect.poll(() => b.taskRuns().length, poll).toBe(2)
    await thread.send('do-cancel')
    await expect.poll(() => outcomes.cancelled, poll).toEqual({ status: 200, text: '{"cancelled":true}' })
    await expect.poll(thread.replies, poll).toEqual(expect.arrayContaining([expect.stringContaining('cancelled')]))
    await expect.poll(async () => (await b.state()).remoteTasks[cancelTaskId]?.status, poll).toBe('cancelled')

    // 3. Start a task on B, then disconnect B mid-run; initiator keeps waiting with backoff up to 30s until task timeout (80s).
    clock.waits.length = 0
    await thread.send('start-disconnect')
    await expect.poll(() => b.taskRuns().length, poll).toBe(3)
    // The target can start before the initiator has posted its acknowledgement.
    await expect.poll(async () => (await thread.replies()).at(-1), poll).toBe(acknowledgement)
    const beforeDisconnectReplies = (await thread.replies()).length

    // First poll at 5s sees B still running and schedules the next 5s poll.
    await expect.poll(() => clock.pendingCount(), poll).toBe(1)
    clock.advance(REMOTE_POLL_INTERVAL_MS)
    await expect.poll(() => clock.waits.length, poll).toBe(2)
    expect((await a.state()).tasks[disconnectTaskId].status).toBe('running')

    // Disconnect B mid-run.
    await b.stop()
    await expect.poll(() => a.mesh.gateway?.online(ids.b), poll).toBe(false)

    // Failure backoff: 10s (to 20s) -> 20s (to 40s) -> 30s cap (to 70s) -> remaining 10s (to 80s deadline).
    clock.advance(5_000)
    await expect.poll(() => clock.waits.length, poll).toBe(3)
    expect(clock.waits.at(-1)).toBe(10_000)
    expect((await a.state()).tasks[disconnectTaskId].status).toBe('running')

    clock.advance(10_000)
    await expect.poll(() => clock.waits.length, poll).toBe(4)
    expect(clock.waits.at(-1)).toBe(20_000)
    expect((await a.state()).tasks[disconnectTaskId].status).toBe('running')

    clock.advance(20_000)
    await expect.poll(() => clock.waits.length, poll).toBe(5)
    expect(clock.waits.at(-1)).toBe(30_000)
    expect((await a.state()).tasks[disconnectTaskId].status).toBe('running')

    clock.advance(30_000)
    await expect.poll(() => clock.waits.length, poll).toBe(6)
    expect(clock.waits.at(-1)).toBe(10_000)
    expect((await a.state()).tasks[disconnectTaskId].status).toBe('running')
    expect((await thread.replies()).length).toBe(beforeDisconnectReplies)

    // Reaching the 80s timeout performs the final probe and delivers the disconnect explanation.
    clock.advance(10_000)
    await expect.poll(async () => (await thread.replies()).length, poll).toBe(beforeDisconnectReplies + 1)
    expect((await thread.replies()).at(-1)).toContain('timed_out')
    expect((await thread.replies()).at(-1)).toContain('设备失联，没有拿到结论。')

    // 4. Starting a new task while B is offline fails immediately without waiting or queueing.
    const startedAt = performance.now()
    await thread.send('try-offline')
    await expect.poll(() => outcomes.offline, poll).toBeDefined()
    expect(performance.now() - startedAt).toBeLessThan(1_000)
    expect(outcomes.offline.status).toBe(400)
    expect(outcomes.offline.text).toContain('offline')
    await expect.poll(async () => (await thread.replies()).at(-1), poll).toContain('offline')

    // 5. Local background tasks on A remain completely unaffected.
    const replyCountBeforeLocal = (await thread.replies()).length
    await thread.send('local-alpha')
    await expect.poll(() => a.taskRuns().length, poll).toBe(1)
    await expect.poll(async () => (await thread.replies()).length, poll).toBe(replyCountBeforeLocal + 1)
    expect(JSON.parse(outcomes.localAlpha.text)).toMatchObject({ nodeId: ids.a })
    expect(a.taskRuns()[0].spec.cwd).toBe(checkoutAlpha)
    a.background.get(a.taskRuns()[0].spec.meta.runId)!()
    await expect.poll(async () => (await thread.replies()).length, poll).toBe(replyCountBeforeLocal + 2)
    expect((await thread.replies()).at(-1)).toContain(findings)
  })
})
