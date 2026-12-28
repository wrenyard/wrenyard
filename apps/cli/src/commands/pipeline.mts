import { parseArgs } from 'node:util'
import type {
  PipelineListParams,
  PipelineListResult,
  PipelineLogsParams,
  PipelineLogsResult,
  PipelineStopParams,
  PipelineStopResult,
  PipelineSummary,
  PipelineToggleResult,
  PipelineTrigger,
  PipelineTriggerParams,
  PipelineTriggerResult,
} from '@wrenyard/protocol/pipeline'
import { requireNoPositionals, requireSinglePositional } from '../helpers.mts'
import { connectConfiguredWrenyardClient, isHelpRequest, padCell } from '../shared.mts'

const MAX_LOG_LIMIT_BYTES = 1_048_576
const MAX_TAIL_LINES = 10_000

const PIPELINE_LIST_USAGE = 'Usage: wrenyard pipeline list [--project <project>] [--env <env>] [--config path] [--json]'
const PIPELINE_RUN_USAGE = 'Usage: wrenyard pipeline run <project>:<id> [--reason <text>] [--config path] [--json]'
const PIPELINE_LOGS_USAGE = 'Usage: wrenyard pipeline logs <runId> [--offset <n>] [--limit <n>] [--tail <n>] [--project <project>] [--pipeline <id>] [--config path] [--json]'
const PIPELINE_STOP_USAGE = 'Usage: wrenyard pipeline stop <runId> [--project <project>] [--pipeline <id>] [--config path] [--json]'
const PIPELINE_TOGGLE_USAGE = 'Usage: wrenyard pipeline toggle <project>:<id> <on|off> [--config path] [--json]'

export const PIPELINE_USAGE = `Usage: wrenyard pipeline <list|run|logs|stop|toggle> ...
  wrenyard pipeline list [--project <project>] [--env <env>] [--config path] [--json]
  wrenyard pipeline run <project>:<id> [--reason <text>] [--config path] [--json]
  wrenyard pipeline logs <runId> [--offset <n>] [--limit <n>] [--tail <n>] [--project <project>] [--pipeline <id>] [--config path] [--json]
  wrenyard pipeline stop <runId> [--project <project>] [--pipeline <id>] [--config path] [--json]
  wrenyard pipeline toggle <project>:<id> <on|off> [--config path] [--json]`

export function parsePipelineTarget(raw: string, usage: string): { project: string; pipelineId: string } {
  const trimmed = raw.trim()
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx <= 0 || colonIdx !== trimmed.lastIndexOf(':') || colonIdx === trimmed.length - 1) {
    throw new Error(`Invalid pipeline target "${raw}". Expected <project>:<id>.\n${usage}`)
  }
  const project = trimmed.slice(0, colonIdx).trim()
  const pipelineId = trimmed.slice(colonIdx + 1).trim()
  if (!project || !pipelineId || /\s/u.test(project) || /\s/u.test(pipelineId)) {
    throw new Error(`Invalid pipeline target "${raw}". Expected <project>:<id>.\n${usage}`)
  }
  return { project, pipelineId }
}

function parseOptionalNonEmptyString(value: string | undefined, flagName: string): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (!trimmed) {
    throw new Error(`${flagName} must be a non-empty string`)
  }
  return trimmed
}

function parseNonNegativeIntFlag(value: string | undefined, flagName: string): number | undefined {
  if (value === undefined) return undefined
  if (!/^\d+$/u.test(value)) {
    throw new Error(`${flagName} must be a non-negative integer`)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${flagName} must be a non-negative integer`)
  }
  return parsed
}

function parseBoundedPositiveIntFlag(value: string | undefined, flagName: string, max: number): number | undefined {
  if (value === undefined) return undefined
  if (!/^\d+$/u.test(value)) {
    throw new Error(`${flagName} must be a positive integer (1..${max})`)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${flagName} must be a positive integer (1..${max})`)
  }
  return parsed
}

function parseToggleState(raw: string): boolean {
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'on' || normalized === 'true' || normalized === 'enable' || normalized === 'enabled') return true
  if (normalized === 'off' || normalized === 'false' || normalized === 'disable' || normalized === 'disabled') return false
  throw new Error(`Invalid toggle state "${raw}". Expected on|off|true|false.\n${PIPELINE_TOGGLE_USAGE}`)
}

function formatTrigger(trigger: PipelineTrigger): string {
  if (trigger.kind === 'branch_change') return `branch:${trigger.branch}`
  if (trigger.kind === 'schedule') {
    if (trigger.cron) return `cron:${trigger.cron}`
    const times = trigger.at?.join(',') ?? ''
    const days = trigger.days?.length ? ` (${trigger.days.join(',')})` : ''
    return `schedule:${times}${days}`
  }
  return 'manual'
}

function formatPipelineRow(summary: PipelineSummary): string {
  const target = `${summary.project}:${summary.config.id}`
  const env = summary.local ? `${summary.config.env} (local)` : summary.config.env
  const state = summary.activeRunId
    ? `${summary.enabled ? 'enabled' : 'disabled'} [running:${summary.activeRunId}]`
    : summary.enabled ? 'enabled' : 'disabled'
  const trigger = formatTrigger(summary.config.trigger)
  const lastRun = summary.lastRun
    ? `${summary.lastRun.status} (${summary.lastRun.runId})`
    : '-'
  return [
    padCell(target, 28),
    padCell(env, 20),
    padCell(state, 22),
    padCell(trigger, 24),
    lastRun,
  ].join('  ')
}

export function formatPipelineListText(result: PipelineListResult): string {
  if (result.pipelines.length === 0) {
    return 'No pipelines configured.'
  }
  const header = [
    padCell('PIPELINE', 28),
    padCell('ENV', 20),
    padCell('STATE', 22),
    padCell('TRIGGER', 24),
    'LAST RUN',
  ].join('  ')
  return [header, ...result.pipelines.map(formatPipelineRow)].join('\n')
}

export function formatPipelineTriggerText(result: PipelineTriggerResult): string {
  const { run } = result
  const lines = [
    `Triggered ${run.project}:${run.pipelineId} on ${run.env}`,
    `runId: ${run.runId}`,
    `status: ${run.status}`,
    `reason: ${run.triggerReason}`,
  ]
  return lines.join('\n')
}

export function formatPipelineLogsText(result: PipelineLogsResult): string {
  const sections: string[] = []
  if (result.content.length > 0) {
    sections.push(result.content.endsWith('\n') ? result.content.slice(0, -1) : result.content)
  } else {
    sections.push('(no log output)')
  }
  if (result.review) {
    const summaryText = result.review.summary ? ` - ${result.review.summary}` : ''
    sections.push(`[review=${result.review.status} checks=${result.review.checks.join(',') || 'none'}${summaryText}]`)
  }
  const truncatedSuffix = result.truncated ? ' truncated=true' : ''
  sections.push(`[runId=${result.runId} offset=${result.offset} nextOffset=${result.nextOffset} eof=${result.eof}${truncatedSuffix}]`)
  return sections.join('\n')
}

export function formatPipelineStopText(result: PipelineStopResult): string {
  const verb = result.stopped ? 'Stopped' : 'Run already settled'
  return `${verb} ${result.run.runId} (${result.run.project}:${result.run.pipelineId}, status: ${result.run.status})`
}

export function formatPipelineToggleText(result: PipelineToggleResult): string {
  const { pipeline } = result
  return `${pipeline.project}:${pipeline.config.id} on ${pipeline.config.env} -> ${pipeline.enabled ? 'enabled' : 'disabled'}`
}

export async function handlePipeline(args: string[]): Promise<number> {
  const subcommand = args[0]
  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    if (subcommand) {
      console.log(PIPELINE_USAGE)
      return 0
    }
    console.error(PIPELINE_USAGE)
    return 1
  }

  switch (subcommand) {
    case 'list':
      return handlePipelineList(args.slice(1))
    case 'run':
      return handlePipelineRun(args.slice(1))
    case 'logs':
      return handlePipelineLogs(args.slice(1))
    case 'stop':
      return handlePipelineStop(args.slice(1))
    case 'toggle':
      return handlePipelineToggle(args.slice(1))
    default:
      console.error(`Unknown pipeline subcommand: ${subcommand}\n${PIPELINE_USAGE}`)
      return 1
  }
}

export async function handlePipelineList(args: string[]): Promise<number> {
  if (isHelpRequest(args)) {
    console.log(PIPELINE_LIST_USAGE)
    return 0
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      project: { type: 'string' },
      env: { type: 'string' },
      config: { type: 'string' },
      json: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  })
  requireNoPositionals(positionals, 'wrenyard pipeline list [--project <project>] [--env <env>] [--config path] [--json]')

  const project = parseOptionalNonEmptyString(values.project, '--project')
  const env = parseOptionalNonEmptyString(values.env, '--env')
  const params: PipelineListParams = {
    ...(project !== undefined ? { project } : {}),
    ...(env !== undefined ? { env } : {}),
  }

  const client = await connectConfiguredWrenyardClient(values.config)
  try {
    const result = await client.pipeline.list(params)
    console.log(values.json ? JSON.stringify(result, null, 2) : formatPipelineListText(result))
    return 0
  } finally {
    client.close()
  }
}

export async function handlePipelineRun(args: string[]): Promise<number> {
  if (isHelpRequest(args)) {
    console.log(PIPELINE_RUN_USAGE)
    return 0
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      reason: { type: 'string' },
      config: { type: 'string' },
      json: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  })
  const targetArg = requireSinglePositional(positionals, 'wrenyard pipeline run <project>:<id> [--reason <text>] [--config path] [--json]')
  const { project, pipelineId } = parsePipelineTarget(targetArg, PIPELINE_RUN_USAGE)
  const reason = parseOptionalNonEmptyString(values.reason, '--reason')

  const params: PipelineTriggerParams = {
    project,
    pipelineId,
    ...(reason !== undefined ? { reason } : {}),
  }

  const client = await connectConfiguredWrenyardClient(values.config)
  try {
    const result = await client.pipeline.trigger(params)
    console.log(values.json ? JSON.stringify(result, null, 2) : formatPipelineTriggerText(result))
    return 0
  } finally {
    client.close()
  }
}

export async function handlePipelineLogs(args: string[]): Promise<number> {
  if (isHelpRequest(args)) {
    console.log(PIPELINE_LOGS_USAGE)
    return 0
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      offset: { type: 'string' },
      limit: { type: 'string' },
      tail: { type: 'string' },
      project: { type: 'string' },
      pipeline: { type: 'string' },
      config: { type: 'string' },
      json: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  })
  const runIdRaw = requireSinglePositional(
    positionals,
    'wrenyard pipeline logs <runId> [--offset <n>] [--limit <n>] [--tail <n>] [--project <project>] [--pipeline <id>] [--config path] [--json]',
  )
  const runId = runIdRaw.trim()
  if (!runId) {
    throw new Error(`runId cannot be empty.\n${PIPELINE_LOGS_USAGE}`)
  }

  const offset = parseNonNegativeIntFlag(values.offset, '--offset')
  const limit = parseBoundedPositiveIntFlag(values.limit, '--limit', MAX_LOG_LIMIT_BYTES)
  const tailLines = parseBoundedPositiveIntFlag(values.tail, '--tail', MAX_TAIL_LINES)
  const project = parseOptionalNonEmptyString(values.project, '--project')
  const pipelineId = parseOptionalNonEmptyString(values.pipeline, '--pipeline')

  const params: PipelineLogsParams = {
    runId,
    ...(offset !== undefined ? { offset } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(tailLines !== undefined ? { tailLines } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(pipelineId !== undefined ? { pipelineId } : {}),
  }

  const client = await connectConfiguredWrenyardClient(values.config)
  try {
    const result = await client.pipeline.logs(params)
    console.log(values.json ? JSON.stringify(result, null, 2) : formatPipelineLogsText(result))
    return 0
  } finally {
    client.close()
  }
}

export async function handlePipelineStop(args: string[]): Promise<number> {
  if (isHelpRequest(args)) {
    console.log(PIPELINE_STOP_USAGE)
    return 0
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      project: { type: 'string' },
      pipeline: { type: 'string' },
      config: { type: 'string' },
      json: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  })
  const runIdRaw = requireSinglePositional(
    positionals,
    'wrenyard pipeline stop <runId> [--project <project>] [--pipeline <id>] [--config path] [--json]',
  )
  const runId = runIdRaw.trim()
  if (!runId) {
    throw new Error(`runId cannot be empty.\n${PIPELINE_STOP_USAGE}`)
  }

  const project = parseOptionalNonEmptyString(values.project, '--project')
  const pipelineId = parseOptionalNonEmptyString(values.pipeline, '--pipeline')
  const params: PipelineStopParams = {
    runId,
    ...(project !== undefined ? { project } : {}),
    ...(pipelineId !== undefined ? { pipelineId } : {}),
  }

  const client = await connectConfiguredWrenyardClient(values.config)
  try {
    const result = await client.pipeline.stop(params)
    console.log(values.json ? JSON.stringify(result, null, 2) : formatPipelineStopText(result))
    return 0
  } finally {
    client.close()
  }
}

export async function handlePipelineToggle(args: string[]): Promise<number> {
  if (isHelpRequest(args)) {
    console.log(PIPELINE_TOGGLE_USAGE)
    return 0
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      json: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  })
  if (positionals.length !== 2) {
    throw new Error(PIPELINE_TOGGLE_USAGE)
  }
  const { project, pipelineId } = parsePipelineTarget(positionals[0]!, PIPELINE_TOGGLE_USAGE)
  const enabled = parseToggleState(positionals[1]!)

  const client = await connectConfiguredWrenyardClient(values.config)
  try {
    const result = await client.pipeline.toggle({ project, pipelineId, enabled })
    console.log(values.json ? JSON.stringify(result, null, 2) : formatPipelineToggleText(result))
    return 0
  } finally {
    client.close()
  }
}
