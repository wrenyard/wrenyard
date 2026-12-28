// Source: AC opt-in review policy spec (2026-12-06), sections 1 to 3. Only the model turn is scripted.
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { workerContext } from '../lib/core/router/worker-context.mts'
import { WORKTREE_METADATA_DIR } from '../lib/core/storage/legacy-state.mts'
import { localReworkPolicy } from '../lib/core/ticket/rework-policy.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketACItem } from '../lib/core/ticket/types.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { commit, git, initRepo, registerProject } from './worktree-git-fixture.ts'

const item: TicketACItem = { id: 'ac1', title: 'Caption stays readable', status: 'pending', evidence: [], updated_at: '2026-12-06T00:00:00.000Z' }

let root: string, workspace: string, tickets: TicketRouterService, rpc: RpcRouter
const systems: string[] = []
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ac-opt-in-')))
  workspace = join(root, 'workspace')
  systems.length = 0
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: root })
  const runtime = new AgentExecutor({ readConfig })
  vi.spyOn(runtime, 'run').mockImplementation(async (spec: AgentRunSpec, options) => {
    if (spec.systemPrompt) systems.push(spec.systemPrompt)
    options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: 'Acknowledged' })
    return { runId: spec.meta.runId, pid: 0, model: 'bot-model', subscribe: () => () => {}, cancel: async () => {}, result: Promise.resolve({
      status: 'completed' as const, finalText: 'Acknowledged', exitCode: 0, model: 'bot-model', reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false,
    }) }
  })
  tickets = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, tickets, runtime, readConfig)
})

afterEach(async () => {
  await tickets?.stop()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

/** The system prompt the ticket channel Bot runs a real turn with. */
async function ticketBotPrompt(ac?: TicketACItem[]) {
  const { key } = await tickets.operations['ticket.create']({ title: 'Publish the export reference', project: 'sample', ...(ac && { ac }) })
  await call('ticket.chat.send', { key, message: 'Check this ticket' })
  return systems.at(-1)!
}

it('forbids the ticket Bot to ask for screenshots or videos when the ticket declares no AC item', async () => {
  const system = await ticketBotPrompt()
  expect(system).toContain(localReworkPolicy({ ac: [] }))
  expect(system).toContain('the worktree diff and the automated gates (spec tests and CI) only')
  expect(system).toContain('Never start a review with focus evidence on your own initiative.')
  expect(system).not.toContain('Judge each pending or failed AC with ticket_ac_mark')
  expect(system).not.toContain('Missing or incomplete videos or screenshots for the declared AC items')
})

it('keeps the ticket Bot judging declared AC items and binding their evidence when the ticket declares them', async () => {
  const system = await ticketBotPrompt([item])
  expect(system).toContain('Judge each pending or failed AC with ticket_ac_mark after reading its bound evidence with ticket_attachments_view')
  expect(system).toContain('Missing or incomplete videos or screenshots for the declared AC items')
  expect(system).toContain('AC states are pending, passed, failed and skipped. You may mark only passed or failed.')
  expect(system).toContain('You cannot skip ACs, force delivery past checks or close without merging.')
  expect(system).toContain('ac/<id>/ directory')
  expect(system).not.toContain('This ticket declares no AC item')
})

it('keeps visual evidence out of local rework unless the ticket declares AC items or a human asks for it', () => {
  const declared = localReworkPolicy({ ac: [item] })
  expect(declared).toContain('Missing or incomplete videos or screenshots for the declared AC items')
  expect(declared).toContain('ac/<id>/ directory')
  const undeclared = localReworkPolicy({ ac: [] })
  expect(undeclared).toMatch(/If a human explicitly requests visual evidence in this channel, instruct the Worker to capture only the requested evidence[^.]+\. Otherwise, do not ask the Worker for screenshots, videos or other visual evidence or send the ticket back for missing or incomplete media\./)
  expect(undeclared).not.toContain('never ask the Worker')
  expect(undeclared).not.toContain('never send work back')
  expect(undeclared).not.toContain('for the declared AC items')
  expect(localReworkPolicy({})).toBe(undeclared)
})

it('limits Worker capture without AC to explicit human requests even when a review label is present', async () => {
  const ticket = { key: 'SAMPLE-1', project: null, labels: ['review:screenshot'], meta: null, ac: [] }
  const { systemPrompt, taskContext } = await workerContext(workspace, ticket, join(root, 'evidence'))
  expect(taskContext).toBe('## Labels\n["review:screenshot"]')
  expect(systemPrompt).toContain('Only capture product media on explicit human request.')
  expect(systemPrompt).not.toMatch(/declares no AC|screenshots|recordings|\/ac\//)
})

it('directs the Worker to submit declared AC media with the evidence tool', async () => {
  const ticket = { key: 'SAMPLE-1', project: null, labels: [], meta: null, ac: [item] }
  const { systemPrompt, taskContext } = await workerContext(workspace, ticket, join(root, 'evidence'))
  expect(taskContext).toBe('')
  expect(systemPrompt).toContain('ac1: Caption stays readable')
  expect(systemPrompt).toContain('call the `evidence` tool with file, description and the matching ac id')
  expect(systemPrompt).toContain('archive location automatically')
  expect(systemPrompt).not.toContain('WRENYARD_EVIDENCE_DIR')
  expect(systemPrompt).not.toContain('ac/<id>')
  expect(systemPrompt).not.toContain('write a Markdown description beside it')
})

it('verifies a review-labeled candidate without visual media when no AC is declared and still blocks unmet AC items', async () => {
  const state = join(root, 'state')
  const checkout = initRepo(root, 'sample')
  registerProject(workspace, 'sample', checkout)
  const base = git(checkout, 'rev-parse', 'HEAD')
  const metadataDir = join(state, 'worktrees', WORKTREE_METADATA_DIR)
  mkdirSync(metadataDir, { recursive: true })

  const stageCandidate = async (options: { todoId: string; title: string; labels?: string[]; ac?: TicketACItem[] }) => {
    const { todoId, title, labels, ac } = options
    const branch = `wrenyard/${todoId}`
    const worktree = join(state, 'worktrees', todoId)
    git(checkout, 'worktree', 'add', '-b', branch, worktree, base)
    writeFileSync(join(metadataDir, `${todoId}.json`), JSON.stringify({ id: todoId, project: 'sample', path: worktree }))
    writeFileSync(join(worktree, 'tracked.txt'), `${todoId}\n`)
    const candidate = commit(worktree, 'feat: update candidate logic', 'tracked.txt')
    const { key } = await tickets.operations['ticket.create']({ title, project: 'sample', ...(labels && { labels }), ...(ac && { ac }) })
    TicketBoard.run(workspace, false, board => {
      board.claim(key, { todo_id: todoId, worktree_id: todoId, branch })
      board.handoff(key, candidate)
    })
    const now = new Date().toISOString()
    tickets.engine.state.writeTodo({
      id: todoId, ticket_key: key, project: 'sample', status: 'ready', attempt: 1,
      worktree_id: todoId, worktree_path: worktree, branch, base_sha: base,
      candidate_commit: candidate, verified_commit: null, merged_commit: null,
      worker: { client: 'pi', model: 'bot-model', reasoning_effort: 'low', pid: null,
        started_at: now, finished_at: now, exit_code: 0, result_file: join(root, `${todoId}-result.json`) },
      error: null, blocked_reason: null, created_at: now, updated_at: now,
    })
    await call('router.tick', { project: 'sample' })
    return { key, candidate, ticket: await call('ticket.get', { key }), todo: await call('ticket.runtime.get', { id: todoId }) }
  }

  const labelOnly = await stageCandidate({
    todoId: 'a1b2c3d4', title: 'Update logic without visual AC', labels: ['review:screenshot', 'review:video'],
  })
  expect(labelOnly.ticket.meta?.last_failure).toBeUndefined()
  expect(labelOnly.ticket.meta?.acceptance_evidence).toEqual([])
  expect(labelOnly.todo.verified_commit).toBe(labelOnly.candidate)
  expect(labelOnly.todo).not.toHaveProperty('visual_candidates')

  const withAC = await stageCandidate({
    todoId: 'b2c3d4e5', title: 'Require media for declared AC', ac: [item],
  })
  expect(withAC.ticket.meta?.last_failure).toMatchObject({
    code: 'acceptance_failed',
    detail: 'Rework requires fresh product screenshots or video in the current evidence directory.',
  })
  expect(withAC.todo.verified_commit).toBeNull()
})
