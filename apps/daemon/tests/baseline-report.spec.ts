import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketChatService } from '../lib/daemon/services/ticket-chat-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { fixedBudget } from './resource-fixtures.ts'

// Baseline disposition contract. Replace only the channel transport. No model or Git process runs.
it('retries the same baseline report until acknowledged and keeps the candidate out of coding rounds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'baseline-'))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir: root })
  const runtime = new PiRuntimeService({ readConfig, resolveExecutable: async () => { throw new Error('Unexpected Pi launch') } })
  const budget = await fixedBudget()
  const service = new TicketRouterService(root, readConfig, budget, runtime)
  try {
    const project = join(root, 'projects', 'sample')
    await mkdir(project, { recursive: true })
    await writeFile(join(project, 'sample.wyproj'), JSON.stringify({ name: 'sample', description: 'Sample', hosts: { [hostname()]: root }, git: {} }))
    const id = 'cafe1234'
    const candidate = 'a'.repeat(40)
    const ticket = TicketBoard.run(root, false, board => {
      const { key } = board.create({ title: 'Check target', project: 'sample', status: 'todo' })
      board.claim(key, { todo_id: id, worktree_id: id, branch: 'feature' })
      return board.recordIntegrationFailure(key, { code: 'integration_ci_failed', target: 'main@bbbbbbb', command: 'check', exit: 1,
        log_uri: 'state://evidence/fixture', at: new Date().toISOString(), baseline: { commit: 'b'.repeat(40), fingerprint: 'diagnostic' } }, 'Target failed')
    })
    service.engine.state.writeTodo({ id, project: 'sample', ticket_key: ticket.key, attempt: 1, worktree_id: id, candidate_commit: candidate,
      status: 'awaiting_bot', worker: { result_file: 'result.json' } } as RuntimeTodoRecord)
    const deliver = vi.fn(async () => {}).mockRejectedValueOnce(new Error('offline'))
    const chat = new TicketChatService(service, runtime, undefined, deliver)
    const current = () => TicketBoard.run(root, true, board => board.view(ticket.key))
    await chat.reconcile()
    expect(current().status).toBe('in_progress')
    await chat.reconcile()
    await chat.reconcile()
    expect(deliver).toHaveBeenCalledTimes(2)
    expect(deliver.mock.calls[1]).toEqual(deliver.mock.calls[0])
    expect(deliver).toHaveBeenCalledWith({ kind: 'ticket', key: ticket.key }, expect.objectContaining({
      address: { kind: 'channel', root: 'sample' }, report: { category: 'external_blocker' },
    }))
    expect(current().status).toBe('blocked')
    expect(current().meta?.worker_rounds ?? 0).toBe(0)
    expect(service.engine.state.readTodo(id).candidate_commit).toBe(candidate)
  } finally {
    await service.stop()
    await runtime.shutdown()
    await budget.close()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
