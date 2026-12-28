import type { ReasoningEffort } from '@wrenyard/models'
import { PI_CLIENT_ID, isDefaultModelId, parseModelId } from '@wrenyard/protocol'
import { PI_DEFAULT_MODEL } from '../../../../config/endpoint.mts'
import type { AgentModelCandidate, AgentRunSpec } from '../../contract.mts'

// Windows starts the native executable or Pi's JS entry through Node, so the
// CreateProcess limit of 32,767 UTF-16 units applies even behind an npm .cmd
// shim. The budget leaves room for quoting and, on every platform, keeps each
// argument under Linux's 128 KiB limit in UTF-8.
export const PI_COMMAND_LINE_BUDGET = 30_000

/** Upper bound for libuv's Windows quoting, including a separator or the final NUL. */
export function windowsArgLength(arg: string): number {
  const quoted = arg.length === 0 || /[ \t"]/.test(arg)
  if (!quoted) return arg.length + 1
  let length = arg.length + 3
  for (const char of arg) if (char === '"' || char === '\\') length++
  return length
}

export function windowsCommandLineLength(command: string, args: readonly string[]): number {
  return args.reduce((length, arg) => length + windowsArgLength(arg), windowsArgLength(command))
}

/** pi's `--thinking` level for a Wrenyard effort; `default` leaves pi's own default. */
function thinkingLevel(effort: ReasoningEffort | undefined): string | undefined {
  if (!effort || effort === 'default') return undefined
  return effort === 'none' ? 'off' : effort
}

export interface PiArgsInput {
  readonly spec: AgentRunSpec
  readonly candidate: AgentModelCandidate
  readonly prompt: string
  readonly systemPrompt?: string
  readonly sessionDir?: string
  readonly resumeHandle?: string
  readonly extraExtensions?: readonly string[]
  readonly generatedPromptFile?: string
}

/**
 * Pure domain-agnostic Pi CLI argv builder.
 * Derives every flag strictly from `AgentRunSpec` fields (`tools`, `session`,
 * `systemPromptMode`, `candidate`) with zero business `role` or `owner.kind` checks.
 */
export function buildPiArgs(input: PiArgsInput): string[] {
  const { spec, candidate, prompt, systemPrompt, sessionDir, resumeHandle, extraExtensions = [], generatedPromptFile } = input
  const rawModel = candidate.model.trim()
  const parsedModel = rawModel && rawModel !== PI_DEFAULT_MODEL ? parseModelId(rawModel) : undefined
  const model = parsedModel
    ? (parsedModel.client === PI_CLIENT_ID && !isDefaultModelId(parsedModel.id) ? parsedModel.model : undefined)
    : (rawModel && rawModel !== PI_DEFAULT_MODEL && !isDefaultModelId(rawModel) ? rawModel : undefined)
  const thinking = thinkingLevel(candidate.reasoningEffort)
  const tools = spec.tools
  const session = spec.session

  // Deduplicate driver-generated extension paths while preserving order.
  const extensions: string[] = []
  const addExtension = (path: string | undefined) => {
    if (path && !extensions.includes(path)) extensions.push(path)
  }
  for (const ext of extraExtensions) addExtension(ext)

  // Build explicit `--tools` list only when caller declared builtinTools or customTools.
  let toolList: string | undefined
  if (tools?.builtinTools !== undefined || (tools?.customTools?.length ?? 0) > 0) {
    const names: string[] = []
    const addTool = (name: string) => {
      if (name && !names.includes(name)) names.push(name)
    }
    for (const name of tools?.builtinTools ?? []) addTool(name)
    if (tools?.skills) addTool('instruction')
    for (const tool of tools?.customTools ?? []) addTool(tool.name)
    toolList = names.join(',')
  }

  const noSession = session?.persist === false && !sessionDir && !resumeHandle
  const shouldContinue = Boolean(session?.continueLatest && !resumeHandle && !session?.fresh)
  const disableSkills = Boolean(tools?.disableSkills || tools?.skills)

  return [
    ...extensions.flatMap(ext => ['--extension', ext]),
    ...(model && candidate.provider ? ['--provider', candidate.provider] : []),
    ...(model ? ['--model', model] : []),
    ...(thinking ? ['--thinking', thinking] : []),
    '--mode', 'json',
    ...(tools?.disableDefaultExtensions ? ['--no-extensions'] : []),
    ...(tools?.disableMcp ? ['--no-mcp'] : []),
    ...(noSession ? ['--no-session'] : []),
    ...(tools?.disableContextFiles ? ['--no-context-files'] : []),
    ...(disableSkills ? ['--no-skills'] : []),
    ...(toolList !== undefined ? ['--tools', toolList] : []),
    ...(systemPrompt
      ? [spec.systemPromptMode === 'replace' ? '--system-prompt' : '--append-system-prompt', systemPrompt]
      : []),
    ...(shouldContinue ? ['--continue'] : []),
    ...(sessionDir ? ['--session-dir', sessionDir] : []),
    ...(resumeHandle ? ['--session', resumeHandle] : []),
    // A prompt that begins with '-' must not be parsed as a pi option.
    '-p',
    ...(spec.promptFile ? [`@${spec.promptFile}`] : []),
    ...(generatedPromptFile ? [`@${generatedPromptFile}`] : []),
    ...(prompt.startsWith('-') ? ['--'] : []),
    prompt,
  ]
}
