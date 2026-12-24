import type { ToolSpec } from '@wrenyard/ai/transport'
import type { BotPermission } from '@wrenyard/protocol/agent'

const TOOL_GROUPS = {
  ticket_read: { description: 'List and inspect tickets, intent, recorded acceptance evidence, changes and execution discussion.', tools: [
    'ticket_list', 'ticket_show', 'ticket_tree', 'evidence_inspect', 'ticket_changes', 'ticket_diff', 'ticket_evidence', 'ticket_chat_read', 'evidence_view',
  ] },
  ticket_write: { description: 'Create and update tickets, comment, transition Stories to start planning, mark Story acceptance criteria, close Stories and Epics, approve delivery or request rework, and deliver work.', tools: [
    'ticket_create', 'ticket_update', 'ticket_comment', 'ticket_instruct', 'ticket_transition', 'ticket_reopen',
    'ticket_close', 'ticket_link', 'ticket_unlink', 'ticket_spec', 'ticket_deliver', 'ticket_retry_delivery', 'ticket_reverify',
    'ticket_story_ac_mark',
  ] },
  docs_read: { description: 'Inspect projects and read workspace documents.', tools: [
    'project_list', 'project_describe', 'project_worktree_list', 'workspace_doc_list', 'workspace_doc_read',
  ] },
  docs_write: { description: 'Write workspace documents and manage workspace version control.', tools: [
    'workspace_doc_create', 'workspace_doc_update', 'workspace_vcs_status', 'workspace_vcs_diff', 'workspace_vcs_commit',
    'workspace_vcs_push', 'workspace_vcs_pull',
  ] },
  card: { description: 'Post ticket, evidence and run cards to a channel.', tools: ['channel_post_card'] },
  agent: { permission: 'agent', description: 'Run a one-shot background task to inspect code, diagnose local state or verify a result.', tools: ['agent'] },
  memory: { description: 'Read and update your memories and identity.', tools: ['memory'] },
  routine: { description: 'Manage scheduled routines and send final alerts with notify_user when messaging is enabled.', tools: ['routine', 'notify_user'] },
  history: { description: 'View uploaded images from the current channel conversation.', tools: ['evidence_view'] },
} satisfies Record<string, { description: string; permission?: BotPermission; tools: string[] }>

export type BotToolGroup = keyof typeof TOOL_GROUPS
const groups = Object.entries(TOOL_GROUPS) as [BotToolGroup, { description: string; permission?: BotPermission; tools: string[] }][]
const toolGroups = new Map(groups.flatMap(([, group]) => group.tools.map(name => [name, group] as const)))

export function isBotToolGroup(value: unknown): value is BotToolGroup {
  return typeof value === 'string' && Object.hasOwn(TOOL_GROUPS, value)
}

export function toolPermission(name: string): BotPermission | undefined {
  return name === 'message' || name === 'notify_user' ? 'message' : toolGroups.get(name)?.permission
}

export const LOAD_TOOLS: ToolSpec = {
  name: 'load_tools',
  description: 'Load one or more tool groups from your available tool group directory. Use the returned tools on your next step.',
  parameters: {
    type: 'object', additionalProperties: false, required: ['groups'],
    properties: { groups: { type: 'array', items: { type: 'string' }, minItems: 1 } },
  },
}

class InvalidToolGroups extends Error {}

export function createToolLoading(options: {
  tools: readonly ToolSpec[]
  preloaded: readonly BotToolGroup[]
  restored: readonly BotToolGroup[]
  coreNames?: readonly string[]
  currentPermissions(): Promise<readonly BotPermission[]>
  save(loaded: BotToolGroup[]): Promise<void>
}) {
  const { tools, preloaded, currentPermissions, save } = options
  const registered = new Set(tools.map(tool => tool.name))
  const available = groups.filter(([, group]) => group.tools.some(name => registered.has(name)))
  const namesFor = (selected: readonly BotToolGroup[]) => available.flatMap(([key, group]) =>
    selected.includes(key) ? group.tools.filter(name => registered.has(name)) : [])
  let loaded = options.restored
  const coreNames = (options.coreNames ?? ['message', LOAD_TOOLS.name, 'instruction', 'ask_question']).filter(name => registered.has(name))
  const initial = [...coreNames, ...namesFor([...preloaded, ...loaded])]
  let active = new Set(initial)
  let pending: Promise<unknown> = Promise.resolve()

  async function load(args: string) {
    const permissions = await currentPermissions()
    const allowed = available.filter(([, group]) => !group.permission || permissions.includes(group.permission)).map(([key]) => key)
    const request = JSON.parse(args)
    const requested: unknown = request?.groups
    if (!Array.isArray(requested) || !requested.length || Object.keys(request).length !== 1 ||
        !requested.every((group): group is BotToolGroup => isBotToolGroup(group) && allowed.includes(group))) {
      throw new InvalidToolGroups(`Choose one or more available tool groups: ${allowed.join(', ')}`)
    }
    const next = [...new Set([...loaded, ...requested.filter(group => !preloaded.includes(group))])]
    if (next.length !== loaded.length) {
      await save(next)
      loaded = next
      active = new Set([...coreNames, ...namesFor([...preloaded, ...loaded])])
    }
    return { tools: namesFor(requested) }
  }

  return {
    initial,
    directory: [
      'Available tool groups. Use load_tools to activate a group before calling its tools, unless they are already available.',
      ...available.map(([key, group]) => `- ${key}: ${group.description}`),
    ].join('\n'),
    isActive: (name: string) => active.has(name),
    load(args: string) {
      const result = pending.then(() => load(args))
      pending = result.catch(() => {})
      return result
    },
  }
}
