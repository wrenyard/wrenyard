import { workspaceHash } from '@wrenyard/paths'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { workerEventsCopy } from '../lib/core/router/state-store.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { runDirectory, runFileName } from '../lib/daemon/execution/run-registry.mts'
import { repairSessionTail } from '../lib/daemon/execution/session-repair.mts'
import { ToolEffects } from '../lib/daemon/execution/tool-effects.mts'
import { FileStore } from '../lib/daemon/services/session-files.mts'
import { TicketChannel, readChannelJournal } from '../lib/daemon/services/ticket-channel.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { TicketSessionEventOptions, TicketSessionEventPage } from '../lib/protocol/methods/ticket-session.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

const disk = vi.hoisted(() => ({
  beforeOpen: undefined as ((path: unknown) => Promise<void>) | undefined,
  beforeAppend: undefined as ((path: unknown) => Promise<void>) | undefined,
}))
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      if (disk.beforeOpen) await disk.beforeOpen(args[0])
      return fs.open(...args)
    },
    appendFile: async (...args: Parameters<typeof fs.appendFile>) => {
      if (disk.beforeAppend) await disk.beforeAppend(args[0])
      return fs.appendFile(...args)
    },
  }
})

const jsonl = (records: unknown[]) => records.map(record => `${JSON.stringify(record)}\n`).join('')

// The session I/O contract is exercised with real bytes and a held filesystem operation.
describe('Session I/O responsiveness', () => {
  let root: string
  let workspace: string
  let state: string
  let tickets: TicketRouterService
  let runtime: PiRuntimeService
  let rpc: RpcRouter
  let release: (() => void) | undefined
  const invoke = <T,>(method: string, params: object) => rpc.invoke(method, params) as Promise<T>

  function hold(path: string, boundary: 'beforeOpen' | 'beforeAppend') {
    let markStalled!: () => void
    const stalled = new Promise<void>(resolve => { markStalled = resolve })
    const resume = new Promise<void>(resolve => { release = resolve })
    disk[boundary] = async target => {
      if (target !== path) return
      disk[boundary] = undefined
      markStalled()
      await resume
    }
    return stalled
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'session-io-'))
    workspace = join(root, 'workspace')
    state = join(root, 'state')
    vi.stubEnv('WRENYARD_STATE_HOME', state)
    await mkdir(workspace)
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: root })
    runtime = new PiRuntimeService({ readConfig })
    tickets = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    rpc = new RpcRouter()
    registerTicketHandlers(rpc, tickets, runtime, readConfig)
  })

  afterEach(async () => {
    release?.()
    release = disk.beforeOpen = disk.beforeAppend = undefined
    await tickets.stop()
    await runtime.shutdown()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  // Windows compatibility audit: session attachment names cross filesystem boundaries.
  it('stores data URL attachments with portable names and a fallback for empty stems', async () => {
    const names = ['Screenshot 2026-06-15 14:30:00.png', '..a<>:"/\\|?*\0\x1f\x7fb.txt. . ', '... . ']
    const files = await new FileStore({ stateRoot: state }).importAttachments('chat',
      names.map(name => ({ name, dataUrl: 'data:text/plain;base64,YQ==' })))
    expect(files.map(file => file.name)).toEqual(['01-Screenshot 2026-06-15 14_30_00.png', '02-a_b.txt', '03-file'])
  })

  it('serves a control call during reverse reads and preserves the byte cursors across old log segments and a torn tail', async () => {
    const { key } = await invoke<{ key: string }>('ticket.create', { title: 'History', description: '' })
    const todoId = '0123abcd'
    const sessionId = `router-${todoId}-1`
    await invoke('ticket.transition', { key, to: 'in_progress' })
    TicketBoard.run(workspace, false, board => board.addSession(key, { sessionId, model: 'fixture/worker', kind: 'router-worker', status: 'running' }, 'router'))
    const path = workerEventsCopy(key, todoId, 1)
    await mkdir(dirname(path), { recursive: true })
    const historical = { type: 'message', text: '旧'.repeat(45_000) }
    const primary = JSON.stringify(historical) // Older completed segments can lack a final newline.
    const events = Array.from({ length: 320 }, (_, index) => ({ type: 'message', index, text: '记录'.repeat(120) }))
    const complete = jsonl(events)
    const pending = { type: 'message', text: '新记录' }
    const torn = JSON.stringify(pending)
    await writeFile(`${path}.primary`, primary)
    await writeFile(path, complete + torn)
    const read = (params: TicketSessionEventOptions) => invoke<TicketSessionEventPage>('ticket.session.events', { key, sessionId, ...params })
    const stalled = hold(path, 'beforeOpen')
    const tailRead = read({ direction: 'backward', limit: 2 })
    await stalled
    await expect(invoke('ticket.session.list', { key })).resolves.toMatchObject([{ sessionId }])
    release?.()
    const tail = await tailRead
    const boundary = Buffer.byteLength(primary + complete)
    expect(tail.nextCursor).toBe(boundary)
    expect(tail.events).toEqual(events.slice(-2))
    const previous = await read({ direction: 'backward', cursor: tail.startCursor, limit: 400 })
    const forward = await read({ limit: 400 })
    expect(forward.events).toEqual([historical, ...events])
    expect([...previous.events, ...tail.events]).toEqual(forward.events)
    expect([...previous.offsets, ...tail.offsets]).toEqual(forward.offsets)
    expect(forward.offsets.slice(0, 2)).toEqual([0, Buffer.byteLength(primary)])
    expect(forward.nextCursor).toBe(boundary)
    await appendFile(path, '\n')
    expect(await read({ cursor: boundary })).toMatchObject({ events: [pending], offsets: [boundary], nextCursor: boundary + Buffer.byteLength(torn) + 1 })
  })

  it('serializes concurrent channel appends and replays an acknowledgement without duplicating bytes', async () => {
    const { key } = await invoke<{ key: string }>('ticket.create', { title: 'Channel', description: '' })
    const rootPath = join(state, 'ticket-chats', workspaceHash(workspace))
    const dir = join(rootPath, key)
    const journal = join(dir, 'triggers.jsonl')
    const history = join(rootPath, `${key}.jsonl`)
    const createdAt = '2026-01-01T00:00:00.000Z'
    const message = { id: 'first', role: 'user', text: '已有记录', createdAt }
    const first = jsonl([{ trigger: { id: 'first', kind: 'human.message', message }, resetWorkerBudget: true }])
    const originalHistory = jsonl([message])
    await mkdir(dir, { recursive: true })
    await writeFile(journal, first + '{"trigger":')
    await writeFile(history, originalHistory + '{"id":')
    await tickets.chat!.freezeBot()
    const stalled = hold(journal, 'beforeAppend')
    const receive = (id: string, text: string) => tickets.chat!.receiveHumanMessage(key, id, text, undefined, undefined, createdAt)
    const second = receive('second', '第二条')
    await stalled
    const queued = [receive('second', '第二条'), receive('third', '第三条')]
    await expect(invoke('ticket.chat.list', { key })).resolves.toMatchObject({ messages: [{ text: message.text }] })
    expect(await readFile(journal, 'utf8')).toBe(first)
    release?.()
    await Promise.all([second, ...queued])
    const reopened = new TicketChannel(dir, key)
    expect((await reopened.pending()).map(entry => entry.id)).toEqual(['first', 'second', 'third'])
    await Promise.all([reopened.complete(['first', 'second']), new TicketChannel(dir, key).complete(['second'])])
    await receive('second', '第二条')
    const expectedHistory = originalHistory + jsonl([{ id: 'second', role: 'user', text: '第二条', createdAt }, { id: 'third', role: 'user', text: '第三条', createdAt }])
    expect(await readFile(history, 'utf8')).toBe(expectedHistory)
    expect(await readFile(journal, 'utf8')).toBe(first + jsonl([
      { trigger: { id: 'second', kind: 'human.message', message: { id: 'second', role: 'user', text: '第二条', createdAt } }, resetWorkerBudget: true },
      { trigger: { id: 'third', kind: 'human.message', message: { id: 'third', role: 'user', text: '第三条', createdAt } }, resetWorkerBudget: true },
      { injected: ['first', 'second'] },
    ]))
    expect((await new TicketChannel(dir, key).pending()).map(entry => entry.id)).toEqual(['third'])
  })

  it('keeps a corrupt committed line intact when an append is refused', async () => {
    const dir = join(root, 'channel')
    await mkdir(dir)
    const path = join(dir, 'triggers.jsonl')
    const damaged = '{"trigger":\n'
    await writeFile(path, damaged)
    const channel = new TicketChannel(dir, 'APP-1')
    const trigger = { id: 'updated', kind: 'ticket.updated' as const, changes: {} }
    await expect(channel.enqueue(trigger)).rejects.toBeInstanceOf(SyntaxError)
    expect(await readFile(path, 'utf8')).toBe(damaged)
    await writeFile(path, damaged.trimEnd())
    await expect(channel.enqueue(trigger)).resolves.toBe(true)
    expect(await readFile(path, 'utf8')).toBe(jsonl([{ trigger }]))
  })

  it('repairs a long Pi session while controls run and recovers a cancelled effect append without repeated records', async () => {
    const { key } = await invoke<{ key: string }>('ticket.create', { title: 'Recovery', description: '' })
    const runId = 'fixture-run'
    const effects = new ToolEffects(workspace, runId)
    const effectPath = join(runDirectory(workspace), `${runFileName(runId)}.effects.jsonl`)
    const aborted = new AbortController()
    const appendStalled = hold(effectPath, 'beforeAppend')
    const started = effects.start('call', 'read')
    await appendStalled
    const cancelled = effects.start('retry', 'read', aborted.signal)
    aborted.abort()
    const rejected = expect(cancelled).rejects.toBe(aborted.signal.reason)
    release?.()
    await expect(started).resolves.toBeUndefined()
    await rejected
    await appendFile(effectPath, '{"state":')
    await Promise.all([effects.finish('call', 'read', { result: 'saved' }), effects.finish('call', 'read', { result: 'duplicate' })])
    const { records, partialAt } = await readChannelJournal<{ state: string }>(effectPath)
    expect(records.map(record => record.state)).toEqual(['started', 'finished'])
    expect(partialAt).toBeUndefined()
    const path = join(root, 'session.jsonl')
    const header = { type: 'session', id: 'pi-session' }
    const filler = Array.from({ length: 400 }, (_, index) => ({ type: 'model_change', id: `model-${index}`, text: '记录'.repeat(100) }))
    const assistant = { type: 'message', id: 'assistant', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call', name: 'read' }] } }
    const prefix = jsonl([header, ...filler, assistant])
    const raw = prefix + '{"type":"mess'
    await writeFile(path, raw)
    const repairStalled = hold(path, 'beforeOpen')
    const repairing = repairSessionTail(path, effects)
    await repairStalled
    const replay = repairSessionTail(path, new ToolEffects(workspace, runId))
    await expect(invoke('ticket.session.list', { key })).resolves.toEqual([])
    expect(await readFile(path, 'utf8')).toBe(raw)
    release?.()
    await Promise.all([repairing, replay])
    const repaired = await readFile(path, 'utf8')
    expect(repaired.startsWith(prefix)).toBe(true)
    expect(repaired.slice(prefix.length).trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
      { parentId: assistant.id, message: { role: 'toolResult', toolCallId: 'call', content: [{ type: 'text', text: 'saved' }] } },
    ])
    expect(await readFile(join(root, '.wrenyard', 'session.pre-repair.jsonl'), 'utf8')).toBe(raw)
  })
})
