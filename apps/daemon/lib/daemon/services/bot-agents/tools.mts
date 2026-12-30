/**
 * Bot agent tools.
 *
 * The specs the model is offered and the executor behind them. Every tool is a
 * thin adapter over daemon services or the kernel. A bad argument
 * payload, an unknown operation or a service failure becomes a `failed` result
 * the model reads and can correct.
 */

import type { WakeSource } from './kernel.mts'
import { NOTIFY_USER_TOOL, readAlert, type UserAlert } from './alerts.mts'
import { AGENT_GUIDANCE, NATIVE_FILE_TOOLS, toolPermission, type BotTool } from './tool-loading.mts'
import { isReadonlyTool, remoteReadonlyInvoker, type ReadonlyToolDevices } from './remote-readonly-tools.mts'
import { MESSAGE_TOOL, messageTrigger, type MessageDeliveryResult, type MessageScope, type MessageTrigger } from './message-trigger.mts'
import { TICKET_AUTHORING_TEMPLATE } from '@wrenyard/protocol/workspace'
import { TICKET_STATUSES } from '@wrenyard/protocol/common'
import {
  parsePipelineKey,
  type PipelineConfig,
  type PipelineListResult,
  type PipelineLogsResult,
  type PipelineReviewVerdict,
  type PipelineRunsResult,
  type PipelineRunSummary,
  type PipelineSummary,
  type PipelineTriggerResult,
} from '@wrenyard/protocol/pipeline'
import { redactDiagnosticText } from '../../execution/index.mts'
import { methodRegistry, type WrenyardMethod } from '../../../protocol/registry.mts'
import { TicketBoard } from '../../../core/ticket/store.mts'
import { discoverProjects } from '../../../core/project/loader.mts'
import type { TicketView } from '../../../core/ticket/types.mts'
import type { EnrichmentRequest } from '../../../core/ticket/enrichment.mts'
import { channelEvidenceTool } from './channel-evidence.mts'
import type { TicketResults } from '@wrenyard/protocol/workspace'
import type { BotPermission } from '@wrenyard/protocol/agent'
import type { RpcRouter } from '../../../server/rpc-router.mts'
import { botRead, botTicketField, boundedText, readOptions, resultCursor } from './bot-reads.mts'
import { basename, dirname, join } from 'node:path'
import { botDirectoryExists } from './bot-files.mts'
import { createWorkspaceMemory, type WorkspaceMemoryPort } from '../workspace-memory.mts'
import type { ToolSpec } from '@wrenyard/ai/transport'
import {
  formatIdentity,
  parseIdentity,
  readDefinitionFile,
  resolveIdentityFile,
  writeIdentityFile,
  type BotAgentIdentity,
  type BotProjects,
} from './config.mts'
import { newRoutineId, readRoutines, removeRoutine, ROUTINE_ID_PATTERN, writeRoutine, type RoutineDefinition } from './routine-files.mts'
import { parseSchedule, updatedSchedule } from './routine-schedule.mts'

/** The kernel surface the executors call back into. */
export interface AgentToolContext {
  /** The bot that owns the running turn; the sender of a `message` call. */
  botId: string
  runId?: string
  signal?: AbortSignal
  wakeSource?: WakeSource
  enrichment?: EnrichmentRequest
  channel?: { channelId: string; threadRootId?: string; messageId?: string }
  triggerChannelId?: string
  relayHops?: number
  /** The original text of the human channel message that triggered this turn, when applicable. */
  channelHumanInput?: string
  /** The bot definition directory; identity and memory live inside it. */
  directory: string
  /** This device's routine files of the bot. */
  routinesDir: string
  /** Read the current grants when a tool is called. */
  currentPermissions(): Promise<readonly BotPermission[]>
  workspaceRoot: string
  currentProjectScope(): Promise<BotProjects>
  /** Adopt a freshly written identity in the running kernel. */
  refreshIdentity(identity: BotAgentIdentity): void
  startTask(callId: string, task: string, project?: string, node?: string): Promise<{ taskId: string; nodeId: string }>
  listTasks(): unknown[] | Promise<unknown[]>
  cancelTask(taskId: string): Promise<{ cancelled: boolean }>
  /** Who this turn sends as and what it may address; a refused address reports these targets. */
  messageScope(): MessageScope | Promise<MessageScope>
  notifyUser?(alert: UserAlert): Promise<void>
  /** Deliver a message (with text, optional cards and optional attachments) using this turn's sender authority. */
  message(trigger: MessageTrigger, callId?: string): MessageDeliveryResult | void | Promise<MessageDeliveryResult | void>
}

/** What one tool call returns: a JSON payload, or the failure text. */
type ToolOutcome = { status: 'done' | 'failed'; result: string }

const AGENT_TOOL: ToolSpec = {
  name: 'agent',
  description: [
    AGENT_GUIDANCE,
    'After start succeeds in a human conversation, briefly tell the user what you will check and end your reply immediately.',
    'For a private ticket Bot report or escalation (bot-message / ticket-trigger), do not call message to reply that you are checking; end this turn silently and wait for the agent-task result wake before sending one final reply or acting on the ticket.',
    'The conclusion arrives as a new wake in this conversation.',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['start', 'list', 'cancel'] },
      task: { type: 'string', description: 'For start, write a self-contained task explaining what to check and what findings to return.' },
      project: { type: 'string', description: 'Optional registered project whose local checkout to use. Defaults to the workspace.' },
      node: { type: 'string', description: 'Optional target device name or nodeId. Defaults to this device, or the device holding the project.' },
      taskId: { type: 'string', description: 'Task to cancel in this conversation.' },
    },
    required: ['op'],
  },
}

const MEMORY_TOOL: ToolSpec = {
  name: 'memory',
  description: [
    'Keep your own long-lived memory and identity.',
    'memories are Markdown files in your private memory directory, indexed by the MEMORY.md of your bot directory;',
    '`list` and `read` show them, `save` creates one by name, `update` replaces an existing one,',
    '`remove` deletes one and drops its index line, and `identity` reads or rewrites your name, icon, description and role text.',
    'An updated or removed memory must carry its exact current body as `previous`;',
    'your switches are not editable here.',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      op: {
        type: 'string',
        enum: ['list', 'read', 'save', 'update', 'remove', 'identity'],
        description: 'List memories, read one, create one, replace one, delete one, or read/update your identity.',
      },
      name: {
        type: 'string',
        description: 'Memory name for read/save/update/remove, or the new identity name for identity.',
      },
      description: {
        type: 'string',
        description: 'One-line memory description, or the identity description.',
      },
      type: {
        type: 'string',
        enum: ['user', 'feedback', 'project', 'reference'],
        description: 'Memory type; save and update only.',
      },
      content: {
        type: 'string',
        description: 'The memory body; save and update only.',
      },
      previous: {
        type: 'string',
        description: 'Exact current body of an existing memory; required when updating or removing it.',
      },
      icon: {
        type: 'string',
        description: 'Identity icon of at most two grapheme clusters.',
      },
      body: {
        type: 'string',
        description: 'The identity role text.',
      },
    },
    required: ['op'],
  },
}

const ROUTINE_TOOL: ToolSpec = {
  name: 'routine',
  description: [
    'Manage your own routines on this device: each fires silently as a [wake:routine <id>] message. Only notify_user delivers a final report.',
    '`list` shows them, `create` adds one, `update` changes the given fields of one, `remove` deletes one.',
    'Times use this device’s local time zone. Create with exactly one of intervalMinutes, at or cron. On update, any of these replaces the whole schedule.',
    'Update window or days alone to keep the current schedule. Clear window with an empty string and days with an empty list.',
    'Keep the text a short trigger and put procedure details in a memory that the text names.',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['list', 'create', 'update', 'remove'] },
      id: { type: 'string', description: 'Routine id (8 hex characters); update and remove only.' },
      name: { type: 'string', description: 'Short routine name.' },
      text: { type: 'string', description: 'The trigger text the routine wakes you with.' },
      intervalMinutes: { type: 'integer', description: 'Minutes between runs (1 to 10080).' },
      window: { type: 'string', description: 'Interval only. HH:MM-HH:MM, aligned to the start, excluding the end.' },
      days: { type: 'array', items: { type: 'string' }, description: 'Weekdays (mon through sun) for intervalMinutes or at. With days alone, intervals align to midnight.' },
      at: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 24 }], description: 'One HH:MM time or up to 24 times.' },
      cron: { type: 'string', description: 'Five fields (minute hour day month weekday). No seconds or macros.' },
      state: { type: 'string', enum: ['active', 'paused'], description: 'New routines start active.' },
    },
    required: ['op'],
  },
}

const TOOL_SPECS: readonly ToolSpec[] = [MESSAGE_TOOL, AGENT_TOOL, MEMORY_TOOL, ROUTINE_TOOL, NOTIFY_USER_TOOL, channelEvidenceTool]

const RPC_TOOLS = {
  ticket_tree: 'ticket.tree',
  ticket_create: 'ticket.create', ticket_update: 'ticket.update', ticket_list: 'ticket.list',
  ticket_start: 'ticket.start', ticket_rework: 'ticket.rework', ticket_ac_mark: 'ticket.ac.mark',
  ticket_show: 'ticket.get', ticket_changes: 'ticket.changes', ticket_diff: 'ticket.diff', ticket_attachments_list: 'ticket.attachments.list', ticket_attachments_view: 'ticket.attachments.view', ticket_chat_read: 'ticket.chat.list',
  ticket_deliver: 'ticket.deliver', ticket_reopen: 'ticket.reopen',
  ticket_comment: 'ticket.comment', ticket_close: 'ticket.close', ticket_link: 'ticket.link', ticket_unlink: 'ticket.unlink', ticket_spec: 'ticket.spec',
  project_list: 'project.list', project_describe: 'project.describe', project_status: 'project.status', project_diff: 'project.diff', project_worktree_list: 'project.worktree.list',
  pipeline_list: 'pipeline.list', pipeline_logs: 'pipeline.logs', pipeline_run: 'pipeline.trigger',
  workspace_vcs_status: 'workspace.vcs.status', workspace_vcs_diff: 'workspace.vcs.diff',
  workspace_vcs_commit: 'workspace.vcs.commit', workspace_vcs_push: 'workspace.vcs.push', workspace_vcs_pull: 'workspace.vcs.pull',
} satisfies Record<string, WrenyardMethod>

const rpcSpecs = Object.entries(RPC_TOOLS).map(([name, method]) => rpcToolSpec(name, method))

export function rpcToolSpec(name: string, method: WrenyardMethod): ToolSpec {
  const schema = methodRegistry[method]
  const params = schema.params as { properties: Record<string, unknown>; required?: string[] }
  const bound = new Set(['author', 'authorKind', 'authorId', 'actor', 'reporter', 'workspace', 'rootProject', 'external_source', 'entry'])
  if (method === 'ticket.tree') bound.delete('rootProject')
  if (method === 'ticket.syncPlanned') bound.add('questions')
  // A person's own words are not a Bot's to write, and a Bot never asks for or closes an enrichment round itself.
  if (method === 'ticket.create' || method === 'ticket.update') bound.add('human_input')
  if (method === 'ticket.create' || method === 'ticket.update') bound.add('supersedes')
  if (method === 'ticket.create') bound.add('enrich')
  if (method === 'ticket.update') bound.add('enrichment_done')
  let description = name === 'ticket_create'
    ? `Create a ticket. A Bot creating a Story must provide complete story_fields with 用户价值描述 and Given / When / Then acceptance criteria. Do not send human_input because the system binds the triggering human message. Omit status to start a Task, Bug or Subtask in todo for automatic router pickup, or to start a Story or Epic in backlog. Use blocked to pause execution work. Omit project for an unbound ticket. Supply a registered project name only when it applies.\n\n${TICKET_AUTHORING_TEMPLATE}`
    : name === 'ticket_tree' ? 'Start here for branch progress. Use type=["story","epic"] and scope=workspace for closure candidates. Default todo/in_progress/blocked, depth 2 (roots at 0). Use status for backlog/done/cancelled or includeArchived for all. Progress and open_descendant_count include filtered and folded descendants. Focus with rootKey or project.'
    : name === 'ticket_list' ? 'Page through lightweight ticket rows, including closed tickets unless filtered. Default 50, byte bounded. Continue with offset=nextOffset. Use ticket_tree for branch analysis.'
    : name === 'ticket_show' ? 'Inspect one ticket, runtime, acceptance and recent comments. Use include for history, sessions, meta, full comments or other details.'
    : name === 'ticket_changes' ? 'Inspect changed files and commits for a ticket.'
    : name === 'ticket_diff' ? 'Read patches for a ticket, optionally limited to paths or a commit.'
    : name === 'ticket_chat_read' ? 'Read the latest 10 discussion messages. Pass before to page backwards.'
    : name === 'project_list' ? 'Page through projects (50 by default). Use project_describe for configuration.'
    : name === 'pipeline_list' ? 'List automation pipelines in your authorized project scope, including enabled state and latest run summary (runId, status, finishedAt).'
    : name === 'pipeline_logs' ? 'Read redacted log output for a pipeline run in your authorized project scope. Pass runId and project (and optionally pipelineId, tailLines, offset, limit).'
    : name === 'pipeline_run' ? 'Trigger a rerun of an authorized project automation pipeline, reusing existing concurrency guards and pre-execution review gates. Provide project, pipelineId and a clear reason.'
    : name === 'ticket_update' ? 'Update a ticket. Follow the ticket_create template for title and description. Only a human can edit Epic intent. You may change the title, story_fields and spec test definitions of a backlog Story in any authorized project. Before changing a Story, ask the user about each change as 「原：…」→「改：…」 with the reason and wait for agreement. Send story_fields for a Story, never description. A Story in in_progress, done or cancelled cannot be modified: create a new Story and ask the user to set supersedes to the old one. Never rewrite a person’s own words (human_input); writing description completes a pending enrichment round.'
    : name === 'ticket_start' ? 'Start a backlog Story to trigger planning, or resume a blocked ticket.'
    : name === 'ticket_deliver' ? 'Merge all commits on a clean Task, Bug or Subtask worktree. Repeat to retry. Deliver directly even with missing evidence. Pending and failed ACs become skipped only on successful merge. In authorized projects you may set ignore_checks to bypass spec tests and CI.'
    : name === 'ticket_rework' ? 'Queue a new Worker round with concrete changes for an open execution ticket and reset its round budget.'
    : name === 'ticket_close' ? 'Cancel execution work without merging and release its resources. Complete or cancel a Story. Epics require human confirmation.'
    : name === 'ticket_reopen' ? 'Reopen closed execution work to todo or an Epic to in_progress or backlog. Stories cannot reopen.'
    : name === 'ticket_ac_mark' ? 'Mark one acceptance criterion of an execution ticket or in_progress Story in any authorized project. Mark a Story criterion passed only when every non-cancelled linked execution ticket is done and the evidence proves the expected result. Always give a concise verification note.'
    : name === 'ticket_comment' ? 'Leave a conclusion that needs to stay on the ticket or answer a user comment there. Give the result and any next action in one to three lines.'
    : name === 'ticket_attachments_list' ? 'List ticket evidence, uploads and specifications with file ids and AC bindings.'
    : name === 'ticket_attachments_view' ? 'View a ticket image or recording by id or evidence URI. For video choose frame (1-8) or atSeconds, never both.'
    : name === 'intent_sync_plan' ? 'Submit a complete plan for one Story. Cite covering ticket keys in summary. Use local ref names or existing ticket keys in blocked_by.'
    : schema.description ?? name.replaceAll('_', ' ')
  const properties = Object.fromEntries(Object.entries(params.properties ?? {}).filter(([key]) => !bound.has(key)))
  if (isReadonlyTool(method)) {
    if (method.startsWith('project.')) {
      properties.env = { type: 'string', minLength: 1, description: 'Target device name or nodeId. Defaults to this device.' }
      description += ' Set env to query another device directly.'
    } else {
      description += ' Automatically routes to the device that owns the ticket.'
    }
  }
  // Retired statuses stay accepted from older callers but are not offered to a Bot.
  if (method === 'ticket.list') properties.status = { type: 'array', items: { type: 'string', enum: TICKET_STATUSES } }
  if (readOptions[method]) Object.assign(properties, readOptions[method], { resultCursor })
  return { name, description,
    parameters: { ...params, properties,
      required: (params.required ?? []).filter(key => !bound.has(key)) },
  }
}

function ticketScopeRequired(method: WrenyardMethod): boolean {
  return method.startsWith('ticket.') && !['ticket.list', 'ticket.tree', 'ticket.get'].includes(method)
}

export const WORKSPACE_FILES_LIST: ToolSpec = {
  name: 'workspace_files_list',
  description: 'List authorized workspace-relative file paths for read, edit and write. Optionally filter by kind.',
  parameters: { type: 'object', additionalProperties: false, properties: {
    kind: { type: 'string', enum: ['project', 'instructions', 'docs'] },
  } },
}

/** The same permissions gate declaration and execution. */
export function agentToolSpecs(permissions: readonly BotPermission[], project?: { allProjects: boolean }): BotTool[] {
  const tools: BotTool[] = [...TOOL_SPECS, ...rpcSpecs].filter(spec => {
    if (!project && spec.name.startsWith('pipeline_')) return false
    if (project && !project.allProjects && spec.name.startsWith('workspace_vcs_')) return false
    const permission = toolPermission(spec.name)
    return permission === undefined || permissions.includes(permission)
  })
  tools.push(WORKSPACE_FILES_LIST)
  for (const name of NATIVE_FILE_TOOLS) tools.push({ name, native: true })
  return tools
}

/** A project is in scope when it equals a grant or lies below one; malformed IDs never match. */
export function projectAllowed(access: BotProjects, project: unknown): boolean {
  if (access === '*') return true
  if (typeof project !== 'string' || project === '') return false
  if (project.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) return false
  return [...access].some(grant => project === grant || project.startsWith(`${grant}/`))
}

function checkTicket(access: BotProjects, ticket: TicketView): void {
  if (!projectAllowed(access, ticket.project)) throw new Error(`Ticket ${ticket.key} does not exist.`)
}

/**
 * Hide out-of-scope ticket keys in free text. Only a whole key under a prefix the board uses is a ticket, so UUIDs,
 * message IDs, paths and hashes that merely look key-shaped pass unchanged.
 */
export function ticketKeyRedactor(prefixes: Iterable<string>, visible: (key: string) => boolean): (text: string) => string {
  const used = [...new Set(prefixes)].filter(prefix => /^[A-Z][A-Z0-9]{1,9}$/.test(prefix))
  if (used.length === 0) return text => text
  const token = new RegExp(`\\b(?:${used.join('|')})-[1-9]\\d*\\b`, 'g')
  return text => text.replace(token, key => visible(key) ? key : '[hidden]')
}

/** A key may leave the daemon only when it names an existing in-scope ticket; other tickets' keys, existing or not, are hidden alike. */
export function ticketRedactor(board: TicketBoard, projects: ReadonlySet<string>) {
  const visible = (key: string) => projectAllowed(projects, board.ticketProject(key))
  return { visible, redact: ticketKeyRedactor(board.ticketPrefixes(), visible) }
}

/** Resolve links against the board, even when a list query omits the linked ticket. */
export function scopedTicketJson(board: TicketBoard, projects: ReadonlySet<string>, result: unknown): string {
  const { visible, redact } = ticketRedactor(board, projects)
  return JSON.stringify(result, (field, raw) => {
    const value = botTicketField(field, raw)
    if (Array.isArray(value)) {
      if (['children', 'story_tasks'].includes(field)) return value.filter(child => visible(child.key))
      // Ticket detail and AC responses also embed the files collected from execution tickets.
      if (field === 'files' || field === 'evidence' || field === 'attachments') return value.filter(item => {
        if (typeof item?.uri !== 'string' || !item.uri.startsWith('state://evidence/')) return true
        const owner = /^state:\/\/evidence\/([^/]+)\//.exec(item.uri)?.[1]
        return !!owner && visible(owner) && (!item.ticket_key || item.ticket_key === owner)
      })
      if (['blocks', 'blocked_by', 'stories', 'tasks', 'covered', 'created_tasks', 'covered_tasks'].includes(field)) return value.filter(visible)
    }
    if (field === 'plans' && isPlainObject(value)) return Object.fromEntries(Object.entries(value).filter(([key]) => visible(key)))
    if (typeof value !== 'string') return value
    if ((field === 'parent' || field === 'base_parent') && !visible(value)) return null
    if (field === 'story_key' && !visible(value)) return undefined
    // Link history and planner summaries also contain ticket keys in prose.
    return redact(value)
  })
}

function unknownProject(project: unknown): Error {
  return new Error(`Project '${String(project)}' is not registered`)
}

function forbiddenPipelineProject(project: unknown): Error {
  return new Error(`Project '${String(project)}' is outside this Bot's authorized project scope.`)
}

function redactPipelineReview(verdict: PipelineReviewVerdict | undefined): PipelineReviewVerdict | undefined {
  if (!verdict) return undefined
  return {
    ...verdict,
    summary: redactDiagnosticText(verdict.summary),
    findings: verdict.findings.map(finding => ({
      ...finding,
      summary: redactDiagnosticText(finding.summary),
    })),
  }
}

type BotPipelineRunSummary = Omit<PipelineRunSummary, 'logPath'>

function redactPipelineRun(run: PipelineRunSummary): BotPipelineRunSummary {
  const { logPath: _logPath, ...rest } = run
  const review = redactPipelineReview(rest.review)
  return {
    ...rest,
    pipelineName: redactDiagnosticText(rest.pipelineName),
    triggerReason: redactDiagnosticText(rest.triggerReason),
    ...(rest.error !== undefined ? { error: redactDiagnosticText(rest.error) } : {}),
    ...(review !== undefined ? { review } : {}),
  }
}

type BotPipelineSummary = Omit<PipelineSummary, 'config' | 'lastRun'> & {
  config: Omit<PipelineConfig, 'command'>
  lastRun?: BotPipelineRunSummary
}

function redactPipelineSummary(summary: PipelineSummary): BotPipelineSummary {
  const { command: _command, ...config } = summary.config
  return {
    ...summary,
    config: {
      ...config,
      name: redactDiagnosticText(config.name),
    },
    ...(summary.lastRun ? { lastRun: redactPipelineRun(summary.lastRun) } : {}),
  }
}

/**
 * Build the tool executor over the daemon services. The returned function maps
 * one model tool call onto one `done` payload or one `failed` message and never
 * throws.
 */
export function createAgentToolRunner(deps: ReadonlyToolDevices & { rpc: Pick<RpcRouter, 'invoke'> }): (
  call: { id?: string; name: string; arguments: string; acceptsImages?: boolean },
  ctx: AgentToolContext,
) => Promise<ToolOutcome | TicketResults['ticket.attachments.view']> {
  return async (call, ctx) => {
    // Set once a scoped Bot calls a ticket tool: every failure it reports then hides keys the way results do.
    let redactFailure: ((text: string) => Promise<string>) | undefined
    try {
      const rpcSpec = rpcSpecs.find(tool => tool.name === call.name)
      const spec = rpcSpec ?? TOOL_SPECS.find(tool => tool.name === call.name)
      if (spec === undefined) return failed(`unknown tool: ${call.name}`)
      const args = parseArguments(call.arguments)
      // An argument the tool does not declare is refused, never silently
      // ignored, so a stale instruction surfaces at once.
      const declared = (spec.parameters as { properties?: Record<string, unknown> }).properties ?? {}
      const unknown = Object.keys(args).filter(key => !Object.hasOwn(declared, key))
      if (unknown.length > 0) return failed(`unknown argument: ${unknown.join(', ')}`)
      const permission = toolPermission(call.name)
      if (permission && !(await ctx.currentPermissions()).includes(permission)) {
        return failed(`Permission disabled: ${permission}`)
      }
      if (rpcSpec) {
        const method = RPC_TOOLS[call.name as keyof typeof RPC_TOOLS]
        const access = await ctx.currentProjectScope()
        const allowedProjects = access === '*' ? undefined : access
        if (allowedProjects && method.startsWith('ticket.')) {
          redactFailure = async text => TicketBoard.read(ctx.workspaceRoot, board => ticketRedactor(board, allowedProjects).redact(text))
        }
        if (allowedProjects && method.startsWith('workspace.vcs.')) return failed('Workspace version control requires access to all projects.')
        if (method === 'ticket.create' && allowedProjects && args.project == null) return failed('project is required for a Bot with a project scope.')
        if (method === 'ticket.create' && allowedProjects && isPlainObject(args.pipeline_failure)) {
          const parsed = typeof args.pipeline_failure.pipelineKey === 'string' ? parsePipelineKey(args.pipeline_failure.pipelineKey) : null
          if (parsed && !projectAllowed(access, parsed.project)) throw forbiddenPipelineProject(parsed.project)
        }
        // A scoped Bot names exactly a registered project: an unregistered ID below a grant would otherwise reach the board, whose error lists every project.
        if (method === 'project.diff' || method === 'project.worktree.list') requireString(args, 'project', 'A project is required.')
        const scopedProject = allowedProjects && (method === 'ticket.create' || method === 'project.describe')
        const namedProject = isReadonlyTool(method) && method.startsWith('project.') && (method !== 'project.status' || args.project !== undefined)
        if ((scopedProject || namedProject) && (!projectAllowed(access, args.project) || !discoverProjects(ctx.workspaceRoot, true).has(args.project as string))) {
          throw unknownProject(args.project)
        }
        if (method === 'pipeline.list' && args.project !== undefined) {
          const project = requireString(args, 'project', 'project must be a nonempty string.')
          if (!projectAllowed(access, project)) throw forbiddenPipelineProject(project)
        }
        if (method === 'pipeline.trigger') {
          const project = requireString(args, 'project', 'A project is required.')
          requireString(args, 'pipelineId', 'A pipelineId is required.')
          if (!projectAllowed(access, project)) throw forbiddenPipelineProject(project)
        }
        if (method === 'pipeline.logs') {
          const runId = requireString(args, 'runId', 'runId is required.')
          if (args.project !== undefined) {
            const project = requireString(args, 'project', 'project must be a nonempty string.')
            if (!projectAllowed(access, project)) throw forbiddenPipelineProject(project)
          } else if (allowedProjects) {
            let resolvedProject: string | undefined
            let resolvedPipelineId: string | undefined
            try {
              const listed = await deps.rpc.invoke('pipeline.list', { includeDisabled: true }) as PipelineListResult
              const matched = listed.pipelines.find(summary => summary.lastRun?.runId === runId)
              if (matched) {
                if (!projectAllowed(access, matched.project)) throw forbiddenPipelineProject(matched.project)
                resolvedProject = matched.project
                resolvedPipelineId = matched.config.id
              }
            } catch (error) {
              if (error instanceof Error && error.message.includes('authorized project scope')) throw error
            }
            if (!resolvedProject) {
              try {
                const recent = await deps.rpc.invoke('pipeline.runs', { limit: 200 }) as PipelineRunsResult
                const matchedRun = recent.runs.find(run => run.runId === runId)
                if (matchedRun) {
                  if (!projectAllowed(access, matchedRun.project)) throw forbiddenPipelineProject(matchedRun.project)
                  resolvedProject = matchedRun.project
                  resolvedPipelineId = matchedRun.pipelineId
                }
              } catch (error) {
                if (error instanceof Error && error.message.includes('authorized project scope')) throw error
              }
            }
            if (!resolvedProject) throw new Error('project is required when reading pipeline logs for a scoped Bot.')
            args.project = resolvedProject
            if (args.pipelineId === undefined && resolvedPipelineId) args.pipelineId = resolvedPipelineId
          }
        }
        const invokeContext = { relayHops: (ctx.relayHops ?? 0) + 1, wakeSource: ctx.wakeSource, enrichment: ctx.enrichment,
          channelHumanInput: ctx.channelHumanInput, actor: `bot:${ctx.botId}`, signal: ctx.signal, allProjects: access === '*',
          allowedProjects: allowedProjects && ((project: string) => projectAllowed(allowedProjects, project)) }
        let remote: ReturnType<typeof remoteReadonlyInvoker>
        if (isReadonlyTool(method)) {
          if (method.startsWith('ticket.')) {
            const key = requireString(args, 'key', 'A ticket key is required.')
            const ticket = await deps.rpc.invoke('ticket.get', { key, scope: 'workspace' }, invokeContext) as TicketResults['ticket.get']
            checkTicket(access, ticket)
            if (ticket.env) remote = remoteReadonlyInvoker(deps, method, ticket.env)
            // A Story can collect evidence owned by tickets outside the caller's grants.
            if (remote && allowedProjects && method === 'ticket.attachments.view' && ticket.type === 'story' &&
                !ticket.files.some(file => file.id === args.id || file.uri === args.id)) {
              throw new Error('Select an attachment visible on this ticket.')
            }
          } else if (args.env !== undefined) {
            const env = requireString(args, 'env', 'env must be a nonempty device name or nodeId.').trim()
            delete args.env
            remote = remoteReadonlyInvoker(deps, method, env)
          }
        } else if (ticketScopeRequired(method) || method === 'ticket.list' && allowedProjects) {
          // Dependency edits update both tickets, including links supplied on creation.
          const references = [args.key, args.parent, args.blocks, args.blocked_by].flat()
          for (const key of new Set(references)) {
            if (typeof key !== 'string') continue
            const ticket = await deps.rpc.invoke('ticket.get', { key }) as TicketView
            checkTicket(access, ticket)
          }
        }
        if (method === 'ticket.create') {
          args.reporter = `bot:${ctx.botId}`
          if (ctx.channel && args.sourceChannelId === undefined) {
            args.sourceChannelId = ctx.channel.channelId
            args.sourceThreadId ??= ctx.channel.threadRootId ?? ctx.channel.messageId
          }
        }
        const { params } = methodRegistry[method]
        if (typeof params === 'object' && Object.hasOwn(params.properties ?? {}, 'actor')) args.actor = `bot:${ctx.botId}`
        if (method === 'ticket.comment') args.author = `bot:${ctx.botId}`
        if (method === 'ticket.attachments.view') {
          const acceptsImages = !!call.acceptsImages
          const blocks = remote ? await remote({ ...args, acceptsImages }) : await deps.rpc.invoke(method, args, { ...invokeContext, acceptsImages })
          return blocks as TicketResults['ticket.attachments.view']
        }
        const invoke = async (params: Record<string, unknown>) => {
          const result = remote ? await remote(params) : await deps.rpc.invoke(method, params, invokeContext)
          if (method === 'ticket.get') checkTicket(access, result as TicketView)
          if (method === 'pipeline.list') {
            const listed = result as PipelineListResult
            return {
              pipelines: listed.pipelines
                .filter(summary => projectAllowed(access, summary.project))
                .map(redactPipelineSummary),
            }
          }
          if (method === 'pipeline.logs') {
            const logs = result as PipelineLogsResult
            const review = redactPipelineReview(logs.review)
            return {
              // Complete log lines are already redacted before pagination on both local and
              // Mesh-forwarded reads; do not re-redact paginated slices or byte offsets and
              // requested limits can diverge (e.g. expanding `token=[` to `token=[REDACTED]`).
              ...logs,
              ...(review !== undefined ? { review } : {}),
            }
          }
          if (method === 'pipeline.trigger') {
            const triggered = result as PipelineTriggerResult
            return { ...triggered, run: redactPipelineRun(triggered.run) }
          }
          return result
        }
        const output = readOptions[method] ? await botRead(method, args, ctx.workspaceRoot, invoke, invokeContext.allowedProjects) : await invoke(args)
        const json = allowedProjects && method.startsWith('ticket.')
          ? await TicketBoard.read(ctx.workspaceRoot, board => scopedTicketJson(board, allowedProjects, output))
          : JSON.stringify(output, method.startsWith('ticket.') ? botTicketField : undefined)
        return { status: 'done', result: boundedText(json, readOptions[method] ? args.resultCursor : null) }
      }
      switch (call.name) {
        case 'agent':
          return await runAgentTool(args, call.id, ctx)
        case 'notify_user': {
          if (!ctx.notifyUser) return failed('User alerts are unavailable here.')
          const alert = readAlert(args)
          if (!alert) return failed('Provide a one-line title (1–60 characters), summary (1–500), valid severity and optional ticket key.')
          if (alert.ticketKey) {
            const ticket = await deps.rpc.invoke('ticket.get', { key: alert.ticketKey }) as TicketView
            checkTicket(await ctx.currentProjectScope(), ticket)
          }
          await ctx.notifyUser(alert)
          return done({ queued: true })
        }
        case 'message': {
          const trigger = messageTrigger(args, await ctx.messageScope(), { runId: ctx.runId, callId: call.id })
          const delivered = await ctx.message(trigger, call.id)
          return done(delivered ?? { id: trigger.id })
        }
        case 'memory':
          return await runMemoryTool(args, ctx)
        case 'routine':
          return await runRoutineTool(args, ctx)
        default:
          return failed(`unknown tool: ${call.name}`)
      }
    } catch (error) {
      return failed(redactFailure ? await redactFailure(errorText(error)) : errorText(error))
    }
  }
}

// ─── Shared helpers ────────────────────────────────────────────────────────

function done(payload: unknown): ToolOutcome {
  return { status: 'done', result: JSON.stringify(payload) }
}

function failed(message: string): ToolOutcome {
  return { status: 'failed', result: boundedText(message, null) }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Parse one call's raw arguments; malformed JSON and a non-object payload fail. */
function parseArguments(raw: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.trim() === '' ? '{}' : raw)
  } catch {
    throw new Error('arguments must be valid JSON')
  }
  if (!isPlainObject(parsed)) throw new Error('arguments must be a JSON object')
  return parsed
}

function requireString(args: Record<string, unknown>, key: string, message: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(message)
  return value
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} must be a nonempty string`)
  return value
}

async function runAgentTool(args: Record<string, unknown>, callId: string | undefined, ctx: AgentToolContext): Promise<ToolOutcome> {
  switch (args.op) {
    case 'start': {
      if (!callId) return failed('Missing background task call ID.')
      const task = requireString(args, 'task', 'start requires a task description')
      const access = await ctx.currentProjectScope()
      const project = optionalString(args, 'project')
      if (access !== '*' && project === undefined) return failed('project is required for a Bot with a project scope.')
      if (project !== undefined && (!projectAllowed(access, project) || access !== '*' && !discoverProjects(ctx.workspaceRoot, true).has(project))) {
        throw unknownProject(project)
      }
      return done(await ctx.startTask(callId, task, project, optionalString(args, 'node')))
    }
    case 'list':
      return done(await ctx.listTasks())
    case 'cancel':
      return done(await ctx.cancelTask(requireString(args, 'taskId', 'cancel requires taskId')))
    default:
      return failed(`unsupported agent op: ${String(args.op)}`)
  }
}

// ─── memory tool ───────────────────────────────────────────────────────────

/**
 * The memory store of one bot. The shared writer owns containment, symlink
 * refusal, atomic writes, the exact-previous-body guard and the index; its
 * `memory` directory name is what places the files inside this bot definition.
 * Every name is kebab-case, so it can never traverse or overwrite bot.json or
 * IDENTITY.md.
 */
function memoryOf(ctx: AgentToolContext): WorkspaceMemoryPort {
  return createWorkspaceMemory(ctx.directory, 'memory')
}

async function runMemoryTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<ToolOutcome> {
  if (basename(ctx.directory) !== ctx.botId || !await botDirectoryExists(ctx.directory)) throw new Error('Bot unavailable.')
  switch (args.op) {
    case 'list':
      if (args.name !== undefined) throw new Error('list does not accept a name')
      return done(await memoryOf(ctx).list())
    case 'read':
      return done(await memoryOf(ctx).read(requireString(args, 'name', 'read requires name')))
    case 'save': {
      const name = requireString(args, 'name', 'save requires name')
      const description = requireString(args, 'description', 'save requires description')
      const type = requireString(args, 'type', 'save requires type')
      const content = requireString(args, 'content', 'save requires content')
      const previous = optionalString(args, 'previous')
      await memoryOf(ctx).save(
        { name, description, type, content, ...(previous === undefined ? {} : { previous }) },
        async () => {},
      )
      return done({ name })
    }
    case 'update': {
      const name = requireString(args, 'name', 'update requires name')
      const description = requireString(args, 'description', 'update requires description')
      const type = requireString(args, 'type', 'update requires type')
      const content = requireString(args, 'content', 'update requires content')
      const previous = optionalString(args, 'previous')
      const memory = memoryOf(ctx)
      // An update only rewrites a memory that already exists, and only when its
      // exact current body was supplied, so a blind write cannot drop content.
      if (!(await memory.list()).some(entry => entry.name === name)) {
        throw new Error(`memory ${name} does not exist; use save to create it`)
      }
      if (previous === undefined) throw new Error('update requires previous, the exact current body')
      await memory.save({ name, description, type, content, previous }, async () => {})
      return done({ name })
    }
    case 'remove': {
      const name = requireString(args, 'name', 'remove requires name')
      const previous = optionalString(args, 'previous')
      await memoryOf(ctx).remove(
        { name, ...(previous === undefined ? {} : { previous }) },
        async () => {},
      )
      return done({ name })
    }
    case 'identity':
      return await runIdentityTool(args, ctx)
    default:
      return failed(`unsupported memory op: ${String(args.op)}`)
  }
}

type RoutineRead = NonNullable<Awaited<ReturnType<typeof readRoutines>>>

/** Resolve one routine id against the latest directory read. */
function requireRoutineId(id: string, read: RoutineRead | undefined): RoutineDefinition {
  const routine = read?.routines.find(candidate => candidate.id === id)
  if (routine !== undefined) return routine
  if (read?.invalidIds.includes(id) === true) {
    const warning = read.errors.find(message => message.startsWith(`routine ${id}.md:`))
    throw new Error(warning ?? `routine ${id}.md exists but is invalid`)
  }
  throw new Error(`routine ${id} does not exist`)
}

/**
 * The bot's own routines on this device. Each change writes or removes one
 * routine file; the scheduler picks it up on the next poll.
 */
async function runRoutineTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<ToolOutcome> {
  if (basename(dirname(ctx.routinesDir)) !== ctx.botId || basename(ctx.routinesDir) !== 'routines') throw new Error('Invalid Bot routines directory')
  if (args.op === 'update' || args.op === 'remove') {
    if (typeof args.id !== 'string' || !ROUTINE_ID_PATTERN.test(args.id)) throw new Error('routine id must be 8 lowercase hex characters')
  } else if (args.id !== undefined) {
    throw new Error('Only update and remove accept a routine id')
  }
  if (typeof args.name === 'string') validateDisplayName(args.name)
  const read = await readRoutines(ctx.routinesDir)
  if (read?.signature === 'invalid') throw new Error(read.errors[0])
  const existing = read?.routines ?? []
  switch (args.op) {
    case 'list':
      return done(existing)
    case 'create':
    case 'update':
      return done(await writeOwnRoutine(args, read, ctx))
    case 'remove': {
      const id = requireString(args, 'id', 'remove requires id')
      requireRoutineId(id, read)
      await removeRoutine(ctx.routinesDir, id)
      return done({ removed: id })
    }
    default:
      return failed(`unsupported routine op: ${String(args.op)}`)
  }
}

/** Create a routine, or change the given fields of an existing one. */
async function writeOwnRoutine(
  args: Record<string, unknown>,
  read: RoutineRead | undefined,
  ctx: AgentToolContext,
): Promise<RoutineDefinition> {
  const existing = read?.routines ?? []
  const id = args.op === 'update' ? requireString(args, 'id', 'update requires id') : undefined
  const name = optionalString(args, 'name')
  const prompt = optionalString(args, 'text')
  const state = optionalString(args, 'state')
  if (state !== undefined && state !== 'active' && state !== 'paused') throw new Error('state must be active or paused')
  if (id === undefined) {
    if (prompt === undefined) throw new Error('create requires text')
    return await writeRoutine(ctx.routinesDir, {
      id: newRoutineId(existing.map(routine => routine.id)),
      ...(name === undefined ? {} : { name }),
      ...parseSchedule(args),
      state: state ?? 'active',
      prompt,
    })
  }
  const current = requireRoutineId(id, read)
  const updated: RoutineDefinition = {
    id: current.id,
    name: name ?? current.name,
    ...updatedSchedule(current, args),
    state: state ?? current.state,
    prompt: prompt ?? current.prompt,
  }
  return await writeRoutine(ctx.routinesDir, updated)
}

function validateDisplayName(name: string): void {
  if (/[/\\\0]|^[a-z]:|^\.{1,2}$/i.test(name.trim())) throw new Error('A name cannot be a path')
}

/**
 * Read IDENTITY.md, or atomically rewrite only the supplied fields. A bot that
 * still carries a lowercase `identity.md` is read there and migrated to
 * `IDENTITY.md` by the write. It writes nothing but the identity file and never
 * touches bot.json.
 */
async function runIdentityTool(args: Record<string, unknown>, ctx: AgentToolContext): Promise<ToolOutcome> {
  const name = await resolveIdentityFile(ctx.directory)
  const path = join(ctx.directory, name)
  const current = parseIdentity(await readDefinitionFile(ctx.directory, path, name))

  const hasName = args.name !== undefined
  const hasIcon = args.icon !== undefined
  const hasDescription = args.description !== undefined
  const hasBody = args.body !== undefined
  if (!hasName && !hasIcon && !hasDescription && !hasBody) {
    return done(current)
  }

  let identityName = current.name
  if (hasName) {
    if (typeof args.name !== 'string' || args.name.trim() === '' || /[\r\n\0]/u.test(args.name)) {
      throw new Error('identity name must be one nonempty line')
    }
    validateDisplayName(args.name)
    identityName = args.name.trim()
  }
  let icon = current.icon
  if (hasIcon) {
    if (typeof args.icon !== 'string') throw new Error('identity icon must be a string')
    icon = args.icon.trim() === '' ? undefined : args.icon.trim()
  }
  let description = current.description
  if (hasDescription) {
    if (typeof args.description !== 'string' || /[\r\n\0]/u.test(args.description)) {
      throw new Error('identity description must be one line')
    }
    description = args.description.trim() === '' ? undefined : args.description.trim()
  }
  const body = hasBody
    ? (typeof args.body === 'string' ? args.body.trim() : '')
    : current.body
  const next: BotAgentIdentity = {
    name: identityName,
    ...(icon === undefined ? {} : { icon }),
    ...(current.avatar === undefined ? {} : { avatar: current.avatar }),
    ...(description === undefined ? {} : { description }),
    body,
  }
  const text = formatIdentity(next)
  // Re-parse what is about to be written so the same validation the loader
  // applies also guards the write.
  const validated = parseIdentity(text)
  await writeIdentityFile(ctx.directory, text)
  ctx.refreshIdentity(validated)
  return done(validated)
}
