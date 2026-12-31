import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { isSea } from 'node:sea'
import { fileURLToPath } from 'node:url'
import { lowerGatedPriority, lowerOwnPriority } from '@wrenyard/execution'
import { runningFromBundle } from '../../layout/suite-root.mts'
import { AgentExecutor, type AgentRunSpec } from '../../daemon/execution/index.mts'
import { createWorkerEvidenceTool, type WorkerEvidenceConfig } from './worker-evidence-tool.mts'

interface OfflineWorkerPayload {
  readonly spec: AgentRunSpec
  readonly workerEvidence?: WorkerEvidenceConfig
}

/**
 * The offline CLI can exit after dispatch. A detached Node process owns the same
 * executor and result ledger a resident daemon would own until this attempt exits.
 */
export function launchOfflineWorker(
  spec: AgentRunSpec,
  workerEvidence?: WorkerEvidenceConfig,
): Promise<{ pid: number; hostPid: number }> {
  const args = runningFromBundle
    ? [...(isSea() ? [] : [process.argv[1]]), '--internal-router-worker']
    : ['--import', createRequire(import.meta.url).resolve('tsx'), fileURLToPath(new URL('./offline-worker.mts', import.meta.url)), '--internal-router-worker']
  // Keep detached: false on Windows so libuv passes CREATE_NO_WINDOW instead of DETACHED_PROCESS;
  // child.unref() still lets the offline CLI exit without waiting for the worker host.
  const child = spawn(process.execPath, args, {
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const payload: OfflineWorkerPayload = { spec, ...(workerEvidence ? { workerEvidence } : {}) }
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', () => reject(new Error('Offline agent host exited before launching the worker.')))
    child.once('message', (message: { pid?: number; error?: string }) => {
      child.disconnect()
      child.unref()
      if (message.pid) resolve({ pid: message.pid, hostPid: child.pid! })
      else reject(new Error(message.error ?? 'Offline agent launch failed.'))
    })
    if (process.platform === 'win32' || lowerGatedPriority(child, 'worker')) child.send(payload, error => { if (error) reject(error) })
  })
}

export function serveOfflineWorker(): void {
  if (!process.send) throw new Error('Offline router workers require a parent IPC channel.')
  process.once('message', async (incoming: OfflineWorkerPayload | AgentRunSpec) => {
    if (process.platform === 'win32') lowerOwnPriority('worker')
    const payload: OfflineWorkerPayload = 'spec' in incoming ? incoming : { spec: incoming }
    const spec: AgentRunSpec = payload.workerEvidence
      ? {
          ...payload.spec,
          tools: {
            ...payload.spec.tools,
            customTools: [
              ...(payload.spec.tools?.customTools ?? []).filter(tool => tool.name !== 'evidence'),
              createWorkerEvidenceTool(payload.workerEvidence),
            ],
          },
        }
      : payload.spec
    const executor = new AgentExecutor({ readConfig: () => ({}) })
    try {
      const handle = await executor.run(spec)
      process.send!({ pid: handle.pid ?? 0 }, error => { if (error) void handle.cancel('system') })
      await handle.result
      await executor.acknowledge(spec.meta.workspace ?? spec.cwd, spec.meta.runId)
    } catch (error) {
      if (process.connected) process.send!({ error: String(error) })
    }
  })
}

if (!runningFromBundle && process.send && process.argv[1] === fileURLToPath(import.meta.url)) serveOfflineWorker()
