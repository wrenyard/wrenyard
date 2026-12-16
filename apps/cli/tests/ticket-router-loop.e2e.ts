/**
 * The closed loop across real process boundaries: the `wrenyard` command, a daemon process, the scripted
 * Worker it launches, gate commands in real shells and a real bare origin. The in-process suites
 * `ticket-router-{loop-in-process,gates,scheduling}.e2e.ts` cover the policies; this file proves that the parts connect.
 */
import { execFile } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { createTicketDaemon, runCli } from './ticket-daemon.ts'
import { copyProject, git, type ProjectOptions, type RuntimeTodo, type TicketJson, type TickJson, type WorkerMode } from './ticket-router-fixture.e2e.ts'

const WRENYARD = fileURLToPath(new URL('../../../bin/wrenyard.mjs', import.meta.url))

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

async function startLoop(mode: WorkerMode, project: ProjectOptions = {}) {
  const daemon = createTicketDaemon()
  const { root, workspace, state } = daemon
  mkdirSync(join(root, 'bin'))
  cpSync(copyProject(root, project), join(root, 'bin', 'pi'))
  chmodSync(join(root, 'bin', 'pi'), 0o755)
  writeFileSync(join(root, 'ctl', 'mode-default'), mode)
  await daemon.start({ default: { model: 'example/worker', reasoningEffort: 'high' } }, 4)
  /** Runs the `wrenyard` command as a person does, in its own process. */
  const command = async <T>(...args: string[]): Promise<T> => {
    const { stdout } = await promisify(execFile)(process.execPath, [WRENYARD, ...args, '--workspace', workspace, '--json'], { encoding: 'utf8' })
    return JSON.parse(stdout) as T
  }
  const show = async (key: string) => (await runCli(['ticket', 'show', key, '--workspace', workspace, '--json'])).json<TicketJson>()
  const tickUntil = async (key: string, reached: (ticket: TicketJson) => boolean) => {
    await expect.poll(async () => {
      await runCli(['router', 'tick', '--workspace', workspace, '--json'])
      return reached(await show(key))
    }, { timeout: 30_000, interval: 50 }).toBe(true)
    return show(key)
  }
  const todo = (ticket: TicketJson) =>
    JSON.parse(readFileSync(join(state, 'todos', workspaceDirectory(state), `${ticket.meta!.todo_id}.json`), 'utf8')) as RuntimeTodo
  return { root, state, command, show, tickUntil, todo, checkout: join(root, 'project'), origin: join(root, 'origin.git') }
}

/** The state of one sandbox belongs to one workspace. */
function workspaceDirectory(state: string): string {
  const [name, ...others] = readdirSync(join(state, 'todos'))
  expect(others).toEqual([])
  return name
}

it('delivers a ticket locally through the CLI, a daemon process and real shells', async () => {
  const ciRuns = 'ci-runs.txt'
  const s = await startLoop('commit', { ci: [`git rev-parse HEAD >> "$HOME/${ciRuns}"`] })
  const seed = git(s.origin, 'rev-parse', 'refs/heads/main')
  const created = await s.command<TicketJson>('ticket', 'create', '--project', 'demo', '--prefix', 'WY', '--type', 'task', '--title', 'Add a delivery note',
    '--deliver-to', 'main', '--spec-test', "loop::handoff::reads the note::grep -rq 'first delivered line' notes && printf 'checked'")
  expect(created).toMatchObject({ key: 'WY-1', status: 'todo' })
  expect((await s.command<TickJson>('router', 'tick')).picked_up).toEqual(['WY-1'])

  await s.tickUntil('WY-1', ({ status }) => status === 'done')
  const ticket = await s.command<TicketJson>('ticket', 'show', 'WY-1')
  expect(ticket).toMatchObject({ status: 'done', resolution: 'done', spec_tests: [{ status: 'passed', evidence: 'exit 0' }],
    meta: { merged_branch: 'main', remote_ref: null, pushed: false, worktree_id: null } })
  const { commit, todo_id: todoId } = ticket.meta!
  expect(git(s.origin, 'rev-parse', 'refs/heads/main')).toBe(seed)
  expect(git(s.checkout, 'rev-parse', 'HEAD')).toBe(commit)
  expect(git(s.checkout, 'show', `${commit}:notes/${todoId}-1.txt`)).toBe('first delivered line\nsecond delivered line')
  expect(readFileSync(join(s.root, ciRuns), 'utf8')).toBe(`${commit}\n`)
  expect(git(s.checkout, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
  expect(existsSync(join(s.state, 'worktrees', todoId!))).toBe(false)
  expect(s.todo(ticket).status).toBe('done')
}, 60_000)

it('keeps the worktree of a candidate whose spec test fails in a real shell', async () => {
  const s = await startLoop('commit')
  await s.command('ticket', 'create', '--project', 'demo', '--prefix', 'WY', '--type', 'task', '--title', 'Fail the gate', '--status', 'todo',
    '--spec-test', "loop::handoff::rejects::printf 'missing feature' >&2; exit 7")
  const seed = git(s.origin, 'rev-parse', 'refs/heads/main')
  const ticket = await s.tickUntil('WY-1', ({ meta }) => !!meta?.last_failure)
  expect(ticket).toMatchObject({ status: 'in_progress', spec_tests: [{ status: 'failed', evidence: 'exit 7' }],
    meta: { candidate_commit: null, pushed: false, last_failure: { code: 'failed_spec_tests' } } })
  const worktree = join(s.state, 'worktrees', ticket.meta!.todo_id!)
  expect(git(worktree, 'rev-parse', 'HEAD')).toBe(s.todo(ticket).candidate_commit)
  expect(git(s.checkout, 'rev-parse', 'HEAD')).toBe(seed)
}, 60_000)

it('kills a Worker process that exceeds its time limit and frees its slot', async () => {
  const s = await startLoop('hang')
  await s.command('ticket', 'create', '--project', 'demo', '--prefix', 'WY', '--type', 'task', '--title', 'Hanging worker', '--status', 'todo')
  await s.command('router', 'tick', '--worker-timeout-ms', '300')
  const pid = s.todo(await s.show('WY-1')).worker.pid!
  expect(pid).toBeGreaterThan(0)
  const ticket = await s.tickUntil('WY-1', ({ meta }) => !!meta?.last_failure)
  expect(ticket).toMatchObject({ status: 'in_progress', meta: { last_failure: { code: 'worker_timeout' } } })
  expect(s.todo(ticket).status).toBe('awaiting_bot')
  await expect.poll(() => isAlive(pid), { timeout: 5_000, interval: 10 }).toBe(false)
  expect(await s.command('router', 'status')).toMatchObject({ active: 0, slots: [] })
}, 60_000)
