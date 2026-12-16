/**
 * Public surface of the Wrenyard daemon package.
 *
 * The daemon owns task/execution lifecycle, business persistence and the
 * product IPC server. The CLI application consumes the daemon through the
 * subpath exports declared in package.json rather than reaching into `lib/`.
 */
export { WrenyardDaemon, startWrenyardDaemon } from './daemon/daemon.mts'
export type { WrenyardDaemonOptions, WrenyardDaemonDeps, WrenyardDaemonStartedInfo, RunningWrenyardDaemon } from './daemon/daemon.mts'
export { runWrenyardService } from './server-bootstrap/service.mts'
export { connectIpcWrenyardClient } from './control/ipc-client.mts'
export type { ConnectIpcWrenyardClientOptions } from './control/ipc-client.mts'
export { WrenyardClient } from './control/client.mts'
export { resolveWrenyardServiceIpcPath } from './control/ipc-server.mts'
