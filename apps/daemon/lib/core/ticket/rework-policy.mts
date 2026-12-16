import type { ToolSpec } from '@wrenyard/ai/transport'
import { declaresE2E } from './e2e.mts'
import type { ReworkVerification, Ticket } from './types.mts'

export const escalationCategories = ['product_decision', 'scope_change', 'external_blocker', 'human_review'] as const
export type EscalationCategory = typeof escalationCategories[number]

/** The local rework policy of one ticket channel. Videos and screenshots are rework material only for declared E2E items, or when a human asks for them. */
export function localReworkPolicy(ticket: Pick<Ticket, 'e2e'>): string {
  return declaresE2E(ticket)
    ? 'Keep work the current ticket’s Worker can do on this ticket. Missing or incomplete videos or screenshots for the declared E2E items, rerunning verification, and implementation defects that block acceptance require local rework. Give the Worker concrete changes, checks to rerun, and the real evidence to capture and what it must show. Name the E2E item (its id) that each missing or incomplete evidence belongs to, so the Worker saves it under that item’s e2e/<id>/ directory and it is bound to the item and shown in the E2E area instead of piling up as a loose attachment. The Ticket Bot’s own inability to edit code or record media is not a blocker.'
    : [
      'Keep work the current ticket’s Worker can do on this ticket. Rerun required verification and fix implementation defects that block acceptance through local rework. Give the Worker concrete changes and checks to rerun.',
      'This ticket declares no E2E item. If a human explicitly requests visual evidence in this channel, instruct the Worker to capture only the requested evidence and explain what it must show. Otherwise, do not ask the Worker for screenshots, videos or other visual evidence or send the ticket back for missing or incomplete media.',
      'The Ticket Bot’s own inability to edit code or record media is not a blocker.',
    ].join(' ')
}

export const channelEscalationPolicy = 'Only involve the root project channel Owner Bot for one of: a product or requirements decision (category product_decision), work beyond this ticket’s declared scope such as a cross-ticket dependency (scope_change), an external blocker the Worker cannot resolve (external_blocker), or a judgment only a human can make (human_review). Lead with the decision needed or the blocker. Summarize what was tried in at most one sentence.'

export const ticketReworkTool: ToolSpec = {
  name: 'ticket_rework', description: 'Queue this ticket’s Worker with the changes to make, the checks to run and any required evidence. Skip background and keep all requirements from the human’s request.',
  parameters: { type: 'object', properties: { brief: { type: 'string' }, verificationOnly: { type: 'string', enum: ['media', 'spec_tests'],
    description: 'When no code change is needed, choose media for a fresh screenshot or video, or spec_tests to rerun existing executable checks or integration gates.' } }, required: ['brief'], additionalProperties: false },
}

export function reworkBrief(args: Record<string, unknown>): { brief: string; verificationOnly?: ReworkVerification } {
  const { verificationOnly } = args ?? {}
  if (typeof args?.brief !== 'string' || !args.brief.trim() || Object.keys(args).some(key => key !== 'brief' && key !== 'verificationOnly') ||
      (verificationOnly !== undefined && verificationOnly !== 'media' && verificationOnly !== 'spec_tests')) {
    throw new Error('Supply a rework brief and an optional verificationOnly mode.')
  }
  return { brief: args.brief.trim(), verificationOnly }
}

export function requireEscalationCategory(category: unknown) {
  if (!escalationCategories.some(allowed => allowed === category)) throw new Error(`Choose a channel escalation category: ${escalationCategories.join(', ')}. ${channelEscalationPolicy}`)
}
