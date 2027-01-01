import { randomUUID } from 'node:crypto'
import { realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { estimateTokens, resolveSupportedReasoningEffort } from '@wrenyard/ai'
import { ROLE_DEFAULT_REASONING_EFFORT } from '@wrenyard/models'
import type {
  ContextInspection,
  ContextItem,
  LedgerEvent,
  LiveCall,
  SessionContextInspectParams,
  SessionFile,
  SessionSendParams,
  SessionSummary,
  TurnModel,
  WorkspaceSnapshot,
} from '@wrenyard/protocol/session'
import { createSessionManager, type SessionDriverContext } from '@wrenyard/session'
import type { JsonlSessionPersistence } from '@wrenyard/session-jsonl'
import { resolveRoleModel } from '../../config/endpoint.mts'
import { DEFAULT_PI_SESSION_TIMEOUT_MS, type WrenyardServiceConfig } from '../../config/types.mts'
import {
  AgentExecutorError,
  type AgentEvent,
  type AgentExecutor,
} from '../execution/index.mts'
import type { PiModelDirectory } from './pi-model-directory.mts'
import { FileStore, isInside } from './session-files.mts'

type SendInput = Omit<SessionSendParams, 'sessionId'>
type TurnInput = Omit<SendInput, 'attachments' | 'model'> & { model: TurnModel; publicId: string; launchModel: string; files: SessionFile[] }
type Turn = SessionDriverContext<LedgerEvent, TurnInput>
interface SessionOptions {
  workspaceRoot: string
  stateRoot: string
  persistence: JsonlSessionPersistence
  runtime: AgentExecutor
  snapshot(): Promise<WorkspaceSnapshot>
  directory: PiModelDirectory
  readConfig(): Pick<WrenyardServiceConfig, 'models' | 'router'>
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
    const defaults = resolveRoleModel(this.options.readConfig(), 'default')
    const selection = input.model
    const launchModel = 'auto' in selection ? defaults.model : `${selection.provider}/${selection.model}`
    const route = 'auto' in selection
      ? await this.options.directory.lookup(launchModel)
      : await this.options.directory.lookup(selection.model, selection.provider)
    if (!route) {
      if (!(await this.options.directory.read()).models.length) throw new Error('No local Pi models available. Run pi auth login.')
      throw new Error(`Model ${launchModel} is unavailable in local Pi`)
    }
    const rawEffort = selection.reasoningEffort ?? defaults.reasoningEffort
    const fallbackEffort = defaults.reasoningEffort !== 'default' ? defaults.reasoningEffort : ROLE_DEFAULT_REASONING_EFFORT.default
    const requestedEffort = rawEffort === 'default' && route.reasoningEfforts?.length && !route.reasoningEfforts.includes('default')
      ? fallbackEffort
      : rawEffort
    const model: TurnModel = {
      ...('auto' in selection ? { provider: route.provider, model: route.id, autoSelected: true } : selection),
      reasoningEffort: resolveSupportedReasoningEffort(route, requestedEffort),
    }
    if (model.fast && !route.supportsFast) throw new Error(`Fast is not supported by ${route.publicId}`)
    await this.manager.ensureSession(id)
    return this.manager.withAdmission(id, async () => {
      const files = input.attachments?.length ? await this.files.importAttachments(id, input.attachments) : []
      return this.manager.sendTurn(id, { text: input.text, model, sender: input.sender, files, launchModel, publicId: route.publicId }, {
        dedupKey: JSON.stringify([model, input.text, files.map(file => file.hash), input.sender]),
        buildStartDraft: turn => ({ type: 'turn.started', turn, id: `t${turn}`, text: input.text, model, sender: input.sender }),
      })
    })
  }

  // Serialize follow-ups so a later turn continues history after the current writer closes.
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
    const inspected = turn > 1
      ? await this.options.runtime.inspectSessionTurn({
          cwd: this.options.workspaceRoot,
          runId: `${sessionId}-${turn - 1}`,
          storageDir: dir,
          resultFile: join(dir, `turn-${turn - 1}.json`),
        }).catch(() => undefined)
      : undefined
    const events = ctx.read()
    const snapshot = events.find(event => event.type === 'session.created')?.snapshot
    const systemPrompt = snapshot ? `Session workspace snapshot:\n${JSON.stringify(snapshot)}` : undefined
    const prior = !inspected?.sessionHandle && turn > 1 ? transcript(events.filter(event => (event.turn ?? 0) < turn)) : []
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
    const onEvent = (event: AgentEvent) => {
      if (signal.aborted) return
      if (event.type === 'text.delta' && event.delta) {
        live.append(sessionId, spanId, 'text', event.delta)
      } else if (event.type === 'thinking.delta' && event.delta) {
        live.append(sessionId, spanId, 'reasoning', event.delta)
      }
    }
    const cancel = () => { void this.options.runtime.cancel(runId, 'user').catch(console.warn) }
    signal.addEventListener('abort', cancel, { once: true })
    live.begin(sessionId, spanId)
    try {
      if (signal.aborted) return
      const timeoutMs = this.options.readConfig().router?.workerTimeoutMs ?? DEFAULT_PI_SESSION_TIMEOUT_MS
      const handle = await this.options.runtime.run({
        modelChain: [{ model: input.launchModel, reasoningEffort: input.model.reasoningEffort }],
        cwd: this.options.workspaceRoot,
        prompt,
        ...(systemPrompt ? { systemPrompt } : {}),
        session: { storageDir: dir, continueLatest: true },
        timeoutMs,
        retention: 'ephemeral',
        meta: {
          runId,
          resultFilePath: join(dir, `turn-${turn}.json`),
        },
      }, { onEvent, signal })
      if (signal.aborted) await handle.cancel('user')
      const outcome = await handle.result
      requestModel = outcome.model
      if (signal.aborted) return
      if (outcome.error || outcome.exitCode || outcome.cancelled || outcome.timedOut) {
        throw new Error(outcome.error ?? (outcome.timedOut ? 'Agent run timed out' : `Agent exited with code ${outcome.exitCode}`))
      }
      if (outcome.finalText) await ctx.append({ type: 'reply.sent', turn, parent: spanId, kind: 'final', source: 'agent-text', text: outcome.finalText })
      succeeded = true
    } catch (error) {
      if (!signal.aborted || !(error instanceof AgentExecutorError) || error.code !== 'run_interrupted') throw error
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
    const model = await this.options.directory.lookup(request.model)
    const layers = [{ id: 'wy-workspace' as const, tokens: estimateTokens(JSON.stringify(snapshot)) },
      { id: 'wy-ctx' as const, tokens: items.reduce((sum, item) => sum + item.tokens, 0) }]
    return { computedAtSeq: events.at(-1)?.seq ?? 0, estimator: 'o200k_base', model: { publicId: request.model,
      contextWindow: model?.contextWindow, maxOutputTokens: model?.maxOutputTokens }, layers, items, totalTokens: layers[0].tokens + layers[1].tokens }
  }

  async close() {
    await this.manager.close()
  }
}
