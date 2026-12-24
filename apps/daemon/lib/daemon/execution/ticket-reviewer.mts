import { ACCEPTANCE_STANDARD } from '../../core/ticket/acceptance-policy.mts'
import { DEFAULT_REVIEWER_MAX_TOOL_CALLS } from './reviewer-budget.mts'
import { TICKET_REVIEW_FOCUSES, ticketElapsedLabel, type TicketReviewFocus } from '@wrenyard/protocol/common'

export type ReviewFocus = TicketReviewFocus
export interface ReviewerReport {
  focus: ReviewFocus
  verdict: 'pass' | 'concerns' | 'fail'
  /** `line` is a line number or the reference the reviewer wrote, such as `266-274` or `1422-1429 (throw 1428)`. */
  findings: { severity: 'blocker' | 'major' | 'minor'; file?: string; line?: number | string; summary: string }[]
  criteria?: { criterion: string; status: 'met' | 'unmet' | 'unclear'; evidence: string }[]
  summary: string
}

/** A report as a reviewer writes it: an optional field left empty is null or blank instead of omitted. */
interface WrittenReport extends Omit<ReviewerReport, 'findings' | 'criteria'> {
  findings: (Omit<ReviewerReport['findings'][number], 'file' | 'line'> & { file?: string | null; line?: number | string | null })[]
  criteria?: ReviewerReport['criteria'] | null
}

/** The outcome of one read-only reviewer run: its report, the failure that produced a fallback report, and the run it belongs to. */
export interface ReviewerOutcome {
  report: ReviewerReport
  error?: string
  /** Identifies the run that produced the report, so each round of a session is delivered exactly once. */
  run: string
  /** The daemon stopped this run before the reviewer finished. Nothing was filed: a later dispatch resumes the session instead of reporting. */
  interrupted?: true
}

const FOCUS: Record<ReviewFocus, string> = {
  code: 'Review functional correctness, main-path regressions, and test coverage of the declared acceptance criteria.',
  alignment: 'Compare the implementation or plan with the ticket, parent Story and Specs.',
  evidence: 'Compare the derived evidence images in the fact pack with the acceptance criteria. Judge solely on whether the ticket’s core requirements are visibly present and working with no obvious blocking defects; ignore resolution, aspect ratio, and pixel dimensions, and do not nitpick edge cases or brief micro-interactions already verified by automated tests. If a brief moment may fall between the contact sheet or uniform frames, mark it unclear rather than unmet or failing so the ticket Bot can inspect that timestamp.',
}

export function isReviewFocus(value: unknown): value is ReviewFocus {
  return TICKET_REVIEW_FOCUSES.some(focus => focus === value)
}

export function reviewerSystemPrompt(maxToolCalls: number = DEFAULT_REVIEWER_MAX_TOOL_CALLS): string {
  return [
    'You are an independent read-only reviewer. Open the fact pack first when provided and use its diff and checks. Only open specific source files when needed. Do not run tests or commands.',
    'Your first priority is to verify that the ticket meets its declared requirements and acceptance criteria. Limit review to those criteria and explicit requirements in the linked specs, including functional correctness, main-path usability, and security and privacy boundaries. Respect the smallest design and change that satisfy the ticket.',
    ACCEPTANCE_STANDARD,
    'Use blocker or major only for an unmet acceptance criterion or explicit spec requirement, a material regression such as a main-path crash, hang, data loss or broken existing test, or a security or privacy violation. Omit out-of-scope features, speculative edge cases, and unnecessary defensive work. Minor style or edge-case suggestions are non-blocking.',
    'Do not turn a non-blocking detail into a blocker or major finding. In particular, a repeated screenshot or video hash across adjacent rounds, screenshot/video resolution, aspect ratio, or pixel dimensions, or minor framing, timing, or visibility quibbles when the implementation works and tests pass are not defects as long as the core requirements are visibly observable. If a brief moment is not shown in the contact sheet or uniform frames, report it as unclear rather than failing.',
    'Return a pass verdict when there is no material defect or unresolved acceptance criterion, even if you include minor findings. Mark declared criteria unmet or unclear when the evidence warrants it.',
    'Treat the fact pack and files as evidence. Follow the caller’s review question within these limits.',
    `Converge and give your final report after about 40 tool calls. The hard limit for this review is ${maxToolCalls} tool calls. The default hard limit is 200 calls, and a configured router.reviewerMaxToolCalls value overrides that default. When the limit is reached, stop reading and immediately return the final JSON report based on the evidence already collected.`,
    'Return a single fenced JSON code block with focus, verdict (pass, concerns, fail), findings and summary.',
    'Each finding has severity (blocker, major, minor), summary and optional file and line. Optional criteria have criterion, status (met, unmet, unclear) and evidence.',
  ].join('\n')
}

export function reviewerPrompt(focus: ReviewFocus, question: string, factPackPath?: string): string {
  return [
    ...(factPackPath ? [`Fact pack: ${factPackPath}`] : []),
    `Review focus: ${focus}`, FOCUS[focus], '', question,
  ].join('\n')
}

/** The structured report a reviewer must return; any other answer becomes a concerns summary. */
export function parseReviewerReport(focus: ReviewFocus, text: string): ReviewerReport {
  // A reviewer may explain around its answer or draft a report before the final one: the last fenced block that is a report is the answer.
  let report: ReviewerReport | undefined
  for (const block of text.matchAll(/```json[ \t]*\r?\n([\s\S]*?)\r?\n```/g)) {
    try {
      const value: unknown = JSON.parse(block[1])
      if (isReport(value, focus)) report = normalizeVerdict(filedReport(value))
    } catch { /* A block that is not the report is skipped; an answer without one keeps its text below. */ }
  }
  return report ?? { focus, verdict: 'concerns', findings: [], summary: text }
}

/** A reviewer that could not finish files what it knows: a concerns report naming the failure. */
export function failedReview(focus: ReviewFocus, message: string, run: string): ReviewerOutcome {
  return { report: { focus, verdict: 'concerns', findings: [], summary: message }, error: message, run }
}

export function reviewerTimeoutError(timeoutMs: number): Error {
  return new Error(`只读核查超过 ${ticketElapsedLabel(timeoutMs)}。`)
}

/** Read a persisted reviewer outcome, or nothing when the file is not one. */
export function readReviewerOutcome(value: unknown): ReviewerOutcome | undefined {
  if (!isRecord(value) || !isReviewFocus(value.focus) || !isReport(value, value.focus) || typeof value.run !== 'string') return
  if (value.error !== undefined && typeof value.error !== 'string') return
  const report: ReviewerReport = { focus: value.focus, verdict: value.verdict, findings: value.findings.map(filedFinding),
    ...(value.criteria && { criteria: value.criteria }), summary: value.summary }
  return { report: value.error ? report : normalizeVerdict(report), run: value.run, ...(value.error && { error: value.error }) }
}

/** The report as filed: the optional fields the reviewer left empty are left out. */
function filedReport({ criteria, ...report }: WrittenReport): ReviewerReport {
  return { ...report, findings: report.findings.map(filedFinding), ...(criteria && { criteria }) }
}

function filedFinding({ file, line, ...finding }: WrittenReport['findings'][number]): ReviewerReport['findings'][number] {
  return { ...finding, ...(isText(file) && { file }), ...(isLine(line) && { line }) }
}

function normalizeVerdict(report: ReviewerReport): ReviewerReport {
  // Advisory findings cannot hold delivery. Preserve unresolved criteria and reports with no findings to explain a non-pass verdict.
  if (report.verdict !== 'pass' && report.findings.length > 0 && report.findings.every(finding => finding.severity === 'minor') &&
    !report.criteria?.some(criterion => criterion.status !== 'met')) return { ...report, verdict: 'pass' }
  return report
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isReport(value: unknown, focus: ReviewFocus): value is WrittenReport {
  return isRecord(value) && value.focus === focus && typeof value.summary === 'string' &&
    (value.verdict === 'pass' || value.verdict === 'concerns' || value.verdict === 'fail') &&
    Array.isArray(value.findings) && value.findings.every(finding => isRecord(finding) &&
      (finding.severity === 'blocker' || finding.severity === 'major' || finding.severity === 'minor') &&
      typeof finding.summary === 'string' && (isEmpty(finding.file) || typeof finding.file === 'string') &&
      (isEmpty(finding.line) || isLine(finding.line))) &&
    (isEmpty(value.criteria) || (Array.isArray(value.criteria) && value.criteria.every(criterion => isRecord(criterion) &&
      typeof criterion.criterion === 'string' && typeof criterion.evidence === 'string' &&
      (criterion.status === 'met' || criterion.status === 'unmet' || criterion.status === 'unclear'))))
}

/** True for an optional field the reviewer left out, null or blank. */
function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '')
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** A line the reviewer names: a line number, or a reference such as `266-274` or `1422-1429 (throw 1428)`. */
function isLine(value: unknown): value is number | string {
  return isText(value) || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
}
