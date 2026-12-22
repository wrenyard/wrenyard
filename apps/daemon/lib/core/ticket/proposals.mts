import { isDeepStrictEqual } from 'node:util'
import { DECISION_PROMPT_MAX_LENGTH, PROPOSAL_DECISIONS, PROPOSAL_LABELS, proposalImpact, proposalSummary, type DecisionCardPayload } from '@wrenyard/protocol/channel'
import { checkTicketDescription, checkTicketTitle, normalizeStoryFields, projectStoryDescription } from './authoring.mts'
import { editSpecs, specInput } from './spec-items.mts'
import { isHumanActor } from './intent.mts'
import { TicketError, type IntentChanges, type IntentChangeProposal, type ProposalCopy, type ProposalSpec, type SpecTestItem, type Ticket } from './types.mts'

export function requireHuman(actor: string, isRegisteredBot?: (id: string) => boolean) {
  if (!isHumanActor(actor, isRegisteredBot)) throw new TicketError('forbidden_actor', '此操作需要由人类确认。')
}

export function guardIntent(ticket: Ticket, actor: string, isRegisteredBot?: (id: string) => boolean) {
  if (isHumanActor(actor, isRegisteredBot)) return
  if (ticket.type === 'epic') throw new TicketError('epic_requires_human', 'Epic 必须由人亲自编辑')
  if (ticket.type === 'story') throw new TicketError('intent_change_requires_proposal', '修改此节点的需求需要提交提案。')
}

function definition({ status: _status, evidence: _evidence, updated_at: _time, ...fields }: SpecTestItem): ProposalSpec { return fields }

export function proposalSpecs(ticket: Ticket, specs: ProposalSpec[], now: string): SpecTestItem[] {
  const previous = new Map(ticket.spec_tests.map(test => [test.id, test]))
  const add = specs.map(test => {
    if (Object.keys(test).some(field => !['id', 'feature', 'rule', 'rule_description', 'example', 'kind', 'command', 'spec_path', 'status'].includes(field)) || (test.status !== undefined && test.status !== 'pending')) {
      throw new TicketError('invalid_argument', '提案只能修改验收定义。')
    }
    return specInput(test)
  })
  return editSpecs([], { add }, now).map(test => {
    const old = previous.get(test.id)
    return old && isDeepStrictEqual(definition(old), definition(test)) ? old : test
  })
}

export function proposalFields(ticket: Ticket, changes: IntentChanges, now: string) {
  if (!changes || Object.keys(changes).some(field => !['title', 'description', 'spec_tests', 'story_fields'].includes(field))) throw new TicketError('invalid_argument', '提案只能包含需求字段。')
  const original: IntentChanges = {}, normalized: IntentChanges = {}
  if (changes.title !== undefined) {
    if (!changes.title.trim()) throw new TicketError('invalid_argument', '请填写标题。')
    checkTicketTitle(changes.title)
    if (changes.title !== ticket.title) { original.title = ticket.title; normalized.title = changes.title }
  }
  if (ticket.type === 'story' && changes.description !== undefined &&
      (ticket.story_fields !== undefined || changes.story_fields !== undefined)) {
    throw new TicketError('invalid_argument', 'Story 提案请使用 story_fields，不要提交自由描述。')
  }
  if (changes.description !== undefined) {
    checkTicketDescription(changes.description, ticket.type)
    if (changes.description !== ticket.description) { original.description = ticket.description; normalized.description = changes.description }
  }
  if (changes.spec_tests !== undefined) {
    const before = ticket.spec_tests.map(definition), after = proposalSpecs(ticket, changes.spec_tests, now).map(definition)
    const byId = (a: ProposalSpec, b: ProposalSpec) => a.id!.localeCompare(b.id!, 'en')
    if (!isDeepStrictEqual([...before].sort(byId), [...after].sort(byId))) {
      original.spec_tests = before
      normalized.spec_tests = after
    }
  }
  if (changes.story_fields !== undefined) {
    if (ticket.type !== 'story') throw new TicketError('invalid_argument', '结构化 Story 字段只能修改 Story。')
    const next = normalizeStoryFields(changes.story_fields, ticket.story_fields)
    const criteria = next.acceptance_criteria.map(({ given, when, then }) => ({ given, when, then }))
    const fields = { user_value: next.user_value, acceptance_criteria: criteria, ...(next.notes ? { notes: next.notes } : {}) }
    if (!isDeepStrictEqual(ticket.story_fields, next)) {
      original.story_fields = ticket.story_fields
      original.description = ticket.description
      normalized.story_fields = fields
      normalized.description = projectStoryDescription(next)
    }
  }
  if (!Object.keys(normalized).length) throw new TicketError('invalid_argument', '提案至少需要修改一个需求字段。')
  return { original, changes: normalized }
}

const technicalCopy = [
  /^(?:[+\-#]|@@|diff --git\b|index [\da-f]+\.\.)/iu,
  /[`|]|~~~|(?:^|[\s：:])#{1,6}\s/u,
  /(?:\b(?:const|let|var|function|import)\s+[\w$]+\s*[=(]|[\w$]+\([\x20-\x7e]*?\)|=>|<\/?[a-z][^>]*>)/iu,
  /[\w.-]+[\\/][\w.-]+\.[a-z\d]+\b|(?:^|[^\w/])(?:[a-z]:[\\/]|[.~]{1,2}[\\/]|[\\/])[\w.-]+|(?:[\w.-]+[\\/]){2,}[\w.-]+/iu,
  /\b[a-z_.][\w.-]*[\\/][\w.-]+\b/u,
  /\b[\w.-]+\.(?:[cm]?[jt]sx?|py|rs|go|java|json|ya?ml|toml|md|css|html?|sh|lock)\b/iu,
  /\b[a-z][a-z\d]*(?:[-_][a-z][a-z\d]*)*[-_]\d+[a-z]?\b/iu,
]

function checkPlainCopy(value: string, label: string, min: number, max: number) {
  const text = value.trim()
  const length = Array.from(text).length
  if (length < min || length > max || /[\r\n\u0085\u2028\u2029]/u.test(value) || !/\p{Script=Han}/u.test(text)) {
    throw new TicketError('invalid_argument', `${label}须为 ${min}–${max} 个字符的单行中文。`)
  }
  if (technicalCopy.some(pattern => pattern.test(text))) {
    throw new TicketError('invalid_argument', `${label}请使用人话，去掉差异标记、Markdown 标记、代码、文件路径和验收项编号。`)
  }
}

export function checkProposalCopy({ summary, impact }: ProposalCopy) {
  checkPlainCopy(summary, '一句话结论', 6, 40)
  if (impact.length < 1 || impact.length > 3) throw new TicketError('invalid_argument', '请填写 1–3 条修改要点。')
  impact.forEach((point, index) => checkPlainCopy(point, `第 ${index + 1} 条要点`, 4, 60))
}

export function proposalCard(ticket: Ticket, proposal: IntentChangeProposal): DecisionCardPayload {
  const prompt = Array.from(proposalSummary(proposal, ticket.title))
  return { kind: 'decision', ticketKey: ticket.key, decisionId: proposal.decision_id,
    prompt: prompt.length > DECISION_PROMPT_MAX_LENGTH ? `${prompt.slice(0, DECISION_PROMPT_MAX_LENGTH - 1).join('')}…` : prompt.join(''),
    summary: proposalImpact(proposal),
    options: PROPOSAL_DECISIONS.map(decision => ({ id: decision, label: PROPOSAL_LABELS[decision], action: { type: 'ticket.proposal.resolve', proposalId: proposal.id, decision } })),
  }
}
