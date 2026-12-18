
import { parseArgs } from 'node:util'
import { connectIpcWrenyardClient } from '@wrenyard/daemon/control/ipc-client'
import { requireNoPositionals } from '../helpers.mts'
import {
  type WrenyardStatus,
  type IpcWrenyardClient,
  type StatusCheck,
  errorMessage,
  isHelpRequest,
  loadServiceConfigForCli,
} from '../shared.mts'
import { resolveWrenyardIpcPath } from '@wrenyard/control'
import { readDaemonSupervisorStatus } from '../daemon-supervisor.mts'

export async function handleStatus(args: string[]): Promise<number> {
  if (isHelpRequest(args)) {
    console.log('Usage: wrenyard status [--config path] [--json]')
    return 0
  }

  const { values, positionals } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      json: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  })
  requireNoPositionals(positionals, 'wrenyard status [--config path] [--json]')

  const status = await collectWrenyardStatus(values.config)
  if (values.json) {
    console.log(JSON.stringify(status, null, 2))
  } else {
    printWrenyardStatus(status)
  }

  if (!status.ok) {
    if (!status.ipc.ok) console.error(`Wrenyard daemon IPC is not reachable at ${status.ipc.path}.`)
    if (status.daemon.running) {
      console.error('Wrenyard daemon is running but not responding.')
    } else {
      console.error('Wrenyard daemon 未运行。请在终端运行 `wrenyard daemon run`。')
    }
    return 1
  }
  return 0
}

export async function collectWrenyardStatus(configPathValue: unknown): Promise<WrenyardStatus> {
  const { config, resolvedConfigPath } = loadServiceConfigForCli(configPathValue)
  const ipcPath = resolveWrenyardIpcPath(process.env, { config })
  const supervisor = await readDaemonSupervisorStatus({ config, resolvedConfigPath })
  const ipc = await checkIpcStatus(ipcPath)
  const health = ipcHealthPayload(ipc)
  const daemonStatus = await checkDaemonStatus(ipcPath)
  const daemonStatusPayload = (daemonStatus as StatusCheck & { payload?: unknown }).payload
  const result: WrenyardStatus = {
    ok: ipc.ok,
    ...(typeof health.uptimeMs === 'number' ? { uptimeMs: health.uptimeMs } : {}),
    config: {
      ok: true,
      path: resolvedConfigPath,
    },
    daemon: {
      running: supervisor.running,
      status: supervisor.status,
      ...(supervisor.pid !== undefined ? { pid: supervisor.pid } : {}),
      ...(supervisor.startedAt !== undefined ? { startedAt: supervisor.startedAt } : {}),
      ...(supervisor.mode !== undefined ? { mode: supervisor.mode } : {}),
    },
    ipc,
    ...(daemonStatus.ok ? daemonStatusProjection(daemonStatusPayload) : {}),
  }
  return result
}

export function daemonStatusProjection(payload: unknown): Partial<WrenyardStatus> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {}
  const value = payload as Record<string, unknown>
  // Fail closed: a status missing the lifecycle contract never fabricates an
  // accepting admission or a zero active count.
  if (value.ok !== true
    || typeof value.shutting_down !== 'boolean'
    || typeof value.idle !== 'boolean'
    || !Number.isSafeInteger(value.activeExecutionCount) || (value.activeExecutionCount as number) < 0) {
    return {}
  }
  const web = value.web as Partial<NonNullable<WrenyardStatus['web']>> | undefined
  const validWeb = web?.enabled === false && web.port === null && web.url === null ||
    web?.enabled === true && Number.isInteger(web.port) && web.url === `http://127.0.0.1:${web.port}`
  const workspaceSync = value.workspaceSync as WrenyardStatus['workspaceSync']
  return {
    ...(value.admission ? { admission: value.admission as WrenyardStatus['admission'] } : {}),
    ...(validWeb ? { web: web as WrenyardStatus['web'] } : {}),
    ...(value.selfUpdate ? { selfUpdate: value.selfUpdate as WrenyardStatus['selfUpdate'] } : {}),
    ...(typeof workspaceSync?.enabled === 'boolean' && { workspaceSync }),
    shutting_down: value.shutting_down,
    idle: value.idle,
    active_execution_count: value.activeExecutionCount as number,
  }
}

export function ipcHealthPayload(check: StatusCheck): { uptimeMs?: number } {
  const payload = (check as StatusCheck & { payload?: unknown }).payload
  if (!payload || typeof payload !== 'object') return {}
  const uptimeMs = (payload as { uptimeMs?: unknown }).uptimeMs
  return typeof uptimeMs === 'number' ? { uptimeMs } : {}
}

export async function checkIpcStatus(ipcPath: string): Promise<StatusCheck> {
  let client: IpcWrenyardClient | undefined
  try {
    client = await connectIpcWrenyardClient({ path: ipcPath, timeoutMs: 1_000 })
    const payload = await client.health.ping()
    return { ok: true, path: ipcPath, status: 'ok', payload }
  } catch (error) {
    return { ok: false, path: ipcPath, error: errorMessage(error) }
  } finally {
    client?.close()
  }
}

export async function checkDaemonStatus(ipcPath: string): Promise<StatusCheck> {
  let client: IpcWrenyardClient | undefined
  try {
    client = await connectIpcWrenyardClient({ path: ipcPath, timeoutMs: 1_000 })
    const payload = await client.daemon.status()
    return { ok: true, path: ipcPath, status: 'ok', payload }
  } catch (error) {
    return { ok: false, path: ipcPath, error: errorMessage(error) }
  } finally {
    client?.close()
  }
}

export function printWrenyardStatus(status: WrenyardStatus): void {
  console.log('Wrenyard status')
  const daemonLabel = status.daemon.status === 'not responding'
    ? 'running but not responding'
    : status.daemon.running ? 'running' : 'not running'
  console.log(`  daemon: ${daemonLabel}${status.daemon.pid ? ` (pid ${status.daemon.pid})` : ''}`)
  if (status.daemon.mode) console.log(`  mode:   ${status.daemon.mode}`)
  if (status.daemon.startedAt) console.log(`  since:  ${status.daemon.startedAt}`)
  if (status.shutting_down !== undefined) {
    const admission = status.admission?.zone === 'brake' ? `paused (${status.admission.reason ?? 'resource pressure'})` : 'accepting'
    console.log(`  admission: ${status.shutting_down ? 'shutting down' : admission}`)
    console.log(`  active executions: ${status.active_execution_count ?? 0}`)
  }
  if (status.selfUpdate?.enabled) {
    console.log(`  self-update: ${status.selfUpdate.phase} (${status.selfUpdate.currentVersion})`)
    if (status.selfUpdate.error) console.log(`  update error: ${status.selfUpdate.error}`)
  }
  if (status.web?.url) console.log(`  web:    ${status.web.url}`)
  if (status.workspaceSync) {
    const { enabled, result, lastRunAt, reason } = status.workspaceSync
    console.log(`  workspace sync: ${enabled ? 'enabled' : 'disabled'}`)
    if (result) console.log(`  last workspace sync: ${lastRunAt} ${result}${reason ? ` (${reason})` : ''}`)
  }
  console.log(`  ipc:    ${formatStatusCheck(status.ipc)}`)
}

export function formatStatusCheck(check: StatusCheck): string {
  if (check.ok) return check.status ? `ok (${check.status})` : 'ok'
  return `failed${check.error ? ` (${check.error})` : ''}`
}
