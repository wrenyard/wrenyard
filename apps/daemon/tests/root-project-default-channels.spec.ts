import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { rootProjectOf } from '@wrenyard/protocol/channel'
import { afterEach, beforeEach, expect } from 'vitest'
import { Sandbox } from '../../../tests/spec/_sandbox.ts'
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'

let box: Sandbox
const store = () => new ChannelStore({ stateRoot: box.env.WRENYARD_STATE_HOME, workspaceRoot: box.workspace })
beforeEach(() => { box = new Sandbox() })
afterEach(() => box.dispose(), 50_000)

defineSpecSuite({ name: 'root_project_default_channels', requireItemIds: true, timeoutMs: 45_000, features: [
  feature('Default project channels', [rule('PCH_1', 'One default channel per root project', [
    example('PCH_1a', 'Sibling projects share a binding across concurrent reconciliation and reload'),
    example('PCH_1b', 'Legacy feeds retain their IDs, metadata and history under fixed names and owners'),
    example('PCH_1d', 'Inactive channel bindings stay hidden and can recover their original history'),
  ])]),
] }, { verify_PCH_1a, verify_PCH_1b, verify_PCH_1d })

async function verify_PCH_1a() {
  const writer = store()
  expect(rootProjectOf('gol/project')).toBe('gol')
  const topic = await writer.createChannel({ name: 'GOL', ownerBotId: 'other' })
  await Promise.all(['gol/project', 'gol', 'gol/another/child'].map(id => writer.reconcileProjectChannels([id])))
  const reader = store()
  const bound = await reader.getChannelByRootProject('gol/project')
  expect(bound).toMatchObject({ rootProject: 'gol', name: 'gol', ownerBotId: 'gol-bot', memberBotIds: ['gol-bot'] })
  expect(await reader.listChannels()).toEqual(expect.arrayContaining([{ ...topic, name: 'GOL-2' }, bound]))
  expect(await reader.listChannels()).toHaveLength(2)
  expect(await reader.getChannelByRootProject('gol')).toEqual(bound)
  for (const id of [null, '', '/gol', 'missing/child']) expect(await reader.getChannelByRootProject(id)).toBeUndefined()
}

async function verify_PCH_1b() {
  const writer = store()
  const index = join(writer.dir, 'channels.json')
  const legacy = [
    { id: 'ch_ca427e2c362e', name: 'wrenyard-rsi', ownerBotId: 'old-owner' },
    { id: 'ch_cb7c5304db68', name: 'gol-dev', rootProject: 'gol', ownerBotId: 'other-owner' },
    { id: 'ch_existing', name: 'magpie', rootProject: 'magpie', ownerBotId: 'chief' },
  ].map(channel => ({ ...channel, memberBotIds: [channel.ownerBotId, 'reviewer'], topic: 'Planning', createdAt: '2026-12-01' }))
  await mkdir(writer.dir, { recursive: true })
  await writeFile(index, JSON.stringify({ version: 1, channels: legacy }))
  const history = []
  for (const channel of legacy) {
    const author = { channelId: channel.id, authorId: 'system', authorKind: 'system' as const }
    const root = await writer.postMessage({ ...author, text: 'Existing sync' })
    const reply = await writer.replyInThread({ ...author, threadRootId: root.id, text: 'Existing reply' })
    const file = join(writer.dir, 'messages', `${channel.id}.jsonl`)
    history.push({ channel, rootProject: channel.rootProject ?? 'wrenyard', root, reply, file, bytes: await readFile(file) })
  }
  await writer.reconcileProjectChannels(['gol/project', 'wrenyard', 'magpie'])
  const before = await stat(index, { bigint: true })
  const reader = store()
  await reader.reconcileProjectChannels(['wrenyard', 'gol', 'magpie'])
  expect((await stat(index, { bigint: true })).ino).toBe(before.ino)
  expect(await reader.listChannels()).toHaveLength(legacy.length)
  for (const { channel, rootProject, root, reply, file, bytes } of history) {
    const owner = `${rootProject}-bot`
    expect(await reader.getChannelByRootProject(rootProject)).toEqual({ ...channel, name: rootProject, rootProject, ownerBotId: owner, memberBotIds: [owner] })
    expect((await reader.listMessages({ channelId: channel.id })).messages).toEqual([root])
    expect(await reader.listThread({ channelId: channel.id, threadRootId: root.id })).toEqual({ root, replies: [reply], hasMore: false, totalReplies: 1 })
    expect(await readFile(file)).toEqual(bytes)
    for (const change of [{ name: 'different' }, { ownerBotId: 'different-bot' }]) {
      await expect(reader.updateChannel({ channelId: channel.id, ...change })).rejects.toMatchObject({ code: 'channel_field_invalid' })
    }
  }
}

// Source: Fixed project channels and bots spec, local-registration revision.
async function verify_PCH_1d() {
  const writer = store()
  await writer.reconcileProjectChannels(['gol', 'remote', 'removed'])
  const gol = (await writer.getChannelByRootProject('gol'))!
  const remote = (await writer.getChannelByRootProject('remote'))!
  const removed = (await writer.getChannelByRootProject('removed'))!
  const sync = await writer.postMessage({ channelId: gol.id, authorId: 'system', authorKind: 'system', text: 'Existing sync' })
  const reply = await writer.replyInThread({ channelId: gol.id, authorId: 'gol-bot', authorKind: 'bot', threadRootId: sync.id, text: 'Existing reply' })
  const remoteMessage = await writer.postMessage({ channelId: remote.id, authorId: 'system', authorKind: 'system', text: 'Remote history' })
  const topic = await writer.createChannel({ name: 'planning', ownerBotId: 'utility-bot' })
  const index = join(writer.dir, 'channels.json')
  const workspace = { ...removed, id: 'ch_workspace', name: 'workspace', rootProject: undefined, ownerBotId: 'workspace-bot', memberBotIds: ['workspace-bot'] }
  await writeFile(index, JSON.stringify({ version: 1, channels: [...await writer.listChannels(), workspace] }))
  const bytes = await readFile(index)

  const reader = store()
  await reader.reconcileProjectChannels(['workspace', 'gol'])
  expect(await reader.listChannels()).toEqual(expect.arrayContaining([gol, topic]))
  expect(await reader.listChannels()).toHaveLength(2)
  for (const channel of [workspace, remote, removed]) {
    const root = channel.rootProject ?? channel.name
    expect(await reader.getChannelByRootProject(root)).toBeUndefined()
    await expect(reader.listMessages({ channelId: channel.id })).rejects.toMatchObject({ code: 'channel_not_found' })
  }
  expect(await reader.listThread({ channelId: gol.id, threadRootId: sync.id })).toEqual({ root: sync, replies: [reply], hasMore: false, totalReplies: 1 })
  expect(await readFile(index)).toEqual(bytes)

  await reader.reconcileProjectChannels(['gol', 'remote'])
  expect(await reader.getChannelByRootProject('remote')).toEqual(remote)
  expect((await reader.listMessages({ channelId: remote.id })).messages).toEqual([remoteMessage])
}
