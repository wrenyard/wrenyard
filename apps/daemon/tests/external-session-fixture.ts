import { ProjectManager } from '../lib/core/project/manager.mts'
import type { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import type { WrenyardServiceConfig } from '../lib/config/types.mts'

/** The external Pi session service of a fixture workspace, sharing the runtime under test. */
export function externalSessions(workspaceRoot: string, runtime: PiRuntimeService, readConfig: () => Pick<WrenyardServiceConfig, 'models' | 'router'>) {
  return new TicketSessionService(workspaceRoot, new ProjectManager({ workspaceRoot }), runtime, readConfig)
}
