// In-process Web contract tests use the daemon's real handlers and stores.
export { normalizeWrenyardServiceConfig } from '../../apps/daemon/lib/config/normalize.mts'
export { renderTerminalPng, verifyAcceptanceArtifact } from '../../apps/daemon/lib/core/router/acceptance.mts'
export { RouterStateStore, workerEventsCopy, workerFiles } from '../../apps/daemon/lib/core/router/state-store.mts'
export { reviewIntentHash } from '../../apps/daemon/lib/core/ticket/intent-tree.mts'
import { recordMerge } from './_ticket-delivery.ts'
import { basename, dirname } from 'node:path'
import { verifyAcceptanceArtifact } from '../../apps/daemon/lib/core/router/acceptance.mts'
import { TicketBoard } from '../../apps/daemon/lib/core/ticket/store.mts'

export async function recordTestDelivery(workspace: string, key: string, files: string[]) {
  const evidence = await Promise.all(files.map(async file => ({
    uri: `state://evidence/${key}/${basename(file)}`, ...await verifyAcceptanceArtifact(file, dirname(file)),
  })))
  return TicketBoard.run(workspace, false, board => recordMerge(board, key, evidence))
}

export { TicketBoard }
export { AgentExecutor, AgentExecutor as PiRuntimeService } from '../../apps/daemon/lib/daemon/execution/index.mts'
export { ChannelStore } from '../../apps/daemon/lib/daemon/services/channel-store.mts'
export { ChannelTicketBridge } from '../../apps/daemon/lib/daemon/services/channel-ticket-bridge.mts'
export { TicketRouterService } from '../../apps/daemon/lib/daemon/services/ticket-router-service.mts'
export { registerChannelHandlers } from '../../apps/daemon/lib/server/handlers/channel.mts'
export { createPiModelDirectory } from '../../apps/daemon/lib/daemon/services/pi-model-directory.mts'
export { registerModelSettingsHandlers } from '../../apps/daemon/lib/server/handlers/model-settings.mts'
export { registerProjectHandlers } from '../../apps/daemon/lib/server/handlers/project.mts'
export { registerTicketHandlers } from '../../apps/daemon/lib/server/handlers/ticket.mts'
export { getWrenyardEventBus } from '../../apps/daemon/lib/events/event-bus.mts'
export { RpcRouter } from '../../apps/daemon/lib/server/rpc-router.mts'
export { resolveWebEvidence } from '../../apps/daemon/lib/server/web-server.mts'
export { installFakePi } from '../../apps/daemon/tests/fake-pi.ts'
export { fixedBudget } from '../../apps/daemon/tests/resource-fixtures.ts'
export { reviewClipPath } from '../../apps/daemon/tests/review-clip.ts'
