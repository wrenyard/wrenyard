import { once } from 'node:events'
import { text } from 'node:stream/consumers'
import { expect, it } from 'vitest'
import { signalChildFallback, spawnWindowsGated } from '../lib/adapters/shell/process.mts'

it.skipIf(process.platform === 'win32')('forwards the workload output and exit code through the Windows launcher', async () => {
  const { child, gated, release } = await spawnWindowsGated('sh', ['-c', 'echo out; echo err >&2; exit 3'], {})
  expect(gated).toBe(true)
  const result = Promise.all([text(child.stdout!), text(child.stderr!), once(child, 'close')])
  release()
  await expect(result).resolves.toEqual(['out\n', 'err\n', [3, null]])
})

it('acknowledges IPC termination and reaps the workload through the Windows launcher', async () => {
  const { child, gated, release } = await spawnWindowsGated(process.execPath,
    ['-e', 'console.log(process.pid); setInterval(() => {}, 1000)'], {})
  expect(gated).toBe(true)
  const ready = once(child.stdout!, 'data')
  const closed = once(child, 'close')
  release()
  try {
    const [output] = await ready
    const pid = Number(String(output).trim())
    expect(pid).toBeGreaterThan(1)
    const reply = once(child, 'message')
    await expect(signalChildFallback(child, 'SIGKILL')).resolves.toBe(true)
    const [acknowledged] = await reply
    expect(acknowledged).toBe(true)
    await closed
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  } finally {
    if (child.connected) await signalChildFallback(child, 'SIGKILL')
  }
})

it('exits on EOF without starting the workload', async () => {
  const { child, gated } = await spawnWindowsGated(process.execPath, ['-e', 'console.log("started")'], {})
  expect(gated).toBe(true)
  const result = Promise.all([text(child.stdout!), once(child, 'close')])
  child.stdin!.end()
  await expect(result).resolves.toEqual(['', [0, null]])
})
