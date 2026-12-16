import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { win32 } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { signalProcessTree } from '../src/index.ts'

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), execFile: vi.fn(),
}))

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const pid = 98765
function useWindows() {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  vi.stubEnv('SystemRoot', 'C:\\Windows')
  return vi.spyOn(process, 'kill').mockReturnValue(true)
}

afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  vi.restoreAllMocks()
})

// Windows native baseline spec, process-tree force termination and POSIX signaling.
it('force-terminates the entire Windows process tree by PID', async () => {
  const kill = useWindows()
  vi.mocked(execFile).mockImplementation((_file, _args, _options, callback) => {
    callback?.(null, '', '')
    return new EventEmitter() as ReturnType<typeof execFile>
  })
  await expect(signalProcessTree(pid, 'SIGKILL')).resolves.toBe(true)
  expect(execFile).toHaveBeenCalledWith(win32.join('C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
    expect.objectContaining({ windowsHide: true }), expect.any(Function))
  expect(kill.mock.calls).toEqual([[pid, 0]])
})

it('leaves the fallback decision to the caller when taskkill fails', async () => {
  const kill = useWindows()
  vi.mocked(execFile).mockImplementation((_file, _args, _options, callback) => {
    callback?.(new Error('Taskkill failed'), '', '')
    return new EventEmitter() as ReturnType<typeof execFile>
  })
  await expect(signalProcessTree(pid, 'SIGKILL')).resolves.toBe(false)
  const fallback = vi.fn(async () => true)
  await expect(signalProcessTree(pid, 'SIGKILL', fallback)).resolves.toBe(true)
  expect(fallback).toHaveBeenCalledOnce()
  expect(kill.mock.calls).toEqual([[pid, 0], [pid, 0]])
})

it('leaves an already exited Windows root alone', async () => {
  useWindows().mockImplementation(() => { throw Object.assign(new Error('Process exited'), { code: 'ESRCH' }) })
  await signalProcessTree(pid, 'SIGKILL')
  expect(execFile).not.toHaveBeenCalled()
})

it('signals a POSIX group by negative PID', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  await signalProcessTree(pid, 'SIGKILL')
  expect(kill.mock.calls).toEqual([[-pid, 'SIGKILL']])
  expect(execFile).not.toHaveBeenCalled()
})

it('uses the root-PID fallback when POSIX group signaling is denied', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
  const kill = vi.spyOn(process, 'kill').mockImplementation(target => {
    if (target === -pid) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
    return true
  })
  const fallback = () => process.kill(pid, 'SIGKILL')
  await expect(signalProcessTree(pid, 'SIGKILL', fallback)).resolves.toBe(true)
  expect(kill.mock.calls).toEqual([[-pid, 'SIGKILL'], [pid, 'SIGKILL']])
})
