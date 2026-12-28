import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

const normalize = (router: unknown, warn?: (message: string) => void) => normalizeWrenyardServiceConfig({ router }, { configDir: tmpdir(), env: {}, warn }).router

// Dynamic compute resource control spec, DRC_3f.
describe('router configuration and public admission status', () => {
  it('ignores a legacy limit, warns on startup reads, and preserves other router settings', () => {
    const warn = vi.fn()
    const router = { concurrency: 8, workerTimeoutMs: 5_400_000 }
    expect(normalize(router, warn)).toEqual({ workerTimeoutMs: 5_400_000 })
    expect(normalize(router)).not.toHaveProperty('concurrency')
    expect(warn).toHaveBeenCalledExactlyOnceWith('router.concurrency is ignored; admission is dynamic')
    expect(router.concurrency).toBe(8)
  })

  it('drops invalid workerTimeoutMs values and ignores retired timeout and reviewer tool-call keys', () => {
    for (const workerTimeoutMs of [0, -1, 1.5, '600000', null]) {
      expect(normalize({ workerTimeoutMs })?.workerTimeoutMs).toBeUndefined()
    }
    expect(normalize({ botTimeoutMs: 1_800_000, reviewerMaxToolCalls: 200 })).toBeUndefined()
    expect(normalizeWrenyardServiceConfig({ bots: { turnTimeoutMs: 1_800_000 } }, { configDir: tmpdir(), env: {} })).not.toHaveProperty('bots')
  })

  it('rejects the removed IPC argument and reports the sampled admission state and resource watermarks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-config-'))
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root } }, { configDir: root })
    const budget = await fixedBudget(3)
    const runtime = new AgentExecutor({ readConfig })
    const service = new TicketRouterService(root, readConfig, budget, runtime)
    const rpc = new RpcRouter()
    registerTicketHandlers(rpc, service, runtime, readConfig)
    try {
      await expect(rpc.invoke('router.tick', { concurrency: 2 })).rejects.toMatchObject({ code: -32602 })
      const status = await rpc.invoke('router.status', {})
      expect(status).not.toHaveProperty('concurrency')
      expect(status).toMatchObject({ limit: 3, max: 8, active: 0, controller: { open: true, zone: 'green', limit: 3 }, resources: {
        machine: { memUsedPct: 30, cpuBusyPct: 10, diskFreeGB: 40, swapSlopeMBPerMin: 0 },
        pools: { 'pi-worker': { active: 0 }, bash: { active: 0, queued: 0 } },
      } })
    } finally {
      await service.stop()
      await runtime.shutdown()
      budget.close()
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
