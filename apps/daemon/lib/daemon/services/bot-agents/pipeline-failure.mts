import type {
  PipelineReviewVerdict,
  PipelineTriggerSource,
  PipelineTriggerType,
} from '@wrenyard/protocol/pipeline'

/**
 * Structured, redacted payload delivered from `PipelineService` to `BotAgentKernel`
 * when an `escalate_on_failure: true` pipeline terminates in `failed` or `blocked`.
 */
export interface PipelineFailureEscalation {
  /** Deterministic pipeline identifier `<project>:<pipelineId>`. */
  pipelineKey: string
  project: string
  pipelineId: string
  pipelineName: string
  runId: string
  /** Terminal escalation status (`failed` or `blocked`); defaults to `failed` when omitted. */
  status?: 'failed' | 'blocked'
  env: string
  triggerKind: PipelineTriggerType
  triggerSource: PipelineTriggerSource
  triggerReason: string
  exitCode?: number | null
  signal?: string | null
  error?: string
  reviewVerdict?: PipelineReviewVerdict
  branch?: string
  fromSha?: string
  toSha?: string
  logPath?: string
  /** Redacted, bounded excerpt of up to the last 50 lines of run logs. */
  logTail: string
  logTruncated: boolean
  startedAt?: string
  finishedAt?: string
  durationMs?: number
}

/** Deterministic wake deduplication key persisted in `BotState.wakeKeys`. */
export function pipelineFailureWakeKey(
  payload: Pick<PipelineFailureEscalation, 'pipelineKey' | 'runId'>,
): string {
  return `pipeline.failed:${payload.pipelineKey}:${payload.runId}`
}

/**
 * Structured payload delivered from `ChannelTicketBridge` to `BotAgentKernel`
 * when a fix ticket linked to a failed automation pipeline completes (`done`, `resolution === 'done'`).
 */
export interface PipelineFixCompleted {
  ticketKey: string
  ticketTitle: string
  project: string
  /** Deterministic pipeline identifier `<project>:<pipelineId>`. */
  pipelineKey: string
  pipelineProject: string
  pipelineId: string
  failedRunId: string
  commit?: string | null
  mergedBranch?: string | null
}

/** Deterministic idempotent wake deduplication key persisted in `BotState.wakeKeys`. */
export function pipelineFixCompletedWakeKey(
  payload: Pick<PipelineFixCompleted, 'pipelineKey' | 'ticketKey'>,
): string {
  return `pipeline.fix_completed:${payload.pipelineKey}:${payload.ticketKey}`
}

function formatReviewBlockedSummary(
  verdict: PipelineReviewVerdict | undefined,
  error?: string,
): string[] {
  const lines: string[] = ['前置审查阻断摘要：']
  if (verdict) {
    if (verdict.checks.length > 0) {
      lines.push(`- 检查项：${verdict.checks.join(', ')}`)
    }
    if (verdict.summary.trim()) {
      lines.push(`- 审查结论：${verdict.summary.trim()}`)
    }
    if (verdict.fromSha || verdict.toSha) {
      const range = verdict.fromSha && verdict.toSha
        ? `${verdict.fromSha}..${verdict.toSha}`
        : (verdict.toSha ?? verdict.fromSha)
      lines.push(`- 审查范围：${range}`)
    }
    if (verdict.findings.length > 0) {
      lines.push(`- 审查发现（${verdict.findings.length} 项）：`)
      for (const finding of verdict.findings) {
        const location = finding.file
          ? (finding.line !== undefined ? ` (${finding.file}:${finding.line})` : ` (${finding.file})`)
          : ''
        const rule = finding.rule ? ` [rule: ${finding.rule}]` : ''
        lines.push(`  - [${finding.kind}/${finding.severity}]${location}${rule} ${finding.summary}`)
      }
    } else {
      lines.push('- 审查发现：（无结构化 findings，请结合审查结论与变更 diff 核查）')
    }
  } else {
    lines.push(`- 审查结论：${error?.trim() || '前置审查未通过（status: blocked）'}`)
  }
  return lines
}

/**
 * Build the `[pipeline.failed]` wake prompt with structured failure or pre-execution
 * review block context, redacted log summary, and explicit two-path triage instructions
 * for the root project's Owner Bot.
 */
export function pipelineFailurePrompt(
  payload: PipelineFailureEscalation,
  rootProject: string,
): string {
  const isBlocked = payload.status === 'blocked'
    || (payload.status === undefined && payload.reviewVerdict?.status === 'blocked')
  const terminalStatus: 'failed' | 'blocked' = isBlocked ? 'blocked' : 'failed'

  const metadata: Record<string, unknown> = {
    pipelineKey: payload.pipelineKey,
    project: payload.project,
    rootProject,
    pipelineId: payload.pipelineId,
    pipelineName: payload.pipelineName,
    runId: payload.runId,
    status: terminalStatus,
    env: payload.env,
    triggerKind: payload.triggerKind,
    triggerSource: payload.triggerSource,
    triggerReason: payload.triggerReason,
    ...(payload.exitCode !== undefined ? { exitCode: payload.exitCode } : {}),
    ...(payload.signal !== undefined ? { signal: payload.signal } : {}),
    ...(payload.error !== undefined ? { error: payload.error } : {}),
    ...(payload.branch !== undefined ? { branch: payload.branch } : {}),
    ...(payload.fromSha !== undefined ? { fromSha: payload.fromSha } : {}),
    ...(payload.toSha !== undefined ? { toSha: payload.toSha } : {}),
    ...(payload.reviewVerdict !== undefined ? { reviewVerdict: payload.reviewVerdict } : {}),
    ...(payload.logPath !== undefined ? { logPath: payload.logPath } : {}),
    ...(payload.startedAt !== undefined ? { startedAt: payload.startedAt } : {}),
    ...(payload.finishedAt !== undefined ? { finishedAt: payload.finishedAt } : {}),
    ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
  }

  const logHeader = payload.logTruncated
    ? '脱敏日志摘要（末尾最多 50 行，已脱敏并截断）：'
    : '脱敏日志摘要（末尾最多 50 行，已脱敏）：'
  const logBody = payload.logTail.trim()
    ? `\`\`\`\n${payload.logTail}\n\`\`\``
    : '（无日志输出）'

  const checksLabel = payload.reviewVerdict?.checks.length
    ? payload.reviewVerdict.checks.join(' / ')
    : 'pre-execution'
  const headline = isBlocked
    ? `[pipeline.failed] 自动化流水线 "${payload.pipelineName}" (${payload.pipelineKey}) 被前置审查阻断（status: blocked，检查项: ${checksLabel}，runId: ${payload.runId}，未进入命令执行）。`
    : `[pipeline.failed] 自动化流水线 "${payload.pipelineName}" (${payload.pipelineKey}) 执行失败（status: failed，runId: ${payload.runId}）。`

  const sections: string[] = [
    headline,
    '',
  ]

  if (isBlocked) {
    sections.push(...formatReviewBlockedSummary(payload.reviewVerdict, payload.error), '')
  }

  sections.push(
    isBlocked ? '审查阻断上下文：' : '失败上下文：',
    JSON.stringify(metadata, null, 2),
    '',
    logHeader,
    logBody,
    '',
    '处置要求（严格按两路决策与单次防循环上限执行）：',
  )

  if (isBlocked) {
    sections.push(
      `1. 先做只读调查与看板查重：利用只读工具（如 pipeline_list、pipeline_logs、project_status、project_diff、read，必要时通过 agent 做只读代码/日志核查，禁止直接修改代码）结合前置审查结论（reviewVerdict.findings）、变更 diff 与脱敏日志核实阻断根因与真实性；同时调用 ticket_list 检查项目 "${payload.project}" 是否已存在针对同一根因的未关闭（todo / in_progress / blocked / backlog）缺陷单，以及近期是否已有刚合入（done）并触发重跑的同因修复单。`,
      `2. 路径一（明确的代码 / 安全 / 隐私 / 配置缺陷，属自主修复范围，且未触发单次防循环上限）：核实审查发现为真实代码或配置问题且看板无重复未关闭缺陷单后，直接调用 ticket_create 创建 type: "bug"、project: "${payload.project}"、pipeline_failure: { pipelineKey: "${payload.pipelineKey}", runId: "${payload.runId}" } 的缺陷单（省略 status 使其直接进入 todo 由 Router 自动接单修复；描述中注明 pipelineKey、runId、分支/SHA、阻断检查项与关键 findings 线索）；若已有未关闭同因缺陷单则不重复建单，改为补充必要线索或引用现有单号。该修复单合入 done 后系统会自动发送 [pipeline.fix_completed] 唤醒，由你检查状态并自主调用 pipeline_run 重跑验收闭环。完成后在项目频道 #${rootProject} 简短汇报审查阻断根因结论与单号。`,
      `3. 路径二（审查误报或策略放行取舍、超出自主修复范围的问题，或同一根因修复重跑后仍被阻断/失败）：若阻断涉及需人工确认的审查误报或策略放行、凭据/密钥轮换与主机环境配置、外部服务或网络故障、或需要调整产品行为/审查规则/验收标准等需人工拍板事项，或者核查运行历史/看板发现同一根因刚刚修完重跑仍被阻断或失败（严守单次防循环上限，不得无限循环开单重跑），不要盲目建单或继续重跑；必须调用 message 在项目频道 #${rootProject} 发送包含非空 text 与标准 decision 决策卡（cards: [{ kind: "decision", prompt, summary, options }]，提供 2–4 个清晰选项）的消息以触发通知，并在发送决策卡后立即结束回合等待用户决定。严禁仅发纯文本提问。`,
    )
  } else {
    sections.push(
      `1. 先做只读调查与看板查重：利用只读工具（如 pipeline_list、pipeline_logs、project_status、project_diff、read，必要时通过 agent 做只读代码/日志核查，禁止直接修改代码）结合失败元数据与脱敏日志定位根因；同时调用 ticket_list 检查项目 "${payload.project}" 是否已存在针对同一根因的未关闭（todo / in_progress / blocked / backlog）缺陷单，以及近期是否已有刚合入（done）并触发重跑的同因修复单。`,
      `2. 路径一（明确的代码 / 测试 / 门禁缺陷，属自主修复范围，且未触发单次防循环上限）：核实根因且看板无重复未关闭缺陷单后，直接调用 ticket_create 创建 type: "bug"、project: "${payload.project}"、pipeline_failure: { pipelineKey: "${payload.pipelineKey}", runId: "${payload.runId}" } 的缺陷单（省略 status 使其直接进入 todo 由 Router 自动接单修复；描述中注明 pipelineKey、runId、分支/SHA、根因与关键日志线索）；若已有未关闭同因缺陷单则不重复建单，改为补充必要线索或引用现有单号。该修复单合入 done 后系统会自动发送 [pipeline.fix_completed] 唤醒，由你检查状态并自主调用 pipeline_run 重跑验收闭环。完成后在项目频道 #${rootProject} 简短汇报根因结论与单号。`,
      `3. 路径二（超出自主修复范围的问题，或同一根因修复重跑后仍失败）：若失败涉及环境或主机配置、凭据/密钥权限、外部服务或网络故障、或需要调整产品行为/测试规则/验收标准等需人工拍板事项，或者核查运行历史/看板发现同一根因刚刚修完重跑仍失败（严守单次防循环上限，不得无限循环开单重跑），不要盲目建单或继续重跑；必须调用 message 在项目频道 #${rootProject} 发送包含非空 text 与标准 decision 决策卡（cards: [{ kind: "decision", prompt, summary, options }]，提供 2–4 个清晰选项）的消息以触发通知，并在发送决策卡后立即结束回合等待用户决定。严禁仅发纯文本提问。`,
    )
  }

  return sections.join('\n')
}

/**
 * Build the `[pipeline.fix_completed]` wake prompt when a defect ticket linked to
 * a failed pipeline merges to `done` (`resolution === 'done'`).
 */
export function pipelineFixCompletedPrompt(
  payload: PipelineFixCompleted,
  rootProject: string,
): string {
  const metadata: Record<string, unknown> = {
    ticketKey: payload.ticketKey,
    ticketTitle: payload.ticketTitle,
    project: payload.project,
    rootProject,
    pipelineKey: payload.pipelineKey,
    pipelineProject: payload.pipelineProject,
    pipelineId: payload.pipelineId,
    failedRunId: payload.failedRunId,
    ...(payload.commit ? { commit: payload.commit } : {}),
    ...(payload.mergedBranch ? { mergedBranch: payload.mergedBranch } : {}),
  }

  return [
    `[pipeline.fix_completed] 关联失败流水线 "${payload.pipelineKey}"（原失败 runId: ${payload.failedRunId}）的修复单 ${payload.ticketKey}（「${payload.ticketTitle}」）已交付合入。`,
    '',
    '交付上下文：',
    JSON.stringify(metadata, null, 2),
    '',
    '自主重跑验收要求：',
    `1. 先调用 pipeline_list（传 project: "${payload.pipelineProject}"）查看流水线 "${payload.pipelineKey}" 的当前启用态与最近一次运行状态（lastRun.runId、status、finishedAt 及 activeRunId），并按需调用 ticket_list 确认项目 "${payload.project}" 下没有其他针对同一失败根因的未关闭阻塞单。`,
    `2. 若该流水线在本次修复合入后尚未运行成功、当前也未处于执行中，且无其他未关闭同因阻塞单：请自主调用 pipeline_run（project: "${payload.pipelineProject}", pipelineId: "${payload.pipelineId}", reason: "修复单 ${payload.ticketKey} 已合入，重跑验证流水线"）重新触发该流水线验证修复结果。`,
    `3. 若该流水线在修复后已运行成功或正在执行中，或已被禁用/仍有阻塞单，则无需重复触发。`,
    `4. 按常规静默/汇报原则跟进结果；遵守单次防循环上限——若本次重跑后的新 runId 再次因同一根因失败并触发 [pipeline.failed]，不得继续无限循环开单重跑，应改在项目频道 #${rootProject} 发送标准 decision 决策卡交由用户裁决。`,
  ].join('\n')
}
