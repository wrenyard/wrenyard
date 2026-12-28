import { setImmediate } from 'node:timers/promises'
import { toolRequest } from './bot-tool-transport.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { messageScope, messageTrigger, parseMessageAddress, parseMessageCards, ticketChannelMessageTool } from '../lib/daemon/services/bot-agents/message-trigger.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { createVerifiedEvidenceHandler } from '@wrenyard/paths/evidence'
import { channelAttachmentUrl, MAX_CHANNEL_VIDEO_BYTES, rootProjectOf } from '@wrenyard/protocol/channel'
import { MAX_TICKET_ATTACHMENTS_PER_UPLOAD } from '@wrenyard/protocol/common'
import { parseChannelAttachmentUrl } from '../lib/daemon/services/channel-attachments.mts'
import { renderTerminalPng } from '../lib/core/router/acceptance.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketChatListResult } from '@wrenyard/protocol/workspace'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

let root: string, channels: ChannelStore, kernel: BotAgentKernel, rpc: RpcRouter, tickets: TicketRouterService, runtime: AgentExecutor
let reportChannel: string, formatChannel: string, reportTicket: string, formatTicket: string
let respond: (spec: AgentRunSpec) => void | Promise<void>
let turns: AgentRunSpec[]
let nextWaitResult: Partial<{ exitCode: number; cancelled: boolean; cancelReason?: 'pause' | 'shutdown' | 'user' | 'system' }> | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'message-addressing-'))
  const stateRoot = join(root, 'state'), workspaceBotsDir = join(root, 'bots')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  await mkdir(workspaceBotsDir)
  for (const id of ['chief', 'helper']) {
    const directory = join(workspaceBotsDir, id)
    await createBotDirectory(directory, { name: id, body: 'Handle requests.' }, false)
    await writeFile(join(directory, 'bot.json'), JSON.stringify({ tools: { message: true } }))
  }
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir: root })
  runtime = new AgentExecutor({ readConfig })
  turns = []
  respond = () => {}
  nextWaitResult = undefined
  // Script the model's actions. The tool server, routing, persistence and turn queues run normally.
  vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
    turns.push(spec)
    await respond(spec)
    const answer = { role: 'assistant', content: [{ type: 'text', text: 'Acknowledged' }] }
    options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: 'Acknowledged' })
    const model = 'bot-model'
    const override = nextWaitResult
    nextWaitResult = undefined
    return { runId: spec.meta.runId, pid: 0, model, subscribe: () => () => {}, cancel: async () => {}, result: Promise.resolve({
      status: override?.cancelled ? 'cancelled' as const : 'completed' as const, finalText: 'Acknowledged', exitCode: 0, model, reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false, ...override,
    }) }
  })
  rpc = new RpcRouter()
  channels = new ChannelStore({ stateRoot, workspaceRoot: root })
  tickets = new TicketRouterService(root, readConfig, await fixedBudget(), runtime)
  kernel = createBotAgentKernel({ workspaceRoot: root, workspaceBotsDir, deviceBotsDir: join(root, 'device'), stateDir: join(stateRoot, 'bots'),
    channels, deliverTicketMessage: (ticket, trigger, author) => tickets.chat!.receiveMessage(ticket, trigger, author), rpc,
    piRuntime: runtime, log: () => {} })
  registerProjectHandlers(rpc, { workspaceRoot: root })
  registerAgentHandlers(rpc, { kernel })
  registerChannelHandlers(rpc, channels, undefined, kernel.channelActivity)
  registerTicketHandlers(rpc, tickets, runtime, readConfig, kernel.deliverMessage)
  const roots = new Set(['reports', 'formats'])
  for (const id of [...roots, 'reports/export', 'formats/json']) {
    const name = id.split('/').at(-1)!
    const dir = join(root, 'projects', id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `${name}.wyproj`), JSON.stringify({ name, description: name, hosts: { [hostname()]: root } }))
  }
  await channels.reconcileProjectChannels(roots)
  await kernel.reconcileProjectBots(roots, roots)
  await kernel.start()
  reportChannel = (await channels.getChannelByRootProject('reports'))!.id
  formatChannel = (await channels.getChannelByRootProject('formats'))!.id
  reportTicket = (await tickets.operations['ticket.create']({ title: 'Export report', project: 'reports/export' })).key
  formatTicket = (await tickets.operations['ticket.create']({ title: 'Choose format', project: 'formats' })).key
})

afterEach(async () => {
  await kernel?.stop()
  await tickets?.stop()
  await rm(root, { force: true, recursive: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

async function idle() {
  while (kernel.busy) await setImmediate()
}

function callTool(spec: AgentRunSpec, name: string, args: Record<string, unknown>, id: string = randomUUID()) {
  return toolRequest(spec.env!.WRENYARD_BOT_TOOL_URL, { method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id, name, arguments: JSON.stringify(args) }) }).then(async response => ({ status: response.status, body: await response.text() }))
}
const callMessage = (spec: AgentRunSpec, args: Record<string, unknown>, id?: string) => callTool(spec, 'message', args, id)
const dm = (id: string, text: string) => rpc.invoke('agent.wake', { id, text }, { transport: 'ipc' })
const chat = (key: string, message: string) => rpc.invoke('ticket.chat.send', { key, message })
const history = async (key: string) => (await (rpc.invoke('ticket.chat.list', { key }) as Promise<TicketChatListResult>)).messages
const channelPost = (channelId: string, text: string) => rpc.invoke('channel.message.post', { channelId, authorKind: 'user', authorId: 'user', text })

it('ST-1 parses inline channel threads and merges only matching thread arguments', () => {
  const scope = messageScope({ kind: 'project', root: 'reports' })
  const send = (to: string, thread?: string) => messageTrigger({ to, thread, text: 'Update' }, scope, { runId: 'run', callId: 'call' })
  const address = { kind: 'channel', root: 'reports', thread: 'msg_123' }
  expect(parseMessageAddress('#reports:msg_123')).toEqual(address)
  expect(send('#reports:msg_123')).toMatchObject({ address, thread: 'msg_123' })
  expect(send('#reports:msg_123', 'msg_123')).toEqual(send('#reports:msg_123'))
  expect(send('#reports', 'msg_123').thread).toBe('msg_123')
  expect(() => send('#reports:msg_123', 'other')).toThrow(/conflicts/)
  for (const to of ['#REPORTS-1:msg_123', '#reports-1:x', '#reports:', '#reports:x:y', '#reports: x', '#reports:x y', '#reports:x ', '#:x', '#reports/export:x']) {
    expect(parseMessageAddress(to), to).toBeUndefined()
    expect(() => send(to), to).toThrow(/Invalid address/)
  }
})

function mediaHandler(store: ChannelStore) {
  const handler = createVerifiedEvidenceHandler(async url => {
    const target = parseChannelAttachmentUrl(new URL(url).pathname)!
    const media = await store.resolveAttachment(target.channelId, target.messageId, target.sha256)
    return media && { ...media, isCurrent: () => true }
  })
  return (path: string) => handler(new Request(`http://localhost${path}`))
}

// Bot message attachments use the same verified channel media endpoint across destinations.
it('delivers local files through the message tool to a channel, thread and private Bot without exposing source paths', async () => {
  const image = await renderTerminalPng(['Report'])
  // Ticket evidence is grouped by ticket key; this ticket belongs to the #reports project the files are sent to.
  const evidence = join(root, 'state', 'evidence', reportTicket, 'shot.png')
  await mkdir(join(root, 'state', 'evidence', reportTicket), { recursive: true })
  await writeFile(evidence, image)
  await writeFile(join(root, 'state', 'evidence', reportTicket, 'chart.svg'), '<svg/>')
  await writeFile(join(root, 'report.html'), '<script>void 0</script>')
  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Share local files')) return
    const post = await callMessage(spec, { to: '#reports', text: 'Attached files', attachments: [evidence, 'report.html'] })
    results.push(post)
    const thread = post.status === 200 ? JSON.parse(post.body).id : undefined
    results.push(await callMessage(spec, { to: '#reports', thread, text: 'Chart', attachments: [`state/evidence/${reportTicket}/chart.svg`] }))
    // A named Bot has no project, so the private message carries a workspace file only.
    results.push(await callMessage(spec, { to: '@helper', text: 'Report HTML', attachments: ['report.html'] }))
  }
  await dm('chief', 'Share local files')
  await expect.poll(() => results.length).toBe(3)
  expect(results.map(result => result.status), JSON.stringify(results)).toEqual([200, 200, 200])
  await expect.poll(() => kernel.busy).toBe(false)
  await rm(evidence)
  await rm(join(root, 'report.html'))
  const restored = new ChannelStore({ stateRoot: join(root, 'state'), workspaceRoot: root })
  const thread = await restored.listThread({ channelId: reportChannel, threadRootId: JSON.parse(results[0].body).id })
  expect(thread.root).toMatchObject({ text: 'Attached files', authorId: 'chief', attachments: [{ mime: 'image/png' }, { mime: 'text/html' }] })
  const chart = thread.replies.find(reply => reply.text === 'Chart')!
  expect(chart.attachments).toMatchObject([{ mime: 'image/svg+xml' }])
  const events = await rpc.invoke('agent.events', { id: 'helper', afterSeq: 0 }, { transport: 'ipc' }) as { events: { type: string; text?: string }[] }
  const received = events.events.find(event => event.type === 'turn.started')!.text!
  expect(received).not.toContain(root)
  const privateUrls = received.match(/\/api\/channel-media\/[^"\s]+/g)!
  expect(privateUrls).toHaveLength(1)
  expect(await restored.listChannels()).toHaveLength(2)
  const get = mediaHandler(restored)
  const url = (message: typeof chart, index: number) => channelAttachmentUrl(reportChannel, message.id, message.attachments![index].sha256)
  const imageResponse = await get(url(thread.root, 0))
  expect(imageResponse.status).toBe(200)
  expect(Buffer.from(await imageResponse.arrayBuffer())).toEqual(image)
  for (const path of [url(thread.root, 1), url(chart, 0), privateUrls[0]]) {
    const response = await get(path)
    expect(response.headers.get('content-disposition')).toMatch(/^attachment;/)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await response.text()).toBe(path === url(chart, 0) ? '<svg/>' : '<script>void 0</script>')
  }
})

it('refuses unsafe, missing and oversized Bot attachments before publishing any part of a message', async () => {
  const invalid = ['.ssh/config.txt', '.env.local', 'credentials.json', 'private-key.txt', 'api_token.txt', 'state/config.json']
  await mkdir(join(root, '.ssh'))
  for (const name of [...invalid, 'valid.txt', 'large.mp4']) await writeFile(join(root, name), 'test')
  await truncate(join(root, 'large.mp4'), MAX_CHANNEL_VIDEO_BYTES + 1)
  await symlink(join(root, 'state', 'config.json'), join(root, 'alias.json'))
  const paths = [...invalid, 'alias.json', '../other.txt', join(root, 'bots'), 'missing.txt', 'large.mp4']
  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Check attachment refusals')) return
    for (const attachments of [...paths.map(path => ['valid.txt', path]), [], [false], Array(MAX_TICKET_ATTACHMENTS_PER_UPLOAD + 1).fill('valid.txt')]) {
      results.push(await callMessage(spec, { to: '#reports', text: 'Attachment check', attachments }))
    }
  }
  await dm('chief', 'Check attachment refusals')
  await expect.poll(() => results.length).toBe(paths.length + 3)
  expect(results.every(result => result.status === 400), JSON.stringify(results)).toBe(true)
  expect(results[paths.indexOf('missing.txt')].body).toMatch(/not found/)
  expect(results[paths.indexOf('large.mp4')].body).toMatch(/50 MiB/)
  expect((await channels.listMessages({ channelId: reportChannel })).messages).toEqual([])
})

// Source: Bot message attachments, path boundary review. State evidence is readable only for the tickets of the addressed project.
it('attaches evidence of the addressed project’s own tickets and refuses other projects, a sender without a project and other state content', async () => {
  const image = await renderTerminalPng(['Report'])
  const evidence = (key: string) => `state/evidence/${key}/shot.png`
  for (const key of [reportTicket, formatTicket]) {
    await mkdir(join(root, 'state', 'evidence', key), { recursive: true })
    await writeFile(join(root, evidence(key)), image)
  }
  await mkdir(join(root, 'state', 'artifacts'), { recursive: true })
  await writeFile(join(root, 'state', 'artifacts', 'chart.svg'), '<svg/>')
  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Try project evidence')) return
    results.push(await callMessage(spec, { to: '#reports', text: 'Wrong project', attachments: [evidence(formatTicket)] }))
    results.push(await callMessage(spec, { to: '#reports', text: 'Artifact', attachments: ['state/artifacts/chart.svg'] }))
    results.push(await callMessage(spec, { to: '@helper', text: 'Private evidence', attachments: [evidence(reportTicket)] }))
    results.push(await callMessage(spec, { to: '#reports', text: 'Own evidence', attachments: [evidence(reportTicket)] }))
    results.push(await callMessage(spec, { to: `#${formatTicket}`, text: 'Format evidence', attachments: [evidence(formatTicket)] }))
    results.push(await callMessage(spec, { to: `#${formatTicket}`, text: 'Mixed evidence', attachments: [evidence(formatTicket), evidence(reportTicket)] }))
  }
  await dm('chief', 'Try project evidence')
  await expect.poll(() => results.length).toBe(6)
  expect(results.map(result => result.status), JSON.stringify(results)).toEqual([400, 400, 400, 200, 200, 400])
  await expect.poll(() => kernel.busy).toBe(false)
  await expect.poll(() => turns.filter(turn => turn.meta.owner?.kind === 'ticket-bot' && turn.prompt.includes('Format evidence')).length).toBe(1)
  const restored = new ChannelStore({ stateRoot: join(root, 'state'), workspaceRoot: root })
  const get = mediaHandler(restored)
  const serve = async (url: string) => {
    const response = await get(url)
    return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) }
  }
  const posted = (await restored.listMessages({ channelId: reportChannel })).messages.find(message => message.text === 'Own evidence')!
  expect(posted.attachments).toMatchObject([{ name: 'shot.png', mime: 'image/png', bytes: image.length }])
  expect(await serve(channelAttachmentUrl(reportChannel, posted.id, posted.attachments![0].sha256))).toEqual({ status: 200, bytes: image })
  const delivered = (await history(formatTicket)).filter(message => message.attachments?.length)
  expect(delivered.map(message => message.text)).toEqual(['Format evidence'])
  expect(await serve(delivered[0].attachments![0])).toEqual({ status: 200, bytes: image })
})

// Source: Bot message attachments, path boundary review. A root's own ancestors and compound names such as `auth-service` are not credentials.
it('sends ordinary files from directories named like credentials and still refuses credential files', async () => {
  const base = await mkdtemp(join(tmpdir(), 'message-names-'))
  const vault = join(base, 'token-vault')
  try {
    vi.stubEnv('TMPDIR', vault)
    for (const [path, text] of [['auth-service/notes.txt', 'notes'], ['sso-auth/readme.md', '# Readme'], ['tokens.json', '{}'], ['.env.local', 'A=1']] as const) {
      await mkdir(join(root, path, '..'), { recursive: true })
      await writeFile(join(root, path), text)
    }
    await mkdir(vault)
    await mkdir(join(vault, 'design-tokens'))
    await writeFile(join(vault, 'design-tokens', 'report.txt'), 'report')
    await writeFile(join(vault, 'clip.txt'), 'clip')
    const results: Awaited<ReturnType<typeof callMessage>>[] = []
    respond = async spec => {
      if (!spec.prompt.includes('Try ordinary names')) return
      results.push(await callMessage(spec, { to: '#reports', text: 'Ordinary files',
        attachments: ['auth-service/notes.txt', 'sso-auth/readme.md', join(vault, 'design-tokens', 'report.txt'), join(vault, 'clip.txt')] }))
      results.push(await callMessage(spec, { to: '#reports', text: 'Denied tokens', attachments: ['tokens.json'] }))
      results.push(await callMessage(spec, { to: '#reports', text: 'Denied env', attachments: ['.env.local'] }))
    }
    await dm('chief', 'Try ordinary names')
    await expect.poll(() => results.length).toBe(3)
    expect(results.map(result => result.status), JSON.stringify(results)).toEqual([200, 400, 400])
    expect(results.slice(1).map(result => result.body)).toEqual(['Attachment path is not allowed', 'Attachment path is not allowed'])
    const posted = (await channels.listMessages({ channelId: reportChannel })).messages.find(message => message.text === 'Ordinary files')!
    expect(posted.attachments!.map(file => file.name)).toEqual(['notes.txt', 'readme.md', 'report.txt', 'clip.txt'])
  } finally { await rm(base, { recursive: true, force: true }) }
})

type Sender = 'ticket' | 'project' | 'chief' | 'helper'

it('launches a private Bot turn under its own durable wake', async () => {
  respond = () => {}
  await dm('chief', 'Hello there')
  await expect.poll(() => turns.length).toBe(1)
  expect(turns[0].meta.owner).toEqual({ kind: 'bot-wake', ref: turns[0].meta.runId })
})

it('keeps replies local when message is off in a DM, project channel and external conversation', async () => {
  for (const id of ['helper', 'reports-bot']) await kernel.updatePermission({ id, permission: 'message', enabled: false })
  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    for (const to of ['#formats', '@chief']) results.push(await callMessage(spec, { to, text: 'Forward' }))
  }
  await dm('helper', 'Answer privately')
  await channelPost(reportChannel, 'Answer here')
  const external = { connectorId: 'mock', platform: 'mock', chatType: 'dm' as const, chatId: 'alice' }
  const channel = await channels.ensureExternalChannel({ ...external, botId: 'helper', name: 'Alice' })
  await channels.postExternalMessage({ channelId: channel.id, authorId: 'alice', authorKind: 'user', text: 'Answer externally' }, 'incoming')
  await kernel.wakeExternal({ wakeId: 'external', botId: 'helper', channelId: channel.id, messageId: 'incoming', text: 'Answer externally',
    external: { ...external, senderDisplayName: 'Alice', incomingMessageId: 'incoming' } })
  await expect.poll(() => results.length).toBe(6)
  await expect.poll(() => kernel.busy).toBe(false)
  expect(turns).toHaveLength(3)
  for (const turn of turns) expect(turn.tools?.customTools?.map(t => t.name)).not.toContain('message')
  for (const result of results) expect(result).toEqual({ status: 400, body: 'Permission disabled: message' })
  expect((await channels.listMessages({ channelId: formatChannel })).messages).toEqual([])
  const [request] = (await channels.listMessages({ channelId: reportChannel })).messages
  expect((await channels.listThread({ channelId: reportChannel, threadRootId: request.id })).replies).toMatchObject([{ text: 'Acknowledged' }])
  expect((await channels.listMessages({ channelId: channel.id })).messages.at(-1)?.text).toBe('Acknowledged')
  const events = await rpc.invoke('agent.events', { id: 'helper', afterSeq: 0 }, { transport: 'ipc' })
  expect(JSON.stringify(events)).toContain('Acknowledged')
})

// The helper has only the reports root. The project Bot keeps its own ticket channels.
it.each(['ticket', 'project', 'chief', 'helper'] as const)('enforces every address permission for the %s sender', async sender => {
  if (sender === 'helper') await kernel.updatePermission({ id: 'helper', projects: ['reports'] })
  const targets = [
    { to: '#reports', allowed: sender !== 'ticket' },
    { to: '#formats', allowed: sender === 'chief' },
    { to: `#${reportTicket}`, allowed: sender !== 'ticket' },
    { to: `#${formatTicket}`, allowed: sender === 'chief' },
    { to: '@chief', allowed: sender === 'helper' }, { to: '@helper', allowed: sender === 'chief' },
    { to: 'worker', allowed: false }, { to: 'chief', allowed: false }, { to: reportTicket, allowed: false }, { to: '#root', allowed: false },
    { to: '@reports-bot', allowed: sender !== 'project' }, { to: '@formats-bot', allowed: sender === 'chief' }, { to: '@ticket-bot', allowed: false },
  ]
  // Every refusal names exactly what this sender may address.
  const allowedTargets: Record<Sender, string> = {
    ticket: `Allowed targets from #${reportTicket}: "@reports-bot" (project Bot). Use agent_session to run or resume worker/reviewer sessions.`,
    project: `Allowed targets from #reports: "#reports", "#reports:<threadId>", "#${reportTicket}" (ticket channels of this project).`,
    chief: 'Allowed targets from @chief: project channels (#reports, #formats), ticket channels ("#<KEY>"), Bots (@formats-bot, @helper, @reports-bot).',
    helper: 'Allowed targets from @helper: project channels (#reports), ticket channels ("#<KEY>"), Bots (@chief, @reports-bot).',
  }
  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Try address matrix')) return
    for (const target of targets) results.push(await callMessage(spec, { to: target.to, text: `Deliver to ${target.to}` }))
  }
  if (sender === 'ticket') await chat(reportTicket, 'Try address matrix')
  else if (sender === 'project') await channelPost(reportChannel, 'Try address matrix')
  else await dm(sender, 'Try address matrix')
  await expect.poll(() => results.length).toBe(targets.length)
  expect(results.map(result => result.status)).toEqual(targets.map(({ allowed }) => allowed ? 200 : 400))
  const body = (to: string) => results[targets.findIndex(target => target.to === to)].body
  for (const { to, allowed } of targets) if (!allowed) expect(body(to), to).toContain(allowedTargets[sender])
  // Distinguish invalid addresses, missing permissions and self-messages.
  const notAllowed = (to: string) => expect(body(to), to).toContain('This sender is not allowed to message that address.')
  for (const to of ['worker', 'chief', reportTicket, '#root']) expect(body(to), to).toContain('Invalid address.')
  if (sender === 'ticket' || sender === 'project') { notAllowed('@chief'); notAllowed('@helper') }
  if (sender === 'ticket') {
    notAllowed(`#${formatTicket}`)
    notAllowed('#reports')
  }
  if (sender === 'project') {
    expect(body('#formats')).toContain('Unknown project channel')
    expect(body('@reports-bot')).toContain('@reports-bot cannot message itself')
  }
  if (sender === 'chief') {
    expect(body('@chief')).toContain('@chief cannot message itself')
    expect(body('@ticket-bot')).toContain('No enabled Bot is registered as @ticket-bot')
  }
  if (sender === 'helper') {
    expect(body('#formats')).toContain('Unknown project channel')
    expect(body(`#${formatTicket}`)).toContain('Unknown ticket channel')
    expect(body('worker')).not.toContain('#formats')
    expect(body('@helper')).toContain('@helper cannot message itself')
  }

  await idle()
  expect(turns.filter(turn => turn.prompt.includes('Deliver to @reports-bot'))).toHaveLength(sender === 'project' ? 0 : 1)
  expect(turns.filter(turn => turn.prompt.includes('Deliver to @formats-bot'))).toHaveLength(sender === 'chief' ? 1 : 0)
  for (const [channelId, index] of [[reportChannel, 0], [formatChannel, 1]] as const) {
    const feed = (await channels.listMessages({ channelId })).messages
    const { to, allowed } = targets[index]
    if (sender === 'ticket') expect(feed).toEqual([])
    expect(feed.filter(message => message.text === `Deliver to ${to}`)).toHaveLength(allowed ? 1 : 0)
  }
  for (const { to, allowed } of targets.slice(2, 4)) {
    const delivered = (await history(to.slice(1))).filter(message => message.text === `Deliver to ${to}`)
    expect(delivered.map(message => message.authorName)).toEqual(allowed ? [sender === 'project' ? '#reports' : sender] : [])
  }
  const recipient = sender === 'helper' ? 'chief' : 'helper'
  const received = await rpc.invoke('agent.events', { id: recipient, afterSeq: 0 }, { transport: 'ipc' }) as { events: { type: string; text?: string }[] }
  expect(received.events.filter(event => event.type === 'turn.started' && event.text?.startsWith('[message from'))).toMatchObject(sender === 'chief' || sender === 'helper'
    ? [{ text: `[message from ${sender}] Deliver to @${recipient}` }] : [])
})

// Source: Unified channel and named Bot addressing spec, section 1.1: only the ticket key is case-insensitive.
it('delivers a lowercase ticket channel address to the ticket and names the exact targets for a wrong-case or unknown channel', async () => {
  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Try case')) return
    results.push(await callMessage(spec, { to: `#${reportTicket.toLowerCase()}`, text: 'Lowercase address' }))
    results.push(await callMessage(spec, { to: '#Reports', text: 'Wrong case project' }))
  }
  await channelPost(reportChannel, 'Try case')
  await expect.poll(() => results.length).toBe(2)
  expect(results.map(result => result.status)).toEqual([200, 400])
  expect(results[1].body).toBe(`Invalid address. Unknown project channel "#Reports". Allowed targets from #reports: "#reports", "#reports:<threadId>", "#${reportTicket}" (ticket channels of this project).`)
  const chief: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Try unknown channel')) return
    chief.push(await callMessage(spec, { to: '#Reports', text: 'Unknown project' }))
  }
  await dm('chief', 'Try unknown channel')
  await expect.poll(() => chief.length).toBe(1)
  expect(chief[0]).toEqual({ status: 400, body: 'Invalid address. Unknown project channel "#Reports". Allowed targets from @chief: project channels (#reports, #formats), ticket channels ("#<KEY>"), Bots (@formats-bot, @helper, @reports-bot).' })
  await expect.poll(() => turns.filter(turn => turn.meta.owner?.kind === 'ticket-bot').length).toBe(1)
  expect((await history(reportTicket)).filter(message => message.text === 'Lowercase address')).toMatchObject([{ authorId: '#reports', authorName: '#reports' }])
})

// Source: Unified channel and named Bot addressing spec, section 1.2: a project channel addresses the ticket channels of its root project, sub-projects included, and no other.
it('delivers a project channel’s ruling to a direct and a sub-project ticket channel and refuses a ticket of another root project', async () => {
  expect(rootProjectOf('reports/export')).toBe('reports')
  const direct = (await tickets.operations['ticket.create']({ title: 'Quarterly report', project: 'reports' })).key
  const subProject = (await tickets.operations['ticket.create']({ title: 'Export filter', project: 'reports/export' })).key
  const foreign = (await tickets.operations['ticket.create']({ title: 'Choose format', project: 'formats/json' })).key
  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Try sub-project tickets')) return
    for (const key of [direct, subProject, foreign]) results.push(await callMessage(spec, { to: `#${key}`, text: `Ruling for ${key}` }))
  }
  await channelPost(reportChannel, 'Try sub-project tickets')
  await expect.poll(() => results.length).toBe(3)
  expect(results.map(result => result.status)).toEqual([200, 200, 400])
  // The refusal lists this project's ticket channels, sub-project ones included, and never the other root's.
  expect(results[2].body).toContain('Unknown ticket channel')
  expect(results[2].body).toContain('Allowed targets from #reports: ')
  for (const key of [direct, subProject, reportTicket]) expect(results[2].body).toContain(`"#${key}"`)
  expect(results[2].body.split('Allowed targets')[1]).not.toContain(`"#${foreign}"`)
  await expect.poll(() => turns.filter(turn => turn.meta.owner?.kind === 'ticket-bot').length).toBe(2)
  for (const key of [direct, subProject]) {
    expect((await history(key)).filter(message => message.text === `Ruling for ${key}`)).toMatchObject([{ authorId: '#reports', authorName: '#reports' }])
  }
  expect((await history(foreign)).filter(message => message.authorKind !== 'system')).toEqual([])
})

// Source: Unified channel and named Bot addressing spec, section 1.3: thread applies to a project channel only; a review has exactly whatChanged, whatVerified and reason.
it('refuses a thread on a ticket channel address and a review with a missing or an unknown field', async () => {
  const project: Awaited<ReturnType<typeof callMessage>>[] = [], ticket: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Try thread and review')) return
    if (spec.meta.owner?.kind === 'ticket-bot') {
      ticket.push(await callMessage(spec, { to: '@reports-bot', text: 'Incomplete review', category: 'human_review', review: { whatChanged: 'Guard', whatVerified: 'Spec tests' } }))
      ticket.push(await callMessage(spec, { to: '@reports-bot', text: 'Expanded review', category: 'human_review', review: { whatChanged: 'Guard', whatVerified: 'Spec tests', reason: 'Decide', verdict: 'pass' } }))
    } else project.push(await callMessage(spec, { to: `#${reportTicket}`, text: 'Ruling in a thread', thread: 'msg_thread-root' }))
  }
  await channelPost(reportChannel, 'Try thread and review')
  await chat(reportTicket, 'Try thread and review')
  await expect.poll(() => project.length + ticket.length).toBe(3)
  expect(project[0]).toEqual({ status: 400, body: 'Supply a thread root ID only with a channel address or current channel.' })
  expect(ticket.map(result => result.status)).toEqual([400, 400])
  for (const { body } of ticket) expect(body).toBe('Supply the review summary as whatChanged, whatVerified and reason.')
  expect(turns.filter(turn => turn.prompt.includes(`[message from ticket-bot:${reportTicket}]`))).toEqual([])
  expect((await history(reportTicket)).filter(message => message.authorId === '#reports')).toEqual([])
})

it.each(['DM', 'routine'])('queues messages from a %s task result in order with a busy owner’s routine', async origin => {
  await kernel.updatePermission({ id: 'chief', permission: 'agent', enabled: true })
  const routine = (botId: string, prompt: string) => kernel.wakeRoutine({ id: '01234567', botId, prompt, intervalMinutes: 60,
    state: 'active', createdAt: new Date().toISOString(), runCount: 0 })
  const entered = deferred<void>(), release = deferred<void>(), sent = deferred<void>()
  const received: string[] = []
  respond = async spec => {
    if (spec.meta.owner?.kind === 'bot-task') return
    const input = spec.prompt.split('\nCurrent message: ').at(-1)!
    try {
      if (input.includes('Hold the owner')) {
        entered.resolve()
        await release.promise
      } else if (input.endsWith('Check export')) {
        await callTool(spec, 'load_tools', { groups: ['agent'] })
        expect(await callTool(spec, 'agent', { op: 'start', task: 'Inspect export' })).toMatchObject({ status: 200 })
      } else if (input.startsWith('[wake:agent-task ')) {
        expect(spec.tools?.customTools?.map(t => t.name)).toContain('message')
        const first = await callMessage(spec, { to: '#reports', text: 'Export checked' }, 'first')
        expect(first.status, first.body).toBe(200)
        expect(await callMessage(spec, { to: '#reports', text: 'Export checked' }, 'first')).toEqual(first)
        await routine('reports-bot', 'Check queue')
        expect(await callMessage(spec, { to: '@reports-bot', text: 'Review export' })).toMatchObject({ status: 200 })
        sent.resolve()
      } else received.push(input)
    } catch (error) { sent.reject(error) }
  }
  await channelPost(reportChannel, 'Hold the owner')
  try {
    await entered.promise
    if (origin === 'DM') await dm('chief', 'Check export')
    else await routine('chief', 'Check export')
    await sent.promise
    expect(received).toEqual([])
  } finally { release.resolve() }
  await idle()
  expect(received).toEqual(['[message from chief] Export checked', '[wake:routine 01234567] Check queue', '[message from chief] Review export'])
})

it('publishes addressed replies in their thread and processes each once after the channel is free', async () => {
  const thread = await channels.postMessage({ channelId: reportChannel, authorId: 'board', authorKind: 'system', text: 'Discussion' })
  const entered = deferred<void>(), release = deferred<void>(), sent = deferred<string[]>()
  respond = async spec => {
    if (spec.prompt.includes('Hold the channel')) {
      entered.resolve()
      await release.promise
    }
    if (!spec.prompt.includes('Send queued channel messages')) return
    const send = (text: string, id: string) => callMessage(spec, { to: '#reports', text, thread: thread.id }, id)
    try {
      const results = await Promise.all([send('First update', 'first'), send('First update', 'first')])
      results.push(await send('Second update', 'second'))
      expect(results.map(result => result.status)).toEqual([200, 200, 200])
      sent.resolve(results.map(result => JSON.parse(result.body).id))
    } catch (error) { sent.reject(error) }
  }
  await rpc.invoke('channel.thread.reply', { channelId: reportChannel, threadRootId: thread.id, authorKind: 'user', authorId: 'user', text: 'Hold the channel' })
  try {
    await entered.promise
    await dm('chief', 'Send queued channel messages')
    const [first, retry, second] = await sent.promise
    expect(first).toMatch(/^msg-[\da-f-]{36}$/)
    expect(retry).toBe(first)
    expect(second).not.toBe(first)
    const before = await channels.listThread({ channelId: reportChannel, threadRootId: thread.id })
    expect(before.replies.slice(1).map(message => message.id)).toEqual([first, second])
    expect(turns.filter(turn => turn.prompt.includes('[message from chief]'))).toHaveLength(0)
  } finally { release.resolve() }
  await idle()
  const injected = turns.filter(turn => turn.prompt.includes('[message from chief]'))
  expect(injected.map(turn => turn.prompt.split('\nCurrent message: ').at(-1))).toEqual([
    '[message from chief] First update', '[message from chief] Second update',
  ])
  const result = await rpc.invoke('channel.thread.list', { channelId: reportChannel, threadRootId: thread.id })
  expect(result).toMatchObject({ replies: [expect.anything(), expect.anything(), expect.anything(),
    { authorName: '#reports' }, { authorName: '#reports' }, { authorName: '#reports' }] })
})

it('processes addressed messages and ticket events in order behind an existing chat turn', async () => {
  const entered = deferred<void>(), release = deferred<void>(), sent = deferred<void>()
  respond = async spec => {
    if (spec.meta.owner?.kind === 'ticket-bot' && spec.prompt.includes('Hold the ticket')) {
      entered.resolve()
      await release.promise
    }
    if (!spec.prompt.includes('Send queued ticket messages')) return
    try {
      const first = await callMessage(spec, { to: `#${reportTicket}`, text: 'First ticket update' }, 'first')
      expect(await callMessage(spec, { to: `#${reportTicket}`, text: 'First ticket update' }, 'first')).toEqual(first)
      await tickets.chat!.ticketChanged(reportTicket, 'edit', 'ticket.updated', { description: 'New format' })
      const second = await callMessage(spec, { to: `#${reportTicket}`, text: 'Second ticket update' }, 'second')
      expect([first.status, second.status]).toEqual([200, 200])
      sent.resolve()
    } catch (error) { sent.reject(error) }
  }
  const busy = chat(reportTicket, 'Hold the ticket')
  try {
    await entered.promise
    await dm('chief', 'Send queued ticket messages')
    await sent.promise
    expect(turns.filter(turn => turn.meta.owner?.kind === 'ticket-bot')).toHaveLength(1)
  } finally { release.resolve() }
  await busy
  while (tickets.chat!.isActive(reportTicket)) await setImmediate()
  expect((await history(reportTicket)).filter(message => message.authorId === 'chief').map(message => message.text)).toEqual(['First ticket update', 'Second ticket update'])
  const injected = turns.filter(turn => turn.meta.owner?.kind === 'ticket-bot').slice(1)
  expect(injected.map(turn => JSON.parse(turn.prompt.split('\n')[1]).triggers)).toMatchObject([
    [{ kind: 'ticket.message', message: { author: 'chief', text: 'First ticket update' } }],
    [{ kind: 'ticket.updated', changes: { description: 'New format' } }],
    [{ kind: 'ticket.message', message: { author: 'chief', text: 'Second ticket update' } }],
  ])
})

it('rejects report fields on other routes and rechecks the ticket binding at delivery', async () => {
  const sender = { kind: 'ticket', key: reportTicket, root: 'formats' } as const
  const args = { to: '@formats-bot', text: 'A decision is needed.', category: 'product_decision' }
  const ids = { runId: 'run', callId: 'call' }
  expect(() => messageTrigger(args, messageScope({ kind: 'bot', id: 'chief' }), ids)).toThrow(/only to a private report/)
  expect(() => messageTrigger(args, messageScope({ ...sender, root: 'reports' }), ids)).toThrow(/@reports-bot/)
  const trigger = messageTrigger(args, messageScope(sender), ids)
  await expect(kernel.deliverMessage(sender, trigger)).rejects.toThrow(/@reports-bot/)
  await expect(kernel.deliverMessage(sender, { ...trigger, address: { kind: 'channel', root: 'reports' }, report: undefined })).rejects.toThrow(/@reports-bot/)
  expect(turns).toEqual([])
  expect((await channels.listMessages({ channelId: reportChannel })).messages).toEqual([])
})

it('ST-2 privately delivers a ticket report, its evidence and its attachments without a public post or DM', async () => {
  const { key } = await tickets.operations['ticket.create']({ title: 'Export report', project: 'reports/export',
    spec_tests: [{ feature: 'Export', rule: 'Runs', example: 'Exports a file', kind: 'example', status: 'passed', evidence: 'Exported' },
      { feature: 'Export', rule: 'Format', example: 'CSV columns', kind: 'example', status: 'pending' }] })
  const evidence = `state://evidence/${key}/12345678/preview.png`
  const file = `state/evidence/${key}/12345678/preview.png`
  const image = await renderTerminalPng(['Preview'])
  await mkdir(join(root, 'state', 'evidence', key, '12345678'), { recursive: true })
  await writeFile(join(root, file), image)
  TicketBoard.run(root, false, board => {
    board.claim(key, { todo_id: '12345678', worktree_id: '12345678', branch: 'wrenyard/12345678' })
    board.handoff(key, 'abcd1234', [{ kind: 'screenshot', uri: evidence, sha256: createHash('sha256').update(image).digest('hex'), bytes: image.length, width: image.readUInt32BE(16), height: image.readUInt32BE(20) }])
  })
  const text = '核'.repeat(299) + '🧪'
  const review = { whatChanged: 'Added the empty-filter guard.', whatVerified: 'Ran the export spec tests.', reason: '核'.repeat(119) + '🧪',
    headline: 'Decide the empty filter behavior.', question: 'Export an empty file?' }
  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  const views: Awaited<ReturnType<typeof callTool>>[] = []
  const to = '@reports-bot'
  const other = await channels.storePrivateMessage(to, 'other', 'chief', 'Previous turn', [file], { ownsTicket: async ticket => ticket === key })
  respond = async spec => {
    if (spec.meta.owner?.kind !== 'ticket-bot') {
      const attachment = spec.prompt.match(/\/api\/channel-media\/private-[a-f0-9]{32}\/[^"\s]+/)?.[0]
      for (const id of [attachment, evidence, channelAttachmentUrl(other.channelId, other.id, other.attachments![0].sha256)]) {
        views.push(id === evidence ? await callTool(spec, 'ticket_attachments_view', { key, id }) : await callTool(spec, 'evidence_view', { id }))
      }
      return
    }
    expect(spec.systemPrompt).toContain(`Report privately to this ticket’s project Bot with message to: "@reports-bot"`)
    const tool = ticketChannelMessageTool('reports')
    expect(tool.description).toContain(`Report privately to this ticket's project Bot with to: "@reports-bot".`)
    expect(tool.description).toContain('category (product_decision, scope_change, external_blocker, human_review) and a review summary (whatChanged, whatVerified, reason)')
    expect(tool.parameters.properties).not.toHaveProperty('verificationOnly')
    // The bridge exposes exactly that declarative tool definition.
    const messageTool = spec.tools!.customTools!.find(item => item.name === tool.name)
    expect(messageTool).toMatchObject({ name: tool.name, description: tool.description, parameters: tool.parameters })
    results.push(await callMessage(spec, { to, text: 'The empty filter needs a product decision.', verificationOnly: 'media' }))
    results.push(await callMessage(spec, { to, text: 'The empty filter needs a product decision.', category: 'local_rework', review }))
    const report = { to, text, category: 'product_decision', review, attachments: [file] }
    const before = TicketBoard.run(root, true, board => board.view(key))
    results.push(await callMessage(spec, { ...report, text: `${text}字` }))
    for (const field of ['whatChanged', 'whatVerified', 'reason']) {
      results.push(await callMessage(spec, { ...report, review: { ...review, [field]: `${review.reason}字` } }))
    }
    expect(TicketBoard.run(root, true, board => board.view(key))).toEqual(before)
    expect((await channels.listMessages({ channelId: reportChannel })).messages).toEqual([])
    results.push(await callMessage(spec, report))
  }
  await chat(key, 'Report to the project')
  expect(results.map(result => result.status)).toEqual([400, 400, 400, 400, 400, 400, 200])
  expect(results[0].body).toContain('Invalid ticket tool arguments')
  expect(results[1].body).toContain('Choose a channel escalation category: product_decision, scope_change, external_blocker, human_review')
  expect(results[2].body).toContain('Report text is 301 characters; the limit is 300.')
  for (const [index, field] of ['whatChanged', 'whatVerified', 'reason'].entries()) {
    expect(results[index + 3].body).toContain(`${field} is 121 characters; the limit is 120.`)
  }
  await idle()
  expect((await channels.listMessages({ channelId: reportChannel })).messages).toEqual([])
  expect(kernel.list().map(bot => bot.id)).not.toContain('reports-bot')
  await expect(kernel.events('reports-bot', 0)).rejects.toThrow(/unknown bot/)
  expect(kernel.alerts()).toEqual([])
  expect(views.map(view => view.status), JSON.stringify(views)).toEqual([200, 200, 400])
  expect(JSON.parse(JSON.parse(views[0].body)[0].text)).toMatchObject({ name: 'preview.png', imageStatus: 'text-only' })
  expect(JSON.parse(JSON.parse(views[1].body)[0].text)).toMatchObject({ id: evidence, kind: 'screenshot' })
  expect(views[2].body).toContain('from this conversation')
  const envelope = [
    `[report from #${key}] Export report · in_progress · gates 1/2`,
    'category: product_decision',
    `whatChanged: ${review.whatChanged}`, `whatVerified: ${review.whatVerified}`, `reason: ${review.reason}`,
    `headline: ${review.headline}`, `question: ${review.question}`, `evidence: ${evidence}`,
  ].join('\n')
  const wake = turns.find(turn => turn.prompt.includes(`[message from ticket-bot:${key}]`))!
  expect(wake.systemPrompt).toContain('Handle every private ticket Bot report')
  expect(wake.prompt).toContain(`[message from ticket-bot:${key}] ${text}\nAttachments:`)
  expect(wake.prompt).toContain(envelope)
  expect(wake.prompt).not.toContain(root)
  expect(wake.retentionTicketKeys).toEqual([key])
})

it('ST-3 queues private reports while busy and posts only explicit owner messages to the channel and thread', async () => {
  const thread = await channels.postMessage({ channelId: reportChannel, authorKind: 'system', authorId: 'board', text: 'Discussion' })
  const entered = deferred<void>(), release = deferred<void>()
  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (spec.prompt.includes('Hold the owner')) {
      entered.resolve()
      await release.promise
    } else if (spec.prompt.includes('First report')) {
      results.push(await callMessage(spec, { to: '#reports', text: 'Announcement' }))
      results.push(await callMessage(spec, { to: `#reports:${thread.id}`, text: 'Follow-up' }))
    }
  }
  const sender = { kind: 'ticket', key: reportTicket, root: 'reports' } as const
  const send = (text: string) => kernel.deliverMessage(sender, messageTrigger({ to: '@reports-bot', text }, messageScope(sender), { runId: 'batch', callId: text }))
  try {
    await send('Hold the owner')
    await entered.promise
    await send('First report')
    await send('First report')
    await send('Second report')
    expect(turns).toHaveLength(1)
  } finally { release.resolve() }
  await idle()
  expect(turns.slice(1).map(turn => turn.prompt.match(/(?:First|Second) report/g))).toEqual([['First report'], ['Second report']])
  expect(results.map(result => result.status)).toEqual([200, 200])
  expect((await channels.listMessages({ channelId: reportChannel })).messages).toMatchObject([
    { id: thread.id }, { authorId: 'reports-bot', text: 'Announcement' },
  ])
  expect((await channels.listThread({ channelId: reportChannel, threadRootId: thread.id })).replies).toMatchObject([
    { authorId: 'reports-bot', text: 'Follow-up' },
  ])
})

it('carries the accepted review disposition into the private owner turn exactly once', async () => {
  const sender = { kind: 'ticket', key: reportTicket, root: 'reports' } as const
  const review = { whatChanged: 'Added CSV', whatVerified: 'Export passed', reason: 'Decide on release' }
  const report = messageTrigger({ to: '@reports-bot', text: review.reason, category: 'human_review', review }, messageScope(sender), { runId: 'review', callId: 'handoff' })
  const accept = vi.fn(() => {
    TicketBoard.run(root, false, board => {
      board.claim(reportTicket, { todo_id: '12345678', worktree_id: '12345678', branch: 'export' })
      const candidate = board.handoff(reportTicket, 'abcd1234')
      board.recordReview(reportTicket, 'abcd1234', reviewIntentHash(candidate), { ...review, decisionNeeded: true, channelMessageId: report.id }, [])
    })
  })
  const verdicts: Awaited<ReturnType<typeof callTool>>[] = []
  respond = async spec => {
    if (spec.meta.owner?.kind === 'bot-wake') {
      verdicts.push(await callTool(spec, 'ticket_rework', { key: reportTicket, text: 'Update CSV.' }))
    }
  }
  tickets.engine.state.writeTodo({ id: '12345678', project: 'reports/export', ticket_key: reportTicket, attempt: 1, worktree_id: '12345678',
    worktree_path: root, branch: 'export', status: 'ready', candidate_commit: 'abcd1234', worker: {} } as Parameters<typeof tickets.engine.state.writeTodo>[0])
  await kernel.deliverMessage(sender, report, accept)
  await kernel.deliverMessage(sender, report, accept)
  await idle()
  expect(accept).toHaveBeenCalledTimes(1)
  expect(verdicts.map(result => result.status), JSON.stringify(verdicts)).toEqual([200])
  const ticket = await TicketBoard.readLatest(root, board => board.view(reportTicket))
  expect(ticket.history.at(-2)).toMatchObject({ actor: 'bot:reports-bot', reason: 'Update CSV.', to_status: 'todo' })
  expect(turns.filter(turn => turn.meta.owner?.kind === 'bot-wake')).toHaveLength(1)
  expect(turns[0].prompt).toContain(`Ticket ${reportTicket} requests a decision on delivery`)
  expect(turns[0].prompt).not.toMatch(/candidate|abcd1234/)
  expect(turns[0].prompt).toContain('ticket_deliver')
  expect((await channels.listMessages({ channelId: reportChannel })).messages).toEqual([])
})

it('tells a ticket without a project that it has no project Bot to report to', async () => {
  const { key } = await tickets.operations['ticket.create']({ title: 'Loose note' })
  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (spec.meta.owner?.kind !== 'ticket-bot') return
    expect(spec.systemPrompt).toContain('This ticket has no project Bot to report to')
    results.push(await callMessage(spec, { to: '@reports-bot', text: 'Anyone there?' }))
    results.push(await callMessage(spec, { to: 'worker', text: 'Continue' }))
  }
  await chat(key, 'Say hello')
  expect(results.map(result => result.status)).toEqual([400, 400])
  expect(results[0].body).toBe(`This sender is not allowed to message that address. Allowed targets from #${key}: none, this ticket has no project Bot to report to. Use agent_session to run or resume worker/reviewer sessions.`)
  expect(results[1].body).toBe(`Invalid address. Allowed targets from #${key}: none, this ticket has no project Bot to report to. Use agent_session to run or resume worker/reviewer sessions.`)
  expect((await channels.listMessages({ channelId: reportChannel })).messages).toEqual([])
})

// Source: Unified rich message layer spec, ST-1 & ST-2.
it('ST-2 sends text, hydrated ticket/evidence/diff cards and attachments in one channel thread message without split replies', async () => {
  await tickets.operations['ticket.update']({ key: reportTicket, title: 'Updated export report' })
  const evidenceUri = `state://evidence/${reportTicket}/shot.png`
  TicketBoard.run(root, false, board => {
    board.claim(reportTicket, { todo_id: 'todo-1', worktree_id: 'wt-1', branch: 'export' })
    board.handoff(reportTicket, 'a'.repeat(40), [{ kind: 'screenshot', uri: evidenceUri, sha256: 'a'.repeat(64), bytes: 128 }])
  })
  await writeFile(join(root, 'notes.md'), '# Release notes\n')

  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Send rich update')) return
    // Reject empty text orphan card and manual live-run card.
    results.push(await callMessage(spec, { text: '  ', cards: [{ kind: 'ticket', ticketKey: reportTicket }] }))
    results.push(await callMessage(spec, {
      text: 'Manual run card',
      cards: [{ kind: 'live-run', runId: 'r1', actor: 'worker', model: 'm', status: 'running', summary: 'Working' }],
    }))
    // Omitted `to` defaults to the current channel thread, hydrates latest ticket/evidence/diff data and attaches files in one message.
    results.push(await callMessage(spec, {
      text: '已整理最新单据进展和附件。',
      cards: [
        { kind: 'ticket', ticketKey: reportTicket.toLowerCase() },
        { kind: 'evidence', ticketKey: reportTicket.toLowerCase() },
        { kind: 'diff', ticketKey: reportTicket.toLowerCase(), commitCount: 2, summary: 'Export diff' },
      ],
      attachments: ['notes.md'],
    }))
  }

  const rootMsg = await channelPost(reportChannel, 'Send rich update') as { message: { id: string } }
  await expect.poll(() => results.length).toBe(3)
  await idle()
  expect(results.map(result => result.status), JSON.stringify(results)).toEqual([400, 400, 200])
  expect(results[1].body).toContain('live-run')

  const thread = await channels.listThread({ channelId: reportChannel, threadRootId: rootMsg.message.id })
  // Only ONE reply in the thread (no duplicate trailing assistant text message).
  expect(thread.replies).toHaveLength(1)
  expect(thread.replies[0]).toMatchObject({
    text: '已整理最新单据进展和附件。',
    authorId: 'reports-bot',
    attachments: [{ name: 'notes.md', mime: 'text/markdown' }],
    cards: [
      { kind: 'ticket', ticketKey: reportTicket, title: 'Updated export report', status: 'in_progress', project: 'reports/export', specSummary: { passed: 0, total: 0 } },
      { kind: 'evidence', ticketKey: reportTicket, summary: 'Updated export report', artifacts: [{ uri: evidenceUri, mediaType: 'image' }] },
      { kind: 'diff', ticketKey: reportTicket, commitCount: 0, summary: 'Export diff' },
    ],
  })
})

it('rejects invalid or unauthorized evidence URIs and more than 5 ticket cards per message', async () => {
  // Unit check: 5 ticket cards (even alongside non-ticket cards) are accepted, while 6 ticket cards are rejected.
  const fiveTickets = Array.from({ length: 5 }, (_, i) => ({ kind: 'ticket', ticketKey: `REP-${i + 1}` }))
  expect(parseMessageCards([...fiveTickets, { kind: 'diff', ticketKey: 'REP-1' }])).toHaveLength(6)
  expect(() => parseMessageCards([...fiveTickets, { kind: 'ticket', ticketKey: 'REP-6' }])).toThrow(/At most 5 ticket cards/)

  const otherReportTicket = (await tickets.operations['ticket.create']({ title: 'Other export report', project: 'reports/export' })).key
  const ownEvidence = `state://evidence/${reportTicket}/own.png`
  const otherSameProjectEvidence = `state://evidence/${otherReportTicket}/other.png`
  const foreignProjectEvidence = `state://evidence/${formatTicket}/foreign.png`
  TicketBoard.run(root, false, board => {
    for (const [key, uri, id] of [
      [reportTicket, ownEvidence, 'todo-own'],
      [otherReportTicket, otherSameProjectEvidence, 'todo-other'],
      [formatTicket, foreignProjectEvidence, 'todo-foreign'],
    ] as const) {
      board.claim(key, { todo_id: id, worktree_id: id, branch: id })
      board.handoff(key, 'b'.repeat(40), [{ kind: 'screenshot', uri, sha256: 'b'.repeat(64), bytes: 64 }])
    }
  })

  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Check card guardrails')) return
    // 1. Reject non-state://evidence/ URIs.
    results.push(await callMessage(spec, {
      text: 'External URI',
      cards: [{ kind: 'evidence', ticketKey: reportTicket, artifacts: [{ uri: 'https://example.com/shot.png', mediaType: 'image' }] }],
    }))
    results.push(await callMessage(spec, {
      text: 'File URI',
      cards: [{ kind: 'evidence', ticketKey: reportTicket, artifacts: [{ uri: 'file:///etc/passwd', mediaType: 'image' }] }],
    }))
    // 2. Reject evidence URIs belonging to another ticket (same project or foreign project).
    results.push(await callMessage(spec, {
      text: 'Other same-project ticket URI',
      cards: [{ kind: 'evidence', ticketKey: reportTicket, artifacts: [{ uri: otherSameProjectEvidence, mediaType: 'image' }] }],
    }))
    results.push(await callMessage(spec, {
      text: 'Foreign project ticket URI',
      cards: [{ kind: 'evidence', ticketKey: reportTicket, artifacts: [{ uri: foreignProjectEvidence, mediaType: 'image' }] }],
    }))
    // 3. Reject a URI with matching ticketKey that is not in the ticket's evidence list.
    results.push(await callMessage(spec, {
      text: 'Unlisted evidence URI',
      cards: [{ kind: 'evidence', ticketKey: reportTicket, artifacts: [{ uri: `state://evidence/${reportTicket}/not-recorded.png`, mediaType: 'image' }] }],
    }))
    // 4. Reject a 6th ticket card in a single message.
    results.push(await callMessage(spec, {
      text: 'Too many ticket cards',
      cards: Array.from({ length: 6 }, () => ({ kind: 'ticket', ticketKey: reportTicket })),
    }))
    // 5. Accept explicit evidence URI that belongs to the ticket, along with 5 ticket cards.
    results.push(await callMessage(spec, {
      text: 'Valid explicit evidence and 5 ticket cards',
      cards: [
        ...Array.from({ length: 5 }, () => ({ kind: 'ticket', ticketKey: reportTicket })),
        { kind: 'evidence', ticketKey: reportTicket, artifacts: [{ uri: ownEvidence, mediaType: 'image' }] },
      ],
    }))
  }

  const rootMsg = await channelPost(reportChannel, 'Check card guardrails') as { message: { id: string } }
  await expect.poll(() => results.length).toBe(7)
  await idle()

  expect(results.map(result => result.status), JSON.stringify(results)).toEqual([400, 400, 400, 400, 400, 400, 200])
  expect(results[0].body).toContain('Invalid evidence URI')
  expect(results[1].body).toContain('Invalid evidence URI')
  expect(results[2].body).toContain(`does not belong to ticket ${reportTicket}`)
  expect(results[3].body).toContain(`does not belong to ticket ${reportTicket}`)
  expect(results[4].body).toContain(`does not belong to ticket ${reportTicket}`)
  expect(results[5].body).toContain('At most 5 ticket cards')

  const thread = await channels.listThread({ channelId: reportChannel, threadRootId: rootMsg.message.id })
  expect(thread.replies).toHaveLength(1)
  expect(thread.replies[0]).toMatchObject({
    text: 'Valid explicit evidence and 5 ticket cards',
    cards: [
      { kind: 'ticket', ticketKey: reportTicket },
      { kind: 'ticket', ticketKey: reportTicket },
      { kind: 'ticket', ticketKey: reportTicket },
      { kind: 'ticket', ticketKey: reportTicket },
      { kind: 'ticket', ticketKey: reportTicket },
      { kind: 'evidence', ticketKey: reportTicket, artifacts: [{ uri: ownEvidence, mediaType: 'image' }] },
    ],
  })
})

// Decision card auto-recognition, Owner Bot authorization, anti-split thread handling, and turn suspension.
it('ST-1 enforces Owner Bot auth, rejects multi-decision or unauthorized roles, keeps text and cards in one message without hijacking threads, stales old decisions and suspends the turn', async () => {
  const decisionCard = (prompt: string, ticketKey?: string) => ({
    kind: 'decision' as const,
    ...(ticketKey ? { ticketKey } : {}),
    prompt,
    summary: '确认后继续推进。',
    options: [{ id: 'approve', label: '同意' }, { id: 'hold', label: '暂缓' }],
  })

  // Create a ticket whose sourceThreadId is an existing thread in #reports.
  const ticketSource = await channels.postMessage({ channelId: reportChannel, authorId: 'system', authorKind: 'system', text: 'Original ticket thread' })
  const scopedTicket = (await tickets.operations['ticket.create']({
    title: 'Export summary',
    project: 'reports/export',
    sourceChannelId: reportChannel,
    sourceThreadId: ticketSource.id,
  })).key
  // Create a non-project topic channel owned by a regular Bot (`chief`) to verify non-project owners are still refused.
  const topicChannel = await channels.createChannel({ name: 'general-chat', ownerBotId: 'chief', memberBotIds: ['chief'] })
  await kernel.updatePermission({ id: 'reports-bot', permission: 'agent', enabled: true })

  const pauseSpy = vi.spyOn(runtime, 'pause')
  const ownerResults: Awaited<ReturnType<typeof callMessage>>[] = []
  const unauthorizedResults: Record<string, Awaited<ReturnType<typeof callMessage>>> = {}

  // 1. Project Owner Bot in an explicit user thread:
  //    - Rejects 2 decision cards in one message.
  //    - Sends text + summary card + decision card carrying `scopedTicket`: stays in the current thread (NOT hijacked to `ticketSource.id`).
  //    - Suspends the turn (`pause` called + clean exit on `cancelReason: 'pause'`), appends NO second trailing text reply.
  respond = async spec => {
    if (!spec.prompt.includes('Discuss in another thread')) return
    ownerResults.push(await callMessage(spec, {
      text: '两张决策卡应被拒绝',
      cards: [decisionCard('第一个问题？'), decisionCard('第二个问题？')],
    }))
    const sent = await callMessage(spec, {
      text: '请确认导出方案并查看同消息摘要卡。',
      cards: [
        { kind: 'ticket', ticketKey: scopedTicket },
        decisionCard('是否按新方案导出？', scopedTicket),
      ],
    })
    ownerResults.push(sent)
    // Simulate real Pi stopping cleanly at `turn_end` after `runtime.pause`.
    nextWaitResult = { exitCode: 0, cancelled: true, cancelReason: 'pause' }
  }
  const otherThread = await channelPost(reportChannel, 'Discuss in another thread') as { message: { id: string } }
  await expect.poll(() => ownerResults.length).toBe(2)
  await idle()

  expect(ownerResults.map(result => result.status), JSON.stringify(ownerResults)).toEqual([400, 200])
  expect(ownerResults[0].body).toContain('At most one decision card')
  expect(JSON.parse(ownerResults[1].body)).toMatchObject({
    threadRootId: otherThread.message.id,
    awaitingDecision: true,
  })
  expect(pauseSpy).toHaveBeenCalledTimes(1)
  expect(pauseSpy).toHaveBeenCalledWith(turns.at(-1)!.meta.runId, expect.any(Number))
  // No error recorded on clean pause suspension.
  expect(kernel.listPermissions().find(entry => entry.bot.id === 'reports-bot')?.bot.error).toBeUndefined()

  // Text + ticket card + decision card landed in ONE single message inside `otherThread` (not hijacked to `ticketSource.id`), with NO trailing text reply.
  const otherReplies = (await channels.listThread({ channelId: reportChannel, threadRootId: otherThread.message.id })).replies
  expect(otherReplies).toHaveLength(1)
  expect(otherReplies[0]).toMatchObject({
    authorId: 'reports-bot',
    text: '请确认导出方案并查看同消息摘要卡。',
    cards: [
      { kind: 'ticket', ticketKey: scopedTicket, title: 'Export summary' },
      { kind: 'decision', ticketKey: scopedTicket, prompt: '是否按新方案导出？' },
    ],
  })
  expect((await channels.listThread({ channelId: reportChannel, threadRootId: ticketSource.id })).replies).toEqual([])

  // 2. A newer decision in the same thread automatically marks the prior unresolved decision `stale`, still with NO trailing reply.
  const followUpDecisionResults: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Follow up with updated question')) return
    followUpDecisionResults.push(await callMessage(spec, {
      text: '更新决策条件，请重新确认。',
      cards: [decisionCard('改用增量导出？', scopedTicket)],
    }))
  }
  await rpc.invoke('channel.thread.reply', {
    channelId: reportChannel,
    threadRootId: otherThread.message.id,
    authorKind: 'system',
    authorId: 'system',
    text: 'System note before re-asking',
  })
  // Trigger owner via a second message in the same thread using explicit `#reports:<threadId>` from a fresh wake on a separate ticket report.
  const sender = { kind: 'ticket', key: scopedTicket, root: 'reports' } as const
  respond = async spec => {
    if (!spec.prompt.includes('Supersede decision in explicit thread')) return
    followUpDecisionResults.push(await callMessage(spec, {
      to: `#reports:${otherThread.message.id}`,
      text: '更新后的决策，请确认。',
      cards: [decisionCard('改用增量导出？', scopedTicket)],
    }))
  }
  await kernel.deliverMessage(sender, messageTrigger({ to: '@reports-bot', text: 'Supersede decision in explicit thread' }, messageScope(sender), { runId: 'sup', callId: 'c1' }))
  await expect.poll(() => followUpDecisionResults.length).toBe(1)
  await idle()
  expect(followUpDecisionResults[0].status, followUpDecisionResults[0].body).toBe(200)
  const firstDecisionCard = await channels.getCard(reportChannel, otherReplies[0].id, 1)
  expect(firstDecisionCard).toMatchObject({ kind: 'decision', resolvedOptionId: 'stale' })
  // Only the two bot decision messages (and the system note) exist — no trailing plain text reply.
  const afterSupersede = (await channels.listThread({ channelId: reportChannel, threadRootId: otherThread.message.id })).replies
  expect(afterSupersede.filter(message => message.authorKind === 'bot')).toHaveLength(2)

  // 3. Background private wake WITHOUT explicit thread reuses the ticket's existing discussion thread (`ticketSource.id` when no open decision sits elsewhere, or the pending decision thread).
  const reuseTicket = (await tickets.operations['ticket.create']({
    title: 'Reuse thread ticket',
    project: 'reports/export',
    sourceChannelId: reportChannel,
    sourceThreadId: ticketSource.id,
  })).key
  const reuseResults: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Need decision from background wake')) return
    reuseResults.push(await callMessage(spec, {
      text: '后台报告需要拍板，已复用原单据讨论串。',
      cards: [
        { kind: 'diff', ticketKey: reuseTicket, commitCount: 1, summary: 'Export diff' },
        decisionCard('批准合并复用讨论串的单据？', reuseTicket),
      ],
    }))
  }
  const reuseSender = { kind: 'ticket', key: reuseTicket, root: 'reports' } as const
  await kernel.deliverMessage(reuseSender, messageTrigger({ to: '@reports-bot', text: 'Need decision from background wake' }, messageScope(reuseSender), { runId: 'reuse', callId: 'c1' }))
  await expect.poll(() => reuseResults.length).toBe(1)
  await idle()
  expect(reuseResults[0].status, reuseResults[0].body).toBe(200)
  expect(JSON.parse(reuseResults[0].body)).toMatchObject({ threadRootId: ticketSource.id, awaitingDecision: true })
  const reusedReplies = (await channels.listThread({ channelId: reportChannel, threadRootId: ticketSource.id })).replies
  expect(reusedReplies).toHaveLength(1)
  expect(reusedReplies[0]).toMatchObject({
    text: '后台报告需要拍板，已复用原单据讨论串。',
    cards: [
      { kind: 'diff', ticketKey: reuseTicket, summary: 'Export diff' },
      { kind: 'decision', ticketKey: reuseTicket, prompt: '批准合并复用讨论串的单据？' },
    ],
  })

  // 4. Unauthorized roles are explicitly rejected by the server:
  //    a) Ticket Bot
  //    b) Normal non-project Bot (both to #reports and inside its own non-project topic channel)
  //    c) Silent Routine (both direct routine wake AND routine delegated agent-task result wake)
  respond = async spec => {
    if (spec.meta.owner?.kind === 'bot-task') return
    if (spec.meta.owner?.kind === 'ticket-bot' && spec.prompt.includes('Try ticket decision')) {
      unauthorizedResults.ticketBot = await callMessage(spec, {
        to: '@reports-bot',
        text: '单据 Bot 试图发决策卡',
        cards: [decisionCard('能发吗？', reportTicket)],
      })
      return
    }
    if (spec.prompt.includes('Try regular bot to project channel')) {
      unauthorizedResults.regularBotToProject = await callMessage(spec, {
        to: '#reports',
        text: '普通 Bot 试图向项目频道发决策卡',
        cards: [decisionCard('普通 Bot 决策？')],
      })
      return
    }
    if (spec.prompt.includes('Try topic owner decision')) {
      unauthorizedResults.topicChannelOwner = await callMessage(spec, {
        text: '非项目频道 Owner 试图发决策卡',
        cards: [decisionCard('主题频道决策？')],
      })
      return
    }
    if (spec.prompt.includes('[wake:routine direct-r]')) {
      unauthorizedResults.silentRoutineDirect = await callMessage(spec, {
        to: '#reports',
        text: 'Silent routine 直接发决策卡',
        cards: [decisionCard('巡检直接决策？')],
      })
      await callTool(spec, 'load_tools', { groups: ['agent'] })
      await callTool(spec, 'agent', { op: 'start', task: 'Inspect reports routine', project: 'reports' })
      return
    }
    if (spec.prompt.includes('[wake:agent-task ') && spec.prompt.includes('Routine task: Inspect reports routine')) {
      unauthorizedResults.silentRoutineTaskTo = await callMessage(spec, {
        to: '#reports',
        text: 'Silent routine 任务回调带 to 发决策卡',
        cards: [decisionCard('巡检回调决策？')],
      })
      unauthorizedResults.silentRoutineTaskCurrent = await callMessage(spec, {
        text: 'Silent routine 任务回调省略 to 发决策卡',
        cards: [decisionCard('巡检回调当前频道决策？')],
      })
    }
  }
  await chat(reportTicket, 'Try ticket decision')
  await dm('chief', 'Try regular bot to project channel')
  await channelPost(topicChannel.id, 'Try topic owner decision')
  await kernel.wakeRoutine({
    id: 'direct-r',
    botId: 'reports-bot',
    prompt: 'Check silent routine decision denial',
    intervalMinutes: 60,
    state: 'active',
    createdAt: new Date().toISOString(),
    runCount: 0,
  })
  await expect.poll(() => Object.keys(unauthorizedResults).length).toBe(6)
  await idle()

  expect(unauthorizedResults.ticketBot.status).toBe(400)
  expect(unauthorizedResults.ticketBot.body).toContain('Only a project channel Owner Bot can send a decision card')
  expect(unauthorizedResults.regularBotToProject.status).toBe(400)
  expect(unauthorizedResults.regularBotToProject.body).toContain('Only a project channel Owner Bot can send a decision card')
  expect(unauthorizedResults.topicChannelOwner.status).toBe(400)
  expect(unauthorizedResults.topicChannelOwner.body).toContain('Only a project channel Owner Bot can send a decision card')
  expect(unauthorizedResults.silentRoutineDirect.status).toBe(400)
  expect(unauthorizedResults.silentRoutineDirect.body).toContain('Permission disabled: message')
  expect(unauthorizedResults.silentRoutineTaskTo.status).toBe(400)
  expect(unauthorizedResults.silentRoutineTaskTo.body).toContain('Silent routines cannot send decision cards')
  expect(unauthorizedResults.silentRoutineTaskCurrent.status).toBe(400)
  expect(unauthorizedResults.silentRoutineTaskCurrent.body).toContain('Silent routines cannot send decision cards')
})
