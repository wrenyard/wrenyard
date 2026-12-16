import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { eventually } from './durable-fixture.ts'
import { launchProcess } from './durable-spawned.ts'
import { useWorkers } from './durable-workers-fixture.ts'
import { processAlive } from './fake-pi.ts'

// Real-process smoke of durable-worker-in-process.e2e.ts: signals reach the daemon through the operating system.
const { device, create, current, run, counters, rpc, calls, daemon, startWorker } = useWorkers(launchProcess)

describe.skipIf(process.platform === 'win32')('Durable Router workers across daemon processes', () => {
  it('keeps the task inline when only the combined prompt overflows and uses read for an oversized task', async () => {
    await daemon('inspect')
    const inline = create('Check the inline request', { description: 'x'.repeat(27_500) + '\n- [ ] Check the output.' })
    const long = create('Check the full request', { description: 'x'.repeat(40_000) + '\n- [ ] Check the last line.' })
    await rpc('router.tick')
    await eventually(() => calls().length).toBe(2)
    const messages = calls().map(({ argv }) => {
      const systemFile = argv[argv.indexOf('--append-system-prompt') + 1]
      expect(readFileSync(systemFile, 'utf8')).toContain('## Verification before committing')
      return argv.slice(argv.indexOf('-p') + 1)
    })
    expect(messages).toContainEqual([`# ${inline.key} ${inline.title}\n\n${inline.description}`])
    const path = join(dirname((await current(long.key)).worker.result_file), 'worker-prompt.md')
    expect(messages).toContainEqual([expect.stringMatching(/read tool/)])
    expect(messages).toContainEqual([expect.stringContaining(path)])
    expect(readFileSync(path, 'utf8')).toBe(`# ${long.key} ${long.title}\n\n${long.description}`)
  })

  it('DUR_1b/1e/1f resumes a Worker in a new process after SIGKILL and stops the orphaned group', async () => {
    const first = await startWorker('stream')
    expect(await run(first.todo)).toMatchObject({ daemon: { pid: first.child.pid }, pgid: first.launch.pid, state: 'running', session: { id: first.launch.id } })
    first.child.kill('SIGKILL')
    expect(await first.child.closed).toEqual([null, 'SIGKILL'])
    // Nothing ran on the way out: the instance lock, the socket and the uncheckpointed database log are stale.
    expect(JSON.parse(readFileSync(join(device().state, 'daemon.lock'), 'utf8')).pid).toBe(first.child.pid)
    expect(existsSync(device().socket)).toBe(true)
    expect(existsSync(join(device().state, 'wrenyard.db-wal'))).toBe(true)
    const group = [first.launch.pid, first.launch.descendant!]
    expect(group.every(processAlive)).toBe(true)
    const second = await daemon('inspect')
    expect(second.pid).not.toBe(first.child.pid)
    await eventually(() => group.some(processAlive)).toBe(false)
    await eventually(() => calls().length).toBe(2)
    expect(calls()[1].argv).toContain(first.launch.id)
    expect((await current(first.ticket.key)).worker).toMatchObject({ run_id: `${first.todo.worker.run_id}-r1`, resume_mode: 'session' })
    expect((await counters(first.ticket.key))).toEqual([1, 1, 0])
  }, 30_000)

  it('DUR_1i exits cleanly within three seconds of SIGTERM with two active Workers, then resumes both', async () => {
    const child = await daemon('stream')
    const tickets = [create('First work item'), create('Second work item')]
    await rpc('router.tick')
    await eventually(() => calls().length).toBe(2)
    for (const ticket of tickets) await eventually(async () => (await run((await current(ticket.key))))?.session.id).toBeTruthy()
    const originalIds = calls().map(call => call.id).sort()
    const signalled = performance.now()
    child.kill('SIGTERM')
    expect(await child.closed).toEqual([0, null])
    expect(performance.now() - signalled).toBeLessThanOrEqual(3000)
    expect(calls().some(call => processAlive(call.pid))).toBe(false)
    await daemon('inspect')
    await eventually(() => calls().length).toBe(4)
    expect(calls().slice(2).map(call => call.id).sort()).toEqual(originalIds)
    for (const { key } of tickets) expect((await counters(key))).toEqual([1, 1, 0])
  }, 30_000)
})
