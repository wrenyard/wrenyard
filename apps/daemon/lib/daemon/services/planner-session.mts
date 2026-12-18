import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PlannerState, TicketSessionRef, TicketSummary, UpstreamPause, WorkspaceDocListResult } from '@wrenyard/protocol/workspace'
import { parseDatedSlug } from '../../core/workspace/doc-paths.mts'
import type { ProjectManager } from '../../core/project/manager.mts'
import { TicketBoard } from '../../core/ticket/store.mts'
import { TicketError } from '../../core/ticket/types.mts'
import { isLocalPlanner } from '../../core/ticket/visibility.mts'
import { workspaceSkills } from '../../core/workspace/skills.mts'
import type { RpcRouter } from '../../server/rpc-router.mts'
import { PiRuntimeError, type PiRuntimeService, type PiRunResult } from '../execution/pi-runtime-service.mts'
import { runUpstreamPause, savedUpstreamPause } from '../execution/upstream-pause.mts'
import { ownerAlive } from '../execution/run-registry.mts'
import type { ChannelTicketBridge } from './channel-ticket-bridge.mts'
import { buildPlannerContext, collectPlannerInputs, plannerSystem } from './planner-context.mts'
import { openPlannerTools } from './planner-tools.mts'

type Outcome = 'completed' | 'remind' | 'failed' | 'timed_out' | 'interrupted'
type Result = Pick<PiRunResult, 'exitCode' | 'timedOut' | 'cancelled' | 'error' | 'model' | 'piSessionId' | 'cancelReason'>
type Files = { dir: string; runId: string; piDir: string; result: string }

export function decidePlannerOutcome(result: Pick<Result, 'exitCode' | 'timedOut' | 'cancelled' | 'error'>, state: PlannerState, now: number): Outcome {
  if (result.timedOut || now >= Date.parse(state.deadline)) return 'timed_out'
  if (result.cancelled) return 'interrupted'
  if (result.error || result.exitCode !== 0) return 'failed'
  if (state.stories.every(key => state.plans[key])) return 'completed'
  return state.reminded ? 'failed' : 'remind'
}

export function formatSyncSummary(target: Pick<TicketSummary, 'type' | 'key' | 'title'>, state: PlannerState,
  tasks: Pick<TicketSummary, 'key' | 'title' | 'blocked_by' | 'spec_paths'>[], outcome: Exclude<Outcome, 'remind'>, exitCode?: number) {
  const pending = state.stories.filter(key => !state.plans[key])
  const heading = { completed: '同步完成', timed_out: '同步超时', interrupted: '同步中断', failed: '同步失败' }[outcome]
  const title = `${heading} · ${target.type === 'epic' ? 'Epic' : 'Story'} ${target.key}「${target.title}」`
  const specs = state.specs.map(item => `${item.path}（${item.change === 'created' ? '新建' : '更新'}）`)
  if (!specs.length) specs.push(...new Set(tasks.flatMap(task => task.spec_paths)))
  const failure = outcome === 'completed' ? '' : [exitCode ? `规划员退出码 ${exitCode}` : heading,
    pending.length && `未计划 ${pending.join('、')}`, '可再次点击同步重试'].filter(Boolean).join('，')
  const lines = [title, failure, `Spec：${specs.join('、') || '无变更'}`]
  for (const key of state.stories) {
    const plan = state.plans[key]
    if (!plan) continue
    if (target.type === 'epic' || state.stories.length > 1) lines.push(`Story ${key}`)
    lines.push(`新建执行单（按依赖顺序）：${plan.tasks.length ? '' : '无'}`)
    plan.tasks.forEach((id, index) => {
      const task = tasks.find(item => item.key === id)
      lines.push(`${index + 1}. ${id} ${task?.title ?? ''}${task?.blocked_by.length ? `（依赖 ${task.blocked_by.join('、')}）` : ''}`)
    })
    lines.push(`已由未完成单据覆盖：${plan.covered.join('、') || '无'}`)
  }
  const text = lines.filter(Boolean).join('\n')
  if (text.length <= 2000) return text
  const compact = state.stories.map(key => `Story ${key} → ${state.plans[key]?.tasks.join('、') || '无新单'}`)
  return [heading, failure, '详见各 Story', ...compact, ...lines.slice(2)].filter(Boolean).join('\n').slice(0, 1999) + '…'
}

function reference(board: TicketBoard, key: string, id: string) {
  const ref = board.view(key).sessions?.find(item => item.sessionId === id)
  if (!ref?.planner) throw new TicketError('session_not_found', `Unknown planner session ${id}`)
  return { ref, state: ref.planner }
}

/** The board owns the request and each accepted plan. Run files own the Pi continuation. */
export class PlannerSessions {
  private rpc?: Pick<RpcRouter, 'invoke'>
  private channel?: ChannelTicketBridge
  private isBot?: (id: string) => boolean
  private paused = false
  private readonly active = new Map<string, { stop: AbortController; done: Promise<void> }>()

  constructor(private readonly workspace: string, private readonly projects: ProjectManager, private readonly runtime: PiRuntimeService,
    private readonly files: (key: string, id: string) => Files, private readonly envName: () => string) {}

  bind(rpc: Pick<RpcRouter, 'invoke'>, channel?: ChannelTicketBridge, isBot?: (id: string) => boolean) {
    this.rpc = rpc
    this.channel = channel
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
    this.runtime.trackSettlement(done)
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

  private async deliver(key: string, id: string, state: PlannerState) {
    if (!state.pendingSummary || !this.channel) return
    const { thread, text } = state.pendingSummary
    await this.channel.postSyncSummary(thread, text, id)
    await TicketBoard.mutateAsync(this.workspace, board => {
      const { ref, state } = reference(board, key, id)
      if (!isLocalPlanner(ref, this.envName())) return
      board.updateSession(key, { sessionId: id, planner: { ...state, pendingSummary: undefined } }, 'session')
    })
  }

  private async finish(key: string, id: string, outcome: Exclude<Outcome, 'remind'>, result?: Result) {
    const state = await TicketBoard.mutateAsync(this.workspace, board => {
      const { ref, state } = reference(board, key, id)
      if (!isLocalPlanner(ref, this.envName()) || (ref.status !== 'queued' && ref.status !== 'running')) return
      if (outcome !== 'completed') board.failPlanner(id, outcome === 'timed_out' ? outcome : 'failed')
      const target = board.view(key)
      const plans = state.stories.flatMap(story => state.plans[story] ?? [])
      const created = new Set(plans.flatMap(plan => plan.tasks))
      const covered = new Set(plans.flatMap(plan => plan.covered))
      const tasks = board.list({}, created)
      const text = formatSyncSummary(target, state, tasks, outcome, result?.exitCode)
      const planner = target.sync_thread ? { ...state, pendingSummary: { thread: target.sync_thread, text } } : state
      board.updateSession(key, { sessionId: id, status: outcome === 'timed_out' ? 'failed' : outcome, planner,
        piSessionId: result?.piSessionId, model: result?.model }, 'session')
      board.syncComment(key, text, `planner:${key}`, { created_tasks: [...created], covered_tasks: [...covered].filter(id => !created.has(id)) })
      return planner
    })
    if (state) await this.deliver(key, id, state)
  }

  /** Persist both deadlines in one transaction, including when recovering a result written just before shutdown. */
  private async recordPause(key: string, id: string, pause: UpstreamPause, piSessionId: string | undefined, signal: AbortSignal) {
    return TicketBoard.mutateAsync(this.workspace, board => {
      signal.throwIfAborted()
      const { ref, state } = reference(board, key, id)
      if (!isLocalPlanner(ref, this.envName())) return
      const ms = Date.parse(pause.resume_after) - Date.parse(pause.paused_at)
      const deadline = Date.parse(state.deadline) + ms
      const planner = { ...state, deadline: new Date(deadline).toISOString(), pause }
      board.updateSession(key, { sessionId: id, piSessionId, planner }, 'session')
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
    if (state.pendingSummary) return this.deliver(key, id, state)
    if (!this.rpc || (ref.status !== 'queued' && ref.status !== 'running')) return
    const files = this.files(key, id)
    const run = await this.runtime.runRecord(this.workspace, files.runId)
    if (run && (run.state === 'starting' || run.state === 'running') && await ownerAlive(run)) return
    const { signal } = stop
    let timer: ReturnType<typeof setTimeout> | undefined
    const cancel = () => { void this.runtime.cancel(files.runId, signal.reason === 'user' ? 'user' : signal.reason === 'pause' ? 'pause' : 'system') }
    signal.addEventListener('abort', cancel)
    let result: Result | undefined
    try {
      const saved = ref.status === 'running' && await readFile(files.result, 'utf8').then(data => JSON.parse(data), () => undefined)
      let resumeSessionId = run?.session.id ?? saved?.pi_session_id ?? ref.piSessionId
      const waiting = state.pause ?? savedUpstreamPause(saved)
      let pauses = waiting?.count ?? 0
      let deadline = waiting && !state.pause ? await this.recordPause(key, id, waiting, resumeSessionId, signal) : Date.parse(state.deadline)
      if (deadline === undefined) return
      if (deadline <= Date.now()) return this.finish(key, id, 'timed_out')
      timer = setTimeout(() => stop.abort('timeout'), deadline - Date.now())
      if (waiting) await this.waitForUpstream(waiting, signal)
      else if (saved && !saved.cancelled && (saved.timed_out || saved.error || saved.exit_code !== 0)) {
        return this.finish(key, id, saved.timed_out ? 'timed_out' : 'failed', { exitCode: saved.exit_code, model: saved.model,
          timedOut: saved.timed_out, cancelled: false, piSessionId: resumeSessionId })
      }
      signal.throwIfAborted()
      const input = await collectPlannerInputs(this.workspace, this.projects, key, state, this.isBot)
      const { factPack, prompt, overflow } = buildPlannerContext(input)
      const promptFile = join(files.dir, 'fact-pack.json')
      await mkdir(files.piDir, { recursive: true })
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
          board.updateSession(key, { sessionId: id, status: 'running', piSessionId: resumeSessionId, planner }, 'session')
          return planner
        })
        if (!current) return
        const pending = current.stories.filter(story => !current.plans[story])
        if (!pending.length) return this.finish(key, id, 'completed', result)
        if (resumeSessionId) await this.runtime.repairSession(this.workspace, files.runId, this.workspace, { dir: files.piDir, id: resumeSessionId })
        const bridge = await openPlannerTools(this.rpc, files.dir, this.workspace, input.target.project!, key, id)
        try {
          const handle = await this.runtime.launch({ runId: files.runId, workspace: this.workspace, cwd: this.workspace,
            priority: input.target.priority, owner: { kind: 'planner', ref: key }, role: 'planner', work: 'bot', timeoutMs: Math.max(1, deadline - Date.now()),
            prompt: `${prompt}${overflow ? ' Read the entire fullPath file with read.' : ''}\n${reminded ? 'Reminder: call intent_sync_plan for' : 'Pending Stories:'} ${pending.join(', ')}`,
            promptFile, instructions, resumeSessionId, upstreamPauses: pauses, resultFilePath: files.result,
            env: { ...bridge.env, WRENYARD_SCOPE: 'ticket', WRENYARD_TICKET_KEY: key, WRENYARD_AGENT_ACTOR: `planner:${key}` },
            bot: { extension: bridge.extension, sessionDir: files.piDir, isolated: true, freshSession: !resumeSessionId, system: plannerSystem,
              tools: ['read', 'grep', 'find', 'ls', ...bridge.tools, 'instruction'] } }, { signal })
          if (signal.aborted) cancel()
          result = await handle.wait()
        } finally { await bridge.close() }
        if (result.cancelReason === 'pause' || result.cancelReason === 'shutdown') return
        signal.throwIfAborted()
        const pause = runUpstreamPause(result, pauses)
        if (pause) {
          clearTimeout(timer)
          pauses = pause.count
          resumeSessionId = result.piSessionId ?? resumeSessionId
          deadline = await this.recordPause(key, id, pause, resumeSessionId, signal)
          if (deadline === undefined) return
          timer = setTimeout(() => stop.abort('timeout'), deadline - Date.now())
          await this.waitForUpstream(pause, signal)
          continue
        }
        const latest = await TicketBoard.readLatest(this.workspace, board => reference(board, key, id).state)
        const outcome = decidePlannerOutcome(result, latest, Date.now())
        if (outcome !== 'remind') return this.finish(key, id, outcome, result)
        resumeSessionId = result.piSessionId ?? resumeSessionId
        reminded = true
      }
    } catch (error) {
      if (signal.reason === 'pause' || !signal.aborted && error instanceof PiRuntimeError && ['pi_runtime_closed', 'pi_run_interrupted', 'pi_run_active'].includes(error.code)) return
      if (!signal.aborted) console.warn('Planner launch failed', error)
      await this.finish(key, id, signal.reason === 'user' ? 'interrupted' : signal.reason === 'timeout' ? 'timed_out' : 'failed', result)
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
    }
  }
}
