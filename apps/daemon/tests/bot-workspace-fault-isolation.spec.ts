import { toolRequest } from './bot-tool-transport.ts'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import { workspaceSkills } from '../lib/core/workspace/skills.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { checkWorkspaceFileAccess, listWorkspaceFiles } from '../lib/daemon/services/bot-agents/workspace-files.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { reconcileProjectBindings } from '../lib/daemon/services/watch-project-definitions.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'workspace-repair-'))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  invalidateProjectCache()
  await rm(root, { recursive: true, force: true })
})

async function put(path: string, text: string) {
  const file = join(root, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, text)
}

it('keeps a bound local channel and its Bot available for repair across rescans', async () => {
  const stateRoot = join(root, 'state')
  const channels = new ChannelStore({ workspaceRoot: root, stateRoot })
  const rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot: root })
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir: root })
  const runtime = new AgentExecutor({ readConfig })
  let launched!: (spec: AgentRunSpec) => void, finish!: () => void
  const launch = new Promise<AgentRunSpec>(resolve => { launched = resolve })
  const turn = new Promise<void>(resolve => { finish = resolve })
  vi.spyOn(runtime, 'run').mockImplementation(async spec => {
    launched(spec)
    const model = 'fixture/bot'
    return { runId: spec.meta.runId, pid: 0, model, subscribe: () => () => {}, cancel: async () => finish(), result: (async () => {
      await turn
      return { status: 'completed' as const, finalText: '', exitCode: 0, model, reasoningEffort: 'default', outputStarted: false, timedOut: false, cancelled: false }
    })() }
  })
  const bots = createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir: join(root, 'bots'), deviceBotsDir: join(root, 'device'),
    stateDir: join(stateRoot, 'bots'), channels, rpc, piRuntime: runtime, log: () => {} })
  const refresh = () => reconcileProjectBindings(root, channels, bots)
  const definition = (name: string, displayName?: string, host = hostname()) => JSON.stringify({ name, description: name, display_name: displayName, hosts: { [host]: root } })
  const path = 'projects/p/p.wyproj'
  const broken = '{"name":"p",'
  await put(path, definition('p'))
  await put('projects/q/q.wyproj', definition('q'))
  await refresh()
  await bots.start()
  try {
    const channel = (await channels.getChannelByRootProject('p'))!
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await put(path, broken)
    await put('projects/new/new.wyproj', broken)
    await refresh()
    await refresh()
    expect(error).toHaveBeenCalledWith(expect.stringContaining(path))
    expect(await rpc.invoke('project.catalog', {})).toEqual([{ name: 'q' }])
    expect((await channels.listChannels()).map(item => item.name).sort()).toEqual(['p', 'q'])
    expect(await channels.getChannel(channel.id)).toEqual(channel)
    expect(bots.runnable('q-bot')).toBe(true)
    expect(bots.runnable('new-bot')).toBe(false)
    expect(bots.runnable(channel.ownerBotId)).toBe(true)

    // A fresh wake must still have the default root grant. Only Pi and its transport are test doubles.
    await channels.postMessage({ channelId: channel.id, authorKind: 'user', authorId: 'user', text: 'Repair the definition' })
    const { env } = await launch
    const request = async (payload: object) => {
      const response = await toolRequest(env!.WRENYARD_BOT_TOOL_URL!, { method: 'POST',
        headers: { authorization: env!.WRENYARD_BOT_TOOL_TOKEN! }, body: JSON.stringify({ id: crypto.randomUUID(), ...payload }) })
      const body = await response.text()
      expect(response.status, body).toBe(200)
      return JSON.parse(body)
    }
    await request({ name: 'load_tools', arguments: JSON.stringify({ groups: ['docs_read', 'docs_write'] }) })
    expect(await request({ name: 'workspace_files_list', arguments: '{}' })).toEqual({ files: [path] })
    expect(await request({ guard: 'read', input: { path: 'projects/q/q.wyproj' } })).toMatchObject({ allowed: false })
    const read = await request({ guard: 'read', input: { path } })
    expect(read).toEqual({ allowed: true, path })
    expect(await readFile(join(root, read.path), 'utf8')).toBe(broken)
    const content = definition('p', 'Repaired')
    const write = await request({ guard: 'write', input: { path, content } })
    expect(write).toEqual({ allowed: true, path })
    await put(write.path, content)
    await refresh()
    expect(await rpc.invoke('project.catalog', {})).toContainEqual({ name: 'p', displayName: 'Repaired' })
    expect(await channels.getChannel(channel.id)).toEqual(channel)
    finish()

    await put(path, definition('p', 'Remote', 'other.invalid'))
    await refresh()
    await put(path, broken)
    await refresh()
    expect(await channels.getChannelByRootProject('p')).toBeUndefined()
    expect(bots.runnable(channel.ownerBotId)).toBe(false)
    await put(path, content)
    await refresh()
    expect(await channels.getChannel(channel.id)).toEqual(channel)
    await rename(join(root, path), join(root, 'removed'))
    await refresh()
    expect(await channels.getChannelByRootProject('p')).toBeUndefined()
    expect(bots.runnable(channel.ownerBotId)).toBe(false)
  } finally {
    finish()
    await bots.stop()
    await runtime.shutdown()
  }
})

it('isolates malformed shared Markdown, permits local repair and rechecks ownership after restoration', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const scope = new Set(['p'])
  const shared = 'instructions/rules.md', local = 'projects/p/instructions/local.md'
  const doc = 'docs/specs/plan.md', valid = 'instructions/working.md'
  const content = '---\nprojects: [p]\n---\n# Guide\n'
  const broken = '---\nprojects: [p\n---\n'
  const access = (path: string, tool: 'read' | 'write' | 'edit', args = {}) => checkWorkspaceFileAccess(root, scope, tool, { path, ...args })
  await put(shared, content)
  await put(valid, content)
  expect(await access(shared, 'write', { content: broken })).toMatchObject({ allowed: false })
  expect(await access(shared, 'edit', { oldText: '[p]', newText: '[p' })).toMatchObject({ allowed: false })
  expect(await readFile(join(root, shared), 'utf8')).toBe(content)

  await put(shared, '---\nprojects: [p]\n')
  await put(doc, '---\nprojects: [p, 7]\n---\n')
  await put(local, broken)
  expect(await listWorkspaceFiles(root, scope)).toEqual({ files: [valid, local] })
  expect(warn).toHaveBeenCalledTimes(2)
  for (const path of [doc, shared]) {
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path))
    expect(await access(path, 'read')).toMatchObject({ allowed: false })
    expect(await access(path, 'write', { content })).toMatchObject({ allowed: false })
  }
  expect((await workspaceSkills(root, 'p')).map(skill => skill.name)).toEqual(['working'])
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(local))
  expect(await access(local, 'read')).toEqual({ allowed: true, path: local })
  expect(await readFile(join(root, local), 'utf8')).toBe(broken)
  expect(await access(local, 'edit', { oldText: broken, newText: content })).toEqual({ allowed: true, path: local })
  await put(local, content)
  warn.mockClear()
  for (const path of [doc, shared]) {
    await put(path, content)
    expect(await access(path, 'read')).toEqual({ allowed: true, path })
    expect(await access(path, 'write', { content })).toEqual({ allowed: true, path })
  }
  expect(await listWorkspaceFiles(root, scope)).toEqual({ files: [doc, shared, valid, local] })
  expect((await workspaceSkills(root, 'p')).map(skill => skill.name)).toEqual(['rules', 'working', 'local'])
  expect(warn).not.toHaveBeenCalled()
})
