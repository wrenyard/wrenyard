import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PlannerState, SyncTaskLists, TicketSessionRef, UpstreamPause, WorkspaceDocListResult } from '@wrenyard/protocol/workspace'
import { resolveRoleLaunchChain } from '../../config/endpoint.mts'
import { resolveEnvName } from '../../config/env-name.mts'
import type { WrenyardServiceConfig } from '../../config/types.mts'
import type { ProjectManager } from '../../core/project/manager.mts'
import { TicketBoard } from '../../core/ticket/store.mts'
import { TicketError } from '../../core/ticket/types.mts'
import { isLocalPlanner } from '../../core/ticket/visibility.mts'
import { parseDatedSlug } from '../../core/workspace/doc-paths.mts'
import { workspaceSkills } from '../../core/workspace/skills.mts'
import type { RpcRouter } from '../../server/rpc-router.mts'
import {
  AgentExecutorError,
  ownerAlive,
  runUpstreamPause,
  savedUpstreamPause,
  type AgentExecutor,
  type AgentRunOutcome,
} from '../execution/index.mts'
import { buildPlannerContext, collectPlannerInputs, plannerSystem } from './planner-context.mts'
import { openPlannerTools } from './planner-tools.mts'

type Outcome = 'completed' | 'remind' | 'failed' | 'timed_out' | 'interrupted'
type Result = Pick<AgentRunOutcome, 'exitCode' | 'timedOut' | 'cancelled' | 'error' | 'model' | 'sessionHandle' | 'cancelReason'>
type Files = { dir: string; runId: string; events?: string; result: string }
type PlannerConfigReader = () => Pick<WrenyardServiceConfig, 'models' | 'envName'>

export function decidePlannerOutcome(result: Pick<Result, 'exitCode' | 'timedOut' | 'cancelled' | 'error'>, state: PlannerState, now: number): Outcome {
  if (result.timedOut || now >= Date.parse(state.deadline)) return 'timed_out'
  if (result.cancelled) return 'interrupted'
  if (result.error || result.exitCode !== 0) return 'failed'
  if (state.stories.every(key => state.plans[key])) return 'completed'
  return state.reminded ? 'failed' : 'remind'
}

export function formatSyncSummary(state: PlannerState, lists: SyncTaskLists, outcome: Exclude<Outcome, 'remind'>, exitCode?: number) {
  let summary: string
  if (outcome === 'completed') {
    const created = lists.created_tasks.length
    const covered = lists.covered_tasks.length
    const counts = [created && `新建 ${created} 个任务`, covered && `关联 ${covered} 个任务`].filter(Boolean)
    summary = `拆单完成 · ${counts.join('，') || '当前无需新建任务'}`
  } else {
    const heading = { timed_out: '拆单超时', interrupted: '拆单中断', failed: '拆单失败' }[outcome]
    const pending = state.stories.filter(key => !state.plans[key])
    const reason = exitCode ? `${heading} · 规划员退出码 ${exitCode}` : heading
    summary = `${reason}，可退回未启动后重新开始进行以重试`
    if (pending.length) summary += `\n未计划 ${pending.join('、')}`
  }
  const specs = state.specs.map(item => `${item.path}（${item.change === 'created' ? '新建' : '更新'}）`)
  const text = specs.length ? `${summary}\n规格：${specs.join('、')}` : summary
  return text.length <= 2000 ? text : text.slice(0, 1999) + '…'
}

function reference(board: TicketBoard, key: string, id: string) {
  const ref = board.view(key).sessions?.find(item => item.sessionId === id)
  if (!ref?.planner) throw new TicketError('session_not_found', `Unknown planner session ${id}`)
  return { ref, state: ref.planner }
}

/** The board owns the request and each accepted plan. Run files own the continuation handle. */
export class PlannerSessions {
  private rpc?: Pick<RpcRouter, 'invoke'>
  private isBot?: (id: string) => boolean
  private paused = false
  private readonly active = new Map<string, { stop: AbortController; done: Promise<void> }>()
  private readonly envName: () => string
  private readonly readConfig: PlannerConfigReader

  constructor(
    private readonly workspace: string,
    private readonly projects: ProjectManager,
    private readonly executor: AgentExecutor,
    private readonly files: (key: string, id: string) => Files,
    configOrEnvName: PlannerConfigReader | (() => string),
  ) {
    // Support either a full config reader (preferred) or a legacy envName getter in unit tests.
    const probe = configOrEnvName
    this.readConfig = () => {
      const value = probe()
      return typeof value === 'string' ? { envName: value } : value
    }
    this.envName = () => {
      const value = probe()
      return typeof value === 'string' ? value : resolveEnvName(value)
    }
  }

  bind(rpc: Pick<RpcRouter, 'invoke'>, isBot?: (id: string) => boolean) {
    this.rpc = rpc
    this.isBot = isBot
  }

  async resolveDocuments(project: string, ids: string[]) {
    if (!this.rpc) throw new TicketError('agent_unavailable', 'Planner service unavailable.')
    const { documents } = await this.rpc.invoke('workspace.doc.list', { project }) as WorkspaceDocListResult
    const refs = new Map<string, { id: string; title: string; path: string }>()
    for (const raw of ids) {
      const id = raw.trim()
      const matches = documents.filter(({ name }) => {
        const dated = parseDatedSlug(name)
        return name === id || dated && (dated.slug === id || `${dated.date}/${dated.slug}` === id)
      })
      if (!matches.length) throw new TicketError('invalid_argument', `项目 ${project} 中未找到文档 ${id}。`)
      if (matches.length > 1) throw new TicketError('invalid_argument', `文档 ${id} 不唯一，请指定完整文档 ID。`)
      const { name, title, path } = matches[0]
      refs.set(path, { id: name, title, path })
    }
    return [...refs.values()]
  }

  schedule(key: string, id: string) {
    if (this.paused || this.active.has(id)) return
    const stop = new AbortController()
    const done = this.run(key, id, stop).catch(error => console.error('Planner settlement failed', error)).finally(() => this.active.delete(id))
    this.active.set(id, { stop, done })
    this.executor.trackSettlement(done)
  }

  async pause() {
    this.paused = true
    for (const { stop } of this.active.values()) stop.abort('pause')
    await Promise.all([...this.active.values()].map(item => item.done))
  }

  resume() { this.paused = false }

  async interrupt(key: string, ref: TicketSessionRef, reason: 'user' | 'timeout' = 'user') {
    if (ref.status !== 'running' && ref.status !== 'queued') throw new TicketError('session_not_running', 'Planner session has ended.')
    if (!isLocalPlanner(ref, this.envName())) throw new TicketError('forbidden_actor', 'Only the initiating device can interrupt a planner.')
    const active = this.active.get(ref.sessionId)
    if (active) {
      active.stop.abort(reason)
      await active.done
    } else await this.finish(key, ref.sessionId, reason === 'timeout' ? 'timed_out' : 'interrupted')
    return TicketBoard.readLatest(this.workspace, board => reference(board, key, ref.sessionId).ref)
  }

  private async finish(key: string, id: string, outcome: Exclude<Outcome, 'remind'>, result?: Result) {
    await TicketBoard.mutateAsync(this.workspace, board => {
      const { ref, state } = reference(board, key, id)
      if (!isLocalPlanner(ref, this.envName()) || (ref.status !== 'queued' && ref.status !== 'running')) return
      if (outcome !== 'completed') board.failPlanner(id, outcome === 'timed_out' ? outcome : 'failed')
      const plans = state.stories.flatMap(story => state.plans[story] ?? [])
      const created = new Set(plans.flatMap(plan => plan.tasks))
      const covered = new Set(plans.flatMap(plan => plan.covered))
      const lists = { created_tasks: [...created], covered_tasks: [...covered].filter(id => !created.has(id)) }
      const text = formatSyncSummary(state, lists, outcome, result?.exitCode)
      board.updateSession(key, {
        sessionId: id,
        status: outcome === 'timed_out' ? 'failed' : outcome,
        planner: state,
        piSessionId: result?.sessionHandle,
        model: result?.model,
      }, 'session')
      board.syncComment(key, text, `planner:${key}`, lists)
    })
  }

  /** Persist both deadlines in one transaction, including when recovering a result written just before shutdown. */
  private async recordPause(key: string, id: string, pause: UpstreamPause, sessionHandle: string | undefined, signal: AbortSignal) {
    return TicketBoard.mutateAsync(this.workspace, board => {
      signal.throwIfAborted()
      const { ref, state } = reference(board, key, id)
      if (!isLocalPlanner(ref, this.envName())) return
      const ms = Date.parse(pause.resume_after) - Date.parse(pause.paused_at)
      const deadline = Date.parse(state.deadline) + ms
      const planner = { ...state, deadline: new Date(deadline).toISOString(), pause }
      board.updateSession(key, { sessionId: id, piSessionId: sessionHandle, planner }, 'session')
      board.extendPlannerRound(id, ms)
      return deadline
    })
  }

  /** User interrupts and daemon shutdown both end the wait immediately. */
  private waitForUpstream(pause: UpstreamPause, signal: AbortSignal) {
    const left = Date.parse(pause.resume_after) - Date.now()
    if (left <= 0 || signal.aborted) return Promise.resolve()
    return new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
      const timer = setTimeout(done, left)
      signal.addEventListener('abort', done, { once: true })
    })
  }

  private async run(key: string, id: string, stop: AbortController) {
    const { ref, state } = await TicketBoard.readLatest(this.workspace, board => reference(board, key, id))
    if (!isLocalPlanner(ref, this.envName())) return
    if (!this.rpc || (ref.status !== 'queued' && ref.status !== 'running')) return
    const files = this.files(key, id)
    const run = await this.executor.runRecord(this.workspace, files.runId)
    if (run && (run.state === 'starting' || run.state === 'running') && await ownerAlive(run)) return
    const { signal } = stop
    let timer: ReturnType<typeof setTimeout> | undefined
    const cancel = () => { void this.executor.cancel(files.runId, signal.reason === 'user' ? 'user' : signal.reason === 'pause' ? 'pause' : 'system') }
    signal.addEventListener('abort', cancel)
    let result: Result | undefined
    try {
      const saved = ref.status === 'running' && await readFile(files.result, 'utf8').then(data => JSON.parse(data), () => undefined)
      let sessionHandle: string | undefined = run?.session.id ?? saved?.session_handle ?? saved?.pi_session_id ?? ref.piSessionId
      const waiting = state.pause ?? savedUpstreamPause(saved)
      let pauses = waiting?.count ?? 0
      let deadline = waiting && !state.pause ? await this.recordPause(key, id, waiting, sessionHandle, signal) : Date.parse(state.deadline)
      if (deadline === undefined) return
      if (deadline <= Date.now()) return this.finish(key, id, 'timed_out')
      timer = setTimeout(() => stop.abort('timeout'), deadline - Date.now())
      if (waiting) await this.waitForUpstream(waiting, signal)
      else if (saved && !saved.cancelled && (saved.timed_out || saved.error || saved.exit_code !== 0)) {
        return this.finish(key, id, saved.timed_out ? 'timed_out' : 'failed', {
          exitCode: saved.exit_code,
          model: saved.model,
          timedOut: saved.timed_out,
          cancelled: false,
          sessionHandle,
        })
      }
      signal.throwIfAborted()
      const input = await collectPlannerInputs(this.workspace, this.projects, key, state, this.isBot)
      const { factPack, prompt, overflow } = buildPlannerContext(input)
      const promptFile = join(files.dir, 'fact-pack.json')
      await mkdir(files.dir, { recursive: true })
      // If verbatim inputs alone exceed the attachment limit, keep them intact beside the manifest.
      const fullPath = join(files.dir, 'full-context.json')
      if (overflow) await writeFile(fullPath, JSON.stringify(factPack), { mode: 0o600 })
      await writeFile(promptFile, JSON.stringify(overflow ? { rules: input.rules, fullPath } : factPack), { mode: 0o600 })
      const instructions = await workspaceSkills(this.workspace, input.target.project)
      let reminded = state.reminded
      for (;;) {
        signal.throwIfAborted()
        const current = await TicketBoard.mutateAsync(this.workspace, board => {
          signal.throwIfAborted()
          const { ref, state } = reference(board, key, id)
          if (!isLocalPlanner(ref, this.envName()) || (ref.status !== 'queued' && ref.status !== 'running')) return
          const planner = { ...state, reminded, pause: undefined }
          board.updateSession(key, { sessionId: id, status: 'running', piSessionId: sessionHandle, planner }, 'session')
          return planner
        })
        if (!current) return
        const pending = current.stories.filter(story => !current.plans[story])
        if (!pending.length) return this.finish(key, id, 'completed', result)
        if (sessionHandle) {
          await this.executor.prepareResume({
            workspace: this.workspace,
            runId: files.runId,
            cwd: this.workspace,
            sessionHandle,
            storageDir: files.dir,
            resultFile: files.result,
            ...(files.events ? { eventsLog: files.events } : {}),
          })
        }
        const bridge = await openPlannerTools(this.rpc, this.workspace, input.target.project!, key, id)
        try {
          const modelChain = resolveRoleLaunchChain(this.readConfig(), 'planner')
          const handle = await this.executor.run({
            modelChain,
            cwd: this.workspace,
            systemPrompt: plannerSystem,
            systemPromptMode: 'replace',
            prompt: `${prompt}${overflow ? ' Read the entire fullPath file with read.' : ''}\n${reminded ? 'Reminder: call intent_sync_plan for' : 'Pending Stories:'} ${pending.join(', ')}`,
            promptFile,
            tools: {
              ...bridge.toolsSpec,
              builtinTools: ['read', 'grep', 'find', 'ls'],
              skills: instructions,
              disableDefaultExtensions: true,
              disableMcp: true,
              disableContextFiles: true,
              disableSkills: true,
              isolateToolEnv: true,
            },
            ...(sessionHandle ? { sessionHandle } : {}),
            session: {
              ...(sessionHandle ? { handle: sessionHandle } : {}),
              storageDir: files.dir,
              fresh: !sessionHandle,
            },
            timeoutMs: Math.max(1, deadline - Date.now()),
            concurrency: {
              pool: 'interactive',
              flow: 'intake',
              priority: input.target.priority,
              processWork: 'bot',
              budgetClass: 'bot',
            },
            retention: 'ephemeral',
            upstreamPauses: pauses,
            env: { ...bridge.env, WRENYARD_SCOPE: 'ticket', WRENYARD_TICKET_KEY: key, WRENYARD_AGENT_ACTOR: `planner:${key}` },
            meta: {
              runId: files.runId,
              workspace: this.workspace,
              owner: { kind: 'planner', ref: key },
              priority: input.target.priority,
              ...(files.events ? { eventsLog: files.events } : {}),
              resultFilePath: files.result,
              labels: { ticketKey: key },
            },
          }, { signal })
          if (signal.aborted) cancel()
          result = await handle.result
        } finally { await bridge.close() }
        if (result.cancelReason === 'pause' || result.cancelReason === 'shutdown') return
        signal.throwIfAborted()
        const pause = runUpstreamPause(result, pauses)
        if (pause) {
          clearTimeout(timer)
          pauses = pause.count
          sessionHandle = result.sessionHandle ?? sessionHandle
          deadline = await this.recordPause(key, id, pause, sessionHandle, signal)
          if (deadline === undefined) return
          timer = setTimeout(() => stop.abort('timeout'), deadline - Date.now())
          await this.waitForUpstream(pause, signal)
          continue
        }
        const latest = await TicketBoard.readLatest(this.workspace, board => reference(board, key, id).state)
        const outcome = decidePlannerOutcome(result, latest, Date.now())
        if (outcome !== 'remind') return this.finish(key, id, outcome, result)
        sessionHandle = result.sessionHandle ?? sessionHandle
        reminded = true
      }
    } catch (error) {
      if (signal.reason === 'pause' || !signal.aborted && error instanceof AgentExecutorError && ['runtime_closed', 'run_interrupted', 'run_active'].includes(error.code)) return
      if (!signal.aborted) console.warn('Planner launch failed', error)
      await this.finish(key, id, signal.reason === 'user' ? 'interrupted' : signal.reason === 'timeout' ? 'timed_out' : 'failed', result)
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
    }
  }
}
