import { DEFAULT_REASONING_EFFORT } from '@wrenyard/models'
import type { TurnModel } from '@wrenyard/protocol/session'
import type { SessionService } from './session-service.mts'

export interface AgentModelRoute {
  provider: string
  model: string
  reasoningEffort: NonNullable<TurnModel['reasoningEffort']>
  contextWindow?: number
  maxOutputTokens?: number
}

/** The model-route source both the bot session tools and session.send share. */
export interface SessionModelRouteSource {
  selectModels(): Promise<readonly AgentModelRoute[]>
  isModelUsable(provider: string, model: string): boolean | Promise<boolean>
}

/**
 * The model one send runs on. A session keeps its current model and effort
 * while that model is usable. Previously auto-selected models must also still
 * be configured. Otherwise choose the first configured route.
 */
export async function resolveSessionModel(
  sessions: SessionService,
  sessionId: string,
  deps: SessionModelRouteSource,
): Promise<AgentModelRoute> {
  const current = currentSessionModel(sessions, sessionId)
  const routes = current?.autoSelected ? await deps.selectModels() : undefined
  if (current !== undefined
    && (routes === undefined || routes.some(route => route.provider === current.provider && route.model === current.model))
    && await deps.isModelUsable(current.provider, current.model)) {
    return {
      provider: current.provider,
      model: current.model,
      reasoningEffort: current.reasoningEffort ?? DEFAULT_REASONING_EFFORT,
    }
  }

  const route = (routes ?? await deps.selectModels())[0]
  if (route === undefined) throw new Error('no model available from automatic routing')
  return route
}

/** The model a session's newest started turn ran on, as `turn.started` recorded it. */
export function currentSessionModel(sessions: SessionService, sessionId: string): TurnModel | undefined {
  const events = sessions.readLedger(sessionId)
  const started = [...events].reverse().find(event => event.type === 'turn.started')
  if (started?.type !== 'turn.started') return undefined
  let model = `${started.model.provider}/${started.model.model}`
  for (const event of events) {
    if (event.turn === started.turn && event.type === 'span.finished' && event.kind === 'reasoning' && event.requestModel !== undefined) model = event.requestModel
  }
  const separator = model.lastIndexOf('/')
  return {
    ...started.model,
    provider: separator > 0 ? model.slice(0, separator) : 'wrenyard',
    model: model.slice(separator + 1),
  }
}
