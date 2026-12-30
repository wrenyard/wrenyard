import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { basename } from 'node:path'
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'
import { currentTicketStatus, isNonLocalBranch, isRetiredTicketTarget, MAX_TICKET_ATTACHMENT_BYTES, MAX_TICKET_ATTACHMENTS_PER_UPLOAD, retiredTicketTargetMessage } from '@wrenyard/protocol/common'
import { RUNTIME_TODO_STATUSES } from '../router/types.mts'
import { TICKET_AUTHORING_TEMPLATE } from '@wrenyard/protocol/workspace'
import { boardColumns, formatBoard, formatDetail, formatList, formatMutation, formatSessions, formatSpecs } from '../ticket/format.mts'
import { importSpecs, inlineSpec, specInput } from '@wrenyard/daemon/core/ticket/spec-items'
import { normalizeKey } from '../ticket/store.mts'
import {
  assertSessionTarget, ACCEPTANCE_MODES, choice, priority, REOPEN_TARGETS, SPEC_TEST_STATUSES, TICKET_RESOLUTIONS, TICKET_SESSION_KINDS, TICKET_SESSION_STATUSES, TICKET_STATUSES, TICKET_TYPES, TicketError,
  type SpecEdits, type SpecTestStatus, type TicketAcceptanceSpec, type TicketACInput, type TicketSessionInput, type TicketView,
} from '../ticket/types.mts'
import { managedAgentActor } from '@wrenyard/control/transport'
import { ticketRequest } from '../ticket/client.mts'
import type { TicketMethod, TicketParams, TicketResults } from '@wrenyard/daemon/protocol/methods/ticket'
import type { EpicFields, StoryFieldsInput, StoryFieldsPatch } from '@wrenyard/protocol/workspace'

const text = { type: 'string' } as const
const many = { type: 'string', multiple: true } as const
const flag = { type: 'boolean' } as const
const common = { workspace: text, config: text, json: flag, help: { ...flag, short: 'h' } } as const
const acceptanceFlags = { 'acceptance-mode': text, 'acceptance-cmd': text, 'expect-output': many }
const structuredFlags = { background: text, goals: text, 'in-scope': text, 'out-of-scope': text, milestones: text, 'user-value': text, ac: many, notes: text }
const editable = { ...acceptanceFlags, ...structuredFlags, type: text, env: text, 'deliver-to': text, supersedes: text, title: text, 'human-input': text, description: text, 'description-file': text, attach: many, priority: text, assignee: text, parent: text, 'spec-tests-file': text, 'story-ac-id': many }
const dependencies = { blocks: many, 'blocked-by': many }
const filters = { status: many, type: many, priority: many, project: text, 'include-archived': flag, label: many, parent: text, assignee: text, search: text }
const movement = { resolution: text, reason: text, actor: text }
const specAdd = { feature: text, rule: text, 'rule-desc': text, example: text, id: text, kind: text, command: text, 'spec-path': text, actor: text }
const specMark = { evidence: text, actor: text }
const markStatuses = { check: 'passed', uncheck: 'pending', fail: 'failed', skip: 'skipped' } as const
const sessionFlags = { kind: text, model: text, status: text, 'pi-session': text, actor: text }
const options = {
  create: { ...editable, ...dependencies, status: text, project: text, prefix: text, reporter: text, label: many, spec: many, 'spec-test': many,
    'source-channel': text, 'source-thread': text, enrich: flag },
  update: { ...editable, actor: text, unassign: flag, worktree: text, 'release-worktree': flag, 'enrichment-done': flag, labels: text, 'add-label': many, 'remove-label': many, 'add-spec': many, 'remove-spec': many,
    'replace-spec-tests': flag, 'add-spec-test': many, 'check-spec-test': many, 'uncheck-spec-test': many, 'fail-spec-test': many, 'skip-spec-test': many,
    'spec-test-evidence': many, 'spec-test-status': many, 'remove-spec-test': many },
  deliver: { 'ignore-checks': flag, 'evidence-summary': text, reason: text, actor: text }, start: { reason: text, actor: text }, rework: { text, actor: text },
  attachments: {}, tree: { project: text, 'include-archived': flag }, list: filters, board: filters, show: {}, transition: movement,
  close: { ...movement, status: text, recursive: flag }, reopen: { to: text, reason: text, actor: text },
  comment: { author: text, body: { ...text, short: 'm' }, text, attach: many },
  link: { ...dependencies, parent: text, actor: text }, unlink: { ...dependencies, parent: flag, actor: text },
  spec: { ...specAdd, ...specMark },
  session: sessionFlags, runtime: { status: text, project: text },
} as const

type Command = keyof typeof options
const syntax: Record<Command, string> = {
  tree: '[--project <project>] [--include-archived]', create: '[--title <title>] [--human-input <text>]', update: '<key>', list: '', board: '', show: '<key>', transition: '<key> <status>', close: '<key>',
  attachments: 'list <key>', deliver: '<key> [--ignore-checks]', start: '<key>', rework: '<key> --text <changes>', reopen: '<key> [--to <todo|backlog|in_progress>]',
  comment: '<key> [--body <text>] [--attach <file>]', link: '<key>', unlink: '<key>', spec: '<key> <add|check|uncheck|fail|skip|remove|list> [test-id]',
  session: '<key> <add|update|list> [session-id]', runtime: 'list [--project <project>] [--status <status>] | show <id>',
}
const aliases: Record<string, Command> = { add: 'create', ls: 'list', view: 'show', edit: 'update', move: 'transition' }
const usage = `Usage: wrenyard ticket <${Object.keys(options).join('|')}> [options]\nAliases: add, edit, ls, move, view. Use a command with --help for its options.`

function commandHelp(command: Command): string {
  const flags: ParseArgsOptionsConfig = { ...options[command], ...common }
  const help = [`Usage: wrenyard ticket ${command} ${syntax[command]} [options]`, ...Object.entries(flags).map(([name, option]) =>
    `  --${name}${option.short ? `, -${option.short}` : ''}${name === 'deliver-to' ? ' <branch>' : name === 'env' ? ' <name>' : option.type === 'string' ? ' <value>' : ''}${option.multiple ? ' (repeatable)' : ''}`)].join('\n')
  if (command === 'list' || command === 'board') return `${help}\n  --no-include-archived  Hide completed and cancelled Epics and Stories.`
  if (command === 'deliver') return `${help}\n  Deliver all commits in the worktree. Repeat to retry. Only the project Bot may use --ignore-checks to bypass CI and spec checks.`
  if (command === 'close') return `${help}\n  Cancels execution tickets. Planning tickets accept --status done|cancelled and --recursive for completion.`
  if (command === 'transition' || command === 'start' || command === 'reopen') return `${help}\n  Story 只能按未启动 → 进行中 → 已完成或已取消单向流转，不能退回或重新打开；需要变更需求请新建 Story 并使用 supersedes 取代旧 Story。\n  Moving a project-bound Story to in_progress starts a planner session that breaks it into Tasks; repeating it while a planner is queued or running starts no second session.`
  if (command !== 'create' && command !== 'update') return help
  const lifecycle = command === 'create' ? '\n\nTask, Bug and Subtask start in todo. Story and Epic start in backlog (未启动); only a person or the root project channel Bot moves them to done or cancelled.' : '\n\n进行中或已关闭的 Story 只读锁定，仅未启动状态可编辑。需要调整需求请新建 Story 并使用 --supersedes 取代旧 Story。'
  const target = 'Use --deliver-to <branch> to integrate into an existing local branch. Set a non-default branch on the execution device with the project checkout. The branch is locked once work starts or a worktree is bound.'
  const ac = 'Use --ac "<title>[::<description>]" for Task, Bug and Subtask AC items, or --ac "<given>::<when>::<then>" for Story structured AC. Repeat the flag for multiple items; update replaces the whole list. Execution AC declarations lock once the candidate is under review. Use --story-ac-id <ac-id> (repeatable) on execution tickets under a structured Story to link them to specific Story AC items.'
  const supersedes = 'Use --supersedes <KEY|none> to replace a Story. Saving this relation cancels the unfinished old Story and its todo execution tickets.'
  const reset = command === 'update' ? ' Use --deliver-to default to reset the target.' : ''
  const device = 'Execution tickets require a device. Use --env <name> to assign one. New execution tickets default to the local device.'
  const words = 'Use --human-input <text> for the person’s own plain-text words; they are shown verbatim and stay separate from the AI-supplied detail in --title, --description, --spec and --ac. Supply both at once to file a complete ticket. Supply --human-input alone and the ticket takes a placeholder title from its first sentence and waits for the project channel Bot to complete it.'
  return `${help}${lifecycle}\n\n${words}\n\n${device}\n\n${target}${reset}\n\n${supersedes}\n\n${ac}\n\n${TICKET_AUTHORING_TEMPLATE}`
}

function parse<const T extends ParseArgsOptionsConfig>(args: string[], schema: T, count: number, command: Command) {
  const { values, positionals } = parseArgs({ args, options: { ...common, ...schema }, allowPositionals: true, strict: true,
    allowNegative: command === 'list' || command === 'board' })
  if (positionals.length !== count) throw new Error(`Usage: wrenyard ticket ${command} ${syntax[command]} [options]`)
  if ('deliver-to' in values && typeof values['deliver-to'] === 'string' && isNonLocalBranch(values['deliver-to'])) {
    throw new TicketError('unsupported_delivery_target', '--deliver-to requires a local branch.')
  }
  return { values, positionals }
}

function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(`Supply a non-empty value for ${name}.`)
  return value.trim()
}
function description(value?: string, file?: string): string | undefined {
  if (file === undefined) return value
  if (value !== undefined) throw new Error('Choose either --description or --description-file.')
  return readFileSync(file, 'utf8')
}
type StructuredCreateFields = { epic_fields?: EpicFields; story_fields?: StoryFieldsInput }
type StructuredUpdateFields = { epic_fields?: Partial<EpicFields>; story_fields?: StoryFieldsPatch }

function isStoryAcContext(flags: Record<string, unknown>, type: string | undefined): boolean {
  return type === 'story' || flags['user-value'] !== undefined || flags.notes !== undefined
}

function structuredFields(flags: Record<string, unknown>, type: string | undefined, descriptionSupplied: boolean, creating: true): StructuredCreateFields
function structuredFields(flags: Record<string, unknown>, type: string | undefined, descriptionSupplied: boolean, creating: false): StructuredUpdateFields
function structuredFields(flags: Record<string, unknown>, type: string | undefined, descriptionSupplied: boolean, creating: boolean): StructuredCreateFields | StructuredUpdateFields {
  const epicKeys = ['background', 'goals', 'in-scope', 'out-of-scope', 'milestones']
  const storyKeys = isStoryAcContext(flags, type) ? ['user-value', 'ac', 'notes'] : ['user-value', 'notes']
  const hasEpic = epicKeys.some(key => flags[key] !== undefined)
  const hasStory = storyKeys.some(key => flags[key] !== undefined)
  if (hasEpic && hasStory) throw new Error('Choose either Epic or Story structured fields.')
  if (type === 'epic' && flags['human-input'] !== undefined) throw new Error('--human-input cannot be used with --type epic.')
  if (creating && type === 'epic' && !hasEpic && !descriptionSupplied) {
    throw new Error('--type epic requires --background, --goals, --in-scope, --out-of-scope and --milestones, or --description.')
  }
  if (hasEpic) {
    const names: Record<string, string> = { background: '--background', goals: '--goals', 'in-scope': '--in-scope', 'out-of-scope': '--out-of-scope', milestones: '--milestones' }
    if (!creating) {
      const values: Partial<EpicFields> = {}
      for (const key of epicKeys) if (flags[key] !== undefined) {
        if (typeof flags[key] !== 'string' || !flags[key].trim()) throw new Error(`Supply ${names[key]}.`)
        const field = key === 'in-scope' ? 'in_scope' : key === 'out-of-scope' ? 'out_of_scope' : key
        values[field as keyof EpicFields] = flags[key].trim()
      }
      return { epic_fields: values }
    }
    for (const key of epicKeys) if (typeof flags[key] !== 'string' || !flags[key].trim()) throw new Error(`Supply ${names[key]}.`)
    const values = {
      background: String(flags.background).trim(), goals: String(flags.goals).trim(), in_scope: String(flags['in-scope']).trim(),
      out_of_scope: String(flags['out-of-scope']).trim(), milestones: String(flags.milestones).trim(),
    }
    return { epic_fields: values }
  }
  if (hasStory) {
    if (!creating) {
      const story_fields: StoryFieldsPatch = {}
      if (flags['user-value'] !== undefined) {
        if (typeof flags['user-value'] !== 'string' || !flags['user-value'].trim()) throw new Error('Supply --user-value.')
        story_fields.user_value = flags['user-value'].trim()
      }
      if (flags.notes !== undefined) story_fields.notes = String(flags.notes)
      if (flags.ac !== undefined) {
        const raw = Array.isArray(flags.ac) ? flags.ac as string[] : []
        if (!raw.length) throw new Error('Supply at least one --ac.')
        story_fields.acceptance_criteria = raw.map(value => {
          const parts = value.split('::')
          if (parts.length !== 3 || parts.some(part => !part.trim())) throw new Error('--ac must use <given>::<when>::<then>.')
          return { given: parts[0].trim(), when: parts[1].trim(), then: parts[2].trim() }
        })
      }
      return { story_fields }
    }
    const raw = Array.isArray(flags.ac) ? flags.ac as string[] : []
    if (!raw.length) throw new Error('Supply at least one --ac.')
    const acceptance_criteria = raw.map(value => {
      const parts = value.split('::')
      if (parts.length !== 3 || parts.some(part => !part.trim())) throw new Error('--ac must use <given>::<when>::<then>.')
      return { given: parts[0].trim(), when: parts[1].trim(), then: parts[2].trim() }
    })
    if (typeof flags['user-value'] !== 'string' || !flags['user-value'].trim()) throw new Error('Supply --user-value.')
    return { story_fields: { user_value: String(flags['user-value']).trim(), acceptance_criteria, ...(flags.notes === undefined ? {} : { notes: String(flags.notes) }) } }
  }
  return {}
}
function acceptance(flags: { 'acceptance-mode'?: string; 'acceptance-cmd'?: string; 'expect-output'?: string[] }): Partial<TicketAcceptanceSpec> | undefined {
  const patch: Partial<TicketAcceptanceSpec> = {}
  if (flags['acceptance-mode'] !== undefined) patch.mode = choice(ACCEPTANCE_MODES, flags['acceptance-mode'], 'acceptance mode')
  if (flags['acceptance-cmd'] !== undefined) patch.command = flags['acceptance-cmd']
  if (flags['expect-output'] !== undefined) patch.expect_output = flags['expect-output']
  return Object.keys(patch).length ? patch : undefined
}

function csv(values?: string[]): string[] | undefined {
  return values?.flatMap(value => value.split(',').map(part => required(part, 'list item')))
}
function storyAcIds(values?: string[]): string[] | undefined {
  return values?.flatMap(value => value.split(',').map(part => required(part, '--story-ac-id')))
}
function acItems(values?: string[]): TicketACInput[] | undefined {
  return values?.map(value => {
    const split = value.indexOf('::')
    const title = required(split < 0 ? value : value.slice(0, split), '--ac title')
    return { title, ...(split >= 0 && value.slice(split + 2).trim() ? { description: value.slice(split + 2).trim() } : {}) }
  })
}
function supersedesKey(value: string | undefined, creating: boolean): string | null | undefined {
  if (value === undefined) return undefined
  if (value.trim().toLowerCase() === 'none') return creating ? undefined : null
  try { return normalizeKey(value) }
  catch { return value.trim().toUpperCase() }
}
// `none` selects project-less tickets, mirroring `--parent none`.
function projectFilter(value?: string): string | null | undefined {
  return value === 'none' ? null : value
}
function parentKey(value?: string): string | null | undefined {
  if (value === undefined || value === 'none') return value === 'none' ? null : undefined
  return normalizeKey(value)
}
function assignment(value: string, name: string): [string, string] {
  const split = value.indexOf('=')
  if (split <= 0) throw new Error(`Supply ${name} as <test-id>=<value>.`)
  return [value.slice(0, split), required(value.slice(split + 1), name)]
}
function additions(file?: string, inline: string[] = []) {
  return [...(file === undefined ? [] : importSpecs(file)), ...inline.map(inlineSpec)]
}

type GlobalFlags = { workspace?: string; config?: string; json?: boolean }

function readAttachment(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) throw new TicketError('invalid_attachment', 'Select a regular attachment file.')
    if (info.size > MAX_TICKET_ATTACHMENT_BYTES) throw new TicketError('attachment_too_large', 'Ticket attachments must be 10 MB or smaller.')
    const bytes = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) break
      offset += count
    }
    if (offset !== info.size) throw new TicketError('invalid_attachment', 'The attachment changed while it was being read.')
    return { name: basename(file), data: bytes.subarray(0, offset).toString('base64') }
  } finally { closeSync(fd) }
}

async function uploadAttachments(flags: GlobalFlags, files?: string[]) {
  if (!files?.length) return undefined
  if (files.length > MAX_TICKET_ATTACHMENTS_PER_UPLOAD) throw new Error(`Attach up to ${MAX_TICKET_ATTACHMENTS_PER_UPLOAD} files at a time.`)
  const tokens: string[] = []
  for (const file of files) tokens.push((await ticketRequest(flags, 'ticket.attachment.upload', readAttachment(file))).token)
  return tokens
}
async function run<M extends TicketMethod>(flags: GlobalFlags, method: M, params: TicketParams[M], render: (result: TicketResults[M]) => string): Promise<void> {
  const log = console.log
  const result = await ticketRequest(flags, method, params)
  log(flags.json ? JSON.stringify(result, null, 2) : render(result))
}
function mutate<M extends Exclude<Extract<TicketMethod, `ticket.${string}`>, 'ticket.list' | 'ticket.tree' | 'ticket.runtime.list' | 'ticket.runtime.get'>>(flags: GlobalFlags, verb: string, method: M, params: TicketParams[M]) {
  return run(flags, method, params, ticket => formatMutation(verb, ticket as TicketView))
}

async function dispatch(command: Command, args: string[]): Promise<void> {
  switch (command) {
    case 'create': {
      const { values: v } = parse(args, options.create, 0, command)
      const type = choice(TICKET_TYPES, v.type ?? 'task', 'type')
      const descriptionValue = description(v.description, v['description-file'])
      const structured = structuredFields(v, type, descriptionValue !== undefined && !!descriptionValue.trim(), true)
      return mutate(v, 'Created', 'ticket.create', {
        title: v.title === undefined ? undefined : required(v.title, '--title'), type,
        status: v.status === undefined ? undefined : choice(TICKET_STATUSES, v.status, 'status'),
        priority: priority(v.priority ?? 'medium'), project: v.project === undefined ? null : required(v.project, '--project'), prefix: v.prefix, description: descriptionValue,
        human_input: v['human-input'], enrich: v.enrich === true ? true : undefined, ...structured,
        env: v.env, deliver_to: v['deliver-to'], supersedes: supersedesKey(v.supersedes, true) as string | undefined,
        acceptance: acceptance(v), reporter: v.reporter, assignee: v.assignee, parent: v.parent === undefined ? undefined : normalizeKey(v.parent),
        blocks: v.blocks, blocked_by: v['blocked-by'], labels: csv(v.label), spec_paths: v.spec, spec_tests: additions(v['spec-tests-file'], v['spec-test']), ac: isStoryAcContext(v, type) ? undefined : acItems(v.ac), story_ac_ids: storyAcIds(v['story-ac-id']),
        sourceChannelId: v['source-channel'], sourceThreadId: v['source-thread'], uploads: await uploadAttachments(v, v.attach),
      })
    }
    case 'tree': {
      const { values } = parse(args, options.tree, 0, command)
      return run(values, 'ticket.tree', { project: projectFilter(values.project), includeArchived: values['include-archived'] }, tree => {
        const lines = ['意图树']
        function render(nodes: typeof tree.roots, indent: string) {
          for (const node of nodes) {
            const state = node.cancelled_reason && node.status === 'cancelled' ? `cancelled: ${node.cancelled_reason}` : node.status
            const tags = [state]
            if (node.progress) tags.push(`${node.progress.completed}/${node.progress.total}`)
            lines.push(`${indent}${node.type} ${node.key} ${node.title} ${tags.map(tag => `[${tag}]`).join(' ')}`)
            render(node.children, `${indent}  `)
          }
        }
        render(tree.roots, '')
        lines.push('', '缺陷偏差')
        for (const bug of tree.bugs) lines.push(`${bug.key} ${bug.title} [${bug.status}] → ${bug.affects.join(', ') || '未关联'}`)
        return lines.join('\n')
      })
    }
    case 'list': case 'board': {
      const { values: v } = parse(args, filters, 0, command)
      const log = console.log
      const tickets = await ticketRequest(v, 'ticket.list', {
        status: csv(v.status)?.map(s => choice(TICKET_STATUSES, currentTicketStatus(s.trim().toLowerCase()), 'status')), type: csv(v.type)?.map(t => choice(TICKET_TYPES, t, 'type')),
        priority: csv(v.priority)?.map(priority), project: projectFilter(v.project), labels: csv(v.label), parent: parentKey(v.parent), search: v.search,
        assignee: v.assignee === 'unassigned' ? null : v.assignee, includeArchived: v['include-archived'],
      })
      const result = command === 'list' ? { total: tickets.length, tickets } : { total: tickets.length, columns: boardColumns(tickets) }
      log(v.json ? JSON.stringify(result, null, 2) : result.columns ? formatBoard(result.columns) : formatList(tickets))
      return
    }
    case 'show': {
      const { values, positionals: [key] } = parse(args, options.show, 1, command)
      return run(values, 'ticket.get', { key }, formatDetail)
    }
    case 'update': {
      const { values: v, positionals: [key] } = parse(args, options.update, 1, command)
      if (v.assignee !== undefined && v.unassign) throw new Error('Choose either --assignee or --unassign.')
      if (v.worktree !== undefined && v['release-worktree']) throw new Error('Choose either --worktree or --release-worktree.')
      const changes: NonNullable<SpecEdits['changes']> = []
      for (const name of ['check', 'uncheck', 'fail', 'skip'] as const) {
        for (const id of v[`${name}-spec-test`] ?? []) changes.push({ id, status: markStatuses[name] })
      }
      for (const pair of v['spec-test-status'] ?? []) {
        const [id, status] = assignment(pair, '--spec-test-status')
        changes.push({ id, status: choice(SPEC_TEST_STATUSES, status, 'spec status') })
      }
      for (const pair of v['spec-test-evidence'] ?? []) {
        const [id, evidence] = assignment(pair, '--spec-test-evidence')
        changes.push({ id, evidence })
      }
      const descriptionValue = description(v.description, v['description-file'])
      const explicitType = v.type === undefined ? undefined : choice(TICKET_TYPES, v.type, 'type')
      const targetType = explicitType ?? (v.ac !== undefined && v['user-value'] === undefined && v.notes === undefined
        ? (await ticketRequest(v, 'ticket.get', { key })).type
        : undefined)
      const structured = structuredFields(v, targetType, descriptionValue !== undefined && !!descriptionValue.trim(), false)
      return mutate(v, 'Updated', 'ticket.update', { key,
        title: v.title === undefined ? undefined : required(v.title, '--title'), type: explicitType,
        human_input: v['human-input'], enrichment_done: v['enrichment-done'] === true ? true : undefined, ...structured,
        env: v.env, deliver_to: v['deliver-to'] === 'default' ? null : v['deliver-to'], supersedes: supersedesKey(v.supersedes, false),
        description: descriptionValue, priority: v.priority === undefined ? undefined : priority(v.priority),
        parent: parentKey(v.parent), assignee: v.unassign ? null : v.assignee,
        worktree_id: v['release-worktree'] ? null : v.worktree === undefined ? undefined : required(v.worktree, '--worktree'), labels: v.labels === undefined ? undefined : csv(v.labels ? [v.labels] : []),
        acceptance: acceptance(v), addLabels: csv(v['add-label']), removeLabels: csv(v['remove-label']), addPaths: v['add-spec'], removePaths: v['remove-spec'],
        specs: { replace: v['replace-spec-tests'], add: additions(v['spec-tests-file'], v['add-spec-test']), changes, remove: v['remove-spec-test'] },
        ac: isStoryAcContext(v, targetType) ? undefined : acItems(v.ac),
        story_ac_ids: storyAcIds(v['story-ac-id']),
        actor: v.actor, uploads: await uploadAttachments(v, v.attach) })
    }
    case 'attachments': {
      const { values, positionals: [action, key] } = parse(args, options.attachments, 2, command)
      if (action !== 'list') throw new Error(`Usage: wrenyard ticket attachments ${syntax.attachments}`)
      return run(values, 'ticket.attachments.list', { key }, ({ attachments }) => attachments.length
        ? attachments.map(file => `${file.id}  ${file.kind}  ${file.name}  ${file.uri}`).join('\n') : 'No attachments.')
    }
    case 'deliver': {
      const { values: v, positionals: [key] } = parse(args, options.deliver, 1, command)
      return mutate(v, 'Delivered', 'ticket.deliver', { key, ignore_checks: v['ignore-checks'], reason: v.reason, evidence_summary: v['evidence-summary'], actor: v.actor })
    }
    case 'start': {
      const { values: v, positionals: [key] } = parse(args, options.start, 1, command)
      return mutate(v, 'Started', 'ticket.start', { key, reason: v.reason, actor: v.actor })
    }
    case 'rework': {
      const { values: v, positionals: [key] } = parse(args, options.rework, 1, command)
      return mutate(v, 'Queued rework for', 'ticket.rework', { key, text: required(v.text, '--text'), actor: v.actor })
    }
    case 'close': {
      const { values: v, positionals: [key] } = parse(args, options.close, 1, command)
      const status = v.status === undefined ? undefined : choice(['done', 'cancelled'] as const, v.status, 'status')
      const resolution = v.resolution === undefined ? undefined : choice(TICKET_RESOLUTIONS, v.resolution, 'resolution')
      return mutate(v, 'Closed', 'ticket.close', { key, status, actor: v.actor, reason: v.reason, resolution, recursive: v.recursive })
    }
    case 'transition': {
      const { values: v, positionals: [key, dest] } = parse(args, movement, 2, command)
      const target = dest.trim().toLowerCase()
      if (isRetiredTicketTarget(target)) throw new TicketError('invalid_transition', retiredTicketTargetMessage(target))
      const status = choice(TICKET_STATUSES, target, 'status')
      const resolution = v.resolution === undefined ? undefined : choice(TICKET_RESOLUTIONS, v.resolution, 'resolution')
      return mutate(v, 'Moved', 'ticket.transition', { key, to: status, actor: v.actor, reason: v.reason, resolution })
    }
    case 'reopen': {
      const { values: v, positionals: [key] } = parse(args, options.reopen, 1, command)
      // The daemon defaults to in_progress for Epics and todo for execution tickets.
      const to = v.to === undefined ? undefined : choice(REOPEN_TARGETS, v.to, 'reopen status')
      return mutate(v, 'Reopened', 'ticket.reopen', { key, to, actor: v.actor, reason: v.reason })
    }
    case 'comment': {
      const { values: v, positionals: [key] } = parse(args, options.comment, 1, command)
      if (v.text !== undefined && v.body !== undefined) throw new Error('Choose either --body or --text.')
      const body = v.body ?? v.text
      return mutate(v, 'Commented on', 'ticket.comment', { key, body: v.attach?.length ? body?.trim() ?? '' : required(body, '--body'),
        author: v.author ?? 'local', uploads: await uploadAttachments(v, v.attach) })
    }
    case 'link': case 'unlink': {
      const { values: v, positionals: [key] } = parse(args, options[command], 1, command)
      if (v.parent === undefined && !v.blocks && !v['blocked-by']) throw new Error('Supply --parent, --blocks or --blocked-by.')
      return mutate(v, command === 'link' ? 'Linked' : 'Unlinked', 'ticket.links', { key,
        parent: typeof v.parent === 'boolean' ? null : v.parent, blocks: v.blocks, blocked_by: v['blocked-by'],
        remove: command === 'unlink', actor: v.actor })
    }
    case 'spec': return dispatchSpec(args)
    case 'session': return dispatchSession(args)
    case 'runtime': {
      const [action, ...flags] = args
      if (action === 'show') {
        const { values, positionals: [id] } = parse(flags, {}, 1, command)
        return run(values, 'ticket.runtime.get', { id }, todo => JSON.stringify(todo, null, 2))
      }
      if (action !== 'list') throw new Error(`Usage: wrenyard ticket runtime ${syntax.runtime}`)
      const { values } = parse(flags, options.runtime, 0, command)
      const status = values.status === undefined ? undefined : choice(RUNTIME_TODO_STATUSES, values.status, 'runtime status')
      return run(values, 'ticket.runtime.list', { status, project: values.project }, todos =>
        todos.map(todo => `${todo.id}  ${todo.ticket_key}  ${todo.status}  ${todo.project}`).join('\n'))
    }
  }
}

async function dispatchSpec(args: string[]): Promise<void> {
  const { positionals: [key, action, id] } = parseArgs({ args, options: { ...common, ...options.spec }, allowPositionals: true })
  if (action === 'list') {
    const { values } = parse(args, {}, 2, 'spec')
    const ticket = await ticketRequest(values, 'ticket.get', { key })
    const result = { key: ticket.key, spec_tests: ticket.spec_tests, spec_summary: ticket.spec_summary }
    console.log(values.json ? JSON.stringify(result, null, 2) : formatSpecs(result.spec_tests))
  } else if (action === 'add') {
    const { values: v } = parse(args, specAdd, 2, 'spec')
    const item = specInput({ ...v, rule_description: v['rule-desc'], spec_path: v['spec-path'] })
    return mutate(v, 'Added spec test to', 'ticket.update', { key, specs: { add: [item] }, actor: v.actor })
  } else if (action === 'remove') {
    const { values: v } = parse(args, { actor: text }, 3, 'spec')
    return mutate(v, 'Removed spec test from', 'ticket.update', { key, specs: { remove: [id] }, actor: v.actor })
  } else if (Object.hasOwn(markStatuses, action)) {
    const { values: v } = parse(args, specMark, 3, 'spec')
    const status: SpecTestStatus = markStatuses[action as keyof typeof markStatuses]
    return mutate(v, `Marked ${id} ${status} on`, 'ticket.update', { key, specs: { changes: [{ id, status, ...(v.evidence === undefined ? {} : { evidence: v.evidence }) }] }, actor: v.actor })
  } else throw new Error(`Usage: wrenyard ticket spec ${syntax.spec}`)
}

async function dispatchSession(args: string[]): Promise<void> {
  const { values: flags, positionals: [key, action] } = parseArgs({ args, options: { ...common, ...sessionFlags }, allowPositionals: true })
  if (!key || !['list', 'add', 'update'].includes(action)) throw new Error(`Usage: wrenyard ticket session ${syntax.session}`)
  const ticket = await ticketRequest(flags, 'ticket.get', { key })
  assertSessionTarget(ticket)
  if (action === 'list') {
    const { values } = parse(args, {}, 2, 'session')
    const result = { key: ticket.key, sessions: ticket.sessions ?? [] }
    console.log(values.json ? JSON.stringify(result, null, 2) : formatSessions(result.sessions))
    return
  }
  const { values: v, positionals: [, , id] } = parse(args, sessionFlags, 3, 'session')
  const input: TicketSessionInput = {
    sessionId: required(id, 'session-id'), model: v.model, piSessionId: v['pi-session'],
    kind: v.kind === undefined ? undefined : choice(TICKET_SESSION_KINDS, v.kind, 'session kind'),
    status: v.status === undefined ? undefined : choice(TICKET_SESSION_STATUSES, v.status, 'session status'),
  }
  const actor = v.actor ?? 'local'
  if (action === 'add') return mutate(v, `Added session ${input.sessionId} to`, 'ticket.session.add', { key, ...input, actor })
  return mutate(v, `Updated session ${input.sessionId} on`, 'ticket.session.update', { key, ...input, actor })
}

export async function handleTicket([name, ...args]: string[]): Promise<number> {
  try {
    if (name === '--help' || name === '-h') { console.log(usage); return 0 }
    const command = Object.hasOwn(aliases, name) ? aliases[name] : name as Command
    if (!Object.hasOwn(options, command)) throw new Error(usage)
    if (args.includes('--help') || args.includes('-h')) { console.log(commandHelp(command)); return 0 }
    if (managedAgentActor() !== undefined && args.some(arg => /^--(?:actor|author|reporter)(?:=|$)/.test(arg))) {
      throw new TicketError('forbidden_actor', 'Agent commands use the identity assigned by the daemon.')
    }
    await dispatch(command, args)
    return 0
  } catch (error) {
    if (error instanceof TicketError && error.story && args.includes('--json')) {
      console.error(JSON.stringify({ code: error.code, story: error.story, message: error.message }))
      return 1
    }
    console.error(error instanceof TicketError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error))
    return 1
  }
}
