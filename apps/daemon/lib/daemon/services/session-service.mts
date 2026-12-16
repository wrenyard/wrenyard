import { randomUUID } from 'node:crypto'
import { mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { admitSessionModel, estimateTokens, isReasoningEffortSupported } from '@wrenyard/ai'
import type { WrenyardGatewayConnection } from '@wrenyard/control'
import type { ContextInspection, ContextItem, LedgerEvent, LiveCall, SessionContextInspectParams, SessionFile, SessionSendParams, SessionSummary, TurnModel, WorkspaceSnapshot } from '@wrenyard/protocol/session'
import { createSessionManager, type SessionDriverContext } from '@wrenyard/session'
import type { JsonlSessionPersistence } from '@wrenyard/session-jsonl'
import { findModelSlot } from '../../config/endpoint.mts'
import type { WrenyardServiceConfig } from '../../config/types.mts'
import { PiRuntimeError, type PiRuntimeEvent, type PiRuntimeService } from '../execution/pi-runtime-service.mts'
import { FileStore, isInside } from './session-files.mts'

type SendInput = Omit<SessionSendParams, 'sessionId' | 'model'> & { model: TurnModel }
type TurnInput = Omit<SendInput, 'attachments'> & { publicId: string; files: SessionFile[] }
type Turn = SessionDriverContext<LedgerEvent, TurnInput>
interface SessionOptions {
  workspaceRoot: string
  stateRoot: string
  persistence: JsonlSessionPersistence
  runtime: PiRuntimeService
  snapshot(): Promise<WorkspaceSnapshot>
  gateway(): Promise<WrenyardGatewayConnection>
  readConfig(): Pick<WrenyardServiceConfig, 'models'>
}

function transcript(events: readonly LedgerEvent[]) {
  return events.flatMap(event => event.type === 'turn.started' || event.type === 'reply.sent' ? [{
    role: event.type === 'turn.started' ? 'user' : 'assistant', text: event.text,
  }] : [])
}

export class SessionService {
  private readonly files: FileStore
  private readonly manager
  private readonly pending = new Map<string, Promise<void>>()

  constructor(private readonly options: SessionOptions) {
    this.files = new FileStore(options)
    this.manager = createSessionManager<LedgerEvent, SessionSummary, TurnInput>({
      persistence: options.persistence,
      driver: {
        runTurn: ctx => this.queueTurn(ctx),
        interruptTurn: ({ sessionId, turn }) => options.runtime.cancel(`${sessionId}-${turn}`, 'user'),
      },
    })
  }

  async createSession() {
    const sessionId = randomUUID()
    await this.manager.createSession(sessionId, [{ type: 'session.created', workspaceRoot: this.options.workspaceRoot,
      snapshot: await this.options.snapshot() }])
    return { sessionId }
  }

  async send(id: string, input: SendInput) {
    const { models } = await this.options.gateway()
    const route = admitSessionModel(models, input.model.provider, input.model.model)
    if (input.model.reasoningEffort && !isReasoningEffortSupported(route, input.model.reasoningEffort)) throw new Error(`Unsupported reasoning effort for ${route.publicId}`)
    if (input.model.fast && !route.supportsFast) throw new Error(`Fast is not supported by ${route.publicId}`)
    await this.manager.ensureSession(id)
    return this.manager.withAdmission(id, async () => {
      const files = input.attachments?.length ? await this.files.importAttachments(id, input.attachments) : []
      return this.manager.sendTurn(id, { text: input.text, model: input.model, sender: input.sender, files, publicId: route.publicId }, {
        dedupKey: JSON.stringify([input.model, input.text, files.map(file => file.hash), input.sender]),
        buildStartDraft: turn => ({ type: 'turn.started', turn, id: `t${turn}`, text: input.text, model: input.model, sender: input.sender }),
      })
    })
  }

  // Each conversation owns a Pi session directory. Serialize follow-ups so a
  // later turn can continue the history after the current writer has closed.
  private async queueTurn(ctx: Turn) {
    const previous = this.pending.get(ctx.sessionId)
    const work = (previous ?? Promise.resolve()).catch(() => {}).then(() => this.runTurn(ctx))
    this.pending.set(ctx.sessionId, work)
    try { await work } finally { if (this.pending.get(ctx.sessionId) === work) this.pending.delete(ctx.sessionId) }
  }

  private async runTurn(ctx: Turn) {
    const { sessionId, turn, input, signal } = ctx
    if (signal.aborted) return
    if (input.files.length) await ctx.append({ type: 'files.attached', turn, parent: `t${turn}`, source: 'user', files: input.files })
    if (turn === 1 && input.text.trim()) await ctx.append({ type: 'session.titled', turn, text: input.text.trim().split('\n')[0].slice(0, 80) })
    const dir = join(this.options.stateRoot, 'sessions', sessionId)
    const sessionDir = join(dir, 'pi')
    // session.send uses the daemon's configured endpoint and its own Pi model registry.
    const gateway = await this.options.gateway()
    const profile = join(dir, 'agent')
    await mkdir(profile, { recursive: true, mode: 0o700 })
    await writeFile(join(profile, 'models.json'), JSON.stringify({ providers: { magpie: {
      baseUrl: gateway.openaiChatBaseUrl, api: 'openai-completions', apiKey: 'WRENYARD_GATEWAY_TOKEN', authHeader: true,
      models: gateway.models.map(model => ({ id: model.publicId, name: model.displayName, reasoning: true,
        input: model.capabilities, contextWindow: model.contextWindow, maxTokens: model.maxOutputTokens })),
    } } }), { mode: 0o600 })
    const history = await readdir(sessionDir).catch(error => {
      if (error.code === 'ENOENT') return [] as string[]
      throw error
    })
    const events = ctx.read()
    const snapshot = events.find(event => event.type === 'session.created')?.snapshot
    const systemPrompt = snapshot ? `Session workspace snapshot:\n${JSON.stringify(snapshot)}` : undefined
    const prior = !history.length && turn > 1 ? transcript(events.filter(event => (event.turn ?? 0) < turn)) : []
    const prompt = [prior.length ? `Previous conversation:\n${JSON.stringify(prior)}` : '', input.text,
      ...input.files.map(file => `Attached file: ${JSON.stringify(file.path)}`)].filter(Boolean).join('\n\n')
    const runId = `${sessionId}-${turn}`
    const spanId = `t${turn}.pi`
    await ctx.append({ type: 'span.started', kind: 'reasoning', id: spanId, parent: `t${turn}`, turn,
      request: { model: input.publicId, effort: { requested: input.model.reasoningEffort },
        inputEstimate: estimateTokens(prompt) + estimateTokens(systemPrompt ?? ''), layers: { prompt: prompt.length, workspace: systemPrompt?.length ?? 0 } } })
    let requestModel = input.publicId
    let succeeded = false
    const live = this.manager.liveHub
    let answer = ''
    const onEvent = (event: PiRuntimeEvent) => {
      if (event.type !== 'record' || signal.aborted) return
      const { record } = event
      if (record.type === 'message_update') {
        const delta = record.assistantMessageEvent as { type?: string; delta?: string } | undefined
        if (typeof delta?.delta === 'string' && (delta.type === 'text_delta' || delta.type === 'thinking_delta')) {
          live.append(sessionId, spanId, delta.type === 'text_delta' ? 'text' : 'reasoning', delta.delta)
        }
      }
      const message = record.message as { role?: string; content?: unknown } | undefined
      if (record.type === 'message_end' && message?.role === 'assistant') {
        answer = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
          ? message.content.filter(block => block?.type === 'text').map(block => block.text).join('') : ''
      }
    }
    const cancel = () => { void this.options.runtime.cancel(runId, 'user').catch(console.warn) }
    signal.addEventListener('abort', cancel, { once: true })
    live.begin(sessionId, spanId)
    try {
      if (signal.aborted) return
      const handle = await this.options.runtime.launch({ runId, cwd: this.options.workspaceRoot, prompt, systemPrompt, sessionDir,
        env: { PI_CODING_AGENT_DIR: profile, WRENYARD_GATEWAY_TOKEN: gateway.token },
        modelOverride: input.model.autoSelected && input.publicId === findModelSlot(this.options.readConfig(), 'default')?.primary.model ? undefined : input.publicId,
        reasoningEffortOverride: input.model.reasoningEffort, resultFilePath: join(dir, `turn-${turn}.json`),
      }, { onEvent, signal })
      if (signal.aborted) await handle.kill('user')
      const result = await handle.wait()
      requestModel = result.model
      if (signal.aborted) return
      if (result.error || result.exitCode || result.cancelled || result.timedOut) throw new Error(result.error ?? `Pi exited with code ${result.exitCode}`)
      if (answer) await ctx.append({ type: 'reply.sent', turn, parent: spanId, kind: 'final', source: 'agent-text', text: answer })
      succeeded = true
    } catch (error) {
      if (!signal.aborted || !(error instanceof PiRuntimeError) || error.code !== 'pi_run_interrupted') throw error
    } finally {
      signal.removeEventListener('abort', cancel)
      live.end(sessionId, spanId)
      await ctx.append({ type: 'span.finished', id: spanId, turn, kind: 'reasoning', requestModel,
        status: signal.aborted ? 'interrupted' : succeeded ? 'ok' : 'failed' })
    }
  }

  listSessions() { return this.manager.listSessions() }
  hasRunningTurns() { return this.pending.size > 0 || this.manager.hasRunningTurns() }
  readLedger(id: string) { return this.manager.read(id) }
  readLedgerPage(id: string, after: number, limit: number) { return this.manager.readPage(id, after, limit) }
  readLive(id: string) { return this.manager.readLive(id) }
  subscribe(id: string, listener: (event: LedgerEvent) => void) { return this.manager.subscribe(id, listener) }
  subscribeLive(id: string, listener: (frames: LiveCall[]) => void) { return this.manager.subscribeLive(id, listener) }
  interrupt(id: string, turn: number) { return this.manager.interruptTurn(id, turn, 'user') }

  async deleteSession(id: string) {
    await this.manager.deleteSession(id, { beforeDelete: async () => {
      await this.pending.get(id)?.catch(() => {})
      await rm(join(this.options.stateRoot, 'sessions', id), { recursive: true, force: true })
    } })
  }
  async updateMetadata(id: string, patch: { archived?: boolean; pinned?: boolean }) {
    if (patch.archived === undefined && patch.pinned === undefined) throw new Error('Session metadata patch must set archived or pinned')
    await this.manager.append(id, { type: 'session.metadata', ...patch })
  }
  async readMedia(id: string, path: string) {
    const events = (await this.manager.ensureSession(id)).read()
    const file = events.flatMap(event => event.type === 'files.attached' ? event.files : []).find(file => file.path === path)
    if (!file) throw new Error(`Unknown session file: ${path}`)
    const root = await realpath(this.options.stateRoot)
    const filesDir = join(root, 'sessions', id, 'files')
    for (const candidate of [file.path, file.processedPath]) {
      if (!candidate) continue
      const resolved = await realpath(candidate)
      if (!isInside(resolved, filesDir)) throw new Error('Path is outside session storage')
    }
    return { path, mime: file.mime, ...(file.kind === 'image' ? await this.files.readImage(file) : {}) }
  }

  async inspectContext(request: SessionContextInspectParams): Promise<ContextInspection> {
    const events = request.sessionId ? (await this.manager.ensureSession(request.sessionId)).read() : []
    const snapshot = events.find(event => event.type === 'session.created')?.snapshot ?? await this.options.snapshot()
    const items: ContextItem[] = events.flatMap(event => event.type === 'turn.started' || event.type === 'reply.sent'
      ? [{ seq: event.seq, turn: event.turn ?? 0, kind: event.type === 'turn.started' ? 'user' : 'reply', label: event.text.slice(0, 80), tokens: estimateTokens(event.text) }] : [])
    const model = (await this.options.gateway()).models.find(model => model.publicId === request.model)
    const layers = [{ id: 'wy-workspace' as const, tokens: estimateTokens(JSON.stringify(snapshot)) },
      { id: 'wy-ctx' as const, tokens: items.reduce((sum, item) => sum + item.tokens, 0) }]
    return { computedAtSeq: events.at(-1)?.seq ?? 0, estimator: 'o200k_base', model: { publicId: request.model,
      contextWindow: model?.contextWindow, maxOutputTokens: model?.maxOutputTokens }, layers, items, totalTokens: layers[0].tokens + layers[1].tokens }
  }

  async close() {
    await this.manager.close()
  }
}
