// L3 half of root-project-default-channels.spec.ts: these tests start real child processes (node). The in-process cases stay in
// root-project-default-channels.spec.ts. docs/development.md describes the test tiers.
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { type ChannelListResult } from '@wrenyard/protocol/channel'
import { afterEach, beforeEach, expect } from 'vitest'
import { Sandbox } from '../../../tests/spec/_sandbox.ts'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { projectBotRole } from '../lib/daemon/services/bot-agents/kernel.mts'

let box: Sandbox
const store = () => new ChannelStore({ stateRoot: box.env.WRENYARD_STATE_HOME, workspaceRoot: box.workspace })
beforeEach(() => { box = new Sandbox() })
afterEach(() => box.dispose(), 50_000)

defineSpecSuite({ name: 'root_project_default_channels', requireItemIds: true, timeoutMs: 45_000, features: [
  feature('Default project channels', [rule('PCH_1', 'One default channel per root project', [
    example('PCH_1c', 'Startup and project registration provision explicit roots with a local checkout or a local descendant'),
    example('PCH_1e', 'Startup hides persisted project bots and reacts to host mapping changes'),
  ])]),
] }, { verify_PCH_1c, verify_PCH_1e })

const channels = async () => (await box.rpc<ChannelListResult>('channel.list')).channels
const bots = async () => (await box.rpc<{ bots: { id: string; enabled: boolean; primary: boolean }[] }>('agent.list')).bots
const deviceBots = () => join(box.env.WRENYARD_CONFIG_HOME, 'bots')

async function writeProject(id: string, hosts?: Record<string, string>) {
  const dir = join(box.workspace, 'projects', id)
  const name = id.split('/').at(-1)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${name}.fmproj`), JSON.stringify({ name, description: 'Example project', hosts }))
}

// Source: Fixed project channels and bots spec, local-registration revision.
async function verify_PCH_1c() {
  await box.init()
  const local = { [hostname()]: box.root }
  const remote = { 'other-device.example': '/example/checkout' }
  await writeProject('alpha', local)
  await writeProject('alpha/child', local)
  await writeProject('workspace', local)
  await writeProject('remote', remote)
  await writeProject('remote/child', local)
  await writeProject('group/child', local)
  await box.start()
  const alpha = { name: 'alpha', ownerBotId: 'alpha-bot', memberBotIds: ['alpha-bot'], rootProject: 'alpha' }
  const descendantRoot = { name: 'remote', ownerBotId: 'remote-bot', rootProject: 'remote' }
  const sortedChannels = async () => (await channels()).sort((a, b) => a.name.localeCompare(b.name))
  expect(await sortedChannels()).toMatchObject([alpha, descendantRoot])
  await expect.poll(bots).toEqual([])
  await expect(stat(join(box.workspace, 'bots', 'alpha-bot', 'memory'))).resolves.toBeDefined()
  await expect(stat(join(deviceBots(), 'alpha-bot'))).rejects.toMatchObject({ code: 'ENOENT' })
  for (const [method, params] of [
    ['agent.get', {}], ['agent.wake', { text: 'Private prompt' }], ['agent.events', { afterSeq: 0 }], ['agent.memory.list', {}],
  ] as const) await expect(box.rpc(method, { id: 'alpha-bot', ...params })).rejects.toThrow(/unknown bot/)
  for (const id of ['workspace', 'group', 'alpha/child', 'remote/child']) {
    await expect(stat(join(deviceBots(), `${id}-bot`))).rejects.toMatchObject({ code: 'ENOENT' })
  }
  await expect(box.rpc('channel.create', { name: 'workspace', ownerBotId: 'alpha-bot' })).rejects.toThrow(/reserved/)
  const register = (project: string, checkout_path?: string) => box.rpc('project.register', { project, description: 'Example registration', checkout_path })
  await register('alpha/sibling', box.root)
  await register('beta')
  await expect(register('beta')).rejects.toThrow()
  await expect(box.rpc('channel.create', { name: 'duplicate', rootProject: 'beta', ownerBotId: 'other' })).rejects.toThrow()
  expect(await sortedChannels()).toMatchObject([alpha, descendantRoot])
  expect(await bots()).toEqual([])
  await expect(stat(join(deviceBots(), 'beta-bot'))).rejects.toMatchObject({ code: 'ENOENT' })
  const channelId = (await sortedChannels())[0]!.id
  for (const change of [{ name: 'custom' }, { ownerBotId: 'chief' }]) {
    await expect(box.rpc('channel.update', { channelId, ...change })).rejects.toThrow(/fixed name and Owner Bot/)
  }
  const mixed = 'Mixed_Case.long-project-name-above-32'
  await register(mixed, box.root)
  await expect(box.rpc('agent.get', { id: `${mixed}-bot` })).rejects.toThrow(/unknown bot/)
  await expect(stat(join(box.workspace, 'bots', `${mixed}-bot`, 'memory'))).resolves.toBeDefined()
  await writeProject('imported', local)
  await expect.poll(async () => (await channels()).map(channel => channel.rootProject).sort(), { timeout: 5_000 })
    .toEqual([mixed, 'alpha', 'imported', 'remote'])
}

// Source: Fixed project channels and bots spec, local-registration revision.
async function verify_PCH_1e() {
  await box.init()
  const local = { [hostname()]: box.root }
  const remote = { 'other-device.example': '/example/checkout' }
  const writer = store()
  await writer.reconcileProjectChannels(['local', 'remote', 'removed'])
  const before = (await writer.getChannelByRootProject('local'))!
  const hidden = (await writer.listChannels()).filter(channel => channel.rootProject !== 'local')
  const workspace = { ...before, id: 'ch_workspace', name: 'workspace', rootProject: 'workspace', ownerBotId: 'workspace-bot', memberBotIds: ['workspace-bot'] }
  const sync = await writer.postMessage({ channelId: before.id, authorId: 'system', authorKind: 'system', text: 'Existing sync' })
  await writeFile(join(writer.dir, 'channels.json'), JSON.stringify({ version: 1, channels: [before, ...hidden, workspace] }))
  await writeProject('local', local)
  await writeProject('remote', remote)
  await writeProject('workspace', local)
  await mkdir(deviceBots(), { recursive: true })
  const workspaceBots = join(box.workspace, 'bots')
  await mkdir(workspaceBots, { recursive: true })
  await createBotDirectory(join(workspaceBots, 'local-bot'), { name: 'Local project owner', body: 'Existing customized role.' }, true)
  const workspaceMemory = join(workspaceBots, 'local-bot', 'memory', 'existing.md')
  await writeFile(workspaceMemory, 'Existing workspace memory.\n')
  await createBotDirectory(join(deviceBots(), 'local-bot'), { name: 'Legacy duplicate', body: projectBotRole('local') }, false)
  const deviceMemory = join(deviceBots(), 'local-bot', 'memory', 'existing.md')
  await writeFile(deviceMemory, 'Existing device memory.\n')
  await createBotDirectory(join(workspaceBots, 'chief'), { name: 'Chief', body: 'Handle workspace requests.' }, false)
  for (const id of ['workspace-bot', 'remote-bot', 'removed-bot', 'utility-bot']) {
    await createBotDirectory(join(deviceBots(), id), { name: id, body: 'Existing customized role.' })
  }
  const [orphanRole] = projectBotRole('orphan').split('\n', 1)
  await createBotDirectory(join(deviceBots(), 'orphan-bot'), { name: 'orphan-bot', body: `${orphanRole}\n\nUpdated project instructions.` }, false)
  await box.start()
  expect(await channels()).toEqual([before])
  await expect.poll(bots).toMatchObject([{ id: 'utility-bot', primary: true }, { id: 'chief', enabled: true }])
  expect(await box.rpc('agent.get', { id: 'chief' })).toMatchObject({ bot: { id: 'chief', name: 'Chief' } })
  for (const { id } of [...hidden, workspace]) {
    await expect(box.rpc('channel.message.list', { channelId: id })).rejects.toThrow(/No channel/)
  }
  for (const id of ['local-bot', 'workspace-bot', 'remote-bot', 'removed-bot', 'orphan-bot']) {
    await expect(box.rpc('agent.get', { id })).rejects.toThrow(/unknown bot/)
    await expect(stat(join(deviceBots(), id))).resolves.toBeDefined()
  }

  const view = async () => ({ channels: await channels(), bots: (await bots()).map(bot => bot.id) })
  await writeProject('local', remote)
  await expect.poll(view, { timeout: 5_000 }).toEqual({ channels: [], bots: ['utility-bot', 'chief'] })
  await writeProject('local', local)
  await expect.poll(view, { timeout: 5_000 }).toEqual({ channels: [before], bots: ['utility-bot', 'chief'] })
  expect(await readFile(workspaceMemory, 'utf8')).toBe('Existing workspace memory.\n')
  expect(await readFile(deviceMemory, 'utf8')).toBe('Existing device memory.\n')
  expect(await box.rpc('channel.message.list', { channelId: before.id })).toMatchObject({ messages: [sync] })
}
