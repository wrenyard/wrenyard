import { describe, expect, it } from 'vitest'
import { eventually } from './durable-fixture.ts'
import { launchProcess } from './durable-spawned.ts'
import { useStages } from './durable-stages-fixture.ts'

// Real-process smoke of durable-router-stages-in-process.e2e.ts: the daemon dies between two system calls, and a
// new process reconciles the repository with the files the dead one left behind.
const { head, lines, view, todo, rpc, tick, start, preparedDelivery, assertDelivered } = useStages(launchProcess)

describe.skipIf(process.platform === 'win32')('Durable Router stages across daemon processes', () => {
  it('DUR_2e completes a delivery whose daemon died between Git and its receipt', async () => {
    const child = await start({ TEST_DELIVERY_CRASH: 'before-applied' })
    const { key, before, worktree } = await preparedDelivery()
    await tick().catch(() => {})
    expect(await child.closed).toEqual([null, 'SIGKILL'])
    expect((await view(key)).status).toBe('in_progress')
    expect((await todo(key)).delivery_intent?.step).toBe('verified')
    const published = head()
    expect(published).toBe(head(worktree))
    await start()
    await eventually(async () => (await view(key)).status).toBe('done')
    await assertDelivered(key, before, worktree)
    expect(head()).toBe(published)
    expect(lines('spec-runs')).toEqual([published])
    expect(await rpc('router.status')).toMatchObject({ active: 0, paused: 0 })
  }, 30_000)
})
