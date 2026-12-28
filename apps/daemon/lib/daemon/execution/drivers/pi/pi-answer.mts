import { sessionLines } from '../../session-io.mts'

/** A message as Pi saved it in its private JSONL session file. */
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
 * Strictly private to `drivers/pi/`.
 */
export async function* piSessionMessages(path: string | undefined): AsyncGenerator<PiSessionMessage> {
  if (!path) return
  for await (const { data } of sessionLines(path)) {
    let entry: { type?: string; message?: PiSessionMessage }
    try { entry = JSON.parse(data.toString('utf8')) } catch { continue }
    if (entry?.type === 'message' && entry.message) yield entry.message
  }
}

export function assistantText(message: unknown): string | undefined {
  if (!message || typeof message !== 'object' || !('role' in message) || message.role !== 'assistant' || !('content' in message)) return
  return typeof message.content === 'string' ? message.content : Array.isArray(message.content)
    ? message.content.filter(block => block?.type === 'text').map(block => block.text).join('') : ''
}

/** Inspect a Pi session file for a prompt marker and the last assistant reply. */
export async function readPiTurnState(path: string | undefined, marker?: string): Promise<{
  readonly sessionHandle?: string
  readonly promptInjected: boolean
  readonly completed: boolean
  readonly finalText: string
  readonly model?: string
  readonly lastActivityAt?: number
}> {
  if (!path) {
    return { promptInjected: false, completed: false, finalText: '' }
  }
  let sessionHandle: string | undefined
  let promptInjected = false
  let lastMessage: PiSessionMessage | undefined
  let answerAfterMarker = ''
  let lastActivityAt: number | undefined

  for await (const { data } of sessionLines(path)) {
    let entry: { type?: string; id?: string; message?: PiSessionMessage }
    try { entry = JSON.parse(data.toString('utf8')) } catch { continue }
    if (!sessionHandle && entry?.type === 'session' && typeof entry.id === 'string') sessionHandle = entry.id
    if (entry?.type !== 'message' || !entry.message) continue
    const message = entry.message
    if (typeof message.timestamp === 'number') lastActivityAt = message.timestamp
    if (marker && message.role === 'user' && JSON.stringify(message.content)?.includes(marker)) {
      promptInjected = true
      answerAfterMarker = ''
    }
    if (promptInjected && message.role === 'assistant') {
      answerAfterMarker = assistantText(message)?.trim() ?? ''
    }
    lastMessage = message
  }

  const completed = Boolean(
    lastMessage?.role === 'assistant'
    && !lastMessage.errorMessage
    && (lastMessage.stopReason === 'stop' || lastMessage.stopReason === 'length'),
  )
  const finalText = marker
    ? (promptInjected ? answerAfterMarker : '')
    : (lastMessage?.role === 'assistant' ? (assistantText(lastMessage)?.trim() ?? '') : '')
  return {
    ...(sessionHandle ? { sessionHandle } : {}),
    promptInjected,
    completed,
    finalText,
    ...(lastMessage?.model ? { model: lastMessage.model } : {}),
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
  }
}

/** Inspect the last assistant message saved in a Pi session file at or after `startedAt`. */
export async function readPiSavedTurn(path: string | undefined, startedAt: string): Promise<{
  readonly completed: boolean
  readonly finalText: string
  readonly model?: string
  readonly lastActivityAt?: number
}> {
  const since = Date.parse(startedAt)
  let last: PiSessionMessage | undefined
  let lastActivityAt: number | undefined
  for await (const message of piSessionMessages(path)) {
    if (typeof message.timestamp === 'number') lastActivityAt = message.timestamp
    if (message.role === 'assistant' && (message.timestamp ?? 0) >= since) last = message
  }
  const completed = Boolean(last && !last.errorMessage && (last.stopReason === 'stop' || last.stopReason === 'length'))
  return {
    completed,
    finalText: assistantText(last)?.trim() ?? '',
    ...(last?.model ? { model: last.model } : {}),
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
  }
}
