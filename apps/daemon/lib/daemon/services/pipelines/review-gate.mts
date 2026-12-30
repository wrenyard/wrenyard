import type {
  PipelineConfig,
  PipelineReviewFinding,
  PipelineReviewKind,
  PipelineReviewSeverity,
  PipelineReviewVerdict,
} from '@wrenyard/protocol/pipeline'
import { resolveRoleLaunchChain } from '../../../config/endpoint.mts'
import type { WrenyardServiceConfig } from '../../../config/types.mts'
import { runGit, type GitRunResult } from '../../../core/vcs/git.mts'
import type { AgentExecutor, AgentRunSpec } from '../../execution/index.mts'
import {
  parseReviewerReport,
  reviewerPrompt,
  reviewerSystemPrompt,
  type ReviewFocus,
  type ReviewerReport,
} from '../ticket-reviewer.mts'

const DEFAULT_REVIEW_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_BASELINE_REFS = ['origin/main', 'main'] as const
const MAX_CHANGED_FILES_IN_PROMPT = 1000
const SHA_RE = /^[0-9a-fA-F]{7,64}$/u
const PRIVACY_HINT_RE = /\b(privacy|pii|personal|email|phone|intranet|internal|ticket|home dir|local path|worktree|rfc\s*1918)\b|隐私|个人|内网|工单号|本地路径/iu
const SECURITY_HINT_RE = /\b(security|secret|token|credential|password|injection|traversal|permission|chmod|escape|auth|bearer|api[_ -]?key)\b|安全|密钥|凭据|注入|越权|权限/iu

const PIPELINE_SECURITY_GUIDANCE = [
  'Security review scope and exceptions (align with release audit principles):',
  '- Focus strictly on concrete, exploitable security defects introduced in the reviewed diff: hardcoded secrets/API keys/tokens, credential or sensitive configuration leakage, path traversal, and command injection.',
  '- Strictly distinguish real release-blocking security vulnerabilities (hardcoded real secrets/tokens, command injection, path traversal, privilege escalation or auth bypass, and transmitting unredacted sensitive fields to public/external targets) from synthetic syntax edge variants in local defense-in-depth heuristic redactors (such as free-text diagnostic log scanners like `redaction.mts`).',
  '- For local defense-in-depth heuristic redactors whose standard credential formats are already covered and whose output only targets trusted local Bots or local UI: synthetic parser edge cases — such as ODBC brace-quoted passwords (`Pwd={...}`), unusual URI usernames containing dots combined with semicolons/commas, or nested quote/backtick combinations — may only be noted as non-blocking `minor` (`low`) suggestions and must still return `verdict: "pass"`; do NOT block public release on them.',
  '- Do NOT block public-repository release on approved product architecture trade-offs or pre-existing local-first design choices (architectural trade-offs are evaluated during ticket review, not as release-gate blockers):',
  '  - Local ACP full-bypass permission mode (e.g. `bypassPermissions` / automatic `allow_once` or `allow_always` approval in local ACP Worker/Reviewer sessions).',
  '  - Local daemon or CLI subprocess environment inheritance (forwarding local `process.env` to user-local agents, build tools, or child processes).',
  '  - Pre-existing approved settings or general product design choices without a concrete hardcoded-secret, credential-leak, path-traversal, or command-injection vulnerability.',
].join('\n')

const PIPELINE_PRIVACY_GUIDANCE = [
  'Privacy review scope (align with public-repository release audit principles):',
  '- Focus strictly on real hardcoded private or personal data introduced in the reviewed public-repository diff: hardcoded machine-specific, home-directory, or worktree paths, real personal emails/names/phone numbers, credentials or secrets, real internal/intranet hostnames or production private IPs, and internal workspace docs or internal ticket keys.',
  '- Distinguish hardcoded private data in tracked files from normal local-first daemon runtime behavior: passing dynamic runtime path variables (`logPath`, `checkoutPath`, `cwd`, or paths derived at runtime from `homedir()`) to local Bots, local tools, or local state persistence is expected local-first operation, not a public-release privacy leak, provided no real local path or personal data is hardcoded in the diff and those paths are not published to public/external release artifacts.',
].join('\n')

const PIPELINE_PRIVACY_EXCEPTIONS = [
  'Privacy review exceptions (do NOT flag these as privacy violations):',
  '- Local-first runtime path variables and derived local paths (`logPath`, `checkoutPath`, `cwd`, `homedir()`-derived state/log/workspace paths) passed to local Bots, local tools, or local state persistence without hardcoded machine-specific paths or transmission to public/external destinations.',
  '- Compliant GitHub noreply emails: `*@users.noreply.github.com` and `noreply@github.com` (e.g. `fixture@users.noreply.github.com` or git commit/test identities).',
  '- RFC 2606 synthetic test domains in test files (`*/tests/*`, `*.spec.ts`, `*.spec.tsx`, `*.e2e.ts`, `*.e2e.tsx`): `example.com`, `example.net`, `example.org`, `*.example`, and `*.invalid` (e.g. synthetic addresses under `example.invalid` used in redaction or fixture tests).',
  '- Synthetic RFC 1918 private/LAN IP fixtures in unit or e2e test files used to test LAN discovery, subnet/broadcast calculation, or private-IP handling (e.g. `10.0.1.5` or `192.168.8.2` in `mesh-discovery.spec.ts`), as long as they are clearly synthetic test data and not real internal hosts or production endpoints.',
].join('\n')

export interface ResolvedPipelineReviewRange {
  fromSha?: string
  toSha?: string
  rangeLabel?: string
  baselineRef?: string
}

export interface PipelineReviewContext {
  runId: string
  workspaceRoot: string
  project: string
  checkoutPath: string
  pipeline: PipelineConfig
  checks: readonly PipelineReviewKind[]
  branch?: string
  fromSha?: string
  toSha?: string
  triggerReason: string
  resultFilePath: string
  timeoutMs?: number
  signal?: AbortSignal
}

export interface PipelineReviewExecution {
  verdict: PipelineReviewVerdict
  cancelled?: boolean
  error?: string
}

export type PipelineReviewRunner = (context: PipelineReviewContext) => Promise<PipelineReviewExecution>

export type ReviewGitRunner = (
  cwd: string,
  args: readonly string[],
) => Promise<Pick<GitRunResult, 'code' | 'stdout' | 'stderr'>>

export interface CreatePiPipelineReviewRunnerOptions {
  piRuntime: Pick<AgentExecutor, 'run' | 'interrupt'>
  readConfig?: () => Pick<WrenyardServiceConfig, 'models'>
  gitRunner?: ReviewGitRunner
  now?: () => Date
  timeoutMs?: number
}

function normalizeSha(sha: string | undefined): string | undefined {
  return sha && SHA_RE.test(sha) ? sha : undefined
}

function mapFindingSeverity(severity: ReviewerReport['findings'][number]['severity']): PipelineReviewSeverity {
  if (severity === 'blocker') return 'critical'
  if (severity === 'major') return 'high'
  return 'low'
}

function parseLineNumber(line: number | string | undefined): number | undefined {
  if (typeof line === 'number') {
    return Number.isSafeInteger(line) && line >= 1 ? line : undefined
  }
  if (typeof line === 'string') {
    const match = /\d+/u.exec(line)
    if (!match) return undefined
    const parsed = Number.parseInt(match[0], 10)
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined
  }
  return undefined
}

function inferFindingKind(
  finding: ReviewerReport['findings'][number],
  checks: readonly PipelineReviewKind[],
): PipelineReviewKind {
  if (checks.length === 1) return checks[0]!
  const text = `${finding.summary} ${finding.file ?? ''}`
  const hasPrivacy = checks.includes('privacy') && PRIVACY_HINT_RE.test(text)
  const hasSecurity = checks.includes('security') && SECURITY_HINT_RE.test(text)
  if (hasPrivacy && !hasSecurity) return 'privacy'
  if (hasSecurity && !hasPrivacy) return 'security'
  return checks[0]!
}

/** Convert a `ReviewerReport` into a protocol-valid `PipelineReviewVerdict`. */
export function toPipelineReviewVerdict(
  report: ReviewerReport,
  checks: readonly PipelineReviewKind[],
  options: {
    reviewedAt: string
    durationMs?: number
    fromSha?: string
    toSha?: string
  },
): PipelineReviewVerdict {
  const uniqueChecks = [...new Set(checks)]
  const findings: PipelineReviewFinding[] = report.findings
    .filter(finding => finding.summary.trim().length > 0)
    .map((finding) => {
      const line = parseLineNumber(finding.line)
      const file = finding.file?.trim()
      return {
        kind: inferFindingKind(finding, uniqueChecks),
        severity: mapFindingSeverity(finding.severity),
        summary: finding.summary.trim(),
        ...(file ? { file } : {}),
        ...(line !== undefined ? { line } : {}),
      }
    })

  const status = report.verdict === 'pass' ? 'passed' : 'blocked'
  const fromSha = normalizeSha(options.fromSha)
  const toSha = normalizeSha(options.toSha)

  return {
    status,
    checks: uniqueChecks,
    summary: report.summary.trim() || (status === 'passed' ? '前置审查通过' : '前置审查未通过'),
    findings,
    reviewedAt: options.reviewedAt,
    ...(options.durationMs !== undefined ? { durationMs: Math.max(0, Math.round(options.durationMs)) } : {}),
    ...(fromSha ? { fromSha } : {}),
    ...(toSha ? { toSha } : {}),
  }
}

async function resolveCommitSha(
  cwd: string,
  ref: string,
  gitRunner: ReviewGitRunner,
): Promise<string | undefined> {
  try {
    const res = await gitRunner(cwd, ['rev-parse', '--verify', `${ref}^{commit}`])
    if (res.code !== 0) return undefined
    return normalizeSha(res.stdout.trim())
  } catch {
    return undefined
  }
}

/**
 * Resolve the commit range for a pre-execution pipeline review.
 * Uses explicit `fromSha..toSha` when provided (e.g. `branch_change` triggers),
 * otherwise falls back to the default release baseline (`origin/main..HEAD`,
 * then `main..HEAD`) so scheduled/manual runs scope review to actual pending changes.
 */
export async function resolvePipelineReviewRange(
  context: Pick<PipelineReviewContext, 'checkoutPath' | 'fromSha' | 'toSha'>,
  gitRunner: ReviewGitRunner,
): Promise<ResolvedPipelineReviewRange> {
  const explicitFrom = normalizeSha(context.fromSha)
  const explicitTo = normalizeSha(context.toSha)
  if (explicitFrom && explicitTo) {
    return {
      fromSha: explicitFrom,
      toSha: explicitTo,
      rangeLabel: `${explicitFrom}..${explicitTo}`,
    }
  }

  const toSha = explicitTo ?? await resolveCommitSha(context.checkoutPath, 'HEAD', gitRunner)

  let fromSha = explicitFrom
  let baselineRef: string | undefined
  if (!fromSha) {
    for (const candidateRef of DEFAULT_BASELINE_REFS) {
      const resolved = await resolveCommitSha(context.checkoutPath, candidateRef, gitRunner)
      if (resolved) {
        fromSha = resolved
        baselineRef = candidateRef
        break
      }
    }
  }

  let rangeLabel: string | undefined
  if (fromSha && toSha) {
    if (baselineRef && !explicitTo) {
      rangeLabel = `${baselineRef}..HEAD`
    } else if (baselineRef) {
      rangeLabel = `${baselineRef}..${toSha}`
    } else if (!explicitTo) {
      rangeLabel = `${fromSha}..HEAD`
    } else {
      rangeLabel = `${fromSha}..${toSha}`
    }
  }

  return {
    ...(fromSha ? { fromSha } : {}),
    ...(toSha ? { toSha } : {}),
    ...(rangeLabel ? { rangeLabel } : {}),
    ...(baselineRef ? { baselineRef } : {}),
  }
}

export async function buildPipelineReviewQuestion(
  context: PipelineReviewContext,
  gitRunner: ReviewGitRunner,
  resolvedRange?: ResolvedPipelineReviewRange,
): Promise<string> {
  const range = resolvedRange ?? await resolvePipelineReviewRange(context, gitRunner)
  const hasRange = Boolean(range.fromSha && range.toSha)
  const rangeSpec = hasRange ? `${range.fromSha}..${range.toSha}` : undefined

  const lines = [
    `Pre-execution review gate for local automation pipeline "${context.pipeline.name}" (${context.pipeline.id}) in project "${context.project}".`,
    `Trigger: ${context.triggerReason}`,
    ...(context.branch ? [`Target branch: ${context.branch}`] : []),
    ...(rangeSpec
      ? [
        range.baselineRef
          ? `Commit range: ${range.rangeLabel} (${rangeSpec}, default release baseline "${range.baselineRef}")`
          : `Commit range: ${range.rangeLabel ?? rangeSpec}`,
      ]
      : []),
    `Planned command (will only execute if review passes): ${context.pipeline.command}`,
  ]

  if (rangeSpec) {
    if (range.fromSha === range.toSha) {
      lines.push(
        '',
        `Changed files in range (${range.rangeLabel ?? rangeSpec}): none (target matches baseline; 0 commits ahead).`,
      )
    } else {
      try {
        const [logRes, filesRes, statRes] = await Promise.all([
          gitRunner(context.checkoutPath, ['log', '--oneline', '-n', '20', rangeSpec]),
          gitRunner(context.checkoutPath, ['diff', '--name-only', '--diff-filter=d', rangeSpec]),
          gitRunner(context.checkoutPath, ['diff', '--stat', rangeSpec]),
        ])
        if (logRes.code === 0 && logRes.stdout.trim()) {
          lines.push('', 'Commits in range:', logRes.stdout.trim())
        }
        if (filesRes.code === 0 && filesRes.stdout.trim()) {
          const changedFiles = filesRes.stdout
            .split('\n')
            .map(entry => entry.trim())
            .filter(Boolean)
          if (changedFiles.length > 0) {
            const shown = changedFiles.slice(0, MAX_CHANGED_FILES_IN_PROMPT)
            const omitted = changedFiles.length - shown.length
            lines.push(
              '',
              `Changed files in range (${changedFiles.length}):`,
              ...shown,
              ...(omitted > 0 ? [`... (${omitted} more changed files omitted)`] : []),
            )
          }
        }
        if (statRes.code === 0 && statRes.stdout.trim()) {
          lines.push('', 'Diff summary:', statRes.stdout.trim())
        }
      } catch {
        // Best-effort context enrichment; reviewer can still inspect the checkout directly.
      }
    }
  }

  if (rangeSpec) {
    lines.push(
      '',
      `Scope this review strictly to the diff range ${range.rangeLabel ?? rangeSpec} and the changed files listed above.`,
      'Do not inspect or block on untouched historical files or pre-existing test fixtures outside this diff range.',
    )
  } else {
    lines.push(
      '',
      'Inspect the relevant changed files and configuration in this read-only checkout.',
    )
  }

  if (context.checks.includes('security')) {
    lines.push('', PIPELINE_SECURITY_GUIDANCE)
  }

  if (context.checks.includes('privacy')) {
    lines.push('', PIPELINE_PRIVACY_GUIDANCE, '', PIPELINE_PRIVACY_EXCEPTIONS)
  }

  lines.push(
    '',
    'Report pass only if there are no blocking security or privacy violations.',
  )
  return lines.join('\n')
}

/**
 * Create the default pre-execution review runner backed by the multi-focus
 * read-only Reviewer executed via `PiRuntimeService`.
 */
export function createPiPipelineReviewRunner(
  options: CreatePiPipelineReviewRunnerOptions,
): PipelineReviewRunner {
  const gitRunner: ReviewGitRunner = options.gitRunner ?? ((cwd, args) => runGit(cwd, args))
  const now = options.now ?? (() => new Date())
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS

  return async (context: PipelineReviewContext): Promise<PipelineReviewExecution> => {
    const startedMs = now().getTime()
    const uniqueChecks = [...new Set(context.checks)]
    const focus: ReviewFocus = uniqueChecks.length === 1 ? uniqueChecks[0]! : uniqueChecks

    if (context.signal?.aborted) {
      return {
        cancelled: true,
        verdict: {
          status: 'failed',
          checks: uniqueChecks,
          summary: '前置审查已取消',
          findings: [],
          reviewedAt: now().toISOString(),
          durationMs: Math.max(0, now().getTime() - startedMs),
          ...(normalizeSha(context.fromSha) ? { fromSha: normalizeSha(context.fromSha) } : {}),
          ...(normalizeSha(context.toSha) ? { toSha: normalizeSha(context.toSha) } : {}),
        },
      }
    }

    const resolvedRange = await resolvePipelineReviewRange(context, gitRunner)
    const question = await buildPipelineReviewQuestion(context, gitRunner, resolvedRange)

    const reviewRunId = `pipeline-review-${context.runId}`
    const modelChain = resolveRoleLaunchChain(options.readConfig?.() ?? {}, 'reviewer')
    const spec: AgentRunSpec = {
      modelChain,
      cwd: context.checkoutPath,
      systemPrompt: reviewerSystemPrompt(),
      prompt: reviewerPrompt(focus, question),
      tools: {
        builtinTools: ['read', 'grep', 'find', 'ls'],
        disableDefaultExtensions: true,
        disableMcp: true,
        disableContextFiles: true,
        disableSkills: true,
        isolateToolEnv: true,
      },
      session: { persist: false },
      timeoutMs: context.timeoutMs ?? defaultTimeoutMs,
      concurrency: {
        pool: 'interactive',
        processWork: 'reviewer',
        budgetClass: 'reviewer',
        requireBudget: true,
      },
      retention: 'ephemeral',
      meta: {
        runId: reviewRunId,
        workspace: context.workspaceRoot,
        owner: { kind: 'reviewer', ref: `${context.project}/${context.pipeline.id}` },
        resultFilePath: context.resultFilePath,
      },
    }

    const onAbort = () => {
      void options.piRuntime.interrupt(reviewRunId).catch(() => {})
    }
    context.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      if (context.signal?.aborted) {
        return {
          cancelled: true,
          verdict: {
            status: 'failed',
            checks: uniqueChecks,
            summary: '前置审查已取消',
            findings: [],
            reviewedAt: now().toISOString(),
            durationMs: Math.max(0, now().getTime() - startedMs),
            ...(resolvedRange.fromSha ? { fromSha: resolvedRange.fromSha } : {}),
            ...(resolvedRange.toSha ? { toSha: resolvedRange.toSha } : {}),
          },
        }
      }

      const handle = await options.piRuntime.run(spec, { signal: context.signal })
      const outcome = await handle.result
      const finishedDate = now()
      const durationMs = Math.max(0, finishedDate.getTime() - startedMs)

      if (outcome.cancelled || context.signal?.aborted) {
        return {
          cancelled: true,
          verdict: {
            status: 'failed',
            checks: uniqueChecks,
            summary: '前置审查已取消',
            findings: [],
            reviewedAt: finishedDate.toISOString(),
            durationMs,
            ...(resolvedRange.fromSha ? { fromSha: resolvedRange.fromSha } : {}),
            ...(resolvedRange.toSha ? { toSha: resolvedRange.toSha } : {}),
          },
        }
      }

      if (outcome.timedOut || outcome.error || outcome.exitCode !== 0) {
        const reason = outcome.timedOut
          ? '前置审查超时未完成'
          : outcome.error || `前置审查进程异常退出（exitCode=${outcome.exitCode}）`
        return {
          error: reason,
          verdict: {
            status: 'failed',
            checks: uniqueChecks,
            summary: reason,
            findings: [],
            reviewedAt: finishedDate.toISOString(),
            durationMs,
            ...(resolvedRange.fromSha ? { fromSha: resolvedRange.fromSha } : {}),
            ...(resolvedRange.toSha ? { toSha: resolvedRange.toSha } : {}),
          },
        }
      }

      const report = parseReviewerReport(focus, outcome.finalText)
      const verdict = toPipelineReviewVerdict(report, uniqueChecks, {
        reviewedAt: finishedDate.toISOString(),
        durationMs,
        fromSha: resolvedRange.fromSha,
        toSha: resolvedRange.toSha,
      })
      return { verdict }
    } catch (error) {
      const finishedDate = now()
      const durationMs = Math.max(0, finishedDate.getTime() - startedMs)
      const message = error instanceof Error ? error.message : String(error)
      return {
        ...(context.signal?.aborted ? { cancelled: true } : { error: message }),
        verdict: {
          status: 'failed',
          checks: uniqueChecks,
          summary: context.signal?.aborted ? '前置审查已取消' : `前置审查执行失败：${message}`,
          findings: [],
          reviewedAt: finishedDate.toISOString(),
          durationMs,
          ...(resolvedRange.fromSha ? { fromSha: resolvedRange.fromSha } : {}),
          ...(resolvedRange.toSha ? { toSha: resolvedRange.toSha } : {}),
        },
      }
    } finally {
      context.signal?.removeEventListener('abort', onAbort)
    }
  }
}
