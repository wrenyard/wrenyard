import type {
  PipelineReviewVerdict,
  PipelineTriggerSource,
  PipelineTriggerType,
} from '@wrenyard/protocol/pipeline'

/**
 * Structured, redacted payload delivered from `PipelineService` to `BotAgentKernel`
 * when an `escalate_on_failure: true` pipeline terminates in `failed`.
 */
export interface PipelineFailureEscalation {
  /** Deterministic pipeline identifier `<project>:<pipelineId>`. */
  pipelineKey: string
  project: string
  pipelineId: string
  pipelineName: string
  runId: string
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
 * Build the `[pipeline.failed]` wake prompt with structured failure context,
 * redacted log summary, and explicit two-path triage instructions for the root
 * project's Owner Bot.
 */
export function pipelineFailurePrompt(
  payload: PipelineFailureEscalation,
  rootProject: string,
): string {
  const metadata: Record<string, unknown> = {
    pipelineKey: payload.pipelineKey,
    project: payload.project,
    rootProject,
    pipelineId: payload.pipelineId,
    pipelineName: payload.pipelineName,
    runId: payload.runId,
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

  return [
    `[pipeline.failed] 自动化流水线 "${payload.pipelineName}" (${payload.pipelineKey}) 执行失败（runId: ${payload.runId}）。`,
    '',
    '失败上下文：',
    JSON.stringify(metadata, null, 2),
    '',
    logHeader,
    logBody,
    '',
    '处置要求（严格按两路决策执行）：',
    `1. 先做只读调查与看板查重：利用只读工具（如 project_status、project_diff、read，必要时通过 agent 做只读代码/日志核查，禁止直接修改代码）结合失败元数据与脱敏日志定位根因；同时调用 ticket_list 检查项目 "${payload.project}" 是否已存在针对同一根因的未关闭（todo / in_progress / blocked / backlog）缺陷单，避免重复开单。`,
    `2. 路径一（明确的代码 / 测试 / 门禁缺陷，属自主修复范围）：核实根因且看板无重复未关闭缺陷单后，直接调用 ticket_create 创建 type: "bug"、project: "${payload.project}" 的缺陷单（省略 status 使其直接进入 todo 由 Router 自动接单修复；描述中注明 pipelineKey、runId、分支/SHA、根因与关键日志线索）；若已有未关闭同因缺陷单则不重复建单，改为补充必要线索或引用现有单号。完成后在项目频道 #${rootProject} 简短汇报根因结论与单号。`,
    `3. 路径二（超出自主修复范围的问题）：若失败涉及环境或主机配置、凭据/密钥权限、外部服务或网络故障、或需要调整产品行为/测试规则/验收标准等需人工拍板事项，不要盲目建单；必须调用 message 在项目频道 #${rootProject} 发送包含非空 text 与标准 decision 决策卡（cards: [{ kind: "decision", prompt, summary, options }]，提供 2–4 个清晰选项）的消息以触发通知，并在发送决策卡后立即结束回合等待用户决定。严禁仅发纯文本提问。`,
  ].join('\n')
}
