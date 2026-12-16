import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  METHOD_NOT_FOUND,
  ProtocolError,
  type ProtocolErrorDefinition,
} from '@wrenyard/protocol/common'
import {
  createErrorResponse,
  createSuccessResponse,
  parseJsonRpcMessage,
  parseMethodParams,
  parseMethodResult,
} from '../protocol/validate.mts'
import {
  isWrenyardMethod,
  methodRegistry,
  type WrenyardMethod,
  type MethodParams,
  type MethodResult,
} from '../protocol/registry.mts'
import type {
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcResponse,
  JsonRpcRequest,
} from '../protocol/jsonrpc.mts'

import { stallContext } from '../core/diagnostics/stall-context.mts'

export type RpcHandler<TParams = unknown, TResult = unknown, TContext = unknown> = (
  params: TParams,
  message: JsonRpcMessage,
  context: TContext,
) => TResult | Promise<TResult>

function bindAgentActor(method: string, input: unknown, context: unknown): unknown {
  let fields = (input ?? {}) as Record<string, unknown>
  const caller = context as { actor?: string; wakeSource?: string } | undefined
  if (caller?.actor && /^(worker|bot|planner|ticket-bot|story-bot)(:|$)/.test(caller.actor)) {
    // Read cursors belong to the person at the browser; an agent never marks activity or a channel read.
    if (method === 'channel.card.action' || method === 'channel.read.mark' || method === 'ticket.activity.markRead' || method.startsWith('config.models.')) {
      throw new ProtocolError(INVALID_PARAMS, { code: 'forbidden_actor' })
    }
    const schema = methodRegistry[method as WrenyardMethod]?.params
    const properties = typeof schema === 'object' ? schema.properties ?? {} : {}
    if (method.startsWith('ticket.')) {
      for (const field of ['actor', 'author', 'reporter'].filter(field => Object.hasOwn(properties, field))) {
        if (fields[field] !== undefined && fields[field] !== caller.actor) throw new ProtocolError(INVALID_PARAMS, { code: 'forbidden_actor' })
        fields = { ...fields, [field]: caller.actor }
      }
      input = fields
    }
  }
  if (fields.intentAuthority === 'conversation') {
    if (!caller || caller.wakeSource !== 'user' || caller.actor !== fields.actor) {
      throw new ProtocolError({ ...INVALID_PARAMS, message: 'Conversation authority requires a user-woken tool call.' }, { code: 'forbidden_actor' })
    }
  }
  const identities = [(context as { actor?: string } | undefined)?.actor, fields.actor, fields.reporter, fields.author, fields.authorId]
    .map(id => typeof id === 'string' ? id.trim() : id)
  const actor = identities.find(id => typeof id === 'string' && id.startsWith('story-bot:'))
  if (!actor) return input
  // The ticket store rejects lock operations on Epics before checking the bound actor.
  const allowed = method === 'ticket.create' ? ['actor', 'reporter', 'type', 'title', 'description', 'parent', 'status']
    : method === 'ticket.update' ? ['actor', 'key', 'title', 'description']
    : method === 'ticket.transition' ? ['actor', 'key', 'to']
    : method === 'ticket.lock' ? ['actor', 'key', 'locked']
    : method === 'ticket.proposal.resolve' && fields.decision === 'accept_and_lock' ? ['actor', 'key', 'proposalId', 'decision']
    : undefined
  if (!allowed || identities.some(id => id !== undefined && id !== actor) || Object.keys(fields).some(key => !allowed.includes(key) && key !== 'workspace')) {
    throw new ProtocolError({ ...INVALID_PARAMS, message: 'Operation outside Story Bot scope.' }, { code: 'forbidden_actor' })
  }
  return { ...fields, actor }
}

export class RpcRouter {
  private readonly handlers = new Map<string, RpcHandler>()
  private admissionGate: ((method: string, params: unknown) => void) | undefined
  private readonly activeWorkMethods = new Set<string>()
  private activeWorkRequests = 0
  private readonly onRequestEnd: ((info: { method: string; durationMs: number; ok: boolean }) => void) | undefined

  constructor(options: { onRequestEnd?: (info: { method: string; durationMs: number; ok: boolean }) => void } = {}) {
    this.onRequestEnd = options.onRequestEnd
  }

  setAdmissionGate(gate: (method: string, params: unknown) => void, workMethods: Iterable<string>): void {
    this.admissionGate = gate
    this.activeWorkMethods.clear()
    for (const method of workMethods) this.activeWorkMethods.add(method)
  }

  get activeWorkRequestCount(): number {
    return this.activeWorkRequests
  }

  register<TMethod extends WrenyardMethod>(
    method: TMethod,
    handler: RpcHandler<MethodParams<TMethod>, MethodResult<TMethod>>,
  ): void
  register(method: string, handler: RpcHandler): void
  register(method: string, handler: RpcHandler): void {
    this.handlers.set(method, handler)
  }

  async handleMessage(input: unknown, context?: unknown): Promise<JsonRpcResponse | undefined> {
    let message: JsonRpcMessage

    try {
      message = parseJsonRpcMessage(input)
    } catch (error) {
      return this.createParseErrorResponse(input, error)
    }

    const isNotification = !('id' in message)

    try {
      const validatedResult = await this.dispatchMethod(message.method, message, context)
      if (isNotification) return undefined
      return createSuccessResponse((message as JsonRpcRequest).id, validatedResult)
    } catch (error) {
      if (isNotification) return undefined
      return createErrorResponse((message as JsonRpcRequest).id, this.normalizeError(error))
    }
  }

  /**
   * Run one method in-process, sharing the exact validation/handler/admission/
   * result pipeline `handleMessage` uses. A synthetic `internal` request carries
   * the method and params into the handler; every failure is normalized to a
   * ProtocolError so callers observe the same error shape as the wire path.
   */
  async invoke(method: string, params: unknown, context?: unknown): Promise<unknown> {
    const message: JsonRpcRequest = { jsonrpc: '2.0', id: 'internal', method, params }
    try {
      return await this.dispatchMethod(method, message, context)
    } catch (error) {
      throw this.normalizeError(error)
    }
  }

  /** The single shared pipeline: validate params, resolve the handler, gate, run, validate the result. */
  private async dispatchMethod(method: string, message: JsonRpcMessage, context: unknown): Promise<unknown> {
    // Time the whole pipeline (params -> handler -> result) so both
    // handleMessage and internal invoke() attribute every request.
    const startedAt = performance.now()
    const knownMethod = isWrenyardMethod(method)
    const finish = knownMethod ? stallContext?.begin({ kind: 'rpc', method }, startedAt) : undefined
    let ok = false
    try {
      const params = parseMethodParams(method, bindAgentActor(method, message.params, context))
      const handler = this.handlers.get(method)
      if (!handler) {
        throw new ProtocolError(METHOD_NOT_FOUND, { method })
      }

      this.admissionGate?.(method, params)
      const tracksWork = this.activeWorkMethods.has(method)
      if (tracksWork) this.activeWorkRequests += 1
      let result: unknown
      try {
        result = await handler(params, message, context)
      } finally {
        if (tracksWork) this.activeWorkRequests -= 1
      }
      const validated = parseMethodResult(method, result)
      ok = true
      return validated
    } finally {
      // Only method/duration/ok is reported — params and results never leave.
      const endedAt = performance.now()
      finish?.(endedAt)
      this.onRequestEnd?.({ method: knownMethod ? method : 'unknown', durationMs: endedAt - startedAt, ok })
    }
  }

  private createParseErrorResponse(input: unknown, error: unknown): JsonRpcResponse | undefined {
    if (this.inputLooksLikeNotification(input)) return undefined
    return createErrorResponse(this.responseIdFromInput(input), this.normalizeError(error))
  }

  private normalizeError(error: unknown): ProtocolError {
    if (error instanceof ProtocolError) return error
    if (this.isProtocolErrorDefinition(error)) return new ProtocolError(error)

    return new ProtocolError(INTERNAL_ERROR, {
      message: error instanceof Error ? error.message : String(error),
    })
  }

  private isProtocolErrorDefinition(error: unknown): error is ProtocolErrorDefinition {
    return !!error
      && typeof error === 'object'
      && 'code' in error
      && typeof (error as { code: unknown }).code === 'number'
      && 'message' in error
      && typeof (error as { message: unknown }).message === 'string'
  }

  private inputLooksLikeNotification(input: unknown): boolean {
    const parsed = this.parseLooseInput(input)
    return !!parsed
      && typeof parsed === 'object'
      && !Array.isArray(parsed)
      && !Object.prototype.hasOwnProperty.call(parsed, 'id')
  }

  private responseIdFromInput(input: unknown): JsonRpcId {
    const parsed = this.parseLooseInput(input)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null

    const id = (parsed as { id?: unknown }).id
    if (id === null || typeof id === 'string' || typeof id === 'number') return id
    return null
  }

  private parseLooseInput(input: unknown): unknown {
    if (typeof input !== 'string') return input

    try {
      return JSON.parse(input) as unknown
    } catch {
      return undefined
    }
  }
}
