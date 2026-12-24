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
import { toolPermission } from './tool-loading.mts'
import { MESSAGE_TOOL, messageTrigger, parseAttachmentPaths, type MessageScope, type MessageTrigger } from './message-trigger.mts'
import { TICKET_AUTHORING_TEMPLATE } from '@wrenyard/protocol/workspace'
import { DECISION_MAX_OPTIONS, DECISION_MIN_OPTIONS, DECISION_OPTION_LABEL_MAX_LENGTH, DECISION_PROMPT_MAX_LENGTH, DECISION_STALE, DECISION_SUMMARY_MAX_LENGTH, rootProjectOf, type ChannelRecord, type DecisionOption, type TicketCardPayload } from '@wrenyard/protocol/channel'
import { MAX_TICKET_ATTACHMENTS_PER_UPLOAD, TICKET_STATUSES } from '@wrenyard/protocol/common'
import { methodRegistry, type WrenyardMethod } from '../../../protocol/registry.mts'
import { richCardPayloadSchema } from '../../../protocol/methods/channel.mts'
import { TicketBoard } from '../../../core/ticket/store.mts'
import { discoverProjects } from '../../../core/project/loader.mts'
import type { TicketView } from '../../../core/ticket/types.mts'
import type { EnrichmentRequest } from '../../../core/ticket/enrichment.mts'
import { evidenceViewTool } from '../../../core/router/evidence-view.mts'
import type { BotPermission } from '@wrenyard/protocol/agent'
import type { RpcRouter } from '../../../server/rpc-router.mts'
import type { ProjectListResult } from '../../../protocol/methods/project.mts'
import { basename, dirname, join } from 'node:path'
import { botDirectoryExists } from './bot-files.mts'
import { createWorkspaceMemory, type WorkspaceMemoryPort } from '../workspace-memory.mts'
import { parseMarkdownFrontmatter } from '../../../core/workspace/frontmatter.mts'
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
  listTasks(): unknown[]
  cancelTask(taskId: string): Promise<{ cancelled: boolean }>
  /** Who this turn sends as and what it may address; a refused address reports these targets. */
  messageScope(): MessageScope | Promise<MessageScope>
  notifyUser?(alert: UserAlert): Promise<void>
  /** Ask the person in the project channel; only the Bot of a root project channel offers this. */
  askQuestion?(question: UserQuestion, callId?: string): Promise<{ messageId: string; threadRootId: string }>
  /** Deliver an addressed message with this turn's sender authority. */
  message(trigger: MessageTrigger): void | Promise<void>
  /** Read local files into the conversation for this turn's final reply; only an external conversation offers this. */
  replyFiles?(paths: string[]): Promise<{ name: string; bytes: number }[]>
  /** Capture board ticket cards for this turn's final reply; only an inherited external conversation offers this. */
  replyTickets?(keys: string[]): Promise<TicketCardPayload[]>
}

/** What one tool call returns: a JSON payload, or the failure text. */
type ToolOutcome = { status: 'done' | 'failed'; result: string }

const AGENT_TOOL: ToolSpec = {
  name: 'agent',
  description: 'Delegate code research, local diagnostics or verification to a one-shot background task. After start succeeds, tell the user what you will check and end your reply immediately. The conclusion arrives as a new wake in this conversation.',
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

const TOOL_SPECS: readonly ToolSpec[] = [MESSAGE_TOOL, AGENT_TOOL, MEMORY_TOOL, ROUTINE_TOOL, NOTIFY_USER_TOOL, evidenceViewTool]

/** Offered only in an external conversation: the files go out with the Bot's final reply there. */
export const REPLY_FILES_TOOL = {
  name: 'reply_files',
  description: 'Attach local files to your final reply in this conversation. Call it before you answer; images are sent as photos, videos as videos and anything else as files.',
  parameters: { type: 'object', properties: {
    paths: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: MAX_TICKET_ATTACHMENTS_PER_UPLOAD,
      description: 'Local files in the workspace, this project\'s ticket evidence directory, or the temporary output directory. Relative paths start at the workspace.' },
  }, required: ['paths'], additionalProperties: false },
} satisfies ToolSpec

/** Offered only in an inherited external conversation: board snapshots go out below its final reply. */
export const REPLY_TICKETS_TOOL = {
  name: 'reply_tickets',
  description: 'Attach one to five ticket cards to your final reply in this conversation. Call it before you answer. Every key must exist on the local board; an unknown key attaches nothing.',
  parameters: { type: 'object', properties: {
    keys: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 5,
      description: 'One to five existing ticket keys, in card order.' },
  }, required: ['keys'], additionalProperties: false },
} satisfies ToolSpec

export interface UserQuestion {
  prompt: string
  summary?: string
  options: DecisionOption[]
  ticketKey?: string
}

/** Offered only to the Bot of a root project channel, never in a silent routine. */
export const ASK_QUESTION_TOOL = {
  name: 'ask_question',
  description: 'Ask the user one question with 2–4 options and end your turn. The question appears in the current thread, or in the thread of ticketKey. Choosing an option or replying in the thread wakes you there with the answer. The choice changes nothing by itself: carry it out with your own tools. A new question replaces the open one in its thread.',
  parameters: { type: 'object', properties: {
    prompt: { type: 'string', minLength: 1, maxLength: DECISION_PROMPT_MAX_LENGTH, description: 'The question in one plain sentence that names the ticket, if any.' },
    summary: { type: 'string', maxLength: DECISION_SUMMARY_MAX_LENGTH, description: 'What the user needs to know to decide without opening the ticket. Omit when the question is enough.' },
    options: { type: 'array', minItems: DECISION_MIN_OPTIONS, maxItems: DECISION_MAX_OPTIONS, items: {
      type: 'object', additionalProperties: false, required: ['id', 'label'],
      properties: { id: { type: 'string', minLength: 1, description: `A short unique id other than "${DECISION_STALE}".` },
        label: { type: 'string', minLength: 1, maxLength: DECISION_OPTION_LABEL_MAX_LENGTH, description: 'Button text, best kept to 2–8 characters.' } },
    } },
    ticketKey: { type: 'string', minLength: 1, description: 'The open ticket of this project that the question is about.' },
  }, required: ['prompt', 'options'], additionalProperties: false },
} satisfies ToolSpec

function readQuestion(args: Record<string, unknown>): UserQuestion {
  const { options } = args
  if (!Array.isArray(options) || options.length < DECISION_MIN_OPTIONS || options.length > DECISION_MAX_OPTIONS) {
    throw new Error(`Offer ${DECISION_MIN_OPTIONS} to ${DECISION_MAX_OPTIONS} options.`)
  }
  const summary = optionalString(args, 'summary')?.trim()
  const ticketKey = optionalString(args, 'ticketKey')?.trim().toUpperCase()
  return { prompt: requireString(args, 'prompt', 'Supply the question as prompt.').trim(), ...(summary && { summary }),
    // The channel store checks the fields and lengths of each option.
    options: options as DecisionOption[], ...(ticketKey && { ticketKey }) }
}

const RPC_TOOLS = {
  ticket_tree: 'ticket.tree',
  ticket_create: 'ticket.create', ticket_update: 'ticket.update', ticket_list: 'ticket.list',
  ticket_retry_delivery: 'ticket.retryDelivery', ticket_reverify: 'ticket.retryDelivery',
  ticket_instruct: 'ticket.instruct', ticket_story_ac_mark: 'ticket.storyAc.mark',
  ticket_show: 'ticket.get', ticket_changes: 'ticket.changes', ticket_diff: 'ticket.diff', ticket_evidence: 'ticket.evidence', ticket_chat_read: 'ticket.chat.list',
  ticket_deliver: 'ticket.deliver', ticket_transition: 'ticket.transition', ticket_reopen: 'ticket.reopen',
  ticket_comment: 'ticket.comment', ticket_close: 'ticket.close', ticket_link: 'ticket.link', ticket_unlink: 'ticket.unlink', ticket_spec: 'ticket.spec',
  project_list: 'project.list', project_describe: 'project.describe', project_worktree_list: 'project.worktree.list',
  workspace_doc_list: 'workspace.doc.list', workspace_doc_read: 'workspace.doc.read', workspace_doc_create: 'workspace.doc.create', workspace_doc_update: 'workspace.doc.update',
  channel_post_card: 'channel.card.post', evidence_inspect: 'ticket.get',
  workspace_vcs_status: 'workspace.vcs.status', workspace_vcs_diff: 'workspace.vcs.diff',
  workspace_vcs_commit: 'workspace.vcs.commit', workspace_vcs_push: 'workspace.vcs.push', workspace_vcs_pull: 'workspace.vcs.pull',
} satisfies Record<string, WrenyardMethod>

/** Every card a Bot posts directly. A question goes through ask_question. */
const POSTABLE_CARD = { oneOf: richCardPayloadSchema.oneOf.filter(card => card.properties.kind.const !== 'decision') }

const rpcSpecs = Object.entries(RPC_TOOLS).map(([name, method]) => rpcToolSpec(name, method))

export function rpcToolSpec(name: string, method: WrenyardMethod): ToolSpec {
  const schema = methodRegistry[method]
  const params = schema.params as { properties: Record<string, unknown>; required?: string[] }
  const bound = new Set(['author', 'authorKind', 'authorId', 'actor', 'reporter', 'workspace', 'rootProject', 'external_source', 'entry'])
  if (method === 'ticket.syncPlanned') bound.add('questions')
  // A person's own words are not a Bot's to write, and a Bot never asks for or closes an enrichment round itself.
  if (method === 'ticket.create' || method === 'ticket.update') bound.add('human_input')
  if (method === 'ticket.create' || method === 'ticket.update') bound.add('supersedes')
  if (method === 'ticket.create') bound.add('enrich')
  if (method === 'ticket.update') bound.add('enrichment_done')
  if (method === 'ticket.instruct') for (const field of ['optionId', 'attachments', 'uploads']) bound.add(field)
  const description = name === 'ticket_create'
    ? `Create a ticket. A Bot creating a Story must provide complete story_fields with 用户价值描述 and Given / When / Then acceptance criteria. Do not send human_input because the system binds the triggering human message. Omit status to start a Task, Bug or Subtask in todo for automatic router pickup, or to start a Story or Epic in backlog. Use blocked to pause execution work. Omit project for an unbound ticket. Supply a registered project name only when it applies.\n\n${TICKET_AUTHORING_TEMPLATE}`
    : name === 'ticket_update' ? 'Update a ticket. Follow the ticket_create template for title and description. Only a human can edit Epic intent. The project channel Bot may change the title, story_fields and spec test definitions of a backlog Story in its own root project. Before changing a Story, ask the user about each change as 「原：…」→「改：…」 with the reason and wait for agreement. Send story_fields for a Story, never description. A Story in in_progress, done or cancelled cannot be modified: create a new Story and ask the user to set supersedes to the old one. Never rewrite a person’s own words (human_input); writing description completes a pending enrichment round.'
    : method === 'ticket.retryDelivery' ? 'Retry delivery of the existing candidate after correcting spec commands or resolving a transient failure. Rechecks outstanding gates without starting a Worker or spending a Worker round.'
    : name === 'ticket_instruct' ? 'Rule on an execution ticket of your root project as its project channel Bot. Use kind approve to deliver a verified candidate that waits for a decision. All delivery gates still apply, and a refused approval leaves the ticket unchanged. Use kind rework with the concrete changes in text to send it back and reset the Worker round budget, even after the budget is exhausted.'
    : name === 'ticket_story_ac_mark' ? 'Mark one acceptance criterion of an in_progress Story in your root project as its project channel Bot. Use passed only when every non-cancelled execution ticket linked to the criterion is done and the delivery summary and evidence prove its expected Then result. Always give a concise verification note.'
    : name === 'ticket_comment' ? 'Leave a conclusion that needs to stay on the ticket or answer a user comment there. Give the result and any next action in one to three lines.'
    : name === 'channel_post_card' ? 'Post one ticket, evidence, live-run or diff-tbd card to a channel. This tool cannot ask the user a question.'
    : name === 'evidence_inspect' ? 'Inspect recorded ticket acceptance artifacts and spec test evidence.'
    : name === 'intent_sync_plan' ? 'Submit a complete plan for one Story. Cite covering ticket keys in summary. Use local ref names or existing ticket keys in blocked_by.'
    : schema.description ?? name.replaceAll('_', ' ')
  const properties = Object.fromEntries(Object.entries(params.properties ?? {}).filter(([key]) => !bound.has(key)))
  if (method === 'ticket.instruct') properties.kind = { type: 'string', enum: ['approve', 'rework'] }
  // Retired statuses stay accepted from older callers but are not offered to a Bot.
  if (method === 'ticket.transition') properties.to = { type: 'string', enum: TICKET_STATUSES }
  if (method === 'ticket.list') properties.status = { type: 'array', items: { type: 'string', enum: TICKET_STATUSES } }
  if (name === 'channel_post_card') properties.card = POSTABLE_CARD
  return { name, description,
    parameters: { ...params, properties,
      required: [...(params.required ?? []).filter(key => !bound.has(key)), ...(name === 'ticket_story_ac_mark' ? ['note'] : [])] },
  }
}

function ticketMutation(method: WrenyardMethod): boolean {
  return method.startsWith('ticket.') && !['ticket.get', 'ticket.list', 'ticket.tree', 'ticket.changes', 'ticket.diff', 'ticket.evidence', 'ticket.chat.list'].includes(method)
}

function ticketScopeRequired(method: WrenyardMethod): boolean {
  return method.startsWith('ticket.') && !['ticket.create', 'ticket.list', 'ticket.tree'].includes(method)
}

/** The same permissions gate declaration and execution. */
export function agentToolSpecs(permissions: readonly BotPermission[]): ToolSpec[] {
  return [...TOOL_SPECS, ...rpcSpecs].filter(spec => {
    const permission = toolPermission(spec.name)
    return permission === undefined || permissions.includes(permission)
  })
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
function ticketRedactor(board: TicketBoard, projects: ReadonlySet<string>) {
  const visible = (key: string) => projectAllowed(projects, board.ticketProject(key))
  return { visible, redact: ticketKeyRedactor(board.ticketPrefixes(), visible) }
}

/** Resolve links against the board, even when a list query omits the linked ticket. */
function scopedTicketResult(root: string, projects: ReadonlySet<string>, result: unknown): Promise<ToolOutcome> {
  return TicketBoard.read(root, board => {
    const { visible, redact } = ticketRedactor(board, projects)
    const json = JSON.stringify(result, (field, value) => {
      if (Array.isArray(value)) {
        if (['children', 'story_tasks'].includes(field)) return value.filter(child => visible(child.key))
        if (['blocks', 'blocked_by', 'stories', 'tasks', 'covered', 'created_tasks', 'covered_tasks'].includes(field)) return value.filter(visible)
      }
      if (field === 'plans' && isPlainObject(value)) return Object.fromEntries(Object.entries(value).filter(([key]) => visible(key)))
      if (typeof value !== 'string') return value
      if ((field === 'parent' || field === 'base_parent') && !visible(value)) return null
      if (field === 'story_key' && !visible(value)) return undefined
      // Link history and planner summaries also contain ticket keys in prose.
      return redact(value)
    })
    return { status: 'done', result: json }
  })
}

function unknownProject(method: string, project: unknown): Error {
  return new Error(method.startsWith('workspace.doc.')
    ? `Project is not registered: ${String(project)}`
    : `Project '${String(project)}' is not registered`)
}

/**
 * Build the tool executor over the daemon services. The returned function maps
 * one model tool call onto one `done` payload or one `failed` message and never
 * throws.
 */
export function createAgentToolRunner(deps: { rpc: Pick<RpcRouter, 'invoke'> }): (
  call: { id?: string; name: string; arguments: string },
  ctx: AgentToolContext,
) => Promise<ToolOutcome> {
  return async (call, ctx) => {
    // Set once a scoped Bot calls a ticket tool: every failure it reports then hides keys the way results do.
    let redactFailure: ((text: string) => Promise<string>) | undefined
    try {
      const rpcSpec = rpcSpecs.find(tool => tool.name === call.name)
      const spec = rpcSpec ?? TOOL_SPECS.find(tool => tool.name === call.name) ??
        (call.name === ASK_QUESTION_TOOL.name ? ASK_QUESTION_TOOL : call.name === REPLY_FILES_TOOL.name ? REPLY_FILES_TOOL : call.name === REPLY_TICKETS_TOOL.name ? REPLY_TICKETS_TOOL : undefined)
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
        const mutation = ticketMutation(method)
        const access = await ctx.currentProjectScope()
        const allowedProjects = access === '*' ? undefined : access
        if (allowedProjects && method.startsWith('ticket.')) {
          redactFailure = async text => TicketBoard.read(ctx.workspaceRoot, board => ticketRedactor(board, allowedProjects).redact(text))
        }
        const channel = ctx.channel && mutation
          ? (await deps.rpc.invoke('channel.get', { channelId: ctx.channel.channelId }) as { channel: ChannelRecord }).channel : undefined
        let syncProject: string | undefined
        if (allowedProjects && method.startsWith('workspace.vcs.')) return failed('Workspace version control requires access to all projects.')
        if (method === 'ticket.create' && allowedProjects && args.project == null) return failed('project is required for a Bot with a project scope.')
        // A scoped Bot names exactly a registered project: an unregistered ID below a grant would otherwise reach the board, whose error lists every project.
        const registered = allowedProjects && (method === 'ticket.create' || method.startsWith('workspace.doc.') || method.startsWith('project.') && method !== 'project.list')
          ? discoverProjects(ctx.workspaceRoot, true) : undefined
        if (registered && (!projectAllowed(access, args.project) || !registered.has(args.project as string))) throw unknownProject(method, args.project)
        if (allowedProjects && method.startsWith('workspace.doc.') && typeof args.content === 'string' && !args.id) {
          // The document service keeps a scalar `projects` as one owner and a sequence as many; a write may not add an owner outside the scope.
          const declared = parseMarkdownFrontmatter(args.content).data.projects
          for (const id of Array.isArray(declared) ? declared : typeof declared === 'string' ? [declared] : []) {
            if (typeof id !== 'string' || !projectAllowed(access, id)) throw unknownProject(method, id)
          }
        }
        if (ticketScopeRequired(method) || mutation || method === 'ticket.list' && allowedProjects) {
          // Dependency edits update both tickets, including links supplied on creation.
          const references = [args.key, args.parent, args.blocks, args.blocked_by].flat()
          for (const key of new Set(references)) {
            if (typeof key !== 'string') continue
            const ticket = await deps.rpc.invoke('ticket.get', { key }) as TicketView
            checkTicket(access, ticket)
            if (method === 'ticket.transition' && args.to === 'in_progress' ||
                method === 'ticket.reopen' && (args.to === undefined || args.to === 'in_progress')) syncProject = rootProjectOf(ticket.project)
            if (mutation && ticket.meta?.escalation && (!channel || channel.ownerBotId !== ctx.botId || channel.rootProject !== rootProjectOf(ticket.project))) return failed('Only the root project channel owner can handle this escalation.')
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
        if (method === 'channel.card.post') {
          const card = args.card as { kind?: string; ticketKey?: unknown; project?: unknown } | undefined
          if (card?.kind === 'decision') return failed('channel_post_card cannot post a decision card. Only a project channel Bot can ask the user, with ask_question.')
          if (allowedProjects && typeof card?.ticketKey === 'string') {
            const ticket = await deps.rpc.invoke('ticket.get', { key: card.ticketKey }) as TicketView
            checkTicket(access, ticket)
            if (card.kind === 'ticket' && card.project !== ticket.project) return failed('The card project does not match its ticket.')
          }
          const target = await deps.rpc.invoke('channel.get', { channelId: args.channelId }) as { channel: ChannelRecord }
          if (!projectAllowed(access, target.channel.rootProject)) return failed(`No channel ${String(args.channelId)}`)
          if (ctx.triggerChannelId) {
            if (args.channelId !== ctx.triggerChannelId) return failed('Post the trigger response to its configured channel.')
            if (target.channel.ownerBotId !== ctx.botId) return failed('The channel owner has changed.')
          }
          args.authorKind = 'bot'
          args.authorId = ctx.botId
          if (args.channelId === ctx.channel?.channelId && ctx.channel?.threadRootId) args.threadRootId ??= ctx.channel.threadRootId
          return done(await deps.rpc.invoke(method, args, { relayHops: (ctx.relayHops ?? 0) + 1, actor: `bot:${ctx.botId}` }))
        }
        const invokeContext = { relayHops: (ctx.relayHops ?? 0) + 1, wakeSource: ctx.wakeSource, enrichment: ctx.enrichment,
          channelHumanInput: ctx.channelHumanInput, actor: `bot:${ctx.botId}`, signal: ctx.signal, syncProject,
          allowedProjects: allowedProjects && ((project: string) => projectAllowed(allowedProjects, project)) }
        const result = await deps.rpc.invoke(method, args, invokeContext)
        let output = result
        if (method === 'ticket.get') {
          const ticket = result as TicketView
          checkTicket(access, ticket)
          if (call.name === 'evidence_inspect') output = { key: ticket.key, artifacts: ticket.meta?.acceptance_evidence ?? [], spec_tests: ticket.spec_tests }
        }
        if (allowedProjects && method === 'project.list') return done((result as ProjectListResult).filter(project => projectAllowed(access, project.name)))
        if (allowedProjects && method.startsWith('ticket.')) {
          if (method === 'ticket.list') output = (result as TicketView[]).filter(ticket => projectAllowed(access, ticket.project))
          return await scopedTicketResult(ctx.workspaceRoot, allowedProjects, output)
        }
        return done(output)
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
        case 'ask_question':
          if (!ctx.askQuestion) return failed('ask_question is available only to the Bot of a project channel.')
          return done(await ctx.askQuestion(readQuestion(args), call.id))
        case 'message': {
          const trigger = messageTrigger(args, await ctx.messageScope(), { runId: ctx.runId, callId: call.id })
          await ctx.message(trigger)
          return done({ id: trigger.id })
        }
        case 'reply_files': {
          const paths = parseAttachmentPaths(args.paths)
          if (!ctx.replyFiles) return failed('reply_files is available only in an external conversation.')
          if (!paths.length) return failed('Supply at least one local attachment path.')
          return done({ attachments: await ctx.replyFiles(paths) })
        }
        case 'reply_tickets': {
          if (!ctx.replyTickets) return failed('reply_tickets is available only in an inherited external conversation.')
          if (!Array.isArray(args.keys) || args.keys.length < 1 || args.keys.length > 5 ||
              args.keys.some(key => typeof key !== 'string' || !key.trim())) {
            return failed('Supply one to five existing ticket keys.')
          }
          return done({ cards: await ctx.replyTickets(args.keys as string[]) })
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
  return { status: 'failed', result: message }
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
        throw unknownProject('project.describe', project)
      }
      return done(await ctx.startTask(callId, task, project, optionalString(args, 'node')))
    }
    case 'list':
      return done(ctx.listTasks())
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
