import { sessionLines } from './session-io.mts'
import type { PiLaunchSpec, PiRuntimeService } from './pi-runtime-service.mts'

/** A message as Pi saved it in its session file. */
export interface PiSessionMessage {
  readonly role: string
  readonly content?: unknown
  readonly model?: string
  /** Epoch milliseconds at which Pi completed the message. */
  readonly timestamp?: number
  readonly stopReason?: string
  readonly errorMessage?: string
}

/**
 * The messages of a saved Pi session in file order. A missing session has none,
 * and a line Pi has not finished writing is left out.
 */
export async function* piSessionMessages(path: string | undefined): AsyncGenerator<PiSessionMessage> {
  if (!path) return
  for await (const { data } of sessionLines(path)) {
    let entry: { type?: string; message?: PiSessionMessage }
    try { entry = JSON.parse(data.toString('utf8')) } catch { continue }
    if (entry?.type === 'message' && entry.message) yield entry.message
  }
}

export function answerFromRecord(record: Readonly<Record<string, unknown>>): string | undefined {
  if (record.type !== 'message_end') return
  return assistantText(record.message)
}

export function assistantText(message: unknown): string | undefined {
  if (!message || typeof message !== 'object' || !('role' in message) || message.role !== 'assistant' || !('content' in message)) return
  return typeof message.content === 'string' ? message.content : Array.isArray(message.content)
    ? message.content.filter(block => block?.type === 'text').map(block => block.text).join('') : ''
}

/** Capture only the final assistant text, excluding reasoning and tool results. */
export async function launchForAnswer(runtime: Pick<PiRuntimeService, 'launch'>, spec: PiLaunchSpec, signal?: AbortSignal,
  onSession?: (id: string) => void) {
  let answer = ''
  const handle = await runtime.launch(spec, { signal, onEvent(event) {
    if (event.type !== 'record') return
    if (event.record.type === 'session' && typeof event.record.id === 'string') onSession?.(event.record.id)
    answer = answerFromRecord(event.record) ?? answer
  } })
  return { handle, answerText: () => answer.trim() }
}
