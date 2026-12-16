import { vi } from 'vitest'
import type { DurableDevice, TestDaemon } from './durable-fixture.ts'
import { SimulatedProcess } from './durable-simulated-process.ts'
import { fixedMachine } from './resource-fixtures.ts'

/** A restarted daemon shares no module state with its predecessor. */
async function loadDaemon() {
  vi.resetModules()
  // The vacuum check of an existing database runs on a worker thread, which a simulated crash cannot stop.
  vi.doMock('../lib/db/auto-vacuum-convert.mts', () => ({ ensureIncrementalAutoVacuum: async () => ({ converted: false, mode: 2 }) }))
  await import('./durable-crash-points.mts')
  const { WrenyardDaemon } = await import('../lib/daemon/daemon.mts')
  const { loadWrenyardServiceConfig } = await import('../lib/config/index.mts')
  return { WrenyardDaemon, loadWrenyardServiceConfig }
}

/** The complete daemon in this process, behind a simulated process boundary and on a module graph of its own. */
export function launchInProcess(device: DurableDevice): TestDaemon {
  const host = new SimulatedProcess()
  let shutdown: ((reason: string) => void) | undefined
  const ready = new Promise<void>((resolve, reject) => {
    void host.closed.then(([code, signal]) => reject(new Error(`The daemon stopped with ${code ?? signal} before it was ready.\n${host.log}`)))
    host.run(async () => {
      const { WrenyardDaemon, loadWrenyardServiceConfig } = await loadDaemon()
      const daemon = new WrenyardDaemon({ config: loadWrenyardServiceConfig(device.config), configPath: device.config,
        deps: { resourceSampler: { sample: async () => ({ machine: fixedMachine(), processes: [], stateDiskMB: 0 }) } },
        onStarted: () => resolve() })
      shutdown = daemon.requestShutdown
      host.exit(await daemon.run())
    }).catch(reject)
  })
  return {
    pid: host.pid,
    inProcess: true,
    ready,
    closed: host.closed,
    kill(signal) {
      if (signal === 'SIGKILL') host.crash()
      else if (!host.stopped) host.run(() => shutdown?.(signal))
    },
  }
}
