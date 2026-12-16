import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { WrenyardServiceConfig } from '../lib/config/types.mts'
import type { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createBotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import type { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import type { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import type { RpcRouter } from '../lib/server/rpc-router.mts'
import type { Sandbox } from '../../../tests/spec/_sandbox.ts'

export function initTicketSandbox(box: Sandbox) {
  return box.init({ router: { intervalMs: 3600000 }, models: { default: { model: 'fixture/model' } } },
    { piFixture: new URL('./fixtures/ticket-pi.cjs', import.meta.url) })
}

export function startTicketSandbox(box: Sandbox) {
  return box.start(['--import', 'tsx', fileURLToPath(new URL('./daemon-resource-fixture.mts', import.meta.url))])
}

export async function ticketChannelKernel(tickets: TicketRouterService, channels: ChannelStore, rpc: RpcRouter, runtime: PiRuntimeService,
  readConfig: () => WrenyardServiceConfig, stateRoot: string, root: string) {
  const workspaceRoot = tickets.workspace
  registerProjectHandlers(rpc, { workspaceRoot })
  const kernel = createBotAgentKernel({ workspaceRoot, workspaceBotsDir: join(workspaceRoot, 'bots'), deviceBotsDir: join(stateRoot, 'device-bots'),
    stateDir: join(stateRoot, 'bots'), channels, rpc, piRuntime: runtime, readConfig,
    deliverTicketMessage: (ticket, trigger, author) => tickets.chat!.receiveMessage(ticket, trigger, author), log: () => {} })
  const roots = new Set([root])
  await kernel.reconcileProjectBots(roots, roots)
  await kernel.start()
  return { deliverMessage: kernel.deliverMessage, stop: () => kernel.stop() }
}
