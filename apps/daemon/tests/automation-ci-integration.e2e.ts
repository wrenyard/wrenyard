/**
 * Gate commands in real shells. `automation-ci-integration-in-process.e2e.ts` scripts the command runner to cover
 * the gate policies; this file covers the runner itself: environment, streams, exit codes and timeouts.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runSpecTests } from '../lib/core/router/acceptance.mts'
import { CiExecution, readCiLog } from '../lib/core/router/ci.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { SpecTestItem } from '../lib/core/ticket/types.mts'

const LIMIT_MS = 20_000

let root: string
let workspace: string
let worktree: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'automation-ci-e2e-')))
  workspace = mkdtempSync(join(root, 'workspace-'))
  worktree = mkdtempSync(join(root, 'worktree-'))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function startRun() {
  const { key } = TicketBoard.run(workspace, false, board => board.create({ title: 'Run the project checks' }))
  const ticket = () => TicketBoard.run(workspace, true, board => board.view(key))
  const ci = new CiExecution(ticket(), '0a1b2c3d', 'integration', '0'.repeat(40), worktree, { workspace, ref: key }, () => {})
  const output = async (index: number) => {
    TicketBoard.run(workspace, false, board => board.recordCiRun(key, ci.run))
    const chunks: { s: string; d: string }[] = []
    for (let cursor: number | null = 0; cursor !== null;) {
      const page: Awaited<ReturnType<typeof readCiLog>> = await readCiLog(ticket(), ci.run.items[index].log_uri, cursor)
      chunks.push(...page.chunks)
      cursor = page.nextCursor
    }
    const stream = (name: string) => chunks.filter(chunk => chunk.s === name).map(chunk => chunk.d).join('')
    return { out: stream('out'), err: stream('err') }
  }
  return { ci, output }
}

describe.skipIf(process.platform === 'win32')('CI commands in a real shell', () => {
  it('runs in the worktree with the caller environment and records streams and exit codes', async () => {
    vi.stubEnv('CI_E2E_VALUE', 'from the caller')
    // Longer than one pipe read, so a character can be split between two reads.
    const multibyte = '多字节'.repeat(30_000)
    writeFileSync(join(worktree, 'multibyte.txt'), multibyte)
    const { ci, output } = startRun()
    await ci.execute({ source: 'project', command: 'cat multibyte.txt' }, LIMIT_MS)
    await ci.execute({ source: 'project', command: `printf '%s|%s' "$CI_E2E_VALUE" "$PWD"; printf 'broken' >&2; exit 7` }, LIMIT_MS)
    await ci.skip({ source: 'project', command: 'touch skipped' })
    expect(ci.run.items).toMatchObject([{ status: 'passed', exit: 0 }, { status: 'failed', exit: 7 }, { status: 'skipped' }])
    expect(await output(0)).toEqual({ out: multibyte, err: '' })
    expect(await output(1)).toEqual({ out: `from the caller|${worktree}`, err: 'broken' })
  }, 30_000)

  it('kills the whole process group of a command that exceeds its time limit', async () => {
    const { ci } = startRun()
    // A duration of its own identifies the grandchild in the process table, whenever the shell got to start it.
    const sleeper = `sleep 30.${String(process.pid).padStart(6, '0')}`
    const running = () => execFileSync('ps', ['-Ao', 'command='], { encoding: 'utf8' }).split('\n').some(line => line.trim() === sleeper)
    const started = Date.now()
    const outcome = await ci.execute({ source: 'project', command: `${sleeper} & wait` }, 100)
    expect(outcome).toMatchObject({ exit: 'timeout', passed: false })
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(ci.run.items).toMatchObject([{ status: 'timeout' }])
    expect(ci.run.items[0].exit).toBeUndefined()
    await expect.poll(running, { timeout: 5_000, interval: 10 }).toBe(false)
  }, 30_000)

  it('runs spec tests with the default runner and keeps the output of a failure', async () => {
    const results = await runSpecTests(worktree, [
      { id: 'ST-1', command: 'true' }, { id: 'ST-2', command: 'printf missing >&2; exit 3' }, { id: 'ST-3' },
    ] as SpecTestItem[])
    expect(results).toMatchObject([{ id: 'ST-1', status: 'passed', evidence: 'exit 0' },
      { id: 'ST-2', status: 'failed', evidence: 'exit 3', failureOutput: { text: 'missing' } }, { id: 'ST-3', status: 'pending' }])
  }, 30_000)
})
