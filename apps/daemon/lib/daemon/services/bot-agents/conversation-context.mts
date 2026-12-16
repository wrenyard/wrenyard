import { userMessageBody } from '@wrenyard/protocol/common'
import type { LedgerEvent } from '@wrenyard/protocol/session'

export const HISTORY_MESSAGE_LIMIT = 12
const HISTORY_CHARACTER_LIMIT = 16_000

/** Keep a contiguous suffix of the conversation, with the thread root pinned at the front. */
export function conversationPrompt({ header, root, messages, omitted, input, pendingTasks }: {
  header?: string
  root?: unknown
  messages: readonly unknown[]
  omitted: number
  input: string
  pendingTasks?: string
}): string {
  const recent = messages.map(message => JSON.stringify(message))
  const pinned = root === undefined ? [] : [JSON.stringify(root)]
  let start = Math.max(0, recent.length + pinned.length - HISTORY_MESSAGE_LIMIT)
  let length = 1 + [...pinned, ...recent.slice(start)].reduce((sum, entry) => sum + entry.length + 1, 0)
  while (start < recent.length && length > HISTORY_CHARACTER_LIMIT) {
    length -= recent[start++].length + 1
  }
  const history = [...pinned, ...recent.slice(start)]
  const skipped = omitted + start
  if (!header && !history.length && !skipped && !pendingTasks) return input
  return [header, `Recent messages: [${history.join(',')}]`, skipped ? `Omitted ${skipped} older messages.` : undefined,
    pendingTasks && `Pending background tasks: ${pendingTasks}`, `Current message: ${input}`].filter(Boolean).join('\n')
}

/** Older ledgers also recorded group turns. Exclude those from private context. */
export function privateHistory(events: readonly LedgerEvent[], wakeId: string, groupInputs: ReadonlySet<string>) {
  const history: { author: string; text: string }[] = []
  let privateTurn: number | undefined
  for (const event of events) {
    if (event.type === 'turn.started') {
      if (event.id === wakeId) break
      privateTurn = event.id === `t${event.turn}` && groupInputs.has(event.text) ? undefined : event.turn
      if (privateTurn !== undefined && event.text) history.push({ author: 'user', text: userMessageBody(event.text) })
    } else if (event.type === 'reply.sent' && privateTurn !== undefined && event.turn === privateTurn) {
      history.push({ author: 'bot', text: event.text })
    }
  }
  return history
}
