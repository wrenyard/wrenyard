import type { RoutineRecord } from '@wrenyard/protocol/routine'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBotDirectory, loadBotAgents } from '../lib/daemon/services/bot-agents/config.mts'
import { defineBotAgent } from '../lib/daemon/services/bot-agents/kernel.mts'
import { formatRoutine, parseRoutine, readRoutines } from '../lib/daemon/services/bot-agents/routine-files.mts'
import { nextRunAfter, parseSchedule } from '../lib/daemon/services/bot-agents/routine-schedule.mts'
import { createAgentToolRunner, type AgentToolContext } from '../lib/daemon/services/bot-agents/tools.mts'
import { createScheduler, type RoutineWakeMeta, type Scheduler } from '../lib/daemon/services/scheduler.mts'
import { registerRoutineHandlers } from '../lib/server/handlers/routine.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

// January 5, 2026 is a Monday. Construct all wall times in the process time zone.
const local = (day: number, hour: number, minute = 0) => new Date(2026, 0, day, hour, minute)
const file = (fields: string) => `---\n${fields}\nstate: active\n---\n\nCheck reports\n`
const id = '01234567'
const botId = 'helper'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

it('round trips a legacy file and preserves the exact elapsed interval from firing', () => {
  const text = file('intervalMinutes: 30')
  const routine = parseRoutine(id, text)!
  expect(routine).toEqual({ id, prompt: 'Check reports', state: 'active', intervalMinutes: 30 })
  expect(formatRoutine(routine)).toBe(text)
  const fired = new Date(2026, 0, 5, 10, 13, 42, 123)
  expect(nextRunAfter(routine, fired)).toEqual(new Date(2026, 0, 5, 10, 43, 42, 123))
})

it('sorts and deduplicates local times and filters them by weekday', () => {
  const schedule = parseRoutine(id, file('at: ["18:30", "09:00", "09:00"]\ndays: "wed,mon"'))!
  expect(schedule).toMatchObject({ at: ['09:00', '18:30'], days: ['mon', 'wed'] })
  expect(parseRoutine(id, formatRoutine(schedule))).toEqual(schedule)
  expect(nextRunAfter(schedule, local(5, 10))).toEqual(local(5, 18, 30))
  expect(nextRunAfter(schedule, local(5, 19))).toEqual(local(7, 9))
})

it('aligns intervals to the window or midnight and excludes the end', () => {
  const schedule = parseRoutine(id, file('intervalMinutes: 30\nwindow: "09:00-18:00"\ndays: mon-fri'))!
  expect(nextRunAfter(schedule, local(9, 17, 45))).toEqual(local(12, 9))
  expect(nextRunAfter(schedule, local(6, 9, 10))).toEqual(local(6, 9, 30))
  expect(nextRunAfter(schedule, local(6, 17, 30))).toEqual(local(7, 9))
  expect(nextRunAfter({ intervalMinutes: 30, days: ['tue'] }, local(6, 0, 10))).toEqual(local(6, 0, 30))
})

it.each([
  ['0 9 * * 1-5', local(9, 9), local(12, 9)],
  ['*/15 9-17 * * mon-fri', local(5, 9, 10), local(5, 9, 15)],
  ['0 9 * * 0', local(5, 8), local(11, 9)],
  ['0 9 * * 7', local(5, 8), local(11, 9)],
  ['0 9 6 * wed', local(5, 10), local(6, 9)],
  ['0 9 6 * wed', local(6, 10), local(7, 9)],
  ['0,30 8-12/2 * jan,mar mon', local(5, 8, 30), local(5, 10)],
] as const)('finds the next local cron occurrence for %s', (cron, from, expected) => {
  expect(nextRunAfter({ cron }, from)).toEqual(expected)
})

it.each([
  ['0 0 30 2 *', /366 days/], ['0 0 0 * * *', /seconds/], ['@daily', /macros/],
  ['*/0 9 * * *', /step/], ['0 24 * * *', /0-23/],
] as const)('rejects invalid cron %s with a reason', (cron, reason) => {
  expect(() => parseSchedule({ cron }, local(5, 0))).toThrow(reason)
})

it('moves missing minutes to the spring transition and uses the first occurrence in the fall', () => {
  vi.stubEnv('TZ', 'America/New_York')
  for (const schedule of [{ at: '02:30' }, { cron: '30 2 * * *' }, { intervalMinutes: 60, window: '02:30-04:00' }]) {
    expect(nextRunAfter(schedule, new Date('2026-03-08T01:59:00-05:00'))).toEqual(new Date('2026-03-08T03:00:00-04:00'))
  }
  const first = nextRunAfter({ at: '01:30' }, new Date('2026-11-01T00:00:00-04:00'))
  expect(first).toEqual(new Date('2026-11-01T01:30:00-04:00'))
  expect(nextRunAfter({ at: '01:30' }, first)).toEqual(new Date('2026-11-02T01:30:00-05:00'))
  expect(nextRunAfter({ cron: '30 1 * * *' }, new Date('2026-11-01T01:15:00-05:00'))).toEqual(new Date('2026-11-02T01:30:00-05:00'))
})

describe('device routines', () => {
  let root: string, directory: string, statePath: string, scheduler: Scheduler
  const wake = vi.fn<(routine: RoutineRecord, meta: RoutineWakeMeta) => void>()
  beforeEach(async () => {
    vi.useFakeTimers({ now: local(5, 10) })
    root = await mkdtemp(join(tmpdir(), 'routine-schedule-'))
    directory = join(root, 'device', botId, 'routines')
    statePath = join(root, 'routines.json')
    wake.mockReset()
    scheduler = createScheduler({ statePath, workspaceRoot: root, wake, routinesDir: () => directory })
  })
  afterEach(async () => {
    scheduler.stop()
    await scheduler.flush()
    await rm(root, { recursive: true, force: true })
  })

  it('reports bad files individually and still loads the other routines', async () => {
    await mkdir(directory, { recursive: true })
    const invalid = [
      'intervalMinutes: 30\ncron: "0 9 * * *"', 'intervalMinutes: 5\nwindow: 18:00-09:00',
      'at: "09:00"\nwindow: 09:00-18:00', 'at: "9:00"', 'at: []', 'at: "24:00"',
      'cron: "0 9 * * *"\ndays: [mon]', 'cron: "0 9 * * *"\nwindow: 09:00-18:00', 'intervalMinutes: 5\ndays: []',
    ]
    const ids = invalid.map((_, index) => index.toString(16).padStart(8, '0'))
    for (const [i, fields] of invalid.entries()) await writeFile(join(directory, `${ids[i]}.md`), file(fields))
    await writeFile(join(directory, `${id}.md`), file('at: "09:00"'))
    const read = await readRoutines(directory)
    expect(read?.invalidIds).toEqual(ids)
    expect(read?.errors).toHaveLength(ids.length)
    expect(read?.routines).toMatchObject([{ id, at: ['09:00'] }])
  })

  it('skips stale runs at prepare but fires recent runs through the two-minute boundary once', async () => {
    const routines = ['09:00', '09:59', '09:58'].map((at, i) => ({
      id: `0000000${i}`, at, botId, prompt: 'Check reports', state: 'active', runCount: 2,
      createdAt: local(4, 8).toISOString(), nextRunAt: local(5, 9, Number(at.slice(3))).toISOString(),
    }))
    await writeFile(statePath, JSON.stringify({ version: 1, routines }))
    await scheduler.prepare()
    expect(wake).not.toHaveBeenCalled()
    expect(scheduler.list().routines[0].nextRunAt).toBe(local(6, 9).toISOString())
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(5000)
    expect(wake.mock.calls.map(([record]) => record.id)).toEqual(['00000001', '00000002'])
    // Enqueuing alone must not increment runCount before the kernel settles each run.
    expect(scheduler.list().routines.map(r => r.runCount)).toEqual([2, 2, 2])
    for (const [record, meta] of wake.mock.calls) {
      scheduler.completeRun(record.id, meta.runId, { status: 'succeeded', summary: '巡检完成，无异常（NO_REPLY）' })
    }
    expect(scheduler.list().routines.map(r => r.runCount)).toEqual([2, 3, 3])
  })

  it('continues the tick when a leap-day cron has no further run within 366 days', async () => {
    vi.setSystemTime(new Date(2028, 1, 28, 12))
    await scheduler.prepare()
    const leap = scheduler.create({ botId, prompt: 'Leap day', cron: '0 9 29 feb *' })
    const daily = scheduler.create({ botId, prompt: 'Daily', at: '09:00' })
    await scheduler.flush()
    vi.setSystemTime(new Date(2028, 1, 29, 9))
    await scheduler.start()
    expect(wake.mock.calls.map(([record]) => record.id)).toEqual([leap.id, daily.id])
    expect(scheduler.list().routines.find(r => r.id === leap.id)?.nextRunAt).toBeUndefined()
  })

  it('reschedules after file edits, failed wakes and successful runs', async () => {
    await scheduler.prepare()
    const sync = (fields: string) => scheduler.sync(botId, [parseRoutine(id, file(fields))!])
    sync('intervalMinutes: 5')
    sync('at: ["11:00", "12:00"]')
    expect(scheduler.list().routines[0].nextRunAt).toBe(local(5, 11).toISOString())
    wake.mockImplementationOnce(() => { throw new Error('busy') })
    vi.setSystemTime(local(5, 11))
    await scheduler.start()
    expect(scheduler.list().routines[0]).toMatchObject({ lastError: 'busy', nextRunAt: local(5, 12).toISOString(), runCount: 0 })
    vi.setSystemTime(local(5, 12))
    await vi.advanceTimersByTimeAsync(5000)
    await scheduler.flush()
    expect(scheduler.list().routines[0]).toMatchObject({ nextRunAt: local(6, 11).toISOString(), runCount: 0 })
    const [firedRecord, firedMeta] = wake.mock.calls.at(-1)!
    scheduler.completeRun(firedRecord.id, firedMeta.runId, { status: 'succeeded' })
    expect(scheduler.list().routines[0]).toMatchObject({ nextRunAt: local(6, 11).toISOString(), runCount: 1 })
  })

  it('validates RPC schedules, writes files, clears filters and replaces schedules as a unit', async () => {
    const rpc = new RpcRouter()
    registerRoutineHandlers(rpc, { scheduler })
    await scheduler.prepare()
    const invoke = async (method: string, params: object) => {
      const result = await rpc.invoke(method, params, { transport: 'ipc' }) as { routine: RoutineRecord }
      await scheduler.flush()
      return result.routine
    }
    const create = (schedule: object) => invoke('routine.create', { botId, prompt: 'Check reports', ...schedule })
    await expect(create({})).rejects.toThrow()
    await expect(create({ at: '09:00', intervalMinutes: 60 })).rejects.toThrow()
    const at = await create({ at: '09:00' })
    const cron = await create({ cron: '0 12 * * *' })
    const interval = await create({ intervalMinutes: 30, window: '09:00-18:00', days: ['mon'] })
    const read = async () => (await readRoutines(directory))!.routines
    expect(await read()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: at.id, at: ['09:00'] }), expect.objectContaining({ id: cron.id, cron: cron.cron }),
      expect.objectContaining({ id: interval.id, intervalMinutes: 30, window: interval.window, days: ['mon'] }),
    ]))
    const update = (patch: object) => invoke('routine.update', { id: interval.id, ...patch })
    await expect(update({ at: '08:00', cron: '0 15 * * *' })).rejects.toThrow()
    const cleared = await update({ window: '', days: [] })
    expect(cleared.window).toBeUndefined()
    expect(cleared.days).toBeUndefined()
    expect(await update({ window: '11:00-13:00', days: ['tue'] })).toMatchObject({ nextRunAt: local(6, 11).toISOString() })
    const replaced = await update({ cron: '0 15 * * *' })
    expect(replaced.nextRunAt).toBe(local(5, 15).toISOString())
    expect((await read()).find(r => r.id === interval.id)).toEqual({ id: interval.id, prompt: 'Check reports', state: 'active', cron: '0 15 * * *' })
  })

  it('lets a bot schedule its own routines and describes them in the system prompt', async () => {
    const workspace = join(root, 'bots')
    await mkdir(workspace)
    await createBotDirectory(join(workspace, botId), { name: 'Helper', body: '' })
    const runner = createAgentToolRunner({ rpc: new RpcRouter() })
    const context: Pick<AgentToolContext, 'botId' | 'routinesDir' | 'currentPermissions'> = {
      botId, routinesDir: directory, currentPermissions: async () => [],
    }
    const call = (args: object) => runner({ name: 'routine', arguments: JSON.stringify(args) }, context as AgentToolContext)
    const create = async (schedule: object) => {
      const result = await call({ op: 'create', text: 'Check reports', ...schedule })
      expect(result.status).toBe('done')
      if (typeof result.result !== 'string') throw new Error('Expected routine JSON')
      return JSON.parse(result.result).id as string
    }
    await create({ at: '09:00' })
    await create({ cron: '0 9 * * 1-5' })
    const own = await create({ intervalMinutes: 30 })
    expect((await call({ op: 'update', id: own, window: '09:00-18:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'] })).status).toBe('done')
    const original = await readFile(join(directory, `${own}.md`), 'utf8')
    expect(await call({ op: 'update', id: own, cron: '0 0 30 2 *' })).toMatchObject({ status: 'failed', result: expect.stringContaining('366') })
    expect((await call({ op: 'create', text: 'Invalid', cron: '@daily' })).status).toBe('failed')
    expect(await readdir(directory)).toHaveLength(3)
    expect(await readFile(join(directory, `${own}.md`), 'utf8')).toBe(original)
    const foreign = join(root, 'device', 'other', 'routines')
    await mkdir(foreign, { recursive: true })
    await writeFile(join(foreign, `${id}.md`), original)
    expect((await call({ op: 'update', id, at: '10:00' })).status).toBe('failed')
    expect(await readFile(join(foreign, `${id}.md`), 'utf8')).toBe(original)
    const { bots } = await loadBotAgents({ workspace, device: join(root, 'device') })
    const agent = defineBotAgent(bots[0], [])
    expect(agent.tools.find(tool => tool.name === 'routine')?.description).toContain('local time zone')
    for (const summary of ['at 09:00', 'cron 0 9 * * 1-5', 'every 30 min 09:00-18:00 mon-fri']) expect(agent.system).toContain(summary)
  })
})
