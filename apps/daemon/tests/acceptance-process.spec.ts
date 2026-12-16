import { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as shell from '../lib/adapters/shell/shell.mts'
import { runCommand } from '../lib/core/router/acceptance.mts'

// Windows compatibility audit: CRLF can straddle reads and exceed the raw log window.
it.each([
  { name: 'split CRLF', expected: 'start\n' + 'line\n'.repeat(3000) + 'end',
    chunks: ['start\r\n' + 'line\r\n'.repeat(2999) + 'line\r', '\nend'], matched: true },
  { name: 'LF output', expected: 'one\r\ntwo', chunks: ['one\n', 'two'], matched: true },
  { name: 'literal CR', expected: 'one\ntwo', chunks: ['one\r', 'two'], matched: false },
  { name: 'pending CR', expected: 'one\r', chunks: ['one\r', '\ntwo'], matched: false },
  { name: 'final CR', expected: 'one\r', chunks: ['one\r'], matched: true },
])('checks expected text across chunks without altering the log for $name', async ({ expected, chunks, matched }) => {
  const child = new ChildProcess()
  const stdout = new PassThrough()
  child.stdout = stdout
  const spawn = vi.spyOn(shell, 'spawnCommand').mockReturnValue({ child, gated: true, release() {
    for (const chunk of chunks) stdout.write(chunk)
    child.emit('close', 0, null)
  } })
  onTestFinished(() => { spawn.mockRestore() })
  const log: string[] = []
  const result = await runCommand(process.cwd(), 'fixture', [expected], process.env, undefined, undefined, undefined,
    (_, text) => log.push(text))
  const raw = chunks.join('')
  expect(log).toEqual(chunks)
  expect(result).toMatchObject({ exit: '0', passed: true, matched, output: raw.slice(-16 * 1024), outputLength: raw.length })
})
