// Source: E2E opt-in review policy spec (2026-12-06), sections 1 to 3. Only the model turn is scripted.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { workerContext } from '../lib/core/router/worker-context.mts'
import { localReworkPolicy } from '../lib/core/ticket/rework-policy.mts'
import type { TicketE2EItem } from '../lib/core/ticket/types.mts'
import { PiRuntimeService, type PiLaunchSpec } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

const item: TicketE2EItem = { id: 'e1', title: 'Caption stays readable', status: 'pending', evidence: [], updated_at: '2026-12-06T00:00:00.000Z' }

let root: string, workspace: string, tickets: TicketRouterService, rpc: RpcRouter
const systems: string[] = []
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'e2e-opt-in-'))
  workspace = join(root, 'workspace')
  systems.length = 0
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: root })
  const runtime = new PiRuntimeService({ readConfig })
  vi.spyOn(runtime, 'launch').mockImplementation(async (spec: PiLaunchSpec, options) => {
    if (spec.bot?.system) systems.push(spec.bot.system)
    options?.onEvent?.({ type: 'record', runId: spec.runId, attempt: 0, record: { type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Acknowledged' }] } } })
    return { runId: spec.runId, pid: 0, model: 'bot-model', subscribe: () => () => {}, kill: async () => {}, wait: async () => ({
      exitCode: 0, model: 'bot-model', reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false,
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
async function ticketBotPrompt(e2e?: TicketE2EItem[]) {
  const { key } = await tickets.operations['ticket.create']({ title: 'Publish the export reference', project: 'sample', ...(e2e && { e2e }) })
  await call('ticket.chat.send', { key, message: 'Check this ticket' })
  return systems.at(-1)!
}

it('forbids the ticket Bot to ask for screenshots or videos when the ticket declares no E2E item', async () => {
  const system = await ticketBotPrompt()
  expect(system).toContain(localReworkPolicy({ e2e: [] }))
  expect(system).toContain('the candidate diff and the automated gates (spec tests and CI) only')
  expect(system).toContain('Never start a review with focus evidence on your own initiative.')
  expect(system).not.toContain('Judge every E2E item with ticket_e2e_mark')
  expect(system).not.toContain('Missing or incomplete videos or screenshots for the declared E2E items')
})

it('keeps the ticket Bot judging declared E2E items and binding their evidence when the ticket declares them', async () => {
  const system = await ticketBotPrompt([item])
  expect(system).toContain('Judge every E2E item with ticket_e2e_mark after reading its bound evidence with evidence_view')
  expect(system).toContain('Missing or incomplete videos or screenshots for the declared E2E items')
  expect(system).toContain('e2e/<id>/ directory')
  expect(system).not.toContain('This ticket declares no E2E item')
})

it('keeps visual evidence out of local rework unless the ticket declares E2E items or a human asks for it', () => {
  const declared = localReworkPolicy({ e2e: [item] })
  expect(declared).toContain('Missing or incomplete videos or screenshots for the declared E2E items')
  expect(declared).toContain('e2e/<id>/ directory')
  const undeclared = localReworkPolicy({ e2e: [] })
  expect(undeclared).toMatch(/If a human explicitly requests visual evidence in this channel, instruct the Worker to capture only the requested evidence[^.]+\. Otherwise, do not ask the Worker for screenshots, videos or other visual evidence or send the ticket back for missing or incomplete media\./)
  expect(undeclared).not.toContain('never ask the Worker')
  expect(undeclared).not.toContain('never send work back')
  expect(undeclared).not.toContain('for the declared E2E items')
  expect(localReworkPolicy({})).toBe(undeclared)
})

it('limits Worker capture without E2E to explicit human requests even when a review label is present', async () => {
  const ticket = { key: 'SAMPLE-1', project: null, labels: ['review:screenshot'], meta: null, e2e: [] }
  const { systemPrompt, taskContext } = await workerContext(workspace, ticket, join(root, 'evidence'))
  expect(taskContext).toBe('## Labels\n["review:screenshot"]')
  expect(systemPrompt).toContain('Only capture product media on explicit human request.')
  expect(systemPrompt).not.toMatch(/declares no E2E|screenshots|recordings|\/e2e\//)
})

it('directs the Worker to submit declared E2E media with the evidence tool', async () => {
  const ticket = { key: 'SAMPLE-1', project: null, labels: [], meta: null, e2e: [item] }
  const { systemPrompt, taskContext } = await workerContext(workspace, ticket, join(root, 'evidence'))
  expect(taskContext).toBe('')
  expect(systemPrompt).toContain('e1: Caption stays readable')
  expect(systemPrompt).toContain('call the `evidence` tool with file, description and the matching e2e id')
  expect(systemPrompt).toContain('archive location automatically')
  expect(systemPrompt).not.toContain('WRENYARD_EVIDENCE_DIR')
  expect(systemPrompt).not.toContain('e2e/<id>')
  expect(systemPrompt).not.toContain('write a Markdown description beside it')
})
