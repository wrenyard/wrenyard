import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { isSea } from 'node:sea'
import { fileURLToPath } from 'node:url'
import { lowerGatedPriority, lowerOwnPriority } from '@wrenyard/execution'
import { runningFromBundle } from '../../layout/suite-root.mts'
import { PiRuntimeService, type PiLaunchSpec } from '../../daemon/execution/pi-runtime-service.mts'

/** The offline CLI can exit after dispatch. A detached Node process owns the same
 * runtime and result ledger a resident daemon would own until this attempt exits. */
export function launchOfflineWorker(spec: PiLaunchSpec): Promise<{ pid: number; hostPid: number }> {
  const args = runningFromBundle
    ? [...(isSea() ? [] : [process.argv[1]]), '--internal-router-worker']
    : ['--import', createRequire(import.meta.url).resolve('tsx'), fileURLToPath(new URL('./offline-worker.mts', import.meta.url)), '--internal-router-worker']
  const child = spawn(process.execPath, args, { detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', () => reject(new Error('Offline pi host exited before launching the worker.')))
    child.once('message', (message: { pid?: number; error?: string }) => {
      child.disconnect()
      child.unref()
      if (message.pid) resolve({ pid: message.pid, hostPid: child.pid! })
      else reject(new Error(message.error ?? 'Offline pi launch failed.'))
    })
    if (process.platform === 'win32' || lowerGatedPriority(child, 'worker')) child.send(spec, error => { if (error) reject(error) })
  })
}

export function serveOfflineWorker(): void {
  if (!process.send) throw new Error('Offline router workers require a parent IPC channel.')
  process.once('message', async (spec: PiLaunchSpec) => {
    if (process.platform === 'win32') lowerOwnPriority('worker')
    const runtime = new PiRuntimeService({ readConfig: () => ({}) })
    try {
      const handle = await runtime.launch(spec)
      process.send!({ pid: handle.pid }, error => { if (error) void handle.kill('system') })
      await handle.wait()
      await runtime.acknowledge(spec.workspace ?? spec.cwd, spec.runId)
    } catch (error) {
      if (process.connected) process.send!({ error: String(error) })
    }
  })
}

if (!runningFromBundle && process.send && process.argv[1] === fileURLToPath(import.meta.url)) serveOfflineWorker()
