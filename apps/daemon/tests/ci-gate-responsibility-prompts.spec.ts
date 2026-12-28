// Source: docs/specs/2026-12-26/wrenyard-ci-gate-responsibility-prompts.md
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotPermission } from '@wrenyard/protocol/agent'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { formatWorkerContext } from '../lib/core/router/worker-context.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import type { BotAgentEntry } from '../lib/daemon/services/bot-agents/config.mts'
import { defineBotAgent } from '../lib/daemon/services/bot-agents/kernel.mts'
import { plannerSystem } from '../lib/daemon/services/planner-context.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

function projectBotEntry(tools: BotPermission[]): BotAgentEntry {
  return {
    id: 'wrenyard-bot',
    location: 'device',
    directory: '/config/bots/wrenyard-bot',
    configPath: '/config/bots/wrenyard-bot/bot.json',
    identityPath: '/config/bots/wrenyard-bot/IDENTITY.md',
    memoryDir: '/config/bots/wrenyard-bot/memory',
    routinesDir: '/config/bots/wrenyard-bot/routines',
    primary: false,
    warnings: [],
    change: { config: '', identity: '', agents: '', memory: '', routines: '' },
    signature: '',
    configText: '',
    identityText: '',
    agentsText: '',
    config: { primary: false, enabled: true, notifications: true, pinned: false, tools },
    identity: { name: '#wrenyard', body: '' },
  }
}

describe('CI gate responsibility and tiered testing prompts (L1/L2)', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    while (cleanups.length) await cleanups.pop()!()
  })

  it('requires Workers to treat automation.ci and spec_tests as mandatory and escalate command or baseline faults with evidence', () => {
    const { systemPrompt } = formatWorkerContext(
      '/workspace',
      {
        key: 'APP-1',
        project: 'sample',
        labels: [],
        meta: null,
        spec_tests: [{
          id: 'ST-1',
          feature: 'Prompts',
          rule: 'CI gates',
          example: 'Pass targeted checks',
          kind: 'example',
          status: 'pending',
          command: 'pnpm test:prompts',
          updated_at: '2026-12-26T00:00:00.000Z',
        }],
      },
      '/state/evidence/APP-1/current',
      [],
      { agents: [], checks: [{ command: 'pnpm lint' }], rootContextFiles: [], skills: [] },
    )

    expect(systemPrompt).toContain('automation.ci / delivery.checks')
    expect(systemPrompt).toContain('spec_tests')
    expect(systemPrompt).toContain('mandatory delivery obligation')
    expect(systemPrompt).toContain('Never dismiss, ignore, or evade a failing check as unrelated to this ticket.')
    expect(systemPrompt).toContain('broken check command or a pre-existing main-branch baseline failure outside your context')
    expect(systemPrompt).toContain('do not blindly edit unrelated code')
    expect(systemPrompt).toContain('report it to the ticket Bot with concrete reproduction evidence')
    expect(systemPrompt).toContain('- delivery.checks: pnpm lint')
    expect(systemPrompt).toContain('- spec_tests ST-1: pnpm test:prompts')
  })

  it('requires the Ticket Bot to fix in-scope failures via Worker and escalate command or baseline faults to the project Bot', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ci-gate-ticket-bot-')))
    const workspace = join(root, 'workspace')
    const systems: string[] = []
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: root })
    const runtime = new AgentExecutor({ readConfig })
    vi.spyOn(runtime, 'run').mockImplementation(async (spec: AgentRunSpec, options) => {
      if (spec.systemPrompt) systems.push(spec.systemPrompt)
      options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText: 'Checked.' })
      return {
        runId: spec.meta.runId,
        pid: 0,
        model: 'bot-model',
        subscribe: () => () => {},
        cancel: async () => {},
        result: Promise.resolve({
          status: 'completed' as const,
          finalText: 'Checked.',
          exitCode: 0,
          model: 'bot-model',
          reasoningEffort: 'default',
          outputStarted: true,
          timedOut: false,
          cancelled: false,
        }),
      }
    })
    const tickets = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    cleanups.push(async () => {
      await tickets.stop()
      await rm(root, { recursive: true, force: true })
    })
    const rpc = new RpcRouter()
    registerTicketHandlers(rpc, tickets, runtime, readConfig)
    const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>

    const { key } = await tickets.operations['ticket.create']({ title: 'Verify gate responsibility', project: 'wrenyard' })
    await call('ticket.chat.send', { key, message: 'Check failing test gate' })
    const system = systems.at(-1)!

    expect(system).toContain('automation.ci / delivery.checks and spec_tests')
    expect(system).toContain('Never dismiss, excuse, or skip a failing check as unrelated to this ticket.')
    expect(system).toContain('within this ticket’s scope, immediately resume the main Worker to fix it')
    expect(system).toContain('broken or out-of-scope check command or an unrelated main-branch baseline failure')
    expect(system).toContain('immediately escalate privately to "@wrenyard-bot"')
    expect(system).toContain('update spec_tests or file a blocking Bug ticket')
  })

  it('guides the Planner to rely on automation.ci for lint/unit tests and add spec_tests only on demand', () => {
    expect(plannerSystem).toContain('automation.ci / delivery.checks')
    expect(plannerSystem).toContain('already runs routine lint and unit tests on every ticket')
    expect(plannerSystem).toContain('add precise, executable spec_tests only on demand')
    expect(plannerSystem).toContain('higher-level verification')
    expect(plannerSystem).toContain('never pack heavy full-suite commands into every ticket')
  })

  it('gives the Project Owner Bot explicit two-path ruling instructions for test-failure escalations', () => {
    const { system } = defineBotAgent(projectBotEntry(['message']), [], 'wrenyard')

    expect(system).toContain('automation.ci / delivery.checks and spec_tests')
    expect(system).toContain('never dismiss a failing test as unrelated or bypass checks casually')
    expect(system).toContain('check command is written incorrectly or out of scope for the ticket')
    expect(system).toContain('directly update the ticket’s spec_tests with ticket_spec')
    expect(system).toContain('genuine main-branch baseline defect outside the ticket’s scope')
    expect(system).toContain('create a blocking Bug ticket via ticket_create (type: "bug", blocks: ["<KEY>"])')
    expect(system).toContain('send it back with ticket_rework')
  })
})
