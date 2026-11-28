import {
  INTERNAL_ERROR,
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
import type {
  ForemanMethod,
  MethodParams,
  MethodResult,
} from '../protocol/registry.mts'
import type {
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcResponse,
  JsonRpcRequest,
} from '../protocol/jsonrpc.mts'

export type RpcHandler<TParams = unknown, TResult = unknown, TContext = unknown> = (
  params: TParams,
  message: JsonRpcMessage,
  context: TContext,
) => TResult | Promise<TResult>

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

  register<TMethod extends ForemanMethod>(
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
    let ok = false
    try {
      const params = parseMethodParams(method, message.params)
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
      this.onRequestEnd?.({ method, durationMs: performance.now() - startedAt, ok })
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
