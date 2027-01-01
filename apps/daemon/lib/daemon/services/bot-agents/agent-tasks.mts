import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { resolveRoleLaunchChain } from '../../../config/endpoint.mts'
import type { WrenyardServiceConfig } from '../../../config/types.mts'
import { AgentExecutorError, isSessionRefusedError, ownerAlive, redactDiagnosticText } from '../../execution/index.mts'
import { MAX_RELAY_HOPS } from './group.mts'
import {
  parseRemoteStartParams,
  parseRemoteStartResponse,
  parseRemoteStatusResponse,
  parseRemoteTaskIdParams,
  REMOTE_POLL_INTERVAL_MS,
  REMOTE_TASK_METHODS,
  remotePollDelayMs,
  selectTaskDevice,
  TASK_ID_RE,
  TASK_STATUSES,
  type AgentTaskMesh,
  type RemoteCancelResponse,
  type RemoteStartResponse,
  type RemoteStatusResponse,
  type RemoteTaskHandlers,
  type TaskStatus,
} from './remote-agent-tasks.mts'
import { readRunFile, type SavedResult, type WakeRuntime } from './wake-runs.mts'
import { readExternalMeta, type ExternalWakeMeta } from './connectors/types.mts'

export const AGENT_TASK_RULES = 'Complete this self-contained investigation in one run. Do not ask follow-up questions. You may read files and run local diagnostic commands. Do not modify repositories, tickets or messages. Report your findings with file names and line numbers when applicable. Say what you could not verify.'
const CONCLUSION_LIMIT = 16_000
const MAX_SETTLED_REMOTE_RECORDS = 500
type TaskResult = { status: Exclude<TaskStatus, 'queued' | 'running'>; conclusion: string }

export interface PrivateEscalationContext {
  /** Author of the originating private report or escalation (for example, `ticket-bot:KEY`). */
  author?: string
  /** Target address for follow-up discussion (for example, `#KEY`). */
  replyTarget?: string
  /** Originating private message or escalation text, bounded for persistence. */
  text: string
  /** Delegated task description, attached when waking the Bot with the task result. */
  task?: string
}

export function readPrivateEscalationContext(value: unknown): PrivateEscalationContext | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.text !== 'string' || record.text.trim() === '') return undefined
  if (record.author !== undefined && typeof record.author !== 'string') return undefined
  if (record.replyTarget !== undefined && typeof record.replyTarget !== 'string') return undefined
  if (record.task !== undefined && typeof record.task !== 'string') return undefined
  return {
    text: record.text,
    ...(record.author !== undefined && record.author !== '' && { author: record.author }),
    ...(record.replyTarget !== undefined && record.replyTarget !== '' && { replyTarget: record.replyTarget }),
    ...(record.task !== undefined && record.task !== '' && { task: record.task }),
  }
}

interface TaskOrigin {
  botId: string
  routineId?: string
  channel?: { channelId: string; threadRootId?: string }
  group?: boolean
  hops?: number
  /** True when the task was launched from a project Bot's private escalation turn. */
  privateEscalation?: boolean
  /** Originating private report context and reply target carried to the result wake. */
  privateContext?: PrivateEscalationContext
  /** What the task works for; its result wake belongs to the same tickets and topic. */
  subjects?: string[]
  /** The external conversation the task started from, so its conclusion wakes the Bot there again. */
  external?: ExternalWakeMeta
}

interface TaskExecution {
  piSessionId?: string
  resumeCount?: number
  remainingMs?: number
}

function validExecution(task: TaskExecution): boolean {
  return (task.piSessionId === undefined || typeof task.piSessionId === 'string') &&
    (task.resumeCount === undefined || (Number.isSafeInteger(task.resumeCount) && task.resumeCount >= 0)) &&
    (task.remainingMs === undefined || Number.isFinite(task.remainingMs))
}

export interface AgentTask extends TaskOrigin, TaskExecution {
  id: string
  wakeId: string
  nodeId: string
  task: string
  project?: string
  cwd?: string
  remote?: boolean
  deadlineAt?: number
  status: TaskStatus
  conclusion?: string
  delivered?: boolean
}

export interface RemoteAgentTask extends TaskExecution {
  id: string
  callerNodeId: string
  task: string
  project?: string
  cwd: string
  timeoutMs: number
  status: TaskStatus
  conclusion?: string
  createdAt: number
}

export function readAgentTask(value: unknown): AgentTask | undefined {
  if (!value || typeof value !== 'object') return undefined
  const task = value as AgentTask
  const validCwd = task.remote === true ? (task.cwd === undefined || typeof task.cwd === 'string') : typeof task.cwd === 'string'
  if (typeof task.id === 'string' && TASK_ID_RE.test(task.id) &&
      typeof task.botId === 'string' && typeof task.wakeId === 'string' && typeof task.task === 'string' &&
      validExecution(task) && validCwd && typeof task.nodeId === 'string' && TASK_STATUSES.includes(task.status) &&
      (task.remote === undefined || typeof task.remote === 'boolean') &&
      (task.deadlineAt === undefined || (typeof task.deadlineAt === 'number' && Number.isFinite(task.deadlineAt))) &&
      (!task.channel || (typeof task.channel.channelId === 'string' &&
        (task.channel.threadRootId === undefined || typeof task.channel.threadRootId === 'string'))) &&
      (task.privateEscalation === undefined || typeof task.privateEscalation === 'boolean') &&
      (task.privateContext === undefined || readPrivateEscalationContext(task.privateContext) !== undefined) &&
      (task.subjects === undefined || Array.isArray(task.subjects)) &&
      (task.external === undefined || readExternalMeta(task.external) !== undefined) &&
      (task.conclusion === undefined || typeof task.conclusion === 'string')) return task
}

export function readRemoteAgentTask(value: unknown): RemoteAgentTask | undefined {
  if (!value || typeof value !== 'object') return undefined
  const task = value as RemoteAgentTask
  if (typeof task.id === 'string' && TASK_ID_RE.test(task.id) &&
      typeof task.callerNodeId === 'string' && task.callerNodeId.trim() !== '' &&
      typeof task.task === 'string' && typeof task.cwd === 'string' &&
      typeof task.timeoutMs === 'number' && Number.isFinite(task.timeoutMs) && task.timeoutMs > 0 &&
      typeof task.createdAt === 'number' && Number.isFinite(task.createdAt) &&
      validExecution(task) && TASK_STATUSES.includes(task.status) &&
      (task.project === undefined || typeof task.project === 'string') &&
      (task.conclusion === undefined || typeof task.conclusion === 'string')) return task
}

export function taskPending(task: Pick<AgentTask, 'status'>): boolean {
  return task.status === 'queued' || task.status === 'running'
}

function sameConversation(task: AgentTask, origin: TaskOrigin): boolean {
  return task.botId === origin.botId && task.routineId === origin.routineId && !!task.group === !!origin.group &&
    !!task.privateEscalation === !!origin.privateEscalation &&
    task.channel?.channelId === origin.channel?.channelId && task.channel?.threadRootId === origin.channel?.threadRootId
}

function failed(reason: string): TaskResult {
  return { status: 'failed', conclusion: reason }
}

const paused = (reason: string | null | undefined) => reason === 'shutdown' || reason === 'pause'
const timedOut = (): TaskResult => ({ status: 'timed_out', conclusion: '后台任务已超时。' })
const disconnected = (): TaskResult => ({ status: 'timed_out', conclusion: '设备失联，没有拿到结论。' })
const cancelled = (): TaskResult => ({ status: 'cancelled', conclusion: '后台任务已取消。' })
const completed = (text: string): TaskResult => text ? { status: 'completed', conclusion: text } : failed('后台任务结束时没有返回结论。')

function resultText(result: TaskResult): string {
  const text = redactDiagnosticText(result.conclusion)
  const suffix = '\n[Conclusion truncated.]'
  return text.length <= CONCLUSION_LIMIT ? text : text.slice(0, CONCLUSION_LIMIT - suffix.length) + suffix
}

function waitMs(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function pruneRemoteRecords(records: Record<string, RemoteAgentTask>): void {
  const settled = Object.values(records).filter(task => !taskPending(task))
  if (settled.length <= MAX_SETTLED_REMOTE_RECORDS) return
  settled.sort((left, right) => left.createdAt - right.createdAt)
  for (const task of settled.slice(0, settled.length - MAX_SETTLED_REMOTE_RECORDS)) {
    delete records[task.id]
  }
}

export function createAgentTasks(options: {
  workspaceRoot: string
  stateDir: string
  nodeId: string
  envName: () => string
  piRuntime: WakeRuntime
  readConfig?: () => Partial<Pick<WrenyardServiceConfig, 'models'>>
  timeoutMs(): number
  acceptsRemoteTasks(): boolean
  records: Record<string, AgentTask>
  remoteRecords: Record<string, RemoteAgentTask>
  mesh?: AgentTaskMesh
  now?: () => number
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
  persist(): Promise<void>
  deliver(task: AgentTask): Promise<void>
  projectPath(project: string): Promise<string | undefined>
  projectInfo(project: string): Promise<{ registered: boolean; hosts?: Record<string, string> }>
  log(message: string): void
}) {
  const { workspaceRoot, stateDir, nodeId, piRuntime, records, remoteRecords, persist } = options
  const now = options.now ?? Date.now
  const wait = options.wait ?? waitMs
  const active = new Map<string, { abort: AbortController; done: Promise<void> }>()
  const remoteActive = new Map<string, { abort: AbortController; done: Promise<void> }>()
  const starting = new Map<string, Promise<{ taskId: string; nodeId: string }>>()
  const remoteStarting = new Map<string, { callerNodeId: string; promise: Promise<RemoteStartResponse> }>()
  const remoteRunId = (id: string) => `remote-${id}`
  let ready = false
  let stopped = false
  let draining = false

  // Keep the run ID stable for cancellation and ownership checks. Each launch has its own result file.
  async function runPiTask(task: AgentTask | RemoteAgentTask, runId: string, dir: string, signal: AbortSignal): Promise<TaskResult | undefined> {
    const cwd = task.cwd ?? workspaceRoot
    const resultPath = (count: number) => join(dir, count ? `result-r${count}.json` : 'result.json')
    const eventsPath = (count: number) => join(dir, count ? `events-r${count}.jsonl` : 'events.jsonl')
    let count = task.resumeCount ?? 0
    let remaining = task.remainingMs ?? ('timeoutMs' in task ? task.timeoutMs : options.timeoutMs())
    let sessionHandle = task.piSessionId
    if (task.status === 'running') {
      let record = await piRuntime.runRecord(workspaceRoot, runId)
      if (record?.state === 'starting' || record?.state === 'running') {
        if (await ownerAlive(record)) return
        await piRuntime.recoverOrphans()
        record = await piRuntime.runRecord(workspaceRoot, runId)
        if (record?.state === 'starting' || record?.state === 'running') return
      }
      let recoverFromDirectory = false
      // A stop between the checkpoint and registration leaves the previous result already accounted for.
      if (record && record.result_file === resultPath(count)) {
        const raw = await readRunFile(record.result_file)
        let saved: SavedResult | undefined
        try { saved = raw ? JSON.parse(raw) : undefined } catch {
          options.log(`Invalid result for Bot task ${runId}, checking the saved session`)
        }
        sessionHandle = record.session.id ?? saved?.session_handle ?? saved?.pi_session_id ?? sessionHandle
        if (saved?.timed_out) return timedOut()
        const rejected = record.repair_mode && saved && !saved.cancelled && !saved.output_started && isSessionRefusedError(saved.error)
        const settled = paused(saved?.cancel_reason) || rejected ? undefined : saved
        if (settled?.cancelled) return cancelled()
        if (settled && (settled.error || settled.exit_code !== 0)) {
          return failed(settled.error ?? `后台任务进程退出，退出码为 ${settled.exit_code}。`)
        }
        let turn: Awaited<ReturnType<WakeRuntime['inspectSessionTurn']>> | undefined
        try {
          turn = await piRuntime.inspectSessionTurn({
            workspace: workspaceRoot,
            runId,
            cwd,
            sessionHandle,
            storageDir: dir,
            since: record.started_at,
            resultFile: record.result_file,
            eventsLog: record.events_log ?? eventsPath(count),
            model: saved?.model,
          })
        } catch (error) {
          options.log(`Could not read Bot task session ${runId}: ${String(error)}`)
        }
        if (turn?.completed) return completed(turn.finalText)
        if (settled) return completed('')
        if (rejected) sessionHandle = undefined
        else if (!sessionHandle) recoverFromDirectory = true
        // A hard stop has no end time. Charge through the last message actually stored.
        const end = saved?.finished_at ? Date.parse(saved.finished_at) : turn?.lastActivityAt
        const elapsed = (end ?? NaN) - Date.parse(saved?.started_at ?? record.started_at)
        if (Number.isFinite(elapsed)) remaining -= Math.max(0, elapsed)
      }
      if (remaining <= 0) return timedOut()
      // The counter selects a result file. Only elapsed time limits an investigation.
      count++
      if (sessionHandle || recoverFromDirectory) {
        try {
          const repaired = await piRuntime.prepareResume({
            workspace: workspaceRoot,
            runId,
            cwd,
            sessionHandle,
            storageDir: dir,
            resultFile: record?.result_file ?? resultPath(count - 1),
            eventsLog: record?.events_log ?? eventsPath(count - 1),
          })
          sessionHandle = repaired ? sessionHandle ?? repaired.sessionHandle : undefined
        } catch (error) {
          options.log(`Could not repair Bot task ${runId}: ${String(error)}`)
          sessionHandle = undefined
        }
      }
    }

    while (!stopped && !draining && !signal.aborted) {
      task.status = 'running'
      task.resumeCount = count
      task.remainingMs = remaining
      task.piSessionId = sessionHandle
      await persist()
      if (stopped || draining || signal.aborted) return
      const deadline = AbortSignal.timeout(remaining)
      const started = now()
      try {
        const modelChain = resolveRoleLaunchChain(options.readConfig?.() ?? {}, 'bots')
        const handle = await piRuntime.run({
          modelChain,
          cwd,
          prompt: task.task,
          systemPrompt: sessionHandle
            ? `${AGENT_TASK_RULES}\nWrenyard restarted during this investigation. Continue from the saved progress and report only the final findings.`
            : AGENT_TASK_RULES,
          tools: {
            disableDefaultExtensions: true,
            disableMcp: true,
            disableContextFiles: true,
            disableSkills: true,
            isolateToolEnv: true,
          },
          ...(sessionHandle ? { sessionHandle } : {}),
          session: {
            ...(sessionHandle ? { handle: sessionHandle } : {}),
            storageDir: dir,
            repairMode: sessionHandle ? 'session' : undefined,
          },
          timeoutMs: remaining,
          concurrency: {
            pool: 'interactive',
            processWork: 'bot',
            budgetClass: 'bot',
          },
          retention: 'keep',
          meta: {
            runId,
            workspace: workspaceRoot,
            owner: { kind: 'bot-task', ref: runId },
            eventsLog: eventsPath(count),
            resultFilePath: resultPath(count),
          },
        }, {
          signal: AbortSignal.any([signal, deadline]),
          onEvent(event) {
            if ((event.type === 'run.started' || event.type === 'run.ended') && event.sessionHandle) {
              if (task.piSessionId === event.sessionHandle) return
              task.piSessionId = event.sessionHandle
              void persist().catch(error => options.log(`Could not checkpoint Bot task ${runId}: ${String(error)}`))
            }
          },
        })
        if (signal.aborted) await handle.cancel(stopped || draining ? 'shutdown' : 'user')
        const outcome = await handle.result
        task.piSessionId = outcome.sessionHandle ?? task.piSessionId
        if (outcome.timedOut) return timedOut()
        if (paused(outcome.cancelReason)) return
        if (outcome.cancelled) return cancelled()
        // Only a refusal to open the repaired session permits a fresh start. Provider errors are final.
        if (sessionHandle && !outcome.outputStarted && isSessionRefusedError(outcome.error)) {
          remaining -= Math.max(0, now() - started)
          if (remaining <= 0) return timedOut()
          sessionHandle = undefined
          count++
          continue
        }
        if (outcome.error || outcome.exitCode !== 0) return failed(outcome.error ?? `后台任务进程退出，退出码为 ${outcome.exitCode}。`)
        return completed(outcome.finalText)
      } catch (error) {
        if (deadline.aborted) return timedOut()
        if (signal.aborted) return
        if (error instanceof AgentExecutorError && ['runtime_closed', 'run_interrupted', 'run_active'].includes(error.code)) return
        return failed(error instanceof Error ? error.message : String(error))
      }
    }
  }

  async function pollRemote(task: AgentTask, signal: AbortSignal, recovered: boolean): Promise<TaskResult | undefined> {
    const mesh = options.mesh
    if (!mesh) return failed('本机未启用设备互联，无法继续查询远程后台任务。')
    const baseDeadline = task.deadlineAt ?? (now() + options.timeoutMs())
    const effectiveDeadline = recovered ? Math.max(baseDeadline, now() + REMOTE_POLL_INTERVAL_MS) : baseDeadline
    let failures = 0
    if (!recovered) await wait(REMOTE_POLL_INTERVAL_MS, signal)
    while (!stopped && !signal.aborted) {
      const callResult = await mesh.calls.call(task.nodeId, REMOTE_TASK_METHODS.status, { taskId: task.id })
      if (stopped || signal.aborted) return undefined
      if (callResult.ok) {
        const response = parseRemoteStatusResponse(callResult.result)
        if (response?.ok) {
          failures = 0
          if (response.status === 'completed') return completed(response.conclusion ?? '')
          if (response.status === 'failed') return failed(response.conclusion ?? '远程后台任务执行失败。')
          if (response.status === 'timed_out') return { status: 'timed_out', conclusion: response.conclusion ?? timedOut().conclusion }
          if (response.status === 'cancelled') return { status: 'cancelled', conclusion: response.conclusion ?? cancelled().conclusion }
          await wait(REMOTE_POLL_INTERVAL_MS, signal)
          continue
        }
        if (response && !response.ok) {
          if (response.code === 'not_found') return failed(response.reason || '目标设备上未找到该后台任务。')
          if (response.code !== 'unavailable') return failed(response.reason || '远程后台任务查询失败。')
        }
      } else if (callResult.error === 'version_too_old' || callResult.error === 'method_not_found') {
        return failed(callResult.message)
      }
      const remaining = effectiveDeadline - now()
      if (remaining <= 0) return disconnected()
      failures += 1
      await wait(Math.min(remotePollDelayMs(failures), remaining), signal)
    }
    return undefined
  }

  function dispatch(task: AgentTask, recovered = false): void {
    if (stopped || task.delivered || active.has(task.id) || (draining && !task.remote && taskPending(task))) return
    const abort = new AbortController()
    const done = (async () => {
      let result: TaskResult | undefined
      if (task.remote) {
        if (taskPending(task)) result = await pollRemote(task, abort.signal, recovered)
      } else if (taskPending(task)) {
        result = await runPiTask(task, task.id, join(stateDir, task.id), abort.signal)
      }
      if (taskPending(task) && result) {
        task.status = result.status
        task.conclusion = resultText(result)
      }
      if (taskPending(task)) return
      // The result must survive a crash before its wake reaches the queue.
      await persist()
      if (!task.remote) await piRuntime.acknowledge(workspaceRoot, task.id)
      if (!stopped) await options.deliver(task)
    })().catch(error => {
      options.log(`Bot task ${task.id}: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => active.delete(task.id))
    active.set(task.id, { abort, done })
  }

  function dispatchRemoteExecution(task: RemoteAgentTask): void {
    if (stopped || draining || remoteActive.has(task.id) || !taskPending(task)) return
    const abort = new AbortController()
    const done = (async () => {
      const runId = remoteRunId(task.id)
      const result = await runPiTask(task, runId, join(stateDir, 'remote', task.id), abort.signal)
      if (taskPending(task) && result) {
        task.status = result.status
        task.conclusion = resultText(result)
      }
      if (taskPending(task)) return
      await persist()
      await piRuntime.acknowledge(workspaceRoot, runId)
    })().catch(error => {
      options.log(`Remote Bot task ${task.id}: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => remoteActive.delete(task.id))
    remoteActive.set(task.id, { abort, done })
  }

  const remoteHandlers: RemoteTaskHandlers = {
    async start(params, caller): Promise<RemoteStartResponse> {
      if (stopped || !ready) return { ok: false, code: 'unavailable', reason: 'Target device is not ready to accept background tasks.' }
      const parsed = parseRemoteStartParams(params)
      if (!parsed) return { ok: false, code: 'invalid_params', reason: 'Invalid remote background task parameters.' }
      const { taskId, task, project } = parsed

      const existing = Object.hasOwn(remoteRecords, taskId) ? remoteRecords[taskId] : undefined
      if (existing) {
        if (existing.callerNodeId !== caller.nodeId) return { ok: false, code: 'not_found', reason: 'Task id belongs to another caller.' }
        return { ok: true, taskId: existing.id, status: existing.status, timeoutMs: existing.timeoutMs }
      }
      const inFlight = remoteStarting.get(taskId)
      if (inFlight) {
        if (inFlight.callerNodeId !== caller.nodeId) return { ok: false, code: 'not_found', reason: 'Task id belongs to another caller.' }
        return inFlight.promise
      }

      if (!options.acceptsRemoteTasks()) {
        return { ok: false, code: 'disabled', reason: 'This device does not accept background tasks.' }
      }

      const promise = (async (): Promise<RemoteStartResponse> => {
        const cwd = project ? await options.projectPath(project) : workspaceRoot
        if (!cwd) {
          return { ok: false, code: 'project_not_found', reason: `Project "${project}" has no local checkout on this device.` }
        }
        if (stopped) return { ok: false, code: 'unavailable', reason: 'Target device is stopping.' }
        const timeoutMs = options.timeoutMs()
        const record: RemoteAgentTask = {
          id: taskId,
          callerNodeId: caller.nodeId,
          task,
          ...(project !== undefined && { project }),
          cwd,
          timeoutMs,
          status: 'queued',
          createdAt: now(),
        }
        pruneRemoteRecords(remoteRecords)
        remoteRecords[taskId] = record
        try { await persist() } catch (error) {
          delete remoteRecords[taskId]
          throw error
        }
        dispatchRemoteExecution(record)
        return { ok: true, taskId: record.id, status: record.status, timeoutMs: record.timeoutMs }
      })()

      remoteStarting.set(taskId, { callerNodeId: caller.nodeId, promise })
      try { return await promise } finally { remoteStarting.delete(taskId) }
    },

    status(params, caller): RemoteStatusResponse {
      if (stopped || !ready) return { ok: false, code: 'unavailable', reason: 'Target device is not ready.' }
      const taskId = parseRemoteTaskIdParams(params)
      if (!taskId) return { ok: false, code: 'invalid_params', reason: 'Invalid task id.' }
      const record = Object.hasOwn(remoteRecords, taskId) ? remoteRecords[taskId] : undefined
      if (!record) {
        if (remoteStarting.get(taskId)?.callerNodeId === caller.nodeId) {
          return { ok: true, taskId, status: 'queued' }
        }
        return { ok: false, code: 'not_found', reason: 'No such remote background task on this device.' }
      }
      if (record.callerNodeId !== caller.nodeId) {
        return { ok: false, code: 'not_found', reason: 'No such remote background task on this device.' }
      }
      return {
        ok: true,
        taskId: record.id,
        status: record.status,
        ...(record.conclusion !== undefined && { conclusion: record.conclusion }),
      }
    },

    async cancel(params, caller): Promise<RemoteCancelResponse> {
      if (stopped || !ready) return { ok: false, code: 'unavailable', reason: 'Target device is not ready.' }
      const taskId = parseRemoteTaskIdParams(params)
      if (!taskId) return { ok: false, code: 'invalid_params', reason: 'Invalid task id.' }
      const record = Object.hasOwn(remoteRecords, taskId) ? remoteRecords[taskId] : undefined
      if (!record || record.callerNodeId !== caller.nodeId) {
        return { ok: false, code: 'not_found', reason: 'No such remote background task on this device.' }
      }
      if (!taskPending(record)) return { ok: true, cancelled: false, status: record.status }
      record.status = 'cancelled'
      record.conclusion = cancelled().conclusion
      remoteActive.get(taskId)?.abort.abort()
      const killed = piRuntime.cancel(remoteRunId(taskId), 'user')
      try { await persist() } finally { await killed }
      await piRuntime.acknowledge(workspaceRoot, remoteRunId(taskId))
      return { ok: true, cancelled: true, status: record.status }
    },
  }

  return {
    remoteHandlers,
    async start(origin: TaskOrigin, wakeId: string, callId: string, task: string, project?: string, node?: string) {
      if ((origin.hops ?? 0) >= MAX_RELAY_HOPS) throw new Error('The background task chain has reached its limit.')
      if (stopped) throw new Error('The background task service is stopping.')
      const id = `task-${createHash('sha256').update(JSON.stringify([wakeId, callId])).digest('hex').slice(0, 32)}`
      if (Object.hasOwn(records, id)) return { taskId: id, nodeId: records[id].nodeId }
      const existingStart = starting.get(id)
      if (existingStart) return existingStart

      const attempt = (async () => {
        const localProjectPath = project ? await options.projectPath(project) : undefined
        const projectInfo = project && !localProjectPath && !node ? await options.projectInfo(project) : undefined
        const devices = options.mesh
          ? options.mesh.directory.entries().map(entry => ({ nodeId: entry.nodeId, envName: entry.envName }))
          : []
        const selection = selectTaskDevice({
          node,
          project,
          localNodeId: nodeId,
          localEnvName: options.envName(),
          localProjectPath,
          projectRegistered: projectInfo?.registered,
          projectHosts: projectInfo?.hosts,
          devices,
        })
        if (!selection.ok) throw new Error(selection.reason)

        if (selection.local) {
          const cwd = project ? localProjectPath : workspaceRoot
          if (!cwd) throw new Error(`Project ${project} has no local checkout.`)
          if (stopped) throw new Error('The background task service is stopping.')
          if (Object.hasOwn(records, id)) return { taskId: id, nodeId: records[id].nodeId }
          const { botId, channel, group, hops, subjects, external, privateEscalation, privateContext } = origin
          const record: AgentTask = {
            id, wakeId, nodeId, task, cwd, project, botId, group, hops, subjects, routineId: origin.routineId, status: 'queued',
            ...(privateEscalation && { privateEscalation: true }),
            ...(privateContext && { privateContext }),
            ...(external && { external }),
            channel: channel && { channelId: channel.channelId, threadRootId: channel.threadRootId },
          }
          records[id] = record
          try { await persist() } catch (error) {
            delete records[id]
            throw error
          }
          dispatch(record, false)
          return { taskId: id, nodeId }
        }

        if (!options.mesh) throw new Error('Remote background tasks require mesh connectivity.')
        const callResult = await options.mesh.calls.call(selection.nodeId, REMOTE_TASK_METHODS.start, {
          taskId: id,
          task,
          ...(project !== undefined && { project }),
        })
        if (!callResult.ok) {
          if (callResult.error === 'node_offline') {
            throw new Error(`Target device "${selection.envName}" (${selection.nodeId}) is offline.`)
          }
          if (callResult.error === 'version_too_old' || callResult.error === 'method_not_found') {
            throw new Error(`Target device "${selection.envName}" (${selection.nodeId}) does not support remote background tasks.`)
          }
          throw new Error(`Could not start background task on "${selection.envName}" (${selection.nodeId}): ${callResult.message}`)
        }
        const response = parseRemoteStartResponse(callResult.result)
        if (!response) {
          throw new Error(`Target device "${selection.envName}" (${selection.nodeId}) returned an invalid response.`)
        }
        if (!response.ok) {
          throw new Error(`Target device "${selection.envName}" (${selection.nodeId}) refused the background task: ${response.reason}`)
        }
        if (stopped) throw new Error('The background task service is stopping.')
        if (Object.hasOwn(records, id)) return { taskId: id, nodeId: records[id].nodeId }
        const remoteTimeoutMs = response.timeoutMs ?? options.timeoutMs()
        const { botId, channel, group, hops, subjects, external, privateEscalation, privateContext } = origin
        const record: AgentTask = {
          id,
          wakeId,
          nodeId: selection.nodeId,
          remote: true,
          routineId: origin.routineId,
          deadlineAt: now() + remoteTimeoutMs,
          task,
          project,
          botId,
          group,
          hops,
          subjects,
          ...(privateEscalation && { privateEscalation: true }),
          ...(privateContext && { privateContext }),
          ...(external && { external }),
          status: 'running',
          channel: channel && { channelId: channel.channelId, threadRootId: channel.threadRootId },
        }
        records[id] = record
        try { await persist() } catch (error) {
          delete records[id]
          throw error
        }
        dispatch(record, false)
        return { taskId: id, nodeId: selection.nodeId }
      })()

      starting.set(id, attempt)
      try { return await attempt } finally { starting.delete(id) }
    },
    list(origin: TaskOrigin, pendingOnly = false) {
      return Object.values(records).filter(task => sameConversation(task, origin) && (!pendingOnly || taskPending(task)))
        .map(({ id: taskId, task, project, status, nodeId }) => ({ taskId, task, project, status, nodeId }))
    },
    startedBy(wakeId: string): boolean {
      return Object.values(records).some(task => task.wakeId === wakeId)
    },
    async cancel(origin: TaskOrigin, id: string) {
      const task = Object.hasOwn(records, id) ? records[id] : undefined
      if (!task || !sameConversation(task, origin)) throw new Error('No such task in this conversation.')
      if (!taskPending(task)) return { cancelled: false }
      task.status = 'cancelled'
      task.conclusion = cancelled().conclusion
      // Cancel admission as well as live execution. Dispatch will deliver the saved status.
      active.get(id)?.abort.abort()
      const remoteCancel = task.remote && options.mesh
        ? options.mesh.calls.call(task.nodeId, REMOTE_TASK_METHODS.cancel, { taskId: id }).catch(() => undefined)
        : undefined
      const killed = task.remote ? Promise.resolve() : piRuntime.cancel(id, 'user')
      try { await persist() } finally { await Promise.allSettled([killed, remoteCancel]) }
      dispatch(task, false)
      return { cancelled: true }
    },
    async cancelForBot(botId: string) {
      const owned = Object.values(records).filter(task => task.botId === botId)
      if (owned.length === 0) return
      const pending = owned.filter(task => taskPending(task))
      const waits: Promise<unknown>[] = []
      for (const task of pending) {
        task.status = 'cancelled'
        task.conclusion = cancelled().conclusion
        task.delivered = true
        const live = active.get(task.id)
        live?.abort.abort()
        if (live) waits.push(live.done)
        if (task.remote && options.mesh) {
          waits.push(options.mesh.calls.call(task.nodeId, REMOTE_TASK_METHODS.cancel, { taskId: task.id }).catch(() => undefined))
        } else if (!task.remote) {
          waits.push(piRuntime.cancel(task.id, 'user').catch(() => undefined))
        }
      }
      for (const task of owned) {
        task.delivered = true
        delete records[task.id]
      }
      await Promise.allSettled(waits)
      await Promise.allSettled(owned.filter(task => !task.remote).map(task => piRuntime.acknowledge(workspaceRoot, task.id)))
      await persist()
    },
    dispatchPending() {
      ready = true
      for (const task of Object.values(records)) dispatch(task, true)
      for (const task of Object.values(remoteRecords)) dispatchRemoteExecution(task)
    },
    resume() {
      draining = false
      if (ready && !stopped) this.dispatchPending()
    },
    async stop() {
      stopped = true
      await this.drain()
    },
    async drain() {
      draining = true
      const pending = [...active.entries()].filter(([id]) => stopped || !records[id]?.remote)
      for (const [, { abort }] of pending) abort.abort()
      const remotePending = [...remoteActive.entries()]
      for (const [, { abort }] of remotePending) abort.abort()
      await Promise.allSettled([
        ...pending.filter(([id]) => !records[id]?.remote).map(([id]) => piRuntime.interrupt(id)),
        ...remotePending.map(([id]) => piRuntime.interrupt(remoteRunId(id))),
      ])
      await Promise.allSettled([
        ...pending.map(([, { done }]) => done),
        ...remotePending.map(([, { done }]) => done),
      ])
      if (!stopped) await persist()
    },
  }
}
