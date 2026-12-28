/**
 * Formal Spec Tests for ticket Router scheduling: admission, ordering, slots, locking and the worker model slot.
 * Source: Wave 3 ticket router closed-loop spec and its spec tests baseline
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { defineSpecSuite, example, feature, rule } from './spec-test-suite.ts'
import { createLoopSandbox, git, sharedScenario, TODO_ID_RE, type TickJson } from './ticket-router-fixture.e2e.ts'

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

defineSpecSuite('ticket router admission', [
  feature('human_authorization_and_dynamic_admission', [
    rule('RDR_1', 'Draining stops admission while active work finishes', [
      example('RDR_1a', 'Drain reports active slots, delivers the running ticket and leaves new tickets queued until resume'),
    ]),
    rule('SCHED_1', 'Router skips historical backlog work, Epics and dependency-blocked tickets and automatically picks up newly queued work', [
      example('SCHED_1a', 'Backlog tickets and Epic containers remain untouched across router ticks while execution tickets in todo are picked up'),
      example('SCHED_1b', 'A todo ticket with an unfinished blocked_by dependency stays in todo without occupying an admission slot until its blocker is done'),
    ]),
    rule('SCHED_3', 'Single-instance router lock and dead-worker PID recovery prevent duplicate dispatch and zombie slot leaks', [
      example('SCHED_3a', 'A second concurrent router tick exits cleanly when router.lock is held by a live PID and reclaims the lock when the holder PID is dead'),
      example('SCHED_3b', 'A crashed or timed-out worker PID records its failure for the ticket Bot and frees the slot'),
    ]),
  ]),
], {
  async verify_RDR_1a(_d, tag) {
    const s = await createLoopSandbox({ routerConfig: { drainMode: 'turn' } })
    const control = async (command: 'status' | 'drain' | 'resume') => {
      const result = await s.router(command, '--json')
      expect(result.code, result.stderr).toBe(0)
      return result.json()
    }
    expect(await control('status'), tag).toMatchObject({ draining: false, active: 0 })
    s.setMode('block')
    const running = await s.create('Finish active work', '--status', 'todo')
    expect((await s.tick()).picked_up, tag).toEqual([running.key])
    const queued = await s.create('Wait for admission', '--status', 'todo')
    // The drain reply also counts paused leases (2026-12-03 pause-and-resume cutover spec).
    expect(await control('drain'), tag).toEqual({ ok: true, draining: true, active: 1, paused: 0 })
    expect(await control('status'), tag).toMatchObject({ draining: true, active: 1 })
    expect((await s.tick('--dry-run')).picked_up, tag).toEqual([])
    expect((await s.tick()).picked_up, tag).toEqual([])
    s.release((await s.show(running.key)).meta!.todo_id!)
    await s.tickUntil(s.statusIs(running.key, 'done'))
    expect((await s.show(queued.key)).status, tag).toBe('todo')
    expect(await control('status'), tag).toMatchObject({ draining: true, active: 0 })
    expect(await control('resume'), tag).toEqual({ ok: true, draining: false, active: 0, paused: 0 })
    expect(await control('status'), tag).toMatchObject({ draining: false, active: 0 })
    expect((await s.tick()).picked_up, tag).toEqual([queued.key])
  },

  async verify_SCHED_1a(_d, tag) {
    const s = await createLoopSandbox()
    s.setMode('block')
    const legacy = await s.create('Historical backlog work item')
    const legacyFile = s.ticketFile(legacy.key)
    writeFileSync(legacyFile, JSON.stringify({ ...JSON.parse(readFileSync(legacyFile, 'utf8')), status: 'backlog' }))
    await s.ticketJson('create', '--project', 'demo', '--prefix', 'WY', '--type', 'epic', '--status', 'todo', '--title', 'Container epic', '--background', '容器背景', '--goals', '容器目标', '--in-scope', '容器范围', '--out-of-scope', '容器边界', '--milestones', '容器里程碑')
    for (let index = 0; index < 2; index += 1) {
      const result = await s.tick()
      expect(result.picked_up, tag).toEqual([])
    }
    expect((await s.show('WY-1')).status, tag).toBe('backlog')
    expect((await s.show('WY-2')).status, tag).toBe('backlog')
    expect((await s.show('WY-2')).meta?.todo_id ?? null, tag).toBeNull()
    expect(s.worktreeDirs(), tag).toEqual([])

    const ready = await s.create('New execution item', '--type', 'bug', '--status', 'backlog')
    expect(ready.status, tag).toBe('todo')
    const result = await s.tick()
    expect(result.picked_up, tag).toEqual([ready.key])
    expect((await s.show(ready.key)).status, tag).toBe('in_progress')
    expect((await s.show(legacy.key)).status, tag).toBe('backlog')
    expect((await s.show('WY-2')).status, tag).toBe('backlog')
    expect(s.worktreeDirs().length, tag).toBe(1)
  },

  async verify_SCHED_1b(_d, tag) {
    const s = await createLoopSandbox()
    await s.create('Blocking prerequisite', '--status', 'todo')
    await s.create('Dependent follow-up', '--status', 'todo', '--blocked-by', 'WY-1')
    const first = await s.tick()
    expect(first.picked_up, tag).toEqual(['WY-1'])
    expect((await s.show('WY-1')).status, tag).toBe('in_progress')
    expect((await s.show('WY-2')).status, tag).toBe('todo')
    expect(s.slotCount(), tag).toBe(1)

    await s.tickUntil(s.statusIs('WY-1', 'done'))
    await s.tickUntil(async () => (await s.show('WY-2')).status !== 'todo')
    const dependent = await s.show('WY-2')
    expect(dependent.meta?.todo_id, tag).toMatch(TODO_ID_RE)
    expect(['in_progress', 'done'], tag).toContain(dependent.status)
  },

  async verify_SCHED_3a(_d, tag) {
    const s = await createLoopSandbox()
    await s.create('Locked router item', '--status', 'todo')
    mkdirSync(s.routerDir, { recursive: true })
    const lockPath = join(s.routerDir, 'router.lock')
    const holder = spawn('sleep', ['30'], { stdio: 'ignore' })
    onTestFinished(() => { holder.kill('SIGKILL') })
    writeFileSync(lockPath, JSON.stringify({ pid: holder.pid, started_at: new Date().toISOString() }))
    const locked = await s.router('tick', '--json')
    expect(locked.code, tag).toBe(0)
    expect(locked.json<TickJson>().skipped, tag).toBe('locked')
    expect((await s.show('WY-1')).status, tag).toBe('todo')
    expect(s.worktreeDirs(), tag).toEqual([])

    holder.kill('SIGKILL')
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, started_at: new Date().toISOString() }))
    const reclaimed = await s.tick()
    expect(reclaimed.skipped, tag).toBeUndefined()
    expect(reclaimed.picked_up, tag).toEqual(['WY-1'])
    expect((await s.show('WY-1')).status, tag).toBe('in_progress')
    expect(existsSync(lockPath), tag).toBe(false)
  },

  async verify_SCHED_3b(_d, tag) {
    const s = await createLoopSandbox()
    s.setMode('hang')
    await s.create('Hanging worker item', '--status', 'todo')
    await s.tick('--worker-timeout-ms', '300')
    const todoId = (await s.show('WY-1')).meta?.todo_id ?? ''
    const pid = s.runtimeTodo(todoId).worker.pid!
    expect(pid, tag).toBeGreaterThan(0)
    await s.tickUntil(s.gateFailed('WY-1'))
    const ticket = await s.show('WY-1')
    expect(ticket.status, tag).toBe('in_progress')
    expect(ticket.meta?.last_failure?.code, tag).toBe('worker_timeout')
    const record = s.runtimeTodo(todoId)
    expect(record.status, tag).toBe('awaiting_bot')
    expect(existsSync(join(s.slotsDir, `${todoId}.json`)), tag).toBe(false)
    await expect.poll(() => isAlive(pid), { timeout: 3000, interval: 10, message: tag }).toBe(false)
  },
})

describe('six ready tickets under a limit of four', () => {
  const FIRST = ['WY-5', 'WY-3', 'WY-1', 'WY-2']
  const scenario = sharedScenario({}, async s => {
    s.setMode('block')
    for (let index = 1; index <= 6; index += 1) {
      const priority = index === 5 ? 'highest' : index === 3 ? 'high' : 'medium'
      await s.create(`Parallel item ${index}`, '--status', 'todo', '--priority', priority)
    }
    const observe = async () => ({
      tickets: Object.fromEntries(await Promise.all(Array.from({ length: 6 }, async (_, index) => {
        const { status, meta } = JSON.parse(readFileSync(s.ticketFile(`WY-${index + 1}`), 'utf8')) as Awaited<ReturnType<typeof s.show>>
        return [`WY-${index + 1}`, { status, todoId: meta?.todo_id ?? null }] as const
      }))),
      slots: s.slotCount(), worktrees: s.worktreeDirs(),
    })
    const firstTick = await s.tick()
    const dispatched = await observe()
    const secondTick = await s.tick()
    const unchanged = await observe()

    // One Worker finishes while the other three keep their slots.
    const finishedId = dispatched.tickets['WY-5'].todoId!
    let peak = s.slotCount(true)
    const trackAdmissions = () => { peak = Math.max(peak, s.slotCount(true)) }
    s.release(finishedId)
    await s.tickUntil(s.statusIs('WY-5', 'done'), trackAdmissions)
    await s.tickUntil(async () => (await s.show('WY-4')).status !== 'todo', trackAdmissions)
    return { firstTick, dispatched, secondTick, unchanged, finishedId, peak, refilled: await observe() }
  })

  defineSpecSuite('ticket router slots', [
    feature('human_authorization_and_dynamic_admission', [
      rule('SCHED_2', 'Router observes the current admission limit with priority-then-FIFO ordering and immediate slot refill on completion or block', [
        example('SCHED_2a', 'Given 6 ready todo tickets and a persisted limit of 4, tick 1 dispatches the top 4 by priority/sequence into isolated worktrees while tickets 5 and 6 remain in todo'),
        example('SCHED_2b', 'When an initial worker finishes, the Router refills its slot without exceeding the current limit for new admissions'),
      ]),
    ]),
  ], {
    verify_SCHED_2a(_d, tag) {
      const { firstTick, dispatched, secondTick, unchanged } = scenario()
      expect(firstTick.picked_up, tag).toEqual(FIRST)
      for (const key of FIRST) expect(dispatched.tickets[key].status, `${tag} (${key})`).toBe('in_progress')
      for (const key of ['WY-4', 'WY-6']) expect(dispatched.tickets[key].status, `${tag} (${key})`).toBe('todo')
      expect(dispatched.slots, tag).toBe(4)
      expect(dispatched.worktrees.length, tag).toBe(4)
      expect(new Set(FIRST.map(key => dispatched.tickets[key].todoId)).size, tag).toBe(4)

      expect(secondTick.picked_up, tag).toEqual([])
      expect(unchanged.slots, tag).toBe(4)
    },

    verify_SCHED_2b(_d, tag) {
      const { s, peak, refilled, finishedId } = scenario()
      expect(peak, tag).toBeLessThanOrEqual(4)
      expect(refilled.tickets['WY-4'].status, tag).toBe('in_progress')
      expect(refilled.tickets['WY-6'].status, tag).toBe('todo')
      expect(refilled.slots, tag).toBe(4)
      expect(existsSync(join(s.worktreesDir, finishedId)), tag).toBe(false)
      expect(s.runtimeTodo(finishedId).worktree_path, tag).toBeNull()
      expect(existsSync(join(s.slotsDir, `${finishedId}.json`)), tag).toBe(false)
    },
  })
})

// Model slot settings without a fallback (user decision 2026-12-12): a Worker runs on the model of its slot and is never relaunched on another one.
describe('worker model slot', () => {
  it('launches the worker on its own slot model and reports a failure before any output without a second launch', async () => {
    const primary = { model: 'primary', reasoningEffort: 'low' } as const
    const s = await createLoopSandbox({ models: { worker: primary, default: { model: 'general', reasoningEffort: 'high' } } })
    s.setMode('retry')
    const ticket = await s.create('Retry worker', '--status', 'todo')
    await s.tick()
    const id = (await s.show(ticket.key)).meta!.todo_id!
    const { worktree_path } = s.runtimeTodo(id)
    expect(s.runtimeTodo(id).worker).toMatchObject({ model: `pi:${primary.model}`, reasoning_effort: primary.reasoningEffort })
    await expect.poll(() => existsSync(join(s.ctl, 'calls', `${id}.json`)) ? s.call(id).argv : [], { timeout: 10_000, interval: 5 })
      .toEqual(expect.arrayContaining(['--model', primary.model, '--thinking', primary.reasoningEffort]))
    await s.tickUntil(s.gateFailed(ticket.key))
    expect((await s.show(ticket.key)).meta?.last_failure?.code).toBe('worker_failed')
    expect(s.runtimeTodo(id)).toMatchObject({ status: 'awaiting_bot', worker: { model: `pi:${primary.model}`, reasoning_effort: primary.reasoningEffort, exit_code: 3 } })
    // The Worker that exited before any output is not launched again on the default model.
    expect(readFileSync(join(s.ctl, `attempts-${id}`), 'utf8')).toBe('1')
    expect(git(worktree_path, 'status', '--porcelain')).toBe('')
    expect(s.slotCount()).toBe(0)
  }, 60_000)

  it('reports a successful worker with no commit', async () => {
    const s = await createLoopSandbox({ models: { worker: { model: 'primary', reasoningEffort: 'low' }, default: { model: 'alternate', reasoningEffort: 'medium' } } })
    s.setMode('nocommit')
    const ticket = await s.create('Missing handoff', '--status', 'todo')
    await s.tickUntil(s.gateFailed(ticket.key))
    const failed = await s.show(ticket.key)
    expect(failed).toMatchObject({ status: 'in_progress', meta: { candidate_commit: null, last_failure: { code: 'no_commits' } } })
    expect(s.slotCount()).toBe(0)
  }, 60_000)

  it('inherits the default model and reports a failure after an effort override', async () => {
    const s = await createLoopSandbox({ models: { default: { model: 'shared', reasoningEffort: 'low' } } })
    s.setMode('crash')
    const ticket = await s.create('Block exhausted worker', '--status', 'todo')
    await s.tick('--reasoning-effort', 'high')
    const id = (await s.show(ticket.key)).meta!.todo_id!
    expect(s.runtimeTodo(id).worker).toMatchObject({ model: 'pi:shared', reasoning_effort: 'high' })
    await s.tickUntil(s.gateFailed(ticket.key))
    expect((await s.show(ticket.key)).meta?.last_failure?.code).toBe('worker_failed')
    expect(s.runtimeTodo(id)).toMatchObject({ status: 'awaiting_bot', worker: { model: 'pi:shared', reasoning_effort: 'high', exit_code: 3 } })
    expect(s.slotCount()).toBe(0)
    expect(readFileSync(join(s.ctl, `attempts-${id}`), 'utf8')).toBe('1')
  }, 60_000)
})
