import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_REVIEWER_MAX_TOOL_CALLS, reviewerBudgetExtension } from '../lib/daemon/execution/reviewer-budget.mts'

type ExtensionHandler = (event: { message?: { role: string; content: { type: string; id?: string }[] }; toolCallId?: string }) => unknown

async function handlers(maxToolCalls: number) {
  const registered = new Map<string, ExtensionHandler>()
  const sendUserMessage = vi.fn()
  const module = await import(`data:text/javascript,${encodeURIComponent(reviewerBudgetExtension(maxToolCalls))}`)
  module.default({
    on(name: string, handler: ExtensionHandler) { registered.set(name, handler) },
    sendUserMessage,
  })
  return { registered, sendUserMessage }
}

describe('reviewer tool-call budget', () => {
  it('uses a wide 200-call default', () => {
    expect(DEFAULT_REVIEWER_MAX_TOOL_CALLS).toBe(200)
  })

  it('steers at the limit and blocks later calls without terminating Pi', async () => {
    const { registered, sendUserMessage } = await handlers(2)
    const messageEnd = registered.get('message_end')!
    const toolCall = registered.get('tool_call')!
    messageEnd({ message: { role: 'assistant', content: [
      { type: 'toolCall', id: 'one' }, { type: 'toolCall', id: 'two' }, { type: 'toolCall', id: 'three' },
    ] } })

    expect(sendUserMessage).toHaveBeenCalledWith(
      'Your tool call budget is exhausted. Give your final report immediately.', { deliverAs: 'steer' })
    expect(toolCall({ toolCallId: 'one' })).toBeUndefined()
    expect(toolCall({ toolCallId: 'two' })).toBeUndefined()
    const blocked = toolCall({ toolCallId: 'three' })
    expect(blocked).toEqual({
      block: true,
      reason: 'Tool call budget exhausted. Give your final report immediately.',
    })
    messageEnd({ message: { role: 'assistant', content: [{ type: 'toolCall', id: 'later' }] } })
    expect(toolCall({ toolCallId: 'later' })).toEqual({
      block: true,
      reason: 'Tool call budget exhausted. Give your final report immediately.',
    })
    expect(blocked).not.toHaveProperty('terminate')
  })
})
