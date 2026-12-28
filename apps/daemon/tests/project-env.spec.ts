import { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import * as shell from '../lib/adapters/shell/shell.mts'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { mergeEnv, projectCommandEnv, projectEnv } from '../lib/core/project/env.mts'
import { discoverProjects, invalidateProjectCache } from '../lib/core/project/loader.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { captureAcceptance, runSpecTests } from '../lib/core/router/acceptance.mts'
import { diagnosticFingerprint, probeBaseline } from '../lib/core/router/baseline-ci.mts'
import { CiExecution } from '../lib/core/router/ci.mts'
import { workerFiles } from '../lib/core/router/state-store.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { startWorker } from '../lib/core/router/worker-runner.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { SpecTestItem } from '../lib/core/ticket/types.mts'
import { runGit } from '../lib/core/vcs/git.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import * as registry from '../lib/daemon/execution/run-registry.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'

vi.mock('../lib/core/vcs/git.mts', async importOriginal => ({ ...await importOriginal<object>(), runGit: vi.fn() }))

let root: string
let workspace: string
let checkout: string
let worktree: string

/** Register `harbor/api`: the group above it holds the shared variables. */
function register(parentEnv?: unknown, childEnv?: unknown) {
  const directory = join(workspace, 'projects', 'harbor', 'api')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(workspace, 'projects', 'harbor', 'harbor.wyproj'), stringify({ name: 'harbor', description: 'Group', env: parentEnv }))
  writeFileSync(join(directory, 'api.wyproj'), stringify({ name: 'api', description: 'Service', env: childEnv,
    hosts: { [hostname()]: checkout }, git: { default_branch: 'main' } }))
  invalidateProjectCache()
}

const createTicket = () => TicketBoard.run(workspace, false, board => board.create({ type: 'task', title: 'Check the harbor', project: 'harbor/api' }))

/** Replace the shell: `run` decides the exit code from what the command would see. */
function commands(run: (command: string, cwd: string, env: NodeJS.ProcessEnv) => { code: number; output?: string } = () => ({ code: 0 })) {
  const calls: { command: string; cwd: string; env: NodeJS.ProcessEnv }[] = []
  vi.spyOn(shell, 'spawnCommand').mockImplementation((command, { cwd, env }) => {
    calls.push({ command, cwd, env })
    const child = new ChildProcess()
    const stdout = new PassThrough()
    child.stdout = stdout
    return { child, gated: true, release() {
      const { code, output } = run(command, cwd, env)
      if (output) stdout.write(output)
      child.emit('close', code, null)
    } }
  })
  return calls
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'project-env-'))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  worktree = join(root, 'worktree')
  for (const path of [workspace, checkout, worktree]) mkdirSync(path)
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  vi.spyOn(registry, 'processIdentity').mockImplementation(async pid => ({ pid, started_at: '' }))
  vi.spyOn(registry.RunRegistry.prototype, 'startAcceptance').mockResolvedValue({ run_id: 'fixture' } as registry.RunRecord)
  vi.spyOn(registry.RunRegistry.prototype, 'remove').mockResolvedValue(undefined)
  vi.mocked(runGit).mockReset().mockResolvedValue({ code: 0, stdout: 'main\n', stderr: '' })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  invalidateProjectCache()
  rmSync(root, { recursive: true, force: true })
})

it('inherits ancestor variables and expands placeholders for the executing project and worktree', async () => {
  register({ HARBOR_ROOT: '${worktree}', HARBOR_ALIAS: '${WRENYARD_WORKTREE_DIR}/src', HARBOR_MODE: 'shared', HARBOR_SOURCE: '${checkout}' },
    { HARBOR_MODE: 'api', HARBOR_DOCS: '${workspace}/docs', HARBOR_LITERAL: '${HOME} $worktree' })
  const other = join(root, 'other')
  for (const tree of [worktree, other]) {
    expect(await projectEnv(workspace, 'harbor/api', tree)).toEqual({ HARBOR_ROOT: tree, HARBOR_ALIAS: `${tree}/src`, HARBOR_MODE: 'api',
      HARBOR_SOURCE: checkout, HARBOR_DOCS: `${workspace}/docs`, HARBOR_LITERAL: '${HOME} $worktree' })
  }
  // The group has no checkout on this device, so its own placeholder stays literal.
  expect(await projectEnv(workspace, 'harbor', worktree)).toMatchObject({ HARBOR_MODE: 'shared', HARBOR_SOURCE: '${checkout}' })
})

it('ignores reserved names and invalid entries without dropping the project or logging a value', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  register(undefined, { WRENYARD_SCOPE: 'secret-a', pi_model: 'secret-b', 'BAD-NAME': 'secret-c', HARBOR_PORT: 918273, HARBOR_NUL: 'secret-d\0', HARBOR_MODE: 'api' })
  expect(discoverProjects(workspace).get('harbor/api')?.config.env).toEqual({ HARBOR_MODE: 'api' })
  const lines = log.mock.calls.map(([line]) => String(line))
  expect(lines).toHaveLength(5)
  for (const [index, key] of ['WRENYARD_SCOPE', 'pi_model', 'BAD-NAME', 'HARBOR_PORT', 'HARBOR_NUL'].entries()) {
    expect(lines[index]).toContain(`"${key}" in ${join('projects', 'harbor', 'api', 'api.wyproj')}`)
  }
  expect(lines.join('\n')).not.toMatch(/secret|918273/)

  register(undefined, ['HARBOR_MODE=secret'])
  expect(discoverProjects(workspace).get('harbor/api')?.config.env).toBeUndefined()
  expect(log).toHaveBeenCalledTimes(6)
  expect(String(log.mock.lastCall)).not.toContain('secret')
})

it('gives spec tests, project CI, acceptance and the baseline control the project variables of their own worktree', async () => {
  vi.stubEnv('HARBOR_MODE', 'daemon')
  vi.stubEnv('WRENYARD_EVIDENCE_DIR', 'inherited')
  register({ HARBOR_ROOT: '${worktree}' }, { HARBOR_MODE: 'api' })
  const calls = commands(command => command === 'baseline' ? { code: 1, output: 'Error: broken\n' } : { code: 0 })
  const { key } = createTicket()
  const todoId = '0a1b2c3d'
  const worktreeId = '0a1b2c3e'
  const ticket = TicketBoard.run(workspace, false, board => {
    board.claim(key, { todo_id: todoId, worktree_id: worktreeId, branch: 'main' })
    return board.view(key)
  })
  const temp = join(root, 'state', 'worker-tmp', worktreeId)
  const run = { workspace, ref: ticket.key, todoId: worktreeId }
  const ci = new CiExecution(ticket, todoId, 'integration', 'a'.repeat(40), worktree, run, () => {})
  await ci.execute({ source: 'ticket', command: 'spec' }, 1000)
  await ci.execute({ source: 'project', command: 'ci' }, 1000)
  await captureAcceptance({ ticket: { ...ticket, acceptance: { mode: 'cli-render', command: 'git log', expect_output: [] } },
    todoId, worktree, attempt: 1, round: 0, run })
  const commit = 'b'.repeat(40)
  const fingerprint = diagnosticFingerprint('Error: broken')!
  expect(await probeBaseline('harbor/api', commit, 'baseline', 1, fingerprint,
    { ...run, key: ticket.key, item: { source: 'project', command: 'baseline' }, index: 0, target: 'main' })).toEqual({ commit, fingerprint })

  expect(calls.map(call => call.command)).toEqual(['spec', 'ci', 'git log', 'baseline'])
  for (const { cwd, env } of calls) expect(env).toMatchObject({ HARBOR_ROOT: cwd, HARBOR_MODE: 'api', PATH: process.env.PATH })
  expect(calls.slice(0, 3).map(call => call.cwd)).toEqual([worktree, worktree, worktree])
  for (const { env } of calls) expect(env).toMatchObject({ TMPDIR: temp, TEMP: temp, TMP: temp })
  expect(calls[2]!.env).toMatchObject({ WRENYARD_WORKTREE_DIR: worktree,
    WRENYARD_EVIDENCE_DIR: join(root, 'state', 'evidence', ticket.key, todoId, 'current') })
  const control = vi.mocked(runGit).mock.calls.find(([, args]) => args[1] === 'add')![1][3]
  expect(calls[3]!.cwd).toBe(control)
  expect([worktree, checkout]).not.toContain(control)
})

it('launches Router Workers and ticket coding sessions with the project variables below the system ones', async () => {
  register({ HARBOR_ROOT: '${worktree}' }, { PATH: '/harbor/bin' })
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'fixture/model' } } }, { configDir: root })
  const runtime = new AgentExecutor({ readConfig })
  const launches: AgentRunSpec[] = []
  vi.spyOn(runtime, 'run').mockImplementation(async spec => {
    launches.push(spec)
    return { runId: spec.meta.runId, pid: 1, model: 'fixture/model', subscribe: () => () => {}, cancel: async () => {},
      result: Promise.resolve({ status: 'completed' as const, finalText: '', exitCode: 0, model: 'fixture/model', reasoningEffort: 'default', outputStarted: true, timedOut: false, cancelled: false }) }
  })
  const projects = new ProjectManager({ workspaceRoot: workspace })
  const sessions = new TicketSessionService(workspace, projects, runtime, readConfig)
  try {
    vi.spyOn(projects, 'resolveWorktreePath').mockResolvedValue(worktree)
    const todoId = '0a1b2c3d'
    const { key } = createTicket()
    const ticket = TicketBoard.run(workspace, false, board => {
      board.claim(key, { todo_id: todoId, worktree_id: todoId, branch: 'main' })
      return board.view(key)
    })
    const files = workerFiles(key, todoId, 1)
    const todo = { id: todoId, ticket_key: key, attempt: 1, worktree_id: todoId, worktree_path: worktree,
      worker: { ...files, reasoning_effort: 'default' } } as unknown as RuntimeTodoRecord
    await startWorker(workspace, ticket, todo, runtime)
    await sessions.start(key, { role: 'worker', message: 'Continue' })
    await expect.poll(() => TicketBoard.run(workspace, true, board => board.view(key)).sessions?.some(ref => ref.status === 'running')).toBe(false)
    // Without a role the session is manual, and it still works in the ticket worktree.
    await sessions.start(key, { message: 'Inspect' })
    await sessions.start(key, { role: 'reviewer', focus: 'code', message: 'Review' })

    const evidence = join(root, 'state', 'evidence', key, todoId, 'current')
    const temp = join(root, 'state', 'worker-tmp', todoId)
    const [router, session, manual, reviewer] = launches
    for (const spec of launches) expect(spec).not.toHaveProperty('role')
    expect(launches.map(spec => spec.meta.owner?.kind)).toEqual(['worker', 'session', undefined, 'reviewer'])
    for (const spec of [router, session, manual]) {
      expect(spec!.env).toMatchObject({ HARBOR_ROOT: worktree, PATH: '/harbor/bin', WRENYARD_SCOPE: 'ticket', WRENYARD_TICKET_KEY: key, WRENYARD_EVIDENCE_DIR: evidence })
      const windows = mergeEnv({ Path: 'C:\\Windows', TEMP: 'C:\\Temp' }, spec!.env, 'win32')
      expect(Object.entries(windows).filter(([name]) => name.toLowerCase() === 'path')).toEqual([['PATH', '/harbor/bin']])
      expect(windows).toMatchObject({ TEMP: spec === manual ? 'C:\\Temp' : temp, WRENYARD_TICKET_KEY: key })
    }
    for (const spec of [router, session]) {
      expect(spec!.env).toMatchObject({ TMPDIR: temp, TEMP: temp, TMP: temp })
      expect(spec!.systemPrompt).toContain(`Temporary directory: ${temp}`)
    }
    expect(existsSync(temp)).toBe(true)
    expect(manual!.env).not.toHaveProperty('TMPDIR')
    expect(reviewer!.env).not.toHaveProperty('HARBOR_ROOT')
  } finally {
    await runtime.shutdown()
  }
})

it('keeps the allocated temporary directory ahead of project variables', async () => {
  register(undefined, { TMPDIR: '${worktree}/tmp' })
  expect(await projectCommandEnv(workspace, 'harbor/api', worktree, '0a1b2c3d')).toMatchObject({
    TMPDIR: join(root, 'state', 'worker-tmp', '0a1b2c3d'), TEMP: join(root, 'state', 'worker-tmp', '0a1b2c3d'), TMP: join(root, 'state', 'worker-tmp', '0a1b2c3d') })
})

it('passes a spec test that reads a project variable without an export, and only while it is declared', async () => {
  const command = 'test "$HARBOR_ROOT" = "$PWD"'
  const calls = commands((_command, cwd, env) => ({ code: env.HARBOR_ROOT === cwd ? 0 : 1 }))
  const gate = async () => {
    const ticket = createTicket()
    const ci = new CiExecution(ticket, '0a1b2c3d', 'integration', 'a'.repeat(40), worktree, { workspace, ref: ticket.key }, () => {})
    const results = await runSpecTests(worktree, [{ id: 'ST-1', command }] as SpecTestItem[], undefined, undefined,
      (text, timeout) => ci.execute({ source: 'ticket', command: text }, timeout))
    return [results[0]!.status, ci.run.items[0]!.status]
  }
  register({ HARBOR_ROOT: '${worktree}' })
  expect(await gate()).toEqual(['passed', 'passed'])
  register()
  expect(await gate()).toEqual(['failed', 'failed'])
  expect(calls.map(call => call.command)).toEqual([command, command])
  expect(calls[1]!.env).not.toHaveProperty('HARBOR_ROOT')
})
