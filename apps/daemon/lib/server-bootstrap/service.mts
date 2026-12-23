import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { isMainThread, workerData } from 'node:worker_threads'
import { DATABASE_WORKER_ROLE } from '../db/worker-protocol.mts'
import { loadWrenyardServiceConfig, resolveWrenyardConfigPath, type WrenyardServiceConfig } from '../config/index.mts'
import { WrenyardDaemon, writeDaemonLog, type WrenyardDaemonDeps } from '../daemon/daemon.mts'
import { inheritUserEnvironment } from './user-environment.mts'

function requireNoPositionals(positionals: string[], usage: string): void {
  if (positionals.length > 0) {
    throw new Error(`Unexpected positional argument: ${positionals[0]}\nUsage: ${usage}`)
  }
}

const defaultConfigPath = resolveWrenyardConfigPath()

function resolveConfigPath(value: unknown): string {
  return typeof value === 'string' && value.trim() ? resolve(value.trim()) : defaultConfigPath
}

function applyServiceCliOverrides(config: WrenyardServiceConfig, values: Record<string, unknown>): void {
  if (typeof values['work-dir'] === 'string') config.workspaceRoot = resolve(values['work-dir'])
}

function loadServiceConfigForDaemon(configPathValue: unknown, values: Record<string, unknown> = {}): {
  config: WrenyardServiceConfig
  resolvedConfigPath: string
} {
  const resolvedConfigPath = resolveConfigPath(configPathValue)
  const config = loadWrenyardServiceConfig(resolvedConfigPath, { warn: message => writeDaemonLog('warn', message) })
  applyServiceCliOverrides(config, values)
  return { config, resolvedConfigPath }
}

export async function runWrenyardService(args = process.argv.slice(2), deps?: WrenyardDaemonDeps,
  inheritEnvironment: () => Promise<void> = inheritUserEnvironment): Promise<number> {
  if (!isMainThread && workerData === DATABASE_WORKER_ROLE) {
    await import('../db/database-worker.mts')
    return 0
  }

  const { values, positionals } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      'work-dir': { type: 'string' },
    },
    allowPositionals: true,
    strict: true,
  })
  requireNoPositionals(positionals, 'wrenyard daemon run [--config path]')

  const { config, resolvedConfigPath } = loadServiceConfigForDaemon(values.config, values)
  if (!config.service.enabled) throw new Error('Wrenyard daemon service is disabled by config')

  // A supplied --work-dir always pins the workspace root to whoever launched the
  // daemon, even when its value equals the config-declared root. Reporting the
  // pin explicitly from the bootstrap (rather than inferring it by comparing the
  // effective root against the config) makes workspace.switch refuse a
  // CLI-pinned root with the CLI reason in that case too. With no --work-dir the
  // field is left undefined so the constructor keeps its environment inference
  // (WRENYARD_WORKSPACE) unchanged.
  const workspacePinSource = typeof values['work-dir'] === 'string' ? 'cli' as const : undefined

  const daemon = new WrenyardDaemon({
    config,
    configPath: resolvedConfigPath,
    deps,
    workspacePinSource,
    // Ready logs and the parent-process notification are the named startup
    // notification; run() does not call start() a second time to learn about it.
    onStarted: ({ ipcPath }) => {
      // The shared daemon logger appends every line to <state>/logs/daemon.log
      // as well as stderr, so the foreground owner's startup lines and all
      // runtime diagnostics land in one file with no duplicate writers.
      writeDaemonLog('info', `listening (IPC ${ipcPath})`)
      writeDaemonLog('info', `workspace: ${config.workspaceRoot}`)
      if (process.connected && process.send) {
        // The no-op callback routes a channel-closed send error to the callback
        // instead of the process 'error' event when the parent disconnected
        // during bootstrap.
        process.send('ready', () => {})
      }
    },
  })

  // Handlers are installed before run() so a signal, a parent message or a
  // parent IPC disconnect that arrives during bootstrap is recorded on the
  // daemon rather than lost. The first SIGINT/SIGTERM requests a graceful
  // shutdown that drains admitted work; a second escalates to a forced close.
  // A disconnect requests the same graceful drain and never forces cancellation.
  let signalCount = 0
  const onSignal = (signal: NodeJS.Signals): void => {
    signalCount += 1
    daemon.requestShutdown(signalCount > 1 ? `${signal} (forced)` : signal, signalCount > 1)
  }
  process.on('SIGTERM', () => { onSignal('SIGTERM') })
  process.on('SIGINT', () => { onSignal('SIGINT') })
  process.on('message', (msg) => {
    if (msg === 'shutdown') daemon.requestShutdown('process shutdown message')
  })
  process.on('disconnect', () => { daemon.requestShutdown('parent disconnected') })

  // Every command the daemon starts later derives its environment from process.env.
  await inheritEnvironment()

  // run() owns start -> await shutdown request -> drain -> close -> exit code.
  const exitCode = await daemon.run()
  if (process.connected) process.disconnect()
  return exitCode
}
