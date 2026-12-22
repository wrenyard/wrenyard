import { describe, expect, it } from 'vitest'
import { DEFAULT_REVIEWER_MAX_TOOL_CALLS } from '../lib/daemon/execution/reviewer-budget.mts'
import { reviewerSystemPrompt } from '../lib/daemon/execution/ticket-reviewer.mts'

describe('reviewer prompt', () => {
  it('states the expected convergence and default hard limit', () => {
    const prompt = reviewerSystemPrompt()

    expect(prompt).toContain('about 40 tool calls')
    expect(prompt).toContain(`hard limit for this review is ${DEFAULT_REVIEWER_MAX_TOOL_CALLS} tool calls`)
    expect(prompt).toContain('configured router.reviewerMaxToolCalls value overrides that default')
  })

  it('states the configured hard limit', () => {
    expect(reviewerSystemPrompt(17)).toContain('hard limit for this review is 17 tool calls')
  })
})
