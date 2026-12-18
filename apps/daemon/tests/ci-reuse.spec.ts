import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as acceptance from '../lib/core/router/acceptance.mts'
import { CiExecution, readCiLog } from '../lib/core/router/ci.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { CiItem } from '../lib/core/ticket/types.mts'
import * as registry from '../lib/daemon/execution/run-registry.mts'

let root: string
const head = 'a'.repeat(40)
const gate = { source: 'project' as const, command: 'pnpm run ci', name: 'CI' }
const spec = { source: 'ticket' as const, command: 'pnpm  run\tci' }

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ci-reuse-'))
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  vi.spyOn(registry, 'processIdentity').mockImplementation(async pid => ({ pid, started_at: '' }))
  vi.spyOn(acceptance, 'runCommand').mockImplementation(async (_path, command, _expected, _env, _timeout, _lease, _run, output) => {
    output?.('out', command)
    const passed = command !== 'fail'
    return { passed, exit: passed ? '0' : '1', output: command, outputLength: command.length, matched: passed }
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function start(commit = head) {
  const ticket = TicketBoard.run(root, false, board => board.create({ type: 'task', title: 'Check candidate' }))
  const ci = new CiExecution(ticket, 'abcdef01', 'integration', commit, root, { workspace: root, ref: commit }, () => {})
  const execute = (item: CiItem, current: string | null = commit) =>
    ci.execute(item, 1000, undefined, async sha => sha === current)
  return { ticket, run: ci.run, execute }
}

it('runs a shared command once per candidate and links the passing spec log', async () => {
  for (const commit of [head, 'b'.repeat(40)]) {
    const { ticket, run, execute } = start(commit)
    const outcome = await execute(spec)
    expect(await execute(gate)).toEqual(outcome)
    const [original, reused] = run.items
    expect(reused).toMatchObject({ ...gate, status: 'passed', exit: 0, duration_ms: 0 })
    const log = await readCiLog(TicketBoard.run(root, false, board => {
      board.recordCiRun(ticket.key, run)
      return board.view(ticket.key)
    }), reused.log_uri)
    expect(log.chunks[0].d).toContain(`Reused passing spec test from this run on commit ${commit} (${original.log_uri})`)
  }
  expect(vi.mocked(acceptance.runCommand).mock.calls.map(call => call[1])).toEqual([spec.command, spec.command])
})

it.each([
  [spec.command, gate.command, null, head],
  [spec.command, gate.command, head, null],
  [spec.command, gate.command, head, 'b'.repeat(40)],
  ['fail', 'fail', head, head],
  ['check "a  b"', 'check "a b"', head, head],
  ['check /one/script', 'check /other/script', head, head],
])('executes the gate separately for %s and %s with checkout %s then %s', async (test, project, before, after) => {
  const { execute } = start()
  await execute({ ...spec, command: test }, before)
  await execute({ ...gate, command: project }, after)
  expect(acceptance.runCommand).toHaveBeenCalledTimes(2)
})
