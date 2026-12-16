import { readFileSync } from 'node:fs'
import { portableTicketText } from './portable-text.mts'
import { choice, SPEC_TEST_STATUSES, TicketError, type SpecEdits, type SpecInput, type SpecSummary, type SpecTestItem } from './types.mts'

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TicketError('invalid_spec', 'Expected a spec test object.')
  return value as Record<string, unknown>
}
function array(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new TicketError('invalid_spec', `Expected an array for ${field}.`)
  return value
}
function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TicketError('invalid_spec', `Spec test ${field} must be non-empty text.`)
  return value.trim()
}

export function specInput(row: Record<string, unknown>): SpecInput {
  const item: SpecInput = {
    feature: text(row.feature, 'feature'), rule: text(row.rule, 'rule'), example: text(row.example, 'example'),
    kind: row.kind === undefined ? 'example' : choice(['example', 'property'], text(row.kind, 'kind'), 'kind'),
    status: row.status === undefined ? 'pending' : choice(SPEC_TEST_STATUSES, text(row.status, 'status'), 'spec status'),
  }
  for (const field of ['id', 'rule_description', 'command', 'spec_path', 'evidence'] as const) {
    if (row[field] !== undefined) item[field] = text(row[field], field)
  }
  return item
}

export function inlineSpec(value: string): SpecInput {
  const [feature, rule, example, ...command] = value.split('::')
  return specInput({ feature, rule, example, command: command.length ? command.join('::') : undefined })
}

export function importSpecs(path: string): SpecInput[] {
  try {
    const entries = array(JSON.parse(readFileSync(path, 'utf8')), 'spec tests')
    return entries.flatMap(entry => {
      const row = object(entry)
      if (!('rules' in row)) return [specInput(row)]
      return array(row.rules, 'rules').flatMap(rawRule => {
        const rule = object(rawRule)
        return array(rule.items, 'items').map(rawItem => {
          const item = object(rawItem)
          return specInput({ ...item, feature: row.feature, rule: rule.id, rule_description: rule.rule, example: item.title ?? item.desc ?? item.id })
        })
      })
    })
  } catch (error) {
    throw new TicketError('invalid_spec', `Cannot import spec tests from ${path}: ${error}`)
  }
}

export function editSpecs(existing: SpecTestItem[], edits: SpecEdits, now: string): SpecTestItem[] {
  const items = new Map((edits.replace ? [] : existing).map(item => [item.id, item]))
  const reserved = new Set(items.keys())
  for (const { id } of edits.add ?? []) {
    if (id === undefined) continue
    if (reserved.has(id)) throw new TicketError('duplicate_spec_id', `Duplicate spec test ID '${id}'.`)
    reserved.add(id)
  }
  let next = 1
  for (const input of edits.add ?? []) {
    while (reserved.has(`ST-${next}`)) next++
    const id = input.id ?? `ST-${next++}`
    items.set(id, { ...input, ...(input.evidence !== undefined && { evidence: portableTicketText(input.evidence) }), id, updated_at: now })
  }
  for (const change of edits.changes ?? []) {
    const item = items.get(change.id)
    if (!item) throw new TicketError('unknown_spec_id', `Unknown spec test ID '${change.id}'.`)
    if (Object.keys(change).some(field => !['id', 'status', 'evidence'].includes(field))) throw new TicketError('invalid_spec', 'Spec results can update only status and evidence.')
    items.set(change.id, { ...item, ...change,
      ...(change.evidence !== undefined && { evidence: portableTicketText(change.evidence) }), updated_at: now })
  }
  for (const id of edits.remove ?? []) {
    if (!items.delete(id)) throw new TicketError('unknown_spec_id', `Unknown spec test ID '${id}'.`)
  }
  return [...items.values()]
}

export function specSummary(items: SpecTestItem[]): SpecSummary {
  const counts = { total: items.length, passed: 0, failed: 0, skipped: 0, pending: 0 }
  for (const item of items) counts[item.status]++
  return counts
}
