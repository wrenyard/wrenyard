export const DEFAULT_REVIEWER_MAX_TOOL_CALLS = 40
export const REVIEWER_GRACE_TOOL_CALLS = 5

/** The tool hook fences parallel batches before Pi executes their reads. */
export function reviewerBudgetExtension(maxToolCalls: number): string {
  return `export default function(pi) {
  let calls = 0
  const blocked = new Set()
  pi.on('message_end', ({ message }) => {
    if (message.role !== 'assistant') return
    blocked.clear()
    for (const block of message.content) {
      if (block.type !== 'toolCall') continue
      calls += 1
      if (calls === ${maxToolCalls}) {
        pi.sendUserMessage('Your tool call budget is exhausted. Give your final report immediately.', { deliverAs: 'steer' })
      }
      if (calls > ${maxToolCalls + REVIEWER_GRACE_TOOL_CALLS}) blocked.add(block.id)
    }
  })
  pi.on('tool_call', ({ toolCallId }) => {
    if (blocked.has(toolCallId)) return { block: true, reason: 'Reviewer tool call limit exceeded.', terminate: true }
  })
}
`
}
