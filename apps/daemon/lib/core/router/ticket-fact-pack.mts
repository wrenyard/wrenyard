import { createHash } from 'node:crypto'
import type { SpecTestItem, Ticket, TicketView } from '../ticket/types.mts'
import type { EvidenceDescription } from './evidence-derivatives.mts'
import type { FactTicketFile } from '../ticket/files.mts'
import { ticketThreadBrief } from '../ticket/thread-brief.mts'
import type { CommitHygieneViolation } from '../project/commit-hygiene.mts'
import type { SpecResult } from './acceptance.mts'

const limits = { thread: 8_000, relatedTicket: 8_000, spec: 30_000, commits: 4_000, diff: 60_000, diffFile: 400, gates: 12_000, worker: 6_000, evidence: 4_000, files: 4_000 }

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
    return Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]]))
  })
}

// Offsets and lengths count UTF-16 code units, as in String#slice.
function bounded(text: string, limit: number) {
  if (text.length <= limit) return { text }
  const start = /[\uD800-\uDBFF]/.test(text[limit - 1]) ? limit - 1 : limit
  return { text: text.slice(0, start), truncation: { start, originalLength: text.length, originalHash: sha256(text) } }
}

// Keep individual JSON lines within the reviewer's read limit, including
// Unicode and escaped characters. Chunked values reconstruct with join('').
function readable(text: string): string | string[] {
  if (text.length <= 8_000) return text
  const chunks: string[] = []
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 8_000, text.length)
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
    chunks.push(text.slice(start, end))
    start = end
  }
  return chunks
}

function excerpt(text: string, limit: number) {
  const boundedText = bounded(text, limit)
  return { ...boundedText, text: readable(boundedText.text) }
}

function section<T>(content: T) {
  return { hash: sha256(canonicalJson(content)), content }
}

type RelatedTicket = Pick<Ticket, 'key' | 'type' | 'title' | 'description' | 'spec_tests' | 'lock'>
export type MergePreview = { target: string | null; status: 'clean' | 'conflicts' | 'unavailable'; conflicts?: string[] }
export type PrivacyScan = { status: 'passed' | 'findings' | 'unavailable'; paths?: number; ticketKeys?: number; usernames?: number }
export type AcceptanceFact = { status: 'passed' | 'failed' | 'not-run'; detail?: string }
export interface FactPackInput {
  ticket: TicketView
  parent: RelatedTicket | null
  children: RelatedTicket[]
  specs: { path: string; text: string | null }[]
  git: {
    base: string
    dispatchBase?: string
    candidate: string
    commits: { sha: string; subject: string }[] | null
    stat: string | null
    patch: string | null
    worktreeClean: boolean | null
    commitHygiene: CommitHygieneViolation[] | null
    privacy: PrivacyScan
    mergePreview: MergePreview
  }
  tests: SpecResult[]
  acceptance: AcceptanceFact
  worker: { attempt: number; resumes: number; turns: number; exitCode: number | null; elapsedMs: number; toolCalls: Record<string, number>; answer: string | null }
  evidence: EvidenceDescription[]
  files: FactTicketFile[]
}

function testDefinition({ id, feature, rule, rule_description, example, kind, status, command, spec_path }: SpecTestItem) {
  return { id, feature, rule, rule_description, example, kind, status, command, spec_path }
}

function threadContent(ticket: Ticket) {
  const full = ticketThreadBrief(ticket, true) ?? ''
  const visible = bounded(ticketThreadBrief(ticket) ?? '', limits.thread)
  if (full === visible.text) return visible
  let start = 0
  while (start < visible.text.length && visible.text[start] === full[start]) start++
  if (/[\uDC00-\uDFFF]/.test(full[start] ?? '')) start--
  return { text: visible.text, truncation: { start, originalLength: full.length, originalHash: sha256(full) } }
}

function relatedTicket(ticket: RelatedTicket) {
  return { key: ticket.key, type: ticket.type, ...(ticket.type === 'story' && { locked: Boolean(ticket.lock) }),
    ...excerpt(`${ticket.title}\n\n${ticket.description}\n\nSpec tests\n${canonicalJson(ticket.spec_tests)}`, limits.relatedTicket) }
}

function specHeadings(text: string) {
  const outline: { line: number; level: number; heading: string }[] = []
  let fence: string | undefined
  for (const [line, value] of text.split(/\r?\n/).entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(value)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined
    } else if (marker) fence = marker[1]
    else {
      const heading = /^ {0,3}(#{1,6})(?:\s|$)/.exec(value)
      if (heading) outline.push({ line, level: heading[1].length, heading: value.trim() })
    }
  }
  return outline
}

export function specSection(text: string, section?: unknown, offset: unknown = 0): string {
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Supply a nonnegative section offset.')
  if (section !== undefined) {
    if (typeof section !== 'string' || !section.trim()) throw new Error('Supply a heading from the specification.')
    const headings = specHeadings(text)
    const i = headings.findIndex(entry => entry.heading === section.trim())
    if (i < 0) throw new Error('Select a heading from the specification outline, including its Markdown heading markers.')
    const heading = headings[i]!
    const next = headings.slice(i + 1).find(entry => entry.level <= heading.level)
    text = text.split(/\r?\n/).slice(heading.line, next?.line).join('\n')
  }
  const { text: excerpt, truncation } = bounded(text.slice(offset), limits.spec)
  return truncation ? `${excerpt}\n[Continue with offset ${offset + truncation.start}; total ${text.length} characters.]` : excerpt
}

function specContent({ path, text }: FactPackInput['specs'][number]) {
  if (text === null) return { path, status: 'unavailable' }
  if (text.length <= limits.spec) return { path, text: readable(text) }
  return { path, outline: excerpt(specHeadings(text).map(entry => entry.heading).join('\n'), limits.spec),
    truncation: { start: 0, originalLength: text.length, originalHash: sha256(text), reason: 'body omitted; use spec_read for the text' } }
}

function diffContent(stat: string | null, patch: string | null) {
  const parts = patch?.split(/(?=^diff --git )/m).flatMap(part => {
    if (!part || /^(?:Binary files .* differ|GIT binary patch)$/m.test(part)) return []
    const lines = part.replace(/\n$/, '').split('\n')
    if (lines.length <= limits.diffFile) return [lines.join('\n')]
    const kept = lines.slice(0, limits.diffFile - 1).join('\n')
    return [`${kept}\n[Truncated at line ${limits.diffFile}, offset ${kept.length + 1}; original ${lines.length} lines, ${part.length} characters; SHA-256 ${sha256(part)}]`]
  }) ?? ['Patch unavailable.']
  return excerpt([stat ?? 'Diff stat unavailable.', ...parts].join('\n\n'), limits.diff)
}

function gateContent({ worktreeClean, commitHygiene, privacy, mergePreview }: FactPackInput['git'], tests: SpecResult[], acceptance: AcceptanceFact) {
  const { conflicts, ...preview } = mergePreview
  const lines = [
    `Worktree clean: ${worktreeClean ?? 'unavailable'}`,
    `Commit hygiene: ${commitHygiene ? `${commitHygiene.length} violations` : 'unavailable'}`,
    `Privacy scan: ${canonicalJson(privacy)}`,
    `Merge preview: ${canonicalJson(preview)}`,
    `Acceptance: ${canonicalJson(acceptance)}`,
    'Spec test results',
    ...tests.map(({ id, status, evidence }) => `${id}: ${status}${evidence ? ` (${evidence.split('\n', 1)[0]})` : ''}`),
  ]
  if (conflicts?.length) lines.push('Conflicting paths', ...conflicts.map(path => canonicalJson(path)))
  if (commitHygiene?.length) lines.push('Commit hygiene violations', ...commitHygiene.map(item => canonicalJson(item)))
  for (const { id, status, failureOutput, evidence } of tests) {
    if (status !== 'failed') continue
    lines.push(`Failure output for ${id}`)
    if (failureOutput) {
      const { text, start, originalLength } = failureOutput
      if (start > 0) lines.push(`[Output starts at offset ${start}; original ${originalLength} characters]`)
      lines.push(text)
    } else if (evidence) lines.push(evidence.split('\n').slice(-40).join('\n'))
  }
  return excerpt(lines.join('\n'), limits.gates)
}

export function buildFactPack({ ticket, parent, children, specs, files, git, ...facts }: FactPackInput) {
  const { key, title, description, type, labels, delivery_target, spec_paths, spec_tests } = ticket
  const { answer, ...worker } = facts.worker
  return { version: 1, sections: {
    ticket: section({ key, title: readable(title), description: readable(description), type, labels, delivery_target, spec_paths, spec_tests: spec_tests.map(testDefinition) }),
    thread: section(threadContent(ticket)),
    parent: section(parent ? relatedTicket(parent) : null),
    children: section([...children].sort((a, b) => a.key < b.key ? -1 : Number(a.key > b.key)).map(relatedTicket)),
    specs: section(specs.map(specContent)),
    commits: section({ base: git.base, candidate: git.candidate, target: git.mergePreview.target, dispatchBase: git.dispatchBase,
      ...bounded(git.commits?.map(({ sha, subject }) => `${sha} ${subject}`).join('\n') ?? 'Commit list unavailable.', limits.commits) }),
    diff: section(diffContent(git.stat, git.patch)),
    gates: section(gateContent(git, facts.tests, facts.acceptance)),
    worker: section(bounded(`${canonicalJson(worker)}\n${answer ?? 'Worker answer unavailable.'}`, limits.worker)),
    evidence: section(bounded(facts.evidence.map(canonicalJson).sort().join('\n'), limits.evidence)),
    files: section({
      ...excerpt(files.map(file => canonicalJson({ id: file.id, kind: file.kind, name: file.name, mime: file.mime, bytes: file.bytes, e2e_id: file.e2e_id })).join('\n') || 'No files.', limits.files),
      uploads: files.flatMap(file => file.text === undefined || file.text === null ? [] : [{ id: file.id, ...excerpt(file.text, limits.spec) }]),
    }),
    e2e: section(ticket.e2e ?? []),
  } }
}

export type FactPack = ReturnType<typeof buildFactPack>
type SectionName = keyof FactPack['sections']
export type SectionHashes = Partial<Record<SectionName, string>>

export function factPackDelta(pack: FactPack, previous: SectionHashes = {}) {
  const sections: Partial<FactPack['sections']> = {}
  const unchanged: SectionName[] = []
  for (const name of Object.keys(pack.sections) as SectionName[]) {
    const item = pack.sections[name]
    if (item.hash === previous[name]) unchanged.push(name)
    else Object.assign(sections, { [name]: item })
  }
  return { version: pack.version, sections, unchanged }
}
