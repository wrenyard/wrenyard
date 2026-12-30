import type { ToolSpec } from '@wrenyard/ai/transport'
import { TICKET_STATUSES, TICKET_TYPES } from '@wrenyard/protocol/common'
import { rootProjectOf } from '@wrenyard/protocol/channel'
import type { TicketChangesResult, TicketChatListResult, TicketDiffResult, TicketResults } from '@wrenyard/protocol/workspace'
import { ancestors } from '../../../core/ticket/intent.mts'
import { acceptanceSummary, normalizeKey, TicketBoard } from '../../../core/ticket/store.mts'
import type { ProjectListResult } from '../../../protocol/methods/project.mts'
import type { WrenyardMethod } from '../../../protocol/registry.mts'
import { parseMethodParams } from '../../../protocol/validate.mts'

/** Router bookkeeping stays on disk, including in old fact packs and nested review summaries. */
export function botTicketField(field: string, value: unknown) {
  if (field === 'candidate_commit' || field === 'candidate' || field === 'todo_id') return undefined
  if (field === 'history' && Array.isArray(value)) return value.filter(entry => entry.field !== 'candidate_commit')
  return value
}

export const MAX_BOT_TEXT_BYTES = 14 * 1024
const PAGE_BYTES = MAX_BOT_TEXT_BYTES - 512
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
type Args = Record<string, unknown>
export const resultCursor = { type: 'integer', minimum: 0, description: 'Continue an oversized result with its nextCursor and the same arguments.' }
export function withResultCursor(tool: ToolSpec): ToolSpec {
  const parameters = tool.parameters as { properties: Args }
  return { ...tool, parameters: { ...parameters, properties: { ...parameters.properties, resultCursor } } }
}

const page = { limit: { type: 'integer', minimum: 1, maximum: 100 }, offset: { type: 'integer', minimum: 0 } }
const sections = ['history', 'comments', 'sessions', 'meta', 'description', 'human_input', 'story_fields', 'epic_fields', 'children', 'spec_tests', 'ac', 'files', 'ci', 'story_tasks', 'spec_paths', 'labels', 'blocks', 'blocked_by', 'blocked_reason', 'title'] as const
export const readOptions: Partial<Record<WrenyardMethod, Args>> = {
  'ticket.list': page,
  'ticket.tree': { ...page, rootKey: { type: 'string' }, maxDepth: { type: 'integer', minimum: 0, maximum: 10 },
    status: { type: 'array', items: { type: 'string', enum: TICKET_STATUSES } }, type: { type: 'array', items: { type: 'string', enum: TICKET_TYPES } } },
  'ticket.get': { include: { type: 'array', items: { type: 'string', enum: sections } } },
  'ticket.chat.list': { limit: { ...page.limit, maximum: 50 } }, 'ticket.diff': page, 'ticket.attachments.list': {},
  'ticket.changes': { ...page, section: { type: 'string', enum: ['files', 'commits', 'uncommittedFiles'] } },
  'project.list': page, 'project.describe': {}, 'project.status': {}, 'project.diff': {}, 'project.worktree.list': {},
  'pipeline.list': {}, 'pipeline.logs': {},
  'workspace.vcs.status': {}, 'workspace.vcs.diff': {},
}

function integer(value: unknown, fallback: number, minimum = 0, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw new Error(`Expected an integer >= ${minimum}.`)
  return Math.min(value, max)
}

/** Last boundary, after permission filtering and redaction. Even a single patch or expanded event can exceed a page. */
export function boundedText(text: string, cursor?: unknown) {
  const start = integer(cursor ?? 0, 0)
  if (!start && Buffer.byteLength(text) <= MAX_BOT_TEXT_BYTES) return text
  let end = Math.min(text.length, start + PAGE_BYTES)
  while (bytes(text.slice(start, end)) > PAGE_BYTES) end = start + Math.floor((end - start) * 0.8)
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
  // Never suggest repeating a mutation to read its response.
  if (cursor === null) return JSON.stringify({ preview: text.slice(0, end), truncated: true, hint: 'Use a read tool for details.' })
  const truncated = end < text.length
  return JSON.stringify({ chunk: text.slice(start, end), truncated, ...(truncated && { nextCursor: end,
    hint: 'Repeat with resultCursor=nextCursor to continue this text. Keep other arguments unchanged.' }) })
}

function paginate<T>(items: T[], args: Args, defaultLimit = 50, budget = PAGE_BYTES) {
  const offset = integer(args.offset, 0)
  const limit = integer(args.limit, defaultLimit, 1, 100)
  const rows: T[] = []
  for (const row of items.slice(offset, offset + limit)) {
    budget -= bytes(row) + 1
    if (budget < 0 && rows.length) break
    rows.push(row)
  }
  const nextOffset = offset + rows.length
  const hasMore = nextOffset < items.length
  return { rows, total: items.length, offset, hasMore, truncated: hasMore,
    ...(hasMore && { nextOffset, hint: 'Continue with offset=nextOffset or narrow the filters.' }) }
}

function summarizeTitles(rows: { title: string }[], page: { truncated: boolean; hint?: string }) {
  let abbreviated = false
  for (const row of rows) {
    if (row.title.length <= 240) continue
    row.title = row.title.slice(0, 240) + '…'
    abbreviated = true
  }
  if (abbreviated) {
    page.truncated = true
    page.hint = `${page.hint ?? ''} Use ticket_show with include=["title"] for abbreviated titles.`.trim()
  }
}

type Row = ReturnType<TicketBoard['overview']>[number]
type Node = Omit<Row, 'priority' | 'updated_at'> & { children: Node[]; collapsedCount: number }

function ticketTree(rows: Row[], args: Args) {
  const { rootKey, maxDepth, limit, offset, status, type, ...params } = args
  const filter = parseMethodParams('ticket.tree', params)
  const selected = parseMethodParams('ticket.list', { status, type })
  const depth = integer(maxDepth, 2, 0, 10)
  const root = rootKey === undefined ? undefined : normalizeKey(String(rootKey))
  const all = new Map(rows.map(row => [row.key, row]))
  const nodes = new Map<string, Node>()
  for (const { priority, updated_at, ...row } of rows) {
    if (filter.project !== undefined && row.project !== filter.project || filter.rootProject && rootProjectOf(row.project) !== filter.rootProject) continue
    if (selected.type && !selected.type.includes(row.type)) continue
    if (selected.status ? !selected.status.includes(row.status) : !filter.includeArchived && !['todo', 'in_progress', 'blocked'].includes(row.status)) continue
    if (root && row.key !== root && !Array.from(ancestors(row, all)).some(parent => parent.key === root)) continue
    nodes.set(row.key, { ...row, children: [], collapsedCount: 0 })
  }
  // Parent links can cross filtered nodes. Count every matching descendant before folding or paging.
  const roots: Node[] = []
  const parents = new Map<Node, Node>()
  for (const node of nodes.values()) {
    for (const ancestor of ancestors(all.get(node.key)!, all)) {
      const parent = nodes.get(ancestor.key)
      if (!parent) continue
      if (!parents.has(node)) parents.set(node, parent)
      parent.collapsedCount++
    }
    const siblings = parents.get(node)?.children ?? roots
    siblings.push(node)
  }
  const ordered: Node[] = []
  function visit(node: Node, level: number) {
    ordered.push(node)
    const children = node.children
    node.children = []
    if (level < depth) for (const child of children) visit(child, level + 1)
  }
  for (const node of roots) visit(node, 0)
  const { rows: shown, ...pageInfo } = paginate(ordered, { offset, limit })
  const included = new Set(shown)
  const result: Node[] = [], bugs: Node[] = []
  for (const node of shown) {
    let parent = parents.get(node)
    if (parent && included.has(parent)) parent.children.push(node)
    else if (node.type === 'bug') bugs.push(node)
    else result.push(node)
    while (parent && included.has(parent)) {
      parent.collapsedCount--
      parent = parents.get(parent)
    }
  }
  const truncated = pageInfo.hasMore || ordered.length < nodes.size
  const resultPage = { roots: result, bugs, ...pageInfo, total: nodes.size, truncated,
    ...(truncated && { hint: 'Use project or rootKey to focus a branch, increase maxDepth for collapsed nodes, or use nextOffset when present.' }) }
  summarizeTitles(shown, resultPage)
  return resultPage
}

function ticketDetail(ticket: TicketResults['ticket.get'], include: unknown) {
  if (include !== undefined && (!Array.isArray(include) || include.some(name => !sections.includes(name)))) throw new Error('Invalid ticket include section.')
  const { story_fields, epic_fields, meta, ci } = ticket
  const fields = ['key', 'type', 'status', 'priority', 'project', 'parent', 'title', 'updated_at', 'created_at', 'env', 'assignee', 'reporter',
    'labels', 'resolution', 'progress', 'open_descendant_count', 'story_ac_ids', 'story_key', 'supersedes', 'superseded_by', 'blocks', 'blocked_by',
    'blocked_reason', 'cancelled_reason', 'sourceChannelId', 'sourceThreadId', 'spec_summary', 'spec_paths', 'run_state', 'live_stage', 'upstream_paused',
    'syncState', 'needsHumanDecision', 'human_input', 'story_fields', 'epic_fields'] as const
  const core = { ...Object.fromEntries(fields.map(name => [name, ticket[name]])),
    ac_summary: acceptanceSummary(story_fields?.acceptance_criteria ?? ticket.ac),
    ci: ci && { passed: ci.passed, total: ci.total }, review_summary: meta?.review_summary, last_failure: meta?.last_failure,
    escalation: meta?.escalation, integration_failure: meta?.integration_failure, pipeline_failure: meta?.pipeline_failure, commit: meta?.commit,
    description: story_fields || epic_fields ? undefined : ticket.description,
    children: ticket.children.map(({ key, type, title, status, story_ac_ids }) => ({ key, type, title, status, story_ac_ids })),
    comment_count: ticket.comments.length, comments: ticket.comments.slice(-3).map(({ id, author, body, created_at }) => ({ id, author, body, created_at })) }
  const expanded = (include ?? []) as typeof sections[number][]
  for (const field of expanded) Reflect.deleteProperty(core, field)
  let truncated = ticket.comments.length > 3 && !expanded.includes('comments')
  function preview(length: number, count: number) {
    return JSON.stringify(core, (_, value) => {
      if (Array.isArray(value) && value.length > count) { truncated = true; return value.slice(0, count) }
      if (typeof value === 'string' && value.length > length) { truncated = true; return value.slice(0, length) + '…' }
      return value
    })
  }
  let json = preview(1800, 12)
  if (Buffer.byteLength(json) > PAGE_BYTES) json = preview(240, 4)
  if (Buffer.byteLength(json) > PAGE_BYTES) json = preview(80, 3)
  const result = JSON.parse(json)
  for (const name of expanded) result[name] = ticket[name]
  return { ...result, truncated, ...(truncated && { hint: 'Use include for full sections or ticket_list with parent for all direct children.' }) }
}

/** Bot-only parameters never reach the shared Web/CLI RPC schemas. */
export async function botRead(method: WrenyardMethod, args: Args, workspace: string, invoke: (params: Args) => Promise<unknown>,
  allowed?: (project: string) => boolean) {
  const { resultCursor, ...input } = args
  const { limit, offset, ...params } = input
  if (method === 'ticket.tree' || method === 'ticket.list') {
    return TicketBoard.read(workspace, board => {
      const filter = method === 'ticket.list' ? parseMethodParams(method, params) : {}
      const rows = board.overview(filter, input.scope === 'workspace', allowed)
      if (method === 'ticket.tree') return ticketTree(rows, input)
      const result = paginate(rows, input)
      summarizeTitles(result.rows, result)
      return result
    })
  }
  if (method === 'ticket.get') {
    const { include, ...query } = input
    const ticket = await invoke(query) as TicketResults['ticket.get']
    if (!allowed) return ticketDetail(ticket, include)
    const row = await TicketBoard.read(workspace, board => board.overview({}, input.scope === 'workspace', allowed, ticket.key)[0])
    return ticketDetail({ ...ticket, progress: row?.progress ?? undefined, open_descendant_count: row?.open_descendant_count,
      children: ticket.children.filter(child => child.project && allowed(child.project)) }, include)
  }
  if (method === 'project.list') {
    const projects = await invoke(params) as ProjectListResult
    const rows = projects.filter(project => !allowed || allowed(project.name)).map(({ name, displayName, path, defaultBranch }) => ({ name, displayName, path, defaultBranch }))
    return paginate(rows, input)
  }
  if (method === 'project.status' && input.project === undefined && allowed) {
    const projects = await invoke(input)
    if (!Array.isArray(projects)) throw new Error('Expected a list of project statuses.')
    return projects.filter(project => allowed(project.name))
  }
  if (method === 'ticket.chat.list') {
    const chat = await invoke({ ...params, limit: integer(limit, 10, 1, 50) }) as TicketChatListResult
    const { rows } = paginate([...chat.messages].reverse(), { limit }, 10)
    const messages = rows.reverse()
    const hasMore = chat.hasMore || messages.length < chat.messages.length
    return { ...chat, messages, hasMore, truncated: hasMore, ...(hasMore && { before: messages[0]?.id, hint: 'Pass before for older messages.' }) }
  }
  if (method === 'ticket.changes') {
    const { section = 'files', ...query } = params
    const { files, commits, uncommittedFiles, ...summary } = await invoke(query) as TicketChangesResult
    if (section === 'commits') return paginate(commits, input, 5)
    if (section === 'uncommittedFiles') return paginate(uncommittedFiles ?? [], input, 20)
    if (section !== 'files') throw new Error('Invalid changes section.')
    const { rows, ...info } = paginate(files, input, 20, PAGE_BYTES / 2)
    const truncated = info.hasMore || !!summary.filesTruncated || !!summary.commitsTruncated || commits.length > 5 || !!uncommittedFiles?.length || commits.some(commit => commit.changedFiles?.length)
    return { ...summary, files: rows, commits: commits.slice(0, 5).map(({ changedFiles, ...commit }) => commit), ...info, truncated,
      ...(truncated && { hint: 'Use nextOffset for files, section=commits or uncommittedFiles for details, or ticket_diff with paths.' }) }
  }
  if (method === 'ticket.diff') {
    const { files, ...summary } = await invoke(params) as TicketDiffResult
    const { rows, ...info } = paginate(files, input, 5)
    const truncated = info.hasMore || summary.omittedFiles > 0
    return { ...summary, files: rows, ...info, truncated, ...(truncated && { hint: 'Use nextOffset or specify paths and scope to focus the diff.' }) }
  }
  return invoke(input)
}
