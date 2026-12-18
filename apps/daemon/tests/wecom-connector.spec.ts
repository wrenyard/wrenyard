// Loopback peer for https://developer.work.weixin.qq.com/document/path/101463
import type { AgentPermissionsListResult } from '@wrenyard/protocol/agent'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService, type PiLaunchSpec } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { writeConnectorsConfig } from '../lib/daemon/services/bot-agents/connectors/config.mts'
import { createConnectorManager } from '../lib/daemon/services/bot-agents/connectors/manager.mts'
import { createWeComConnectorFactory, createWeComSendThrottle } from '../lib/daemon/services/bot-agents/connectors/wecom.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const credentials = { botId: 'demo-robot', secret: 'synthetic-secret-for-redaction' }
const member = { id: 'encrypted-user', displayName: 'Member' }
const group = { chattype: 'group', chatid: 'demo-group' }
const text = (content: string) => ({ msgtype: 'text', text: { content } })
const image = { msgtype: 'image', image: { url: 'https://example.invalid/media', aeskey: 'media-key' } }
const ok = { errcode: 0, errmsg: 'ok' }

// Allow real loopback and file I/O to complete without advancing protocol timers.
async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  while (!await condition()) await setImmediate()
}

interface Frame {
  cmd: string
  headers: { req_id: string }
  body: { msgtype?: string; markdown?: { content: string }; chatid?: string; chat_type?: number }
}

class WeComPeer {
  readonly server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  socket!: WebSocket
  subscriptions: Frame[] = []
  pings: Frame[] = []
  replies: { frame: Frame; at: number }[] = []
  unexpected: string[] = []
  subscribeResult = ok
  silent = false
  disconnectAfterAck = false
  private sequence = 0

  async listen(): Promise<string> {
    await once(this.server, 'listening')
    this.server.on('connection', socket => {
      this.socket = socket
      socket.on('message', data => this.receive(socket, JSON.parse(data.toString())))
    })
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  private receive(socket: WebSocket, frame: Frame): void {
    const { cmd, headers, body } = frame
    if (!headers?.req_id) this.unexpected.push('missing req_id')
    if (cmd === 'aibot_subscribe') {
      this.subscriptions.push(frame)
      socket.send(JSON.stringify({ headers, ...this.subscribeResult }))
      return
    }
    if (cmd === 'ping') {
      this.pings.push(frame)
      if (this.silent) return
    } else if (cmd === 'aibot_respond_msg' || cmd === 'aibot_send_msg') {
      if (body.msgtype !== 'markdown' || typeof body.markdown?.content !== 'string') this.unexpected.push('invalid markdown')
      this.replies.push({ frame, at: Date.now() })
    } else {
      this.unexpected.push(cmd)
    }
    socket.send(JSON.stringify({ headers, ...ok }))
    if (this.disconnectAfterAck && cmd === 'aibot_respond_msg') {
      this.disconnectAfterAck = false
      socket.close()
    }
  }

  push(msgid: string, payload: object): string {
    const req_id = `callback-${++this.sequence}`
    this.socket.send(JSON.stringify({
      cmd: 'aibot_msg_callback', headers: { req_id },
      body: { msgid, aibotid: credentials.botId, chattype: 'single', from: { userid: member.id }, ...payload },
    }))
    return req_id
  }

  replace(): void {
    this.socket.send(JSON.stringify({
      cmd: 'aibot_event_callback', headers: { req_id: 'replaced' },
      body: { msgid: 'event', create_time: Math.floor(Date.now() / 1000), aibotid: credentials.botId,
        msgtype: 'event', event: { eventtype: 'disconnected_event' } },
    }))
    this.socket.close()
  }
}

async function fixture(onFinished: (fn: () => Promise<void>) => void) {
  const peer = new WeComPeer()
  const url = await peer.listen()
  const root = await mkdtemp(join(tmpdir(), 'wecom-'))
  const workspaceRoot = join(root, 'workspace')
  const workspaceBotsDir = join(workspaceRoot, 'bots')
  const configDir = join(root, 'config')
  const configPath = join(configDir, 'connectors.json')
  const stateRoot = join(root, 'state')
  const logs: string[] = []
  const log = (level: string, message: string) => { logs.push(`${level} ${message}`) }
  await mkdir(workspaceBotsDir, { recursive: true })
  await createBotDirectory(join(workspaceBotsDir, 'helper'), { name: 'Helper', body: 'Discuss requests.' }, true, {})
  const configure = (secret: string) => writeConnectorsConfig(configPath, [{
    id: 'main', platform: 'wecom', botId: 'helper', members: [member], credentials: { ...credentials, secret },
  }])
  await configure(credentials.secret)
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspaceRoot } }, { configDir })
  const runtime = new PiRuntimeService({ readConfig })
  const inputs: string[] = []
  const model = { answer: async (input: string, _spec: PiLaunchSpec) => `答：${input}` }
  vi.spyOn(runtime, 'launch').mockImplementation(async (spec, options) => {
    const input = spec.prompt.split('\nCurrent message: ').at(-1)!.replace(/^\[wake:user\] /u, '')
    inputs.push(input)
    const answer = await model.answer(input, spec)
    options?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0,
      record: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } } })
    return {
      runId: spec.runId, pid: 0, model: 'fixture/bot', subscribe: () => () => {}, kill: async () => {},
      wait: async () => ({ exitCode: 0, model: 'fixture/bot', reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false }),
    }
  })
  const channels = new ChannelStore({ workspaceRoot, stateRoot })
  const rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot })
  const kernel = createBotAgentKernel({
    workspaceRoot, workspaceBotsDir, deviceBotsDir: join(configDir, 'bots'), stateDir: join(stateRoot, 'bots'),
    piRuntime: runtime, readConfig, rpc, channels, log,
  })
  const connectors = createConnectorManager({
    configPath, stateDir: join(stateRoot, 'connectors'), platforms: { wecom: createWeComConnectorFactory({ url }) },
    channels, wakeExternal: kernel.wakeExternal, log,
  })
  kernel.attachConnectors(connectors)
  registerAgentHandlers(rpc, { kernel })
  onFinished(async () => {
    await connectors.stop()
    await kernel.stop()
    for (const client of peer.server.clients) client.terminate()
    await new Promise<void>(resolve => peer.server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
    expect(peer.unexpected).toEqual([])
    expect(logs.join('\n')).not.toContain(credentials.secret)
    expect(logs.join('\n')).not.toContain(credentials.botId)
  })
  const summary = async () => {
    const result = await rpc.invoke('agent.permissions.list', {}, { transport: 'ipc' }) as AgentPermissionsListResult
    return result.bots.find(entry => entry.bot.id === 'helper')!.connectors![0]!
  }
  const waitForStatus = (status: string) => until(async () => (await summary()).status === status)
  const idle = () => until(() => !kernel.busy && !kernel.list().some(bot => bot.queued))
  await kernel.start()
  await waitForStatus('connected')
  return { peer, summary, waitForStatus, inputs, model, connectors, connectorsStatePath: join(stateRoot, 'connectors', 'state.json'), configure, idle, channels, workspaceRoot }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('WeCom smart bot', () => {
  it('routes ordinary callbacks by req_id, deduplicates msgid and answers media without a model turn', async ({ onTestFinished }) => {
    const { peer, inputs, idle, channels, connectors } = await fixture(onTestFinished)
    expect(peer.subscriptions.map(frame => frame.body)).toEqual([{ bot_id: credentials.botId, secret: credentials.secret }])
    await connectors.sendProactive('helper', 'monitor', 'Queue blocked')
    expect(peer.replies.shift()?.frame).toMatchObject({ cmd: 'aibot_send_msg',
      body: { chatid: member.id, chat_type: 1, markdown: { content: 'Queue blocked' } } })
    const direct = peer.push('one', text('单聊'))
    peer.push('one', text('重复'))
    const mention = peer.push('two', { ...group, ...text('@Helper\u2005群聊') })
    const mixed = peer.push('three', { ...group, msgtype: 'mixed', mixed: { msg_item: [text('@Helper 第一行'), image, text('第二行')] } })
    peer.push('assistant', { ...text('忽略'), compat_info: { source: 'ai_assistant' } })
    peer.push('channel', { ...text('忽略'), compat_info: { source: 'channel' } })
    const voice = peer.push('four', { msgtype: 'voice', voice: { content: '语音转写' } })
    await until(() => peer.replies.length >= 4)
    await idle()
    const photo = peer.push('photo', image)
    peer.push('photo', image)
    await until(() => peer.replies.length >= 5)
    await connectors.flushOutbox()
    expect(inputs).toEqual(['单聊', '群聊', '第一行\n第二行', '语音转写'])
    expect(peer.replies.map(({ frame }) => [frame.cmd, frame.headers.req_id, frame.body.markdown?.content])).toEqual([
      ['aibot_respond_msg', direct, '答：单聊'], ['aibot_respond_msg', mention, '答：群聊'],
      ['aibot_respond_msg', mixed, '答：第一行\n第二行'], ['aibot_respond_msg', voice, '答：语音转写'],
      ['aibot_respond_msg', photo, '暂时只能处理文字'],
    ])
    expect((await channels.listExternalChannels()).map(c => [c.external?.chatType, c.external?.chatId]).sort()).toEqual([
      ['dm', member.id], ['group', group.chatid],
    ])
  })

  it('sends only the text of a reply with files and points to the workshop, where the files are stored', async ({ onTestFinished }) => {
    const { peer, inputs, model, idle, channels, connectorsStatePath, workspaceRoot } = await fixture(onTestFinished)
    await writeFile(join(workspaceRoot, 'notes.md'), '# 说明\n\n一份说明文档。\n')
    let attached!: Response
    model.answer = async (_input, spec) => {
      attached = await fetch(spec.env!.WRENYARD_BOT_TOOL_URL!, {
        method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN! },
        body: JSON.stringify({ id: 'files', name: 'reply_files', arguments: JSON.stringify({ paths: ['notes.md'] }) }),
      })
      return '说明见附件。'
    }
    const request = peer.push('files', text('把说明发我'))
    await until(() => peer.replies.length >= 1)
    await idle()
    expect(attached.status).toBe(200)
    expect(inputs).toEqual(['把说明发我'])
    // WeCom carries text only: the reply ends in a line naming the file, which stays in the ledger.
    expect(peer.replies.map(({ frame }) => [frame.cmd, frame.headers.req_id, frame.body.markdown?.content])).toEqual([
      ['aibot_respond_msg', request, '说明见附件。\n附件请在工坊查看：notes.md'],
    ])
    const channel = (await channels.listExternalChannels()).find(item => item.external?.chatType === 'dm')!
    const reply = (await channels.listMessages({ channelId: channel.id })).messages.at(-1)!
    expect(reply).toMatchObject({ authorKind: 'bot', text: '说明见附件。', attachments: [{ name: 'notes.md', mime: 'text/markdown' }] })
    // That line stands in for the file, so the outbox counts it as sent and offers nothing again.
    await until(async () => JSON.stringify(JSON.parse(await readFile(connectorsStatePath, 'utf8'))).includes('"sentAttachments":1'))
    const outbox = (JSON.parse(await readFile(connectorsStatePath, 'utf8')) as { outbox: { attachments?: string[]; sentAttachments?: number; status: string }[] }).outbox
    expect(outbox).toEqual([expect.objectContaining({ attachments: [reply.attachments![0]!.sha256], sentAttachments: 1, status: 'sent' })])
  })

  it('backs off on repeated disconnects and detects two missed heartbeat acknowledgements', async ({ onTestFinished }) => {
    const { peer, waitForStatus } = await fixture(onTestFinished)
    for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
      peer.socket.terminate()
      await waitForStatus('connecting')
      const count = peer.subscriptions.length
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(peer.subscriptions).toHaveLength(count)
      await vi.advanceTimersByTimeAsync(1)
      await waitForStatus('connected')
      expect(peer.subscriptions).toHaveLength(count + 1)
    }
    await vi.advanceTimersByTimeAsync(30_000)
    await until(() => peer.pings.length === 1)
    await setImmediate()
    peer.silent = true
    for (const count of [2, 3]) {
      await vi.advanceTimersByTimeAsync(30_000)
      await until(() => peer.pings.length === count)
      peer.push(`noise-${count}`, { ...text('ignored'), compat_info: { source: 'channel' } })
      await setImmediate()
    }
    await vi.advanceTimersByTimeAsync(30_000)
    await waitForStatus('connecting')
    expect(peer.pings).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1000)
    await waitForStatus('connected')
  })

  it('reports rejected credentials and takeover in settings and stops retrying', async ({ onTestFinished }) => {
    const { peer, summary, waitForStatus, configure, connectors } = await fixture(onTestFinished)
    peer.subscribeResult = { errcode: 40001, errmsg: `invalid ${credentials.botId} ${credentials.secret}` }
    peer.socket.terminate()
    await waitForStatus('connecting')
    await vi.advanceTimersByTimeAsync(1000)
    await waitForStatus('error')
    const rejected = await summary()
    expect(rejected.reason).toContain('40001')
    expect(rejected.reason).toContain('已停止重试')
    expect(JSON.stringify(rejected)).not.toContain(credentials.secret)
    expect(JSON.stringify(rejected)).not.toContain(credentials.botId)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(peer.subscriptions).toHaveLength(2)
    peer.subscribeResult = ok
    await configure(`${credentials.secret}-changed`)
    await connectors.reload()
    await waitForStatus('connected')
    peer.replace()
    await waitForStatus('disconnected')
    expect((await summary()).reason).toContain('已在其他位置连接')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(peer.subscriptions).toHaveLength(3)
  })

  it('resumes a long reply after the acknowledged paragraph without repeating a turn or sending placeholders', async ({ onTestFinished }) => {
    const { peer, waitForStatus, inputs, model, idle, connectors } = await fixture(onTestFinished)
    const first = '说明'.repeat(3000) + '\n\n'
    const answer = first + '详情😀'.repeat(10_000)
    let respond!: (answer: string) => void
    model.answer = () => new Promise(resolve => { respond = resolve })
    const question = { ...group, ...text('@Helper 详细说明') }
    const reqId = peer.push('long', question)
    await until(() => inputs.length === 1)
    expect(peer.replies).toEqual([])
    peer.disconnectAfterAck = true
    respond(answer)
    await waitForStatus('connecting')
    await idle()
    await vi.advanceTimersByTimeAsync(1000)
    await waitForStatus('connected')
    await connectors.flushOutbox()
    model.answer = async () => '结束'
    peer.push('long', question)
    peer.push('next', text('继续'))
    await until(() => inputs.length >= 2)
    await idle()
    expect(inputs).toEqual(['详细说明', '继续'])
    expect(peer.replies.at(-1)?.frame.body.markdown?.content).toBe('结束')
    const frames = peer.replies.slice(0, -1).map(item => item.frame)
    expect(frames[0]).toEqual({ cmd: 'aibot_respond_msg', headers: { req_id: reqId }, body: { msgtype: 'markdown', markdown: { content: first } } })
    for (const frame of frames.slice(1)) {
      expect(frame).toMatchObject({ cmd: 'aibot_send_msg', body: { chatid: group.chatid, chat_type: 2 } })
    }
    const parts = frames.map(frame => frame.body.markdown!.content)
    expect(parts.every(part => Buffer.byteLength(part) <= 20_480)).toBe(true)
    expect(parts.join('')).toBe(answer)
  })

  it('queues a burst of 35 replies in order and releases the last five after one minute', async ({ onTestFinished }) => {
    const { peer, inputs, idle } = await fixture(onTestFinished)
    const burst = Array.from({ length: 35 }, (_, i) => `消息 ${i}`)
    const requests = burst.map(content => peer.push(content, { ...group, ...text(`@Helper ${content}`) }))
    await until(() => inputs.length >= 31)
    expect(peer.replies).toHaveLength(30)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(peer.replies).toHaveLength(30)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => peer.replies.length >= burst.length)
    await idle()
    expect(peer.replies.map(({ frame }) => frame.headers.req_id)).toEqual(requests)
    expect(peer.replies.map(({ frame }) => frame.body.markdown?.content)).toEqual(burst.map(content => `答：${content}`))
    expect(peer.replies[30].at - peer.replies[0].at).toBe(60_000)
  })

  it('holds message 1001 until the rolling hour expires without blocking another chat', async () => {
    const throttle = createWeComSendThrottle(Date.now)
    const sent: number[] = []
    const done = Promise.all(Array.from({ length: 1001 }, (_, i) => throttle.acquire('group').then(() => sent.push(i))))
    await vi.advanceTimersByTimeAsync(3_599_999)
    expect(sent).toHaveLength(1000)
    await throttle.acquire('direct')
    await vi.advanceTimersByTimeAsync(1)
    await done
    expect(sent).toEqual(Array.from({ length: 1001 }, (_, i) => i))
  })
})
