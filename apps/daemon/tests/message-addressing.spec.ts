// Unified channel and named Bot addressing spec, sections 1.1 to 1.3.
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { PiRuntimeService, type PiLaunchSpec } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import { ticketChannelMessageTool } from '../lib/daemon/services/bot-agents/message-trigger.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { createVerifiedEvidenceHandler } from '@wrenyard/paths/evidence'
import { channelAttachmentUrl, MAX_CHANNEL_VIDEO_BYTES, rootProjectOf } from '@wrenyard/protocol/channel'
import { MAX_TICKET_ATTACHMENTS_PER_UPLOAD } from '@wrenyard/protocol/common'
import { parseChannelAttachmentUrl } from '../lib/daemon/services/channel-attachments.mts'
import { renderTerminalPng } from '../lib/core/router/acceptance.mts'
import { startWebServer } from '../lib/server/web-server.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketChatListResult } from '@wrenyard/protocol/workspace'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

let root: string, channels: ChannelStore, kernel: BotAgentKernel, rpc: RpcRouter, tickets: TicketRouterService
let reportChannel: string, formatChannel: string, reportTicket: string, formatTicket: string
let respond: (spec: PiLaunchSpec) => void | Promise<void>
let turns: PiLaunchSpec[]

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
  const runtime = new PiRuntimeService({ readConfig })
  turns = []
  respond = () => {}
  // Script the model's actions. The tool server, routing, persistence and turn queues run normally.
  vi.spyOn(runtime, 'launch').mockImplementation(async (spec, options) => {
    turns.push(spec)
    await respond(spec)
    const answer = { role: 'assistant', content: [{ type: 'text', text: 'Acknowledged' }] }
    options?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0, record: { type: 'message_end', message: answer } })
    const model = 'bot-model'
    return { runId: spec.runId, pid: 0, model, subscribe: () => () => {}, kill: async () => {}, wait: async () => ({
      exitCode: 0, model, reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false,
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

function callMessage(spec: PiLaunchSpec, args: Record<string, unknown>, id: string = randomUUID()) {
  return fetch(spec.env!.WRENYARD_BOT_TOOL_URL, { method: 'POST', headers: { authorization: spec.env!.WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id, name: 'message', arguments: JSON.stringify(args) }) }).then(async response => ({ status: response.status, body: await response.text() }))
}
const dm = (id: string, text: string) => rpc.invoke('agent.wake', { id, text }, { transport: 'ipc' })
const chat = (key: string, message: string) => rpc.invoke('ticket.chat.send', { key, message })
const history = async (key: string) => (await (rpc.invoke('ticket.chat.list', { key }) as Promise<TicketChatListResult>)).messages
const channelPost = (channelId: string, text: string) => rpc.invoke('channel.message.post', { channelId, authorKind: 'user', authorId: 'user', text })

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
    const post = await callMessage(spec, { to: '#reports', attachments: [evidence, 'report.html'] })
    results.push(post)
    const thread = post.status === 200 ? JSON.parse(post.body).id : undefined
    results.push(await callMessage(spec, { to: '#reports', thread, text: 'Chart', attachments: [`state/evidence/${reportTicket}/chart.svg`] }))
    // A named Bot has no project, so the private message carries a workspace file only.
    results.push(await callMessage(spec, { to: '@helper', attachments: ['report.html'] }))
  }
  await dm('chief', 'Share local files')
  await expect.poll(() => results.length).toBe(3)
  expect(results.map(result => result.status), JSON.stringify(results)).toEqual([200, 200, 200])
  await expect.poll(() => kernel.busy).toBe(false)
  await rm(evidence)
  await rm(join(root, 'report.html'))
  const restored = new ChannelStore({ stateRoot: join(root, 'state'), workspaceRoot: root })
  const thread = await restored.listThread({ channelId: reportChannel, threadRootId: JSON.parse(results[0].body).id })
  expect(thread.root).toMatchObject({ text: '', authorId: 'chief', attachments: [{ mime: 'image/png' }, { mime: 'text/html' }] })
  const chart = thread.replies.find(reply => reply.text === 'Chart')!
  expect(chart.attachments).toMatchObject([{ mime: 'image/svg+xml' }])
  const events = await rpc.invoke('agent.events', { id: 'helper', afterSeq: 0 }, { transport: 'ipc' }) as { events: { type: string; text?: string }[] }
  const received = events.events.find(event => event.type === 'turn.started')!.text!
  expect(received).not.toContain(root)
  const privateUrls = received.match(/\/api\/channel-media\/[^"\s]+/g)!
  expect(privateUrls).toHaveLength(1)
  expect(await restored.listChannels()).toHaveLength(2)
  vi.stubEnv('WRENYARD_WEB_PORT', '0')
  const server = await startWebServer({ workspace: () => root, channels: () => restored, ipcPath: join(root, 'unused.sock'), warn: () => {}, nodeId: randomUUID() })
  try {
    const get = (path: string) => fetch(`${server.status.url}${path}`)
    const url = (message: typeof chart, index: number) => channelAttachmentUrl(reportChannel, message.id, message.attachments![index].sha256)
    for (const path of [url(thread.root, 0)]) {
      const response = await get(path)
      expect(response.status).toBe(200)
      expect(Buffer.from(await response.arrayBuffer())).toEqual(image)
    }
    for (const path of [url(thread.root, 1), url(chart, 0), privateUrls[0]]) {
      const response = await get(path)
      expect(response.headers.get('content-disposition')).toMatch(/^attachment;/)
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(await response.text()).toBe(path === url(chart, 0) ? '<svg/>' : '<script>void 0</script>')
    }
  } finally { await server.close() }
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
      results.push(await callMessage(spec, { to: '#reports', attachments }))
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
    results.push(await callMessage(spec, { to: '#reports', attachments: [evidence(formatTicket)] }))
    results.push(await callMessage(spec, { to: '#reports', attachments: ['state/artifacts/chart.svg'] }))
    results.push(await callMessage(spec, { to: '@helper', attachments: [evidence(reportTicket)] }))
    results.push(await callMessage(spec, { to: '#reports', text: 'Own evidence', attachments: [evidence(reportTicket)] }))
    results.push(await callMessage(spec, { to: `#${formatTicket}`, text: 'Format evidence', attachments: [evidence(formatTicket)] }))
    results.push(await callMessage(spec, { to: `#${formatTicket}`, text: 'Mixed evidence', attachments: [evidence(formatTicket), evidence(reportTicket)] }))
  }
  await dm('chief', 'Try project evidence')
  await expect.poll(() => results.length).toBe(6)
  expect(results.map(result => result.status), JSON.stringify(results)).toEqual([400, 400, 400, 200, 200, 400])
  await expect.poll(() => kernel.busy).toBe(false)
  await expect.poll(() => turns.filter(turn => turn.owner?.kind === 'ticket-bot' && turn.prompt.includes('Format evidence')).length).toBe(1)
  const restored = new ChannelStore({ stateRoot: join(root, 'state'), workspaceRoot: root })
  const serve = async (url: string) => {
    const target = parseChannelAttachmentUrl(url)!
    const handler = createVerifiedEvidenceHandler(async () => {
      const media = await restored.resolveAttachment(target.channelId, target.messageId, target.sha256)
      return media && { ...media, isCurrent: () => true }
    })
    const response = await handler(new Request(`http://localhost${url}`))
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
      results.push(await callMessage(spec, { to: '#reports', attachments: ['tokens.json'] }))
      results.push(await callMessage(spec, { to: '#reports', attachments: ['.env.local'] }))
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
  expect(turns[0].owner).toEqual({ kind: 'bot-wake', ref: turns[0].runId })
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
  for (const turn of turns) expect(turn.bot?.tools).not.toContain('message')
  for (const result of results) expect(result).toEqual({ status: 400, body: 'Permission disabled: message' })
  expect((await channels.listMessages({ channelId: formatChannel })).messages).toEqual([])
  for (const channelId of [reportChannel, channel.id]) expect((await channels.listMessages({ channelId })).messages.at(-1)?.text).toBe('Acknowledged')
  const events = await rpc.invoke('agent.events', { id: 'helper', afterSeq: 0 }, { transport: 'ipc' })
  expect(JSON.stringify(events)).toContain('Acknowledged')
})

// The helper has only the reports root. The project Bot keeps its own ticket channels.
it.each(['ticket', 'project', 'chief', 'helper'] as const)('enforces every address permission for the %s sender', async sender => {
  if (sender === 'helper') await kernel.updatePermission({ id: 'helper', projects: ['reports'] })
  const targets = [
    { to: '#reports', allowed: sender !== 'project' },
    { to: '#formats', allowed: sender === 'chief' },
    { to: `#${reportTicket}`, allowed: sender !== 'ticket' },
    { to: `#${formatTicket}`, allowed: sender === 'chief' },
    { to: '@chief', allowed: sender === 'helper' }, { to: '@helper', allowed: sender === 'chief' },
    { to: 'worker', allowed: false }, { to: 'chief', allowed: false }, { to: reportTicket, allowed: false }, { to: '#root', allowed: false },
    { to: '@reports-bot', allowed: false }, { to: '@ticket-bot', allowed: false },
  ]
  // Every refusal names exactly what this sender may address.
  const allowedTargets: Record<Sender, string> = {
    ticket: `Allowed targets from #${reportTicket}: "#reports" (project channel). Use pi_session to run or resume worker/reviewer sessions.`,
    project: `Allowed targets from #reports: "#${reportTicket}" (ticket channels of this project).`,
    chief: 'Allowed targets from @chief: project channels (#reports, #formats), ticket channels ("#<KEY>"), named Bots (@helper).',
    helper: 'Allowed targets from @helper: project channels (#reports), ticket channels ("#<KEY>"), named Bots (@chief).',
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
  // A malformed address, a permission gap and an anonymous channel Bot are each told apart.
  const notAllowed = (to: string) => expect(body(to), to).toContain('This sender is not allowed to message that address.')
  for (const to of ['worker', 'chief', reportTicket, '#root']) expect(body(to), to).toContain('Invalid address.')
  if (sender === 'ticket' || sender === 'project') { notAllowed('@chief'); notAllowed('@helper') }
  if (sender === 'ticket') notAllowed(`#${formatTicket}`)
  if (sender === 'project') {
    notAllowed('#reports')
    expect(body('#formats')).toContain('Unknown project channel')
    expect(body('@reports-bot')).toContain('#reports is a project channel whose Bot is anonymous')
  }
  if (sender === 'chief') {
    expect(body('@chief')).toContain('@chief cannot message itself')
    expect(body('@reports-bot')).toContain('#reports is a project channel whose Bot is anonymous')
    expect(body('@ticket-bot')).toContain('No enabled Bot is registered as @ticket-bot')
  }
  if (sender === 'helper') {
    expect(body('#formats')).toContain('Unknown project channel')
    expect(body(`#${formatTicket}`)).toContain('Unknown ticket channel')
    expect(body('worker')).not.toContain('#formats')
    expect(body('@helper')).toContain('@helper cannot message itself')
  }

  await expect.poll(() => kernel.busy).toBe(false)
  // An allowed report reaches its project channel thread; an allowed ruling reaches the ticket thread under the sender's identity.
  for (const [channelId, index] of [[reportChannel, 0], [formatChannel, 1]] as const) {
    const feed = (await channels.listMessages({ channelId })).messages
    const { to, allowed } = targets[index]
    if (sender === 'ticket' && allowed) {
      const report = feed.find(message => message.cards?.some(card => card.ticketKey === reportTicket))!
      const thread = await channels.listThread({ channelId, threadRootId: report.id })
      expect(thread.replies).toMatchObject([{ authorId: `ticket-bot:${reportTicket}`, text: expect.stringContaining(`Deliver to ${to}`), cards: [{ kind: 'ticket', ticketKey: reportTicket }] }, { text: 'Acknowledged' }])
    } else expect(feed.filter(message => message.text === `Deliver to ${to}`)).toHaveLength(allowed ? 1 : 0)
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
  expect(results[1].body).toBe(`Invalid address. Unknown project channel "#Reports". Allowed targets from #reports: "#${reportTicket}" (ticket channels of this project).`)
  const chief: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (!spec.prompt.includes('Try unknown channel')) return
    chief.push(await callMessage(spec, { to: '#Reports', text: 'Unknown project' }))
  }
  await dm('chief', 'Try unknown channel')
  await expect.poll(() => chief.length).toBe(1)
  expect(chief[0]).toEqual({ status: 400, body: 'Invalid address. Unknown project channel "#Reports". Allowed targets from @chief: project channels (#reports, #formats), ticket channels ("#<KEY>"), named Bots (@helper).' })
  await expect.poll(() => turns.filter(turn => turn.owner?.kind === 'ticket-bot').length).toBe(1)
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
  await expect.poll(() => turns.filter(turn => turn.owner?.kind === 'ticket-bot').length).toBe(2)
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
    if (spec.owner?.kind === 'ticket-bot') {
      ticket.push(await callMessage(spec, { to: '#reports', text: 'Incomplete review', category: 'human_review', review: { whatChanged: 'Guard', whatVerified: 'Spec tests' } }))
      ticket.push(await callMessage(spec, { to: '#reports', text: 'Expanded review', category: 'human_review', review: { whatChanged: 'Guard', whatVerified: 'Spec tests', reason: 'Decide', verdict: 'pass' } }))
    } else project.push(await callMessage(spec, { to: `#${reportTicket}`, text: 'Ruling in a thread', thread: 'msg_thread-root' }))
  }
  await channelPost(reportChannel, 'Try thread and review')
  await chat(reportTicket, 'Try thread and review')
  await expect.poll(() => project.length + ticket.length).toBe(3)
  expect(project[0]).toEqual({ status: 400, body: 'Supply a thread root ID only with a project channel address.' })
  expect(ticket.map(result => result.status)).toEqual([400, 400])
  for (const { body } of ticket) expect(body).toBe('Supply the review summary as whatChanged, whatVerified and reason.')
  expect(turns.filter(turn => turn.prompt.includes(`[message from ticket-bot:${reportTicket}]`))).toEqual([])
  expect((await history(reportTicket)).filter(message => message.authorId === '#reports')).toEqual([])
})

it('publishes addressed replies in their thread and wakes the busy channel only once for the queued messages', async () => {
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
  await expect.poll(() => kernel.busy).toBe(false)
  const injected = turns.filter(turn => turn.prompt.includes('[message from chief]'))
  expect(injected).toHaveLength(1)
  expect(injected[0].prompt).toContain('[message from chief] First update\n\n[message from chief] Second update')
  const result = await rpc.invoke('channel.thread.list', { channelId: reportChannel, threadRootId: thread.id })
  expect(result).toMatchObject({ replies: [expect.anything(), expect.anything(), expect.anything(), { authorName: '#reports' }, { authorName: '#reports' }] })
})

it('merges addressed messages behind an existing ticket chat turn and records their original text once', async () => {
  const entered = deferred<void>(), release = deferred<void>(), sent = deferred<void>()
  respond = async spec => {
    if (spec.owner?.kind === 'ticket-bot' && spec.prompt.includes('Hold the ticket')) {
      entered.resolve()
      await release.promise
    }
    if (!spec.prompt.includes('Send queued ticket messages')) return
    try {
      const first = await callMessage(spec, { to: `#${reportTicket}`, text: 'First ticket update' }, 'first')
      expect(await callMessage(spec, { to: `#${reportTicket}`, text: 'First ticket update' }, 'first')).toEqual(first)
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
    expect(turns.filter(turn => turn.owner?.kind === 'ticket-bot')).toHaveLength(1)
  } finally { release.resolve() }
  await busy
  await expect.poll(async () => (await history(reportTicket)).filter(message => message.authorId === 'chief').length).toBe(2)
  expect((await history(reportTicket)).filter(message => message.authorId === 'chief').map(message => message.text)).toEqual(['First ticket update', 'Second ticket update'])
  // The next Bot turn takes both queued messages in one batch.
  await expect.poll(() => turns.filter(turn => turn.owner?.kind === 'ticket-bot').length).toBe(2)
  const injected = turns.filter(turn => turn.owner?.kind === 'ticket-bot').slice(1)
  expect(injected).toHaveLength(1)
  expect(JSON.parse(injected[0].prompt.split('\n')[1]).triggers).toMatchObject([
    { kind: 'ticket.message', message: { author: 'chief', text: 'First ticket update' } },
    { kind: 'ticket.message', message: { author: 'chief', text: 'Second ticket update' } },
  ])
})

// Source: Concise Bot replies spec, sections 5.2–5.3.
it('publishes only the report text and cards, while the Owner Bot receives all the report facts', async () => {
  const { key } = await tickets.operations['ticket.create']({ title: 'Export report', project: 'reports/export',
    spec_tests: [{ feature: 'Export', rule: 'Runs', example: 'Exports a file', kind: 'example', status: 'passed', evidence: 'Exported' },
      { feature: 'Export', rule: 'Format', example: 'CSV columns', kind: 'example', status: 'pending' }] })
  const evidence = 'state://evidence/REPORTS-2/12345678/preview.png'
  TicketBoard.run(root, false, board => {
    board.claim(key, { todo_id: '12345678', worktree_id: '12345678', branch: 'wrenyard/12345678' })
    board.handoff(key, 'abcd1234', [{ kind: 'screenshot', uri: evidence, sha256: 'a'.repeat(64), bytes: 1234, width: 640, height: 480 }])
  })
  const text = '核'.repeat(299) + '🧪'
  const review = { whatChanged: 'Added the empty-filter guard.', whatVerified: 'Ran the export spec tests.', reason: '核'.repeat(119) + '🧪',
    headline: 'Decide the empty filter behavior.', question: 'Export an empty file?' }
  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (spec.owner?.kind !== 'ticket-bot') return
    // The system prompt and the registered message tool both name the exact project channel; neither offers verificationOnly.
    expect(spec.bot?.system).toContain(`This ticket’s project channel is "#reports": escalate to it with message to: "#reports"`)
    const extension = await readFile(spec.bot!.extension, 'utf8')
    const tool = ticketChannelMessageTool('reports')
    expect(tool.description).toContain(`Send a message to this ticket's project channel. Escalate to this ticket's project channel with to: "#reports".`)
    expect(tool.description).toContain('category (product_decision, scope_change, external_blocker, human_review) and a review summary (whatChanged, whatVerified, reason)')
    expect(tool.parameters.properties).not.toHaveProperty('verificationOnly')
    // The bridge registers exactly that spec.
    expect(extension).toContain(JSON.stringify(tool).slice(1, -1))
    results.push(await callMessage(spec, { to: '#reports', text: 'The empty filter needs a product decision.', verificationOnly: 'media' }))
    results.push(await callMessage(spec, { to: '#reports', text: 'The empty filter needs a product decision.', category: 'local_rework', review }))
    const report = { to: '#reports', text, category: 'product_decision', review }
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
  await expect.poll(() => kernel.busy).toBe(false)
  const feed = (await channels.listMessages({ channelId: reportChannel })).messages
  const report = feed.find(message => message.cards?.some(card => card.ticketKey === key))!
  const [reportMessage, ownerReply] = (await channels.listThread({ channelId: reportChannel, threadRootId: report.id })).replies
  expect(reportMessage).toMatchObject({ authorId: `ticket-bot:${key}`, cards: [{ kind: 'ticket', ticketKey: key, specSummary: { passed: 1, total: 2 } },
    { kind: 'evidence', ticketKey: key, artifacts: [{ uri: evidence, mediaType: 'image' }] }] })
  const envelope = [
    `[report from #${key}] Export report · in_progress · candidate abcd1234 · gates 1/2`,
    'category: product_decision',
    `whatChanged: ${review.whatChanged}`, `whatVerified: ${review.whatVerified}`, `reason: ${review.reason}`,
    `headline: ${review.headline}`, `question: ${review.question}`, `evidence: ${evidence}`,
  ].join('\n')
  expect(reportMessage.text).toBe(text)
  expect(ownerReply).toMatchObject({ authorId: 'reports-bot', text: 'Acknowledged' })
  const wake = turns.find(turn => turn.prompt.includes(`[message from ticket-bot:${key}]`))!
  expect(wake.bot?.system).toContain('A ticket channel reports to this channel with message, and the report carries an envelope')
  expect(wake.prompt).toContain(`Current message: [message from ticket-bot:${key}] ${text}\n\n${envelope}`)
})

it('tells a ticket without a project that it has no channel to report to', async () => {
  const { key } = await tickets.operations['ticket.create']({ title: 'Loose note' })
  const results: Awaited<ReturnType<typeof callMessage>>[] = []
  respond = async spec => {
    if (spec.owner?.kind !== 'ticket-bot') return
    expect(spec.bot?.system).toContain('This ticket has no project channel, so there is nobody to escalate to')
    results.push(await callMessage(spec, { to: '#reports', text: 'Anyone there?' }))
    results.push(await callMessage(spec, { to: 'worker', text: 'Continue' }))
  }
  await chat(key, 'Say hello')
  expect(results.map(result => result.status)).toEqual([400, 400])
  expect(results[0].body).toBe(`This sender is not allowed to message that address. Allowed targets from #${key}: none, this ticket has no project channel to report to. Use pi_session to run or resume worker/reviewer sessions.`)
  expect(results[1].body).toBe(`Invalid address. Allowed targets from #${key}: none, this ticket has no project channel to report to. Use pi_session to run or resume worker/reviewer sessions.`)
  expect((await channels.listMessages({ channelId: reportChannel })).messages).toEqual([])
})
