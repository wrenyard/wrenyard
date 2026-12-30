import { PLAN_STEP_STATUSES, READ_SCOPES, RETIRED_TICKET_TARGETS, TICKET_AC_DECISIONS, TICKET_CREATION_STATUSES, TICKET_REVIEW_FOCUSES } from '@wrenyard/protocol/common'
import { ACTIVITY_READ_IDS_LIMIT } from '@wrenyard/protocol/daemon'
import { CHANGE_FILE_STATUSES, TICKET_BLOCKED_KINDS, TICKET_CHANGE_NOTICES, TICKET_CHANGE_SOURCES, TICKET_DIFF_OMISSIONS, TICKET_DIFF_PATHS_LIMIT, TICKET_DIFF_SCOPES, TICKET_ACTIVE_KINDS, TICKET_LIVE_STAGE_KINDS, TICKET_RUN_PHASES, TICKET_SEVERITIES, TICKET_SYSTEM_STAGES, TICKET_WAITING_REASONS } from '@wrenyard/protocol/workspace'
import type { TicketMethod } from '@wrenyard/protocol/workspace'
import { ADMISSION_ZONES, PRESSURE_REASONS } from '../../core/resources/admission-controller.mts'
import { ACCEPTANCE_MODES, REOPEN_TARGETS, SPEC_TEST_STATUSES, SYNC_WORK_TYPES, TICKET_PRIORITIES,
  TICKET_RESOLUTIONS, TICKET_SESSION_KINDS, TICKET_SESSION_STATUSES, TICKET_STATUSES, TICKET_TYPES } from '../../core/ticket/types.mts'
import { RUNTIME_TODO_STATUSES } from '../../core/router/types.mts'
import type { JsonSchema } from '../jsonrpc.mts'
import { messageAttachments, uploadRefs } from './ticket-attachments.mts'

export type { BotReplyResult, IntentChanges, IntentChangeProposal, ProposalSpec, RouterStatus,
  TicketMethod, TicketParams, TicketResults } from '@wrenyard/protocol/workspace'

const string = { type: 'string' }
const text = { type: 'string', pattern: '\\S' }
const nullable = { anyOf: [text, { type: 'null' }] }
const nullableString = { anyOf: [string, { type: 'null' }] }
const bool = { type: 'boolean' }
const positive = { type: 'integer', minimum: 1, maximum: 2147483647 }
const array = (items: JsonSchema) => ({ type: 'array', items })
const strings = array(text)
const enumeration = (values: readonly string[]) => ({ type: 'string', enum: values })
const object = (properties: Record<string, JsonSchema>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false })
const upload = { name: { ...text, maxLength: 1024 }, data: string }
const options = { type: enumeration(TICKET_TYPES), priority: enumeration(TICKET_PRIORITIES), status: enumeration(TICKET_STATUSES) }
const acceptance = object({ mode: enumeration(ACCEPTANCE_MODES), command: string, expect_output: strings })
const externalSource = object({ platform: text, submitter: text }, ['platform', 'submitter'])
const pipelineFailure = object({
  pipelineKey: { ...text, description: 'Failed pipeline key in "<project>:<pipelineId>" format.' },
  runId: { ...text, description: 'Failed pipeline run ID linked to this fix ticket.' },
}, ['pipelineKey', 'runId'])
const definition = { id: text, feature: text, rule: text, rule_description: string, example: text, kind: enumeration(['example', 'property']), command: string, spec_path: string }
const specs = array(object({ ...definition, status: enumeration(SPEC_TEST_STATUSES), evidence: string }, ['feature', 'rule', 'example', 'kind', 'status']))
const ac = array(object({ title: { ...text, maxLength: 40 }, description: { type: 'string', maxLength: 200 }, story_ac_id: text }, ['title']))
const acUpdate = array(object({ title: { ...text, maxLength: 40 }, description: { type: 'string', maxLength: 200 } }, ['title']))
const epicFields = object({ background: string, goals: string, in_scope: string, out_of_scope: string, milestones: string })
const storyAcceptanceCriterion = object({ given: string, when: string, then: string })
const storyFields = object({ user_value: string, acceptance_criteria: array(storyAcceptanceCriterion), notes: string })
const storyFieldsPatch = object({ user_value: string, acceptance_criteria: array(storyAcceptanceCriterion), notes: { anyOf: [string, { type: 'null' }] } })
const pendingSpecs = array(object({ ...definition, status: enumeration(['pending']) }, ['feature', 'rule', 'example', 'kind']))
const specEdits = object({ replace: bool, add: specs, remove: strings, changes: array(object({ id: text, status: enumeration(SPEC_TEST_STATUSES), evidence: string }, ['id'])) })
const reviewFocus = { anyOf: [enumeration(TICKET_REVIEW_FOCUSES), { type: 'array', minItems: 1, items: enumeration(TICKET_REVIEW_FOCUSES) }] }
const session = { key: text, actor: text, sessionId: text, kind: enumeration(TICKET_SESSION_KINDS), focus: reviewFocus, model: text, status: enumeration(TICKET_SESSION_STATUSES), piSessionId: text }
const parentDescription = 'Parent ticket key. A Story can be rooted or nested under an Epic or another Story. Epics must be root tickets.'
const links = { blocks: strings, blocked_by: strings, parent: { ...nullable, description: parentDescription } }
const scope = { scope: { ...enumeration(READ_SCOPES), description: 'host (default) covers the projects registered on this device; workspace covers every project in the workspace.' } }
const timestamp = { ...string, pattern: '^\\d{4}-\\d{2}-\\d{2}T' }
/** The activity read cursor on the wire, as a node returns it and as a browser marks it. */
const readState = object({ lastReadAt: string, readIds: { ...strings, maxItems: ACTIVITY_READ_IDS_LIMIT } }, ['lastReadAt', 'readIds'])
const view = { type: 'object', required: ['key', 'title', 'status', 'history', 'spec_summary'] }
function method(fields: Record<string, JsonSchema>, required: string[], result: JsonSchema = view) {
  return { params: object({ ...fields, workspace: text }, required), result }
}
function linkMethod(parent: JsonSchema) {
  const schema = method({ key: text, actor: text, parent, blocks: { ...strings, minItems: 1 }, blocked_by: { ...strings, minItems: 1 } }, ['key'])
  return { ...schema, params: { ...schema.params, anyOf: Object.keys(links).map(field => ({ required: [field] })) } }
}
const count = { type: 'integer', minimum: 0 }
const planStep = object({ title: string, status: enumeration(PLAN_STEP_STATUSES) }, ['title', 'status'])
const planSummary = object({ completed: count, total: positive, current: string, steps: array(planStep) }, ['completed', 'total'])
const liveStage = object({ kind: enumeration(TICKET_LIVE_STAGE_KINDS), phase: enumeration(TICKET_RUN_PHASES), label: text, detail: string, plan: planSummary, started_at: timestamp,
  retry_at: timestamp, attempts: count, inspect: { anyOf: [object({ kind: { const: 'session' }, sessionId: text }, ['kind', 'sessionId']),
    object({ kind: { const: 'ci' }, index: count, log_uri: text }, ['kind', 'index']), object({ kind: { const: 'discussion' } }, ['kind'])] },
}, ['kind', 'label'])
const runState = object({ phase: enumeration(TICKET_RUN_PHASES), idle_since: timestamp,
  topic: object({ channelId: text, threadRootId: text }, ['channelId', 'threadRootId']) })
const waitingReason = enumeration(TICKET_WAITING_REASONS)
const waitingDetail = object({ availableBytes: count, requiredBytes: count }, ['availableBytes', 'requiredBytes'])
const blockedKind = enumeration(TICKET_BLOCKED_KINDS)
const blockedSeverity = enumeration(TICKET_SEVERITIES)
const autoResume = object({ kind: { const: 'checkout_ready' }, branch: text, paths: array(string) }, ['kind', 'branch', 'paths'])
const listFilter = { type: array(options.type), priority: array(options.priority), status: array(enumeration([...TICKET_STATUSES, 'in_review'])), project: nullable,
  includeArchived: bool, labels: strings, parent: nullable, assignee: nullable, search: string, ...scope }
const queueRow = object({ key: text, title: text, project: nullable, parent: nullable, ...options, env: string, updated_at: timestamp, labels: strings,
  syncState: enumeration(['syncing', 'failed', 'timed_out']), inboxVisible: { const: false }, activeSessions: count,
  activeKind: enumeration(TICKET_ACTIVE_KINDS), activeStage: enumeration(TICKET_SYSTEM_STAGES), run_state: runState,
  waitingReason, waitingDetail, blocked_kind: blockedKind, blocked_severity: blockedSeverity, auto_resume: autoResume,
  automation: { const: true }, gateFailed: { const: true }, mergeConflict: { const: true }, reviewNeeded: { const: true }, blockedReason: string, cancelledReason: string,
  upstream_paused: object({ reason: { const: 'upstream_paused' }, pause_kind: enumeration(['upstream_quota', 'upstream_unavailable']),
    pause_detail: string, paused_at: timestamp, resume_after: timestamp, count }, ['reason', 'pause_kind', 'pause_detail', 'paused_at', 'resume_after', 'count']),
  attentionSince: timestamp, blockedBy: strings, completed_at: timestamp,
  decision: object({ channelId: text, threadRootId: text, messageId: text, cardIndex: count, prompt: string }, ['channelId', 'threadRootId', 'messageId', 'cardIndex']),
  projectChannelId: text, projectThreadRootId: text,
}, ['key', 'title', 'project', 'type', 'priority', 'status', 'updated_at', 'labels', 'activeSessions'])
const controller = object({ open: bool, limit: positive, zone: enumeration(ADMISSION_ZONES), reason: enumeration(PRESSURE_REASONS), changedAt: count },
  ['open', 'limit', 'zone', 'changedAt'])
const drainMethod = (draining: boolean) => method({}, [], object({
  ok: { const: true }, draining: { const: draining }, active: count, paused: count,
}, ['ok', 'draining', 'active']))
/** One changed file of `ticket.changes` and `ticket.diff` (spec 5.2). */
const changeFile = object({ path: string, oldPath: string, status: enumeration(CHANGE_FILE_STATUSES), additions: count, deletions: count,
  binary: { const: true }, submodule: { const: true } }, ['path', 'status'])
export const ticketMethods = {
  'ticket.tree': method({ project: nullable, rootProject: text, includeArchived: bool, ...scope }, [], { type: 'object', required: ['roots', 'bugs'],
    properties: { roots: array({ type: 'object' }), bugs: array({ type: 'object' }) } }),
  'ticket.syncPlanned': method({ key: text, actor: text, summary: text, questions: strings,
    tasks: { type: 'array', maxItems: 20, items: object({ title: text, description: string, type: enumeration(SYNC_WORK_TYPES), status: enumeration(TICKET_CREATION_STATUSES),
      ref: text, env: nullableString, priority: options.priority, spec_paths: strings, ac, blocked_by: strings, attachments: strings, spec_tests: pendingSpecs,
      project: { ...text, description: 'Defaults to the parent Story’s project. To target another repository, supply its registered project ID under the same root.' },
      parent: { ...text, description: 'Defaults to the Story being planned. Supply a descendant Story key in the same root project with an open sync round to file work under that Story.' },
      story_ac_ids: strings }, ['title']) } }, ['key', 'summary']),
  'ticket.ac.mark': method({ key: text, id: text, actor: text, status: enumeration(TICKET_AC_DECISIONS), note: text }, ['key', 'id', 'status', 'note']),
  'ticket.botReply': method({ key: text, actor: text, text: { type: 'string', pattern: '\\S', maxLength: 4000 } }, ['key', 'text'], { type: 'object', required: ['botId', 'channelId', 'threadRootId', 'messageId'] }),
  'ticket.start': method({ key: text, actor: text, reason: string }, ['key']),
  'ticket.get': method({ key: text, ...scope }, ['key'], { ...view, required: [...view.required, 'ci', 'files'], properties: { live_stage: liveStage, run_state: runState, waitingReason, waitingDetail, open_descendant_count: count } }),
  'ticket.attachments.list': method({ key: text, ...scope }, ['key'], object({ key: text, type: options.type, env: string,
    attachments: array(object({ id: text, kind: enumeration(['spec', 'upload', 'evidence']), name: text, uri: text, mime: text,
      bytes: count, sha256: text, width: count, height: count, duration_ms: count, description: string, ac_id: text,
      added_by: text, added_at: string, expired: bool }, ['id', 'kind', 'name', 'uri', 'mime', 'added_by', 'added_at'])),
  }, ['key', 'type', 'attachments'])),
  'ticket.attachments.view': {
    params: { ...object({ key: text, workspace: text, id: text, frame: { type: 'integer', minimum: 1, maximum: 8 },
      atSeconds: { type: 'number', minimum: 0 } }, ['key', 'id']), not: { required: ['frame', 'atSeconds'] } },
    result: object({ status: { const: 'done' }, result: array({ anyOf: [
      object({ type: { const: 'text' }, text: string }, ['type', 'text']),
      object({ type: { const: 'image' }, mimeType: text, data: text }, ['type', 'mimeType', 'data']),
    ] }) }, ['status', 'result']),
  },
  'ticket.file.read': method({ key: text, id: text }, ['key', 'id'], object({
    id: text, kind: enumeration(['spec', 'upload', 'evidence']), name: text, mime: text, text: string, truncated: bool, url: text,
  }, ['id', 'kind', 'name', 'mime'])),
  'ticket.ci.log': method({ key: text, uri: text, cursor: count }, ['key', 'uri'], object({
    chunks: array(object({ t: count, s: enumeration(['out', 'err']), d: string }, ['t', 's', 'd'])),
    nextCursor: { anyOf: [count, { type: 'null' }] }, expired: bool,
  }, ['chunks', 'nextCursor', 'expired'])),
  'ticket.changes': method({ key: text }, ['key'], object({
    source: enumeration(TICKET_CHANGE_SOURCES), notice: enumeration(TICKET_CHANGE_NOTICES),
    base: string, head: string, target: string, branch: string,
    worktree: object({ state: enumeration(['clean', 'dirty']), uncommitted: count, untracked: count }, ['state', 'uncommitted', 'untracked']),
    totals: object({ files: count, additions: count, deletions: count }, ['files', 'additions', 'deletions']),
    files: array(changeFile), filesTruncated: count, uncommittedFiles: array(changeFile),
    commits: array(object({ sha: string, subject: string, authoredAt: string, files: count, additions: count, deletions: count, changedFiles: array(changeFile) },
      ['sha', 'subject', 'authoredAt', 'files', 'additions', 'deletions'])),
    commitsTruncated: count, fingerprint: string,
  }, ['source', 'totals', 'files', 'commits', 'fingerprint'])),
  'ticket.diff': method({ key: text, scope: enumeration(TICKET_DIFF_SCOPES), commit: text, paths: { ...array(string), maxItems: TICKET_DIFF_PATHS_LIMIT } }, ['key'], object({
    fingerprint: string, omittedFiles: count, files: array(object({ ...changeFile.properties, patch: string, omitted: enumeration(TICKET_DIFF_OMISSIONS) }, changeFile.required)),
  }, ['fingerprint', 'files', 'omittedFiles'])),
  'ticket.attachment.upload': method(upload, ['name', 'data'], object({ id: text, token: text }, ['id', 'token'])),
  'ticket.create': method({ ...options, ...links, ...uploadRefs, actor: text, title: text, description: string, human_input: { ...text, description: 'The person’s own plain-text words, stored verbatim and shown before AI-supplied detail.' }, epic_fields: epicFields, story_fields: storyFields, supersedes: text, enrich: bool, env: nullableString, deliver_to: nullable, acceptance, project: nullable, prefix: text, reporter: text, assignee: text, labels: strings, spec_paths: strings, spec_tests: specs, ac, story_ac_ids: strings, sourceChannelId: text, sourceThreadId: text, external_source: externalSource, pipeline_failure: pipelineFailure }, []),
  'ticket.update': method({ ...uploadRefs, key: text, actor: text, title: text, description: string, human_input: { ...text, description: 'The person’s own plain-text words. Only a person may replace words the ticket already holds.' }, epic_fields: epicFields, story_fields: storyFieldsPatch, supersedes: nullable, enrichment_done: bool, env: nullableString, deliver_to: nullable, acceptance, type: options.type, priority: options.priority, assignee: nullable, parent: links.parent, worktree_id: nullable, labels: strings, addLabels: strings, removeLabels: strings, addPaths: strings, removePaths: strings,
    specs: specEdits, ac: acUpdate, story_ac_ids: strings }, ['key']),
  'ticket.activity': method({ since: timestamp, limit: positive }, [], object({
    items: array({ anyOf: [
      object({ id: text, kind: enumeration(['review', 'done']), ticketKey: text,
        ticketType: options.type, title: text, at: string, detail: string },
      ['id', 'kind', 'ticketKey', 'ticketType', 'title', 'at']),
      object({ id: text, kind: enumeration(['bot.alert']), botId: text, ticketKey: text, title: text, at: string,
        detail: text, severity: enumeration(['info', 'warning', 'critical']),
        channelId: text, messageId: text, threadRootId: text }, ['id', 'kind', 'botId', 'title', 'at', 'detail', 'severity']),
    ] }),
    readState,
  }, ['items'])),
  'ticket.activity.markRead': method({ lastReadAt: timestamp, readIds: { ...strings, maxItems: ACTIVITY_READ_IDS_LIMIT } }, [], readState),
  'ticket.list': method(listFilter, [], array({ type: 'object', required: ['key', 'status', 'spec_summary'], properties: { waitingReason, waitingDetail } })),
  'ticket.summaries': method({ ...listFilter, revision: { ...text, maxLength: 96 }, keys: strings, ownerOnly: bool, attentionOnly: bool, quickSearch: { ...string, maxLength: 200 } }, [],
    object({ revision: text, rows: array(queueRow), removed: strings }, ['revision'])),
  // The service explains why it refuses a retired target.
  'ticket.transition': method({ key: text, to: enumeration([...TICKET_STATUSES, ...RETIRED_TICKET_TARGETS]), actor: text, reason: string, resolution: enumeration(TICKET_RESOLUTIONS), close: bool, recursive: bool }, ['key', 'to']),
  'ticket.reopen': method({ key: text, to: enumeration(REOPEN_TARGETS), actor: text,
    reason: { ...string, description: 'The concrete changes needed before the next review. Required when the project Bot reopens the ticket.' } }, ['key']),
  'ticket.rework': method({ key: text, actor: text, text }, ['key', 'text']),
  'ticket.deliver': method({ key: text, actor: text, ignore_checks: bool, whatChanged: string, whatVerified: string, reason: string, evidence_summary: string }, ['key']),
  'ticket.comment': method({ key: text, author: text, body: string, ...messageAttachments }, ['key', 'body']),
  'ticket.close': method({ key: text, status: enumeration(['done', 'cancelled']), actor: text, reason: string, resolution: enumeration(TICKET_RESOLUTIONS), recursive: bool }, ['key']),
  'ticket.link': linkMethod({ ...text, description: parentDescription }),
  'ticket.unlink': linkMethod({ type: 'null', description: 'Pass null to clear the parent link.' }),
  'ticket.spec': method({ key: text, actor: text, specs: { ...specEdits, description: 'Omit to inspect existing spec tests, or supply edits to add, change, remove or replace tests.' } }, ['key']),
  'ticket.links': method({ key: text, ...links, remove: bool, actor: text }, ['key']),
  'ticket.session.add': method(session, ['key', 'sessionId', 'model']),
  'ticket.session.update': method(session, ['key', 'sessionId']),
  'router.tick': method({ project: text, model: text, reasoningEffort: text, workerTimeoutMs: positive, dryRun: bool }, [], { type: 'object', required: ['picked_up'] }),
  'router.drain': drainMethod(true),
  'router.resume': drainMethod(false),
  'router.status': method({}, [], object({ draining: bool, active: count, paused: count, limit: positive, max: positive, slots: array({ type: 'object' }),
    heartbeat: nullable, controller, resources: { type: 'object', required: ['controller', 'machine', 'ledger', 'pools', 'remaining'] },
  }, ['draining', 'active', 'paused', 'limit', 'max', 'slots', 'heartbeat', 'controller', 'resources'])),
  'ticket.runtime.list': method({ project: text, status: enumeration(RUNTIME_TODO_STATUSES) }, [], array({ type: 'object' })),
  'ticket.runtime.get': method({ id: text }, ['id'], { type: 'object', required: ['id', 'ticket_key'] }),
} satisfies Record<TicketMethod, { params: JsonSchema; result: JsonSchema }>
