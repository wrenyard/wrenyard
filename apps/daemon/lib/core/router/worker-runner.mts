import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isReasoningEffort } from '@wrenyard/models'
import {
  readCanonicalRunFacts,
  readLegacyEventLogPage,
  RunRegistry,
  savedUpstreamPause,
  type AgentCancelReason,
  type AgentExecutor,
  type AgentModelSpec,
  type AgentRunOptions,
  type AgentRunSpec,
  type RunRecord,
} from '../../daemon/execution/index.mts'
import { projectEnv } from '../project/env.mts'
import { ensureWorkerTemp, workerTempEnv } from '../project/worker-temp.mts'
import {
  repairWorktreeStatus,
  shortSha,
  worktreeConflictNotes,
  worktreeRebaseSummary,
  type WorktreeRebaseOutcome,
} from '../project/worktree-driver.mts'
import { cleanupWorktreeProcesses } from '../resources/worktree-processes.mts'
import { hasUnpassedAC } from '../ticket/ac.mts'
import { TicketBoard } from '../ticket/store.mts'
import { ticketThreadBrief } from '../ticket/thread-brief.mts'
import { TicketError, type Ticket } from '../ticket/types.mts'
import { runGit } from '../vcs/git.mts'
import { resolveWorkspaceSpecPath } from '../workspace/doc-paths.mts'
import { readOptionalText } from '../workspace/file-io.mts'
import { launchOfflineWorker } from './offline-worker.mts'
import { pidIsAlive, workerEventsCopy, workerFiles } from './state-store.mts'
import type { RuntimeTodoRecord } from './types.mts'
import { workerContext, workerDeliveryPolicy, workerMediaDir } from './worker-context.mts'
import { createWorkerEvidenceTool, WORKER_EVIDENCE_TOOL_SPEC, type WorkerEvidenceConfig } from './worker-evidence-tool.mts'

export function workerEvidenceDir(todo: RuntimeTodoRecord): string {
  return dirname(todo.worker.result_file)
}

const WORKER_BUILTIN_TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'] as const

export const workerProtocol = [
  workerDeliveryPolicy, '',
  '## Verification before committing',
  'Check the actual results of targeted verification. Do not use stubs, placeholders or hard-coded success output to satisfy a check.',
  'Address every item under Latest instructions. In your final report, state how each item was addressed or why it could not be.', '',
  '## Clean commit & handoff checklist',
  '1. Before finishing, run `git status --porcelain` to inspect the worktree state.',
  '2. Stage (`git add`) and accurately commit every intended change for this ticket to the current worktree branch, leaving no unstaged edits or uncommitted staged changes behind.',
  '3. Never leave untracked temporary files, build outputs, screenshots, logs, or scratch scripts inside the worktree — place temporary files in `$TMPDIR` or delete them before finishing.',
  '4. If `git status --porcelain` is non-empty when you exit, the Router will reject handoff and bounce the run back.', '',
  '## Boundaries', 'Work only in this worktree and your temporary directory. Channel communication belongs to the channel Owner Bot.',
  'Do not merge or push. Do not change the daemon or installed app.',
  'Commit all work and leave the worktree clean.',
].join('\n')

export function dirtyWorktreeBouncePrompt(status?: string): string {
  const files = (status ?? '')
    .split('\n')
    .filter(line => line.trim() && !line.startsWith('##'))
    .join('\n')
  return [
    '[System: Router rejected handoff because the worktree still has uncommitted changes or untracked files. This is an automatic single bounce before escalating.]',
    files ? `Dirty paths reported by git status:\n${files}` : 'Run `git status --porcelain` to inspect the dirty paths in this worktree.',
    'Review every item above before exiting:',
    '1. Stage (`git add`) and accurately commit all changes that belong to this ticket on the current worktree branch.',
    '2. Delete or move out any temporary files, build artifacts, screenshots, logs, or scratch scripts (save files for the `evidence` tool in `$WRENYARD_EVIDENCE_DIR` or `$TMPDIR`).',
    '3. Run `git status --porcelain` and confirm the output is completely empty before finishing.',
  ].join('\n')
}

async function workerPrompt(workspace: string, ticket: Ticket, taskContext: string, followUp?: string): Promise<string> {
  const specs = await Promise.all(ticket.spec_paths.map(path => resolveWorkspaceSpecPath(workspace, path)))
  const acceptance = ticket.acceptance
  return [
    `# ${ticket.key} ${ticket.title}`, ticket.human_input && `## Original request\n${ticket.human_input}`,
    ticket.description.trim(), taskContext, ticketThreadBrief(ticket),
    specs.length && ['## Spec paths', ...specs.map(spec => spec.path)].join('\n'),
    ticket.spec_tests.length && ['## Spec tests', ...ticket.spec_tests.map(test =>
      [test.id, test.feature, test.rule, test.rule_description, test.example, test.spec_path].filter(Boolean).join(' | '))].join('\n'),
    ticket.ac?.length && ['## AC acceptance', ...ticket.ac.map(item =>
      [item.id, item.title, item.description].filter(Boolean).join(' | '))].join('\n'),
    acceptance && ['## Acceptance', `Mode: ${acceptance.mode}`,
      ...acceptance.expect_output.map(text => `Expected output: ${text}`)].filter(Boolean).join('\n'),
    followUp && `## Worker follow-up\n${followUp}`,
  ].filter(Boolean).join('\n\n')
}

/** How a paused worker continues: on its opaque session handle, or in a fresh session over the same worktree. */
export interface WorkerResume {
  readonly sessionHandle?: string
  /** Legacy alias for `sessionHandle`. */
  readonly sessionId?: string
  readonly notes?: string[]
  readonly message?: string
  readonly sessionDir?: string
  /** True when the Router itself auto-bounces a dirty worktree without a ticket-bot round request. */
  readonly routerBounce?: boolean
}

const PAUSED_NOTE = 'Your run was paused.'
const INSPECT_FIRST = 'Check `git status` and `git log` first.'

/** The one line a resumed session hears about the rebase that preceded it. */
export function rebaseNotice(rebase: WorktreeRebaseOutcome): string | undefined {
  if (rebase.status === 'current') return undefined
  const target = `${rebase.branch}@${shortSha(rebase.target)}`
  if (rebase.status === 'rebased') {
    const kept = rebase.preserved ? `; ${rebase.preserved} uncommitted path${rebase.preserved === 1 ? '' : 's'} preserved` : ''
    return `[System: auto-rebased onto ${target} (${rebase.behind} new commit${rebase.behind === 1 ? '' : 's'}${kept})${worktreeConflictNotes(rebase)}.]`
  }
  const why = rebase.conflicts.length ? ` with conflicts in ${rebase.conflicts.join(', ')}` : rebase.detail ? ` (${rebase.detail})` : ''
  return `[System: automatic rebase stopped: target ${target} advanced by ${rebase.behind} commit${rebase.behind === 1 ? '' : 's'}${why}. ` +
    `The branch stays at ${shortSha(rebase.base)} with every uncommitted change intact; merge the target and resolve the conflicts in this round.]`
}

function resumePrompt(notes?: string[]): string {
  return ['Continue.', ...(notes ?? [])].join('\n')
}

const DEGRADED_NOTE = `## Resumed run\n${PAUSED_NOTE} The worktree already holds partial work from the earlier run. ${INSPECT_FIRST} Continue from that work; do not redo or discard it.`

/** The rounds of one attempt a new session is told about. */
type RoundContext = Pick<RuntimeTodoRecord, 'id' | 'attempt' | 'worker_round'> & { worker: Pick<RuntimeTodoRecord['worker'], 'resume_count'> }

/** How the previous Worker run of this attempt ended, from its result file. */
async function previousRunEnding(key: string, todo: Pick<RoundContext, 'id' | 'attempt'>, resumeIndex: number): Promise<string | undefined> {
  if (resumeIndex <= 0) return undefined
  let result: Record<string, unknown>
  try { result = JSON.parse(await readFile(workerFiles(key, todo.id, todo.attempt, resumeIndex - 1).result_file, 'utf8')) } catch { return undefined }
  if (result.timed_out === true) return 'timed out'
  if (result.cancelled === true) return `stopped by the daemon (${String(result.cancel_reason ?? 'cancelled')})`
  if (typeof result.error === 'string' && result.error) return `failed: ${result.error.slice(0, 300)}`
  return Number.isInteger(result.exit_code) ? `exit code ${result.exit_code}` : undefined
}

/** Reopening instructions stay in the ticket thread brief, separate from the runtime history. */
async function roundHistory(ticket: Ticket, todo: RoundContext): Promise<string[]> {
  const lines = [`Worker round ${todo.worker_round ?? 0} of attempt ${todo.attempt}.`]
  const ending = await previousRunEnding(ticket.key, todo, todo.worker.resume_count ?? 0)
  if (ending) lines.push(`Previous run ended: ${ending}.`)
  const failures = ticket.history.filter(entry => entry.field === 'last_failure').slice(-3)
  if (failures.length) lines.push(`Gate failures so far: ${failures.map(entry => entry.summary).join(', ')}.`)
  const failure = ticket.meta?.last_failure
  if (failure) {
    const detail = Array.from(failure.detail).slice(0, 300).join('')
    lines.push(`Open gate failure: ${failure.code}${detail ? ` — ${detail}` : ''}${failure.conflicts?.length ? ` (conflicts: ${failure.conflicts.join(', ')})` : ''}`)
  }
  return lines
}

/**
 * `## Workspace & Worktree Live State`: what a new coding session is told about the worktree it
 * starts in. The dirty state, the branch's own commits, the earlier rounds and the rebase that
 * just ran, so it continues on the existing work instead of starting over.
 */
export async function worktreeLiveState(worktree: string, ticket: Ticket, todo: RoundContext, rebase?: WorktreeRebaseOutcome): Promise<string> {
  const git = async (...args: string[]) => (await runGit(worktree, args)).stdout.trim()
  const target = rebase && `refs/heads/${rebase.branch}`
  const [branch, currentStatus, commits, incoming, rounds] = await Promise.all([
    git('branch', '--show-current'), repairWorktreeStatus(worktree),
    git('log', '--oneline', '--no-color', '-30', ...(target ? [`${target}..HEAD`] : [])),
    target && rebase?.status !== 'rebased' ? git('log', '--oneline', '--no-color', '-15', `HEAD..${target}`) : '',
    roundHistory(ticket, todo),
  ])
  const status = (currentStatus ?? '(git status unavailable)').split('\n').filter(line => line && !line.startsWith('##')).join('\n')
  const paths = status ? status.split('\n').length : 0
  return [
    '## Workspace & Worktree Live State',
    `Worktree: ${worktree} on branch ${branch}.`,
    ...(rebase ? [`Target: ${rebase.branch}@${shortSha(rebase.target)}.`] : []),
    paths
      ? `Dirty worktree: yes, ${paths} uncommitted path${paths === 1 ? '' : 's'}. They are earlier work on this ticket: inspect them with git status and git diff, keep them and continue on top of them. Do not discard, reset or redo them.`
      : 'Dirty worktree: no. The worktree is clean.',
    'Current git status:', status || '(clean)',
    `Current git log: ${rebase ? `branch commits not on ${rebase.branch}` : 'latest commits'}`, commits || '(none)',
    ...(incoming ? ['Target commits not in this branch:', incoming] : []),
    ...rounds,
    `Auto-rebase before this run: ${rebase ? worktreeRebaseSummary(rebase) : 'not run'}.`,
  ].join('\n')
}

/** Run id of the current worker run: `router-<todo>-<attempt>`, plus `-r<n>` after a resume. */
export function workerRunId(todo: RuntimeTodoRecord): string {
  const resume = todo.worker.resume_count ?? 0
  return `router-${todo.id}-${todo.attempt}${resume ? `-r${resume}` : ''}`
}

export async function startWorker(
  workspace: string,
  ticket: Ticket,
  todo: RuntimeTodoRecord,
  executor?: AgentExecutor,
  timeoutMs?: number,
  modelOverride?: string,
  resume?: WorkerResume,
  onEvent?: AgentRunOptions['onEvent'],
  rebase?: WorktreeRebaseOutcome,
  beforeSpawn?: AgentRunOptions['beforeSpawn'],
  reservation?: AgentRunOptions['reservation'],
  modelChain?: readonly AgentModelSpec[],
): Promise<number> {
  // Epics and Stories carry intent only. Coding workers run on tasks, subtasks and bugs.
  if (ticket.type === 'epic' || ticket.type === 'story') {
    throw new TicketError('invalid_execution_target', `${ticket.key} is a ${ticket.type}; only tasks, subtasks and bugs run workers.`)
  }
  const worktree = todo.worktree_path
  if (!worktree) throw new TicketError('missing_worktree', 'Starting a Worker requires a worktree.')
  const dir = workerEvidenceDir(todo)
  const evidence = await workerMediaDir(ticket.key, todo.id)
  const attachments = await TicketBoard.readLatest(workspace, board => board.attachmentSources(ticket.key))
  const tempDir = await ensureWorkerTemp(todo.worktree_id)
  const context = await workerContext(workspace, ticket, evidence, attachments, tempDir)
  const resumeHandle = resume?.sessionHandle ?? resume?.sessionId
  const followUp = resume?.message
  const systemPrompt = [
    workerProtocol, context.systemPrompt,
    Boolean(todo.worker_round) && (hasUnpassedAC(ticket) || ticket.spec_tests.some(test => test.command?.trim())) && 'An unchanged implementation can keep its existing commit.',
    !resumeHandle && await worktreeLiveState(worktree, ticket, todo, rebase),
    resume && !resumeHandle && !followUp && DEGRADED_NOTE,
  ].filter(Boolean).join('\n\n')
  const prompt = resumeHandle
    ? [rebase && rebaseNotice(rebase), followUp || resumePrompt(resume?.notes), followUp && context.taskContext].filter(Boolean).join('\n')
    : await workerPrompt(workspace, ticket, context.taskContext, followUp)
  const resumeIndex = todo.worker.resume_count ?? 0
  const promptPath = join(dir, resumeIndex ? `worker-prompt-r${resumeIndex}.md` : 'worker-prompt.md')
  await writeFile(promptPath, prompt)
  const { result_file } = todo.worker
  const effort = todo.worker.reasoning_effort
  if (!isReasoningEffort(effort)) throw new TicketError('invalid_argument', 'Unknown reasoning effort.')
  const runId = workerRunId(todo)
  todo.worker.run_id = runId

  const managedShell: NonNullable<AgentRunSpec['tools']>['managedShell'] = executor?.managesBash
    ? { owner: { ticketKey: ticket.key, todoId: todo.id } }
    : undefined
  const evidenceConfig: WorkerEvidenceConfig = {
    evidenceDir: evidence,
    acIds: (ticket.ac ?? []).map(item => item.id),
    worktree,
    tempDir,
  }

  const resolvedModelChain: readonly AgentModelSpec[] = modelChain && modelChain.length > 0
    ? modelChain
    : [{ model: (executor ? modelOverride : undefined) ?? todo.worker.model, reasoningEffort: effort }]

  const baseSpec: AgentRunSpec = {
    modelChain: resolvedModelChain,
    cwd: worktree,
    env: { ...await projectEnv(workspace, ticket.project, worktree), ...workerTempEnv(tempDir), ...context.env },
    systemPrompt,
    prompt,
    promptFallbackFile: resumeHandle ? undefined : promptPath,
    tools: {
      builtinTools: WORKER_BUILTIN_TOOLS,
      customTools: [executor ? createWorkerEvidenceTool(evidenceConfig) : WORKER_EVIDENCE_TOOL_SPEC],
      skills: context.skills,
      ...(managedShell ? { managedShell } : {}),
      disableDefaultExtensions: true,
      disableMcp: true,
      isolateToolEnv: true,
    },
    ...(resumeHandle
      ? {
          sessionHandle: resumeHandle,
          session: {
            handle: resumeHandle,
            ...(resume?.sessionDir ? { storageDir: resume.sessionDir, storageMode: 'direct' as const } : {}),
          },
        }
      : {}),
    ...(executor && timeoutMs !== undefined ? { timeoutMs } : {}),
    concurrency: {
      pool: 'compute',
      priority: ticket.priority,
      processWork: 'worker',
      budgetClass: 'worker',
    },
    retention: 'keep',
    upstreamPauses: todo.worker.upstream_pauses,
    cleanupWorktreePath: worktree,
    streamLive: true,
    meta: {
      runId,
      workspace,
      owner: { kind: 'worker', ref: todo.id },
      priority: ticket.priority,
      eventsLog: workerEventsCopy(ticket.key, todo.id, todo.attempt, resumeIndex),
      resultFilePath: result_file,
      labels: { todoId: todo.id, ticketKey: ticket.key },
    },
  }

  if (executor) {
    const handle = await executor.run(baseSpec, { onEvent, beforeSpawn, reservation })
    return handle.pid ?? 0
  }
  await beforeSpawn?.()
  const worker = await launchOfflineWorker(baseSpec, evidenceConfig)
  todo.worker.host_pid = worker.hostPid
  return worker.pid
}

async function recordWorkerExit(todo: RuntimeTodoRecord) {
  const { worker } = todo
  worker.finished_at = new Date().toISOString()
  worker.exit_code = null
  try {
    const result = JSON.parse(await readFile(worker.result_file, 'utf8'))
    if (worker.run_id && result.run_id === worker.run_id) {
      worker.pi_session_id = result.session_handle ?? result.pi_session_id ?? undefined
      worker.interrupted = !!result.cancelled
      worker.model = result.model
      worker.reasoning_effort = result.reasoning_effort
    }
    if (Number.isInteger(result.exit_code)) worker.exit_code = result.exit_code
    if (typeof result.finished_at === 'string' && Number.isFinite(Date.parse(result.finished_at))) worker.finished_at = result.finished_at
    return result
  } catch { /* A missing or unreadable result has no observed exit code. */ }
}

/** A run's result file, when it exists and belongs to that run. */
export async function runResult(resultFile: string, runId: string): Promise<Record<string, unknown> | undefined> {
  try {
    const result = JSON.parse(await readFile(resultFile, 'utf8')) as Record<string, unknown>
    return result.run_id === runId ? result : undefined
  } catch { return undefined }
}

/** The current run's result file, when it belongs to that run. */
export async function workerRunResult(todo: RuntimeTodoRecord): Promise<Record<string, unknown> | undefined> {
  return todo.worker.run_id ? runResult(todo.worker.result_file, todo.worker.run_id) : undefined
}

/** Pause and clean shutdown both leave a resumable session handle. */
export function isPauseResult(result: Record<string, unknown> | undefined): boolean {
  return !!savedUpstreamPause(result) || result?.cancelled === true && (result.cancel_reason === 'pause' || result.cancel_reason === 'shutdown')
}

/** Run time recorded in a result file. */
export function resultRunMs(result: Record<string, unknown>): number {
  const ms = Date.parse(String(result.finished_at)) - Date.parse(String(result.started_at))
  if (!Number.isFinite(ms) || ms <= 0) return 0
  const queued = result.bash_queued_ms
  return typeof queued === 'number' && Number.isFinite(queued) && queued > 0 ? Math.max(0, ms - queued) : ms
}

/** The runs of the current attempt of a Worker, oldest first: its first run and each resumed run. */
function attemptRuns(todo: RuntimeTodoRecord): { runId: string; resultFile: string; eventsCopy: string }[] {
  const first = `router-${todo.id}-${todo.attempt}`
  return Array.from({ length: (todo.worker.resume_count ?? 0) + 1 }, (_, resume) => ({
    runId: resume ? `${first}-r${resume}` : first,
    resultFile: workerFiles(todo.ticket_key, todo.id, todo.attempt, resume).result_file,
    eventsCopy: workerEventsCopy(todo.ticket_key, todo.id, todo.attempt, resume),
  }))
}

function legacyAssistantText(record: Record<string, unknown>): string | undefined {
  if (record.type !== 'message_end') return undefined
  const message = record.message as { role?: unknown; content?: unknown } | undefined
  if (!message || message.role !== 'assistant') return undefined
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return undefined
  return message.content
    .filter((block): block is { type: string; text: string } => Boolean(block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'))
    .map(block => block.text)
    .join('')
}

/**
 * Summarize what the Worker of an attempt did from canonical `events.jsonl` logs
 * (with private read-only fallback for closed legacy runs through `canonical-log.mts`).
 */
export async function workerFacts(todo: RuntimeTodoRecord) {
  const { worker } = todo
  const resumes = worker.resume_count ?? 0
  const runs = attemptRuns(todo)
  const paths = runs.map(run => run.eventsCopy)
  const resultFiles = runs.map(run => run.resultFile)
  const canonical = await readCanonicalRunFacts({ paths, resultFiles })

  let turns = canonical.turns
  let answer = canonical.answer
  const toolCalls: Record<string, number> = { ...canonical.toolCalls }

  // Fall back read-only for historical non-canonical `events.jsonl` logs that predate canonical AgentEvents.
  if (canonical.source === 'empty' || (turns === 0 && Object.keys(toolCalls).length === 0 && !answer)) {
    const legacy = await readLegacyEventLogPage({ paths, limit: 100_000 })
    if (legacy.records.length > 0) {
      const legacyCounts = new Map<string, number>()
      let legacyTurns = 0
      let legacyAnswer: string | null = null
      for (const record of legacy.records) {
        const text = legacyAssistantText(record)
        if (text?.trim()) legacyAnswer = text
        if (record.type === 'turn_start') legacyTurns++
        if (record.type === 'tool_execution_start') {
          const name = typeof record.toolName === 'string' ? record.toolName : 'unknown'
          legacyCounts.set(name, (legacyCounts.get(name) ?? 0) + 1)
        }
      }
      if (legacyTurns > 0 || legacyCounts.size > 0 || legacyAnswer) {
        turns = legacyTurns
        answer = legacyAnswer
        for (const [k, v] of legacyCounts) toolCalls[k] = v
      }
    }
  }

  const result = await workerRunResult(todo)
  const elapsedMs = (worker.elapsed_ms ?? 0) + resultRunMs(result ?? { started_at: worker.started_at, finished_at: worker.finished_at })
  return { attempt: todo.attempt, resumes, turns, exitCode: worker.exit_code, elapsedMs, toolCalls, answer }
}

/**
 * How long a run worked that left no result, measured from canonical event timestamps
 * (or private read-only legacy fallback inside `canonical-log.mts`).
 */
export async function interruptedRunMs(
  resultFile: string,
  record: RunRecord | undefined,
  _worktree: string | undefined,
  startedAt: string | null,
): Promise<number> {
  const paths = record?.events_log ? [record.events_log] : []
  const facts = await readCanonicalRunFacts({
    paths,
    resultFiles: [resultFile],
    ...(record?.session.dir ? { legacyPiDir: record.session.dir } : {}),
    ...(record?.session.id ? { legacySessionId: record.session.id } : {}),
  })
  if (facts.timestamps.length === 0) return 0
  const started = startedAt ? Date.parse(startedAt) : NaN
  const since = Number.isFinite(started) ? started : -Infinity
  let first: number | undefined
  let last: number | undefined
  for (const ts of facts.timestamps) {
    if (ts < since) continue
    first ??= ts
    last = ts
  }
  return first !== undefined && last !== undefined ? Math.max(0, last - Math.max(first, since)) : 0
}

/** Stop a worker the Router no longer needs, such as one whose ticket left in progress or one that timed out. */
export async function stopWorker(workspace: string, todo: RuntimeTodoRecord, executor: AgentExecutor | undefined, reason: AgentCancelReason): Promise<void> {
  if (todo.worker.run_id && executor?.get(todo.worker.run_id)) {
    await executor.cancel(todo.worker.run_id, reason)
    await recordWorkerExit(todo)
    return
  }
  const { pid, run_id, result_file } = todo.worker
  const result = await readOptionalText(result_file)
  if (result !== null || (pid && run_id && await new RunRegistry().stop(workspace, run_id, pid))) await recordWorkerExit(todo)
  if (todo.worktree_path) await cleanupWorktreeProcesses(todo.worktree_path)
}

export async function workerFinished(workspace: string, todo: RuntimeTodoRecord, timeoutMs: number, executor?: AgentExecutor): Promise<boolean> {
  if (todo.worker.run_id && executor?.get(todo.worker.run_id)) return false
  const { pid, started_at, result_file } = todo.worker
  const observed = await readOptionalText(result_file)
  if (observed === null && pid && pidIsAlive(pid)) {
    if (started_at && Date.now() - Date.parse(started_at) + (todo.worker.elapsed_ms ?? 0) >= timeoutMs) {
      await stopWorker(workspace, todo, executor, 'system')
      throw new TicketError('worker_timeout', 'Worker exceeded its time limit.')
    }
    return false
  }
  if (observed === null && todo.worker.host_pid && pidIsAlive(todo.worker.host_pid)) return false
  const result = await recordWorkerExit(todo)
  const code = todo.worker.exit_code
  if (!executor && todo.worktree_path) await cleanupWorktreeProcesses(todo.worktree_path)
  if (code === null) {
    throw new TicketError('worker_crashed', result || observed !== null ? 'Worker result has no valid exit code.' : 'Worker exited without a result.')
  }
  if (todo.worker.run_id && result) {
    if (result.run_id !== todo.worker.run_id) throw new TicketError('worker_crashed', 'Worker result belongs to a different run.')
    if (isPauseResult(result)) return false
    if (result.timed_out) throw new TicketError('worker_timeout', 'Worker exceeded its time limit.')
    if (result.cancelled || result.error) throw new TicketError('worker_failed', 'Agent reported an interrupted or failed run.')
  }
  if (code !== 0) throw new TicketError('worker_failed', `Worker exited with code ${code}.`)
  return true
}
