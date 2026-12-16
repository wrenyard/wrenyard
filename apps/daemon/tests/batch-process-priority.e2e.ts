import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { constants, getPriority, tmpdir } from 'node:os'
import { join } from 'node:path'
import { execBatchFile } from '@wrenyard/execution'
import { expect, it } from 'vitest'
import { resolveCommandShell } from '../lib/adapters/shell/shell.mts'
import { runCommand } from '../lib/core/router/acceptance.mts'

const windows = process.platform === 'win32'
const target = windows ? constants.priority.PRIORITY_BELOW_NORMAL : 10
const fixture = `
import { spawn } from 'node:child_process'
import { getPriority } from 'node:os'
const hold = process.argv[2] === 'hold'
const child = spawn(process.execPath, ['-e', \`
  console.log(JSON.stringify({ grandchild: process.pid, priority: require('node:os').getPriority() }))
  if (process.argv[1] === 'hold') setInterval(() => {}, 1000)
\`, ...(hold ? ['hold'] : [])], { stdio: ['ignore', 'pipe', 'inherit'] })
child.stdout.once('data', chunk => {
  console.log('PROCESS ' + JSON.stringify({ parent: process.pid, priority: getPriority(),
    launcher: process.ppid, launcherPriority: getPriority(process.ppid), descendant: JSON.parse(chunk) }))
})
child.once('exit', code => { process.exitCode = code || (hold ? 0 : 23) })
`

type Observation = { parent: number; launcher: number; launcherPriority: number; priority: number; descendant: { grandchild: number; priority: number } }

function observation(output: string): Observation {
  const line = output.split(/\r?\n/).find(line => line.startsWith('PROCESS '))
  expect(line).toBeDefined()
  return JSON.parse(line!.slice('PROCESS '.length))
}

function fixtureCommand(directory: string, hold = false): string {
  const path = join(directory, 'process.mjs')
  writeFileSync(path, fixture)
  const command = `pnpm exec node "${path}"${hold ? ' hold' : ''}`
  return windows && resolveCommandShell(process.env, false).kind === 'cmd' ? command : `${command}; exit $?`
}

function alive(pid: number): boolean {
  if (!windows) return /^[^Z\s]/.test(execFileSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' }).trim())
  process.kill(pid, 0)
  return true
}

function running(pid: number): boolean {
  try { return alive(pid) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH' || (!windows && (error as { status?: number }).status === 1)) return false
    throw error
  }
}

it('lowers real shell and pnpm descendants while preserving the control priority and command exit', async () => {
  const initial = getPriority()
  const directory = mkdtempSync(join(tmpdir(), 'priority smoke '))
  try {
    const result = await runCommand(process.cwd(), fixtureCommand(directory), ['PROCESS '])
    expect(result).toMatchObject({ exit: '23', passed: false, matched: true })
    const sampled = observation(result.output)
    expect([sampled.launcherPriority, sampled.priority, sampled.descendant.priority]).toEqual(Array(3).fill(Math.max(initial, target)))
    expect(getPriority()).toBe(initial)

    const nested = await execBatchFile(process.execPath, ['-e', 'console.log(require("node:os").getPriority())'], {}, 'git')
    expect(Number(nested.stdout.trim())).toBe(Math.max(initial, target))
    expect(getPriority()).toBe(initial)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it.each(['abort', 'timeout'] as const)('reclaims the real shell and pnpm process tree after %s', async stop => {
  const directory = mkdtempSync(join(tmpdir(), 'priority smoke '))
  const controller = new AbortController()
  const reason = new Error('Cancel the process tree')
  let output = ''
  try {
    const result = runCommand(process.cwd(), fixtureCommand(directory, true), [], process.env, 3_000, undefined,
      { workspace: directory, ref: 'fixture', signal: controller.signal }, (_stream, text) => {
        output += text
        if (stop === 'abort' && /^PROCESS .*\n/m.test(output)) controller.abort(reason)
      })
    if (stop === 'abort') await expect(result).rejects.toBe(reason)
    else await expect(result).resolves.toMatchObject({ exit: 'timeout', passed: false })
    const sampled = observation(output)
    for (const pid of new Set([sampled.launcher, sampled.parent, sampled.descendant.grandchild])) {
      await expect.poll(() => running(pid)).toBe(false)
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
