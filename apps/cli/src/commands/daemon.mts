
import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { resolveWrenyardConfigPath } from '@wrenyard/daemon/config'
import { packagedDaemonLaunch } from '@wrenyard/daemon/daemon/launch'
import { bundledSuiteRoot, readSuiteVersion, runningFromBundle } from '@wrenyard/daemon/layout/suite-root'
import {
  compareVersions, PREVIOUS_SUITE_VERSION_ENV, readCurrentVersion, REJECTED_SUITE_VERSION_ENV,
  resolveManagedInstall, SELF_UPDATE_EXIT_CODE, writeCurrentVersion,
} from '@wrenyard/daemon/layout/managed-install'
import { resolveWrenyardIpcPath } from '@wrenyard/control'
import { requireNoPositionals } from '../helpers.mts'
import { isHelpRequest, loadServiceConfigForCli, servicePayload, waitForIpcReachable, writeServicePayload } from '../shared.mts'
import { readDaemonSupervisorStatus, stopDaemonProcess } from '../daemon-supervisor.mts'
import { daemonService, serviceLaunch } from '../daemon-service.mts'
import { handleStatus } from './status.mts'

/**
 * The foreground owner entrypoint. From source the daemon runs in this process
 * (`runWrenyardService` owns the ready/shutdown IPC contract, first-signal drain
 * and second-signal force); the installed CLI runs the bundled daemon in the
 * foreground and follows the managed version pointer on an update exit.
 */
export async function handleDaemonRun(args: string[]): Promise<number> {
  if (!runningFromBundle) {
    const { runWrenyardService } = await import('@wrenyard/daemon/bootstrap')
    return await runWrenyardService(args)
  }
  const { values } = parseArgs({ args, options: { config: { type: 'string' }, 'work-dir': { type: 'string' } }, allowPositionals: true, strict: false })
  const configPath = resolveWrenyardConfigPath(values.config)
  const workDir = typeof values['work-dir'] === 'string' ? resolve(bundledSuiteRoot, values['work-dir']) : undefined
  const layout = resolveManagedInstall(bundledSuiteRoot)
  const install = layout?.version === readSuiteVersion(bundledSuiteRoot) ? layout : undefined
  let version = install?.version
  let previousVersion: string | undefined
  let rejectedVersion: string | undefined

  // The daemon receives the terminal's signals itself and drains; this process only waits.
  const ignore = (): void => {}
  process.on('SIGINT', ignore)
  process.on('SIGTERM', ignore)
  try {
    while (true) {
      const suite = install && version ? join(install.versionsDir, version, 'wrenyard') : bundledSuiteRoot
      const launch = packagedDaemonLaunch(suite, configPath)
      if (workDir) launch.args.push('--work-dir', workDir)
      const startedAt = performance.now()
      const code = await runDaemonChild(launch, {
        ...process.env,
        [PREVIOUS_SUITE_VERSION_ENV]: previousVersion,
        [REJECTED_SUITE_VERSION_ENV]: rejectedVersion,
      })
      if (!install || !version) return code
      if (code === SELF_UPDATE_EXIT_CODE) {
        const next = await readCurrentVersion(install.root)
        if (compareVersions(next, version) <= 0 || next === rejectedVersion) return code
        previousVersion = version
        version = next
      } else if (code !== 0 && previousVersion && performance.now() - startedAt < 60_000) {
        await writeCurrentVersion(install.root, previousVersion)
        console.error(`wrenyard: daemon ${version} exited during startup, rolling back to ${previousVersion}`)
        rejectedVersion = version
        version = previousVersion
        previousVersion = undefined
      } else {
        return code
      }
    }
  } finally {
    process.off('SIGINT', ignore)
    process.off('SIGTERM', ignore)
  }
}

function runDaemonChild(launch: ReturnType<typeof packagedDaemonLaunch>, env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise<number>((resolveExit) => {
    const child = spawn(launch.command, launch.args, { cwd: launch.cwd, stdio: 'inherit', windowsHide: true, env })
    child.once('error', (error) => {
      console.error(`wrenyard: failed to start the bundled daemon: ${error.message}`)
      resolveExit(1)
    })
    child.once('exit', (code, signal) => resolveExit(code ?? (signal ? 1 : 0)))
  })
}

export async function handleDaemonService(action: 'install' | 'uninstall', args: string[]): Promise<number> {
  const usage = `wrenyard daemon ${action}${action === 'install' ? ' [--config path]' : ''} [--json]`
  if (isHelpRequest(args)) {
    console.log(`Usage: ${usage}`)
    return 0
  }
  const { values } = parseArgs({ args, options: {
    ...(action === 'install' && { config: { type: 'string' as const } }),
    json: { type: 'boolean' },
  } })
  const service = daemonService()
  if (action === 'uninstall') {
    await service.uninstall()
    if (values.json) writeServicePayload(servicePayload({ installed: false }))
    else console.log('Wrenyard daemon service uninstalled')
    return 0
  }

  const options = loadServiceConfigForCli(values.config)
  if (!options.config.service.enabled) throw new Error('Wrenyard daemon service is disabled by config')
  if ((await readDaemonSupervisorStatus(options)).running) {
    throw new Error('A Wrenyard daemon is already running. Stop it before installing the service.')
  }
  const launch = await serviceLaunch(options.resolvedConfigPath)
  const ipcPath = resolveWrenyardIpcPath(process.env, options)
  service.install(launch, ipcPath)
  let ready = false
  try {
    await waitForIpcReachable(ipcPath, 30_000)
    const code = await handleStatus(args)
    ready = code === 0
    return code
  } finally {
    if (!ready) await service.uninstall()
  }
}

export async function handleDaemonStop(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      force: { type: 'boolean' },
      json: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  })
  requireNoPositionals(positionals, 'wrenyard daemon stop [--config path] [--force] [--json]')


  const { config, resolvedConfigPath } = loadServiceConfigForCli(values.config, values)
  await stopDaemonProcess({ config, resolvedConfigPath, shutdownForce: values.force === true })
  if (values.json) {
    // Structured success keeps the same exit contract while giving callers a
    // machine-readable stop acknowledgement.
    writeServicePayload(servicePayload({
      stopped: true,
    }))
    return 0
  }
  console.log('Wrenyard daemon stopped')
  return 0
}
