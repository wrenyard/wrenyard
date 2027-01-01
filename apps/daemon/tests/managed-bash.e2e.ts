import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveWrenyardRouterDir } from '@wrenyard/paths'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { ResourceBudgetManager, groupExists } from '../lib/core/resources/budget-manager.mts'
import { BASH_TOKEN, BASH_URL, ManagedBashGateway } from '../lib/core/resources/managed-bash/gateway.mts'
import { initialMachine } from '../lib/core/resources/sampler.mts'
import { resultRunMs, workerRunResult } from '../lib/core/router/worker-runner.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { SpecInput } from '../lib/core/ticket/types.mts'
import { AgentExecutor, type AgentEvent } from '../lib/daemon/execution/index.mts'
import { RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { ToolEffects } from '../lib/daemon/execution/tool-effects.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'

const model = 'fixture/managed-bash'
const bot = { class: 'bot' } as const
const router = { class: 'router' } as const
const lightTools = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']
const poll = { timeout: 4_000, interval: 20 }
const withinSecond = { timeout: 1_000, interval: 20 }

type BashCall = { command: string; timeout?: number }
interface ScriptRequest { tools: string[]; prompt: string; step: number }

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function alive(pid: number): boolean {
  // A killed orphan can remain a zombie until its new parent reaps it.
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
  return state !== '' && !state.startsWith('Z')
}

// Dynamic compute resource control spec, DRC_2a–DRC_2f.
describe.skipIf(process.platform === 'win32')('Router managed bash', () => {
  let root: string
  let workspace: string
  let checkout: string
  let routerDir: string
  let budget: ResourceBudgetManager
  let runtime: AgentExecutor
  let service: TicketRouterService
  let scriptServer: Server
  let gateway: ManagedBashGateway | undefined
  let requests: ScriptRequest[]
  let calls: (request: ScriptRequest) => BashCall[]
  let events: AgentEvent[]
  let argv: Map<string, string>
  let children: ChildProcess[]

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'managed-bash-')))
    workspace = join(root, 'workspace')
    checkout = join(root, 'checkout')
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    routerDir = resolveWrenyardRouterDir(workspace)
    mkdirSync(join(workspace, 'projects', 'app'), { recursive: true })
    mkdirSync(routerDir, { recursive: true })
    const remote = join(root, 'origin.git')
    git(root, 'init', '-q', '--bare', '-b', 'main', remote)
    git(root, 'init', '-q', '-b', 'main', checkout)
    git(checkout, 'config', 'user.name', 'Fixture')
    git(checkout, 'config', 'user.email', 'noreply@example.org')
    git(checkout, 'commit', '-q', '--allow-empty', '-m', 'chore: initialize')
    writeFileSync(join(workspace, 'projects', 'app', 'app.fmproj'), JSON.stringify({ name: 'app', description: 'Test project',
      hosts: { [hostname()]: checkout }, git: { remote, default_branch: 'main' } }))
    budget = new ResourceBudgetManager({ sample: async () => ({ machine: { ...initialMachine(16_384, 8), stale: false,
      rawMemUsedPct: 30, rawCpuBusyPct: 23 }, processes: [], stateDiskMB: 0 }) })
    await budget.sample()
    requests = []
    calls = () => []
    events = []
    argv = new Map()
    children = []
    gateway = undefined
    scriptServer = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const request: ScriptRequest = JSON.parse(Buffer.concat(chunks).toString())
      requests.push(request)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(calls(request)[request.step] ?? null))
    })
    scriptServer.listen(0, '127.0.0.1')
    await once(scriptServer, 'listening')
    const url = `http://127.0.0.1:${(scriptServer.address() as AddressInfo).port}`
    const executable = join(root, 'pi')
    const fixture = new URL('./fixtures/managed-bash-pi.mjs', import.meta.url)
    writeFileSync(executable, `#!${process.execPath}\nimport(${JSON.stringify(fixture.href)});\n`, { mode: 0o700 })
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, router: { drainMode: 'turn', pauseGraceMs: 30_000 },
      models: { default: { model, reasoningEffort: 'none' } } }, { configDir: root })
    runtime = new AgentExecutor({ readConfig, budget, env: { ...process.env, HOME: root, USERPROFILE: root,
      PI_CODING_AGENT_DIR: join(root, 'pi-agent'), WRENYARD_PI_BIN: executable, MANAGED_BASH_FIXTURE_URL: url } })
    runtime.subscribe(event => {
      events.push(event)
      if (event.type === 'run.started' && event.pid) argv.set(event.runId, execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(event.pid)], { encoding: 'utf8' }))
    })
    service = new TicketRouterService(workspace, readConfig, budget, runtime)
  })

  afterEach(async () => {
    await runtime.shutdown()
    await service.stop()
    await gateway?.close()
    budget.close()
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue
      const closed = once(child, 'close')
      process.kill(-child.pid!, 'SIGKILL')
      await closed
    }
    const closed = new Promise<void>(resolve => scriptServer.close(() => resolve()))
    scriptServer.closeAllConnections()
    await closed
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  function ticket(title: string, specs: SpecInput[] = []) {
    return TicketBoard.run(workspace, false, board => board.create({ title, type: 'task', project: 'app', status: 'todo',
      spec_tests: specs })).key
  }
  const view = (key: string) => TicketBoard.run(workspace, true, board => board.view(key))
  const pool = () => budget.snapshot().pools.bash
  const runEvents = (id: string) => events.filter(event => event.runId === id)
  const results = (id: string) => runEvents(id).flatMap(event => event.type === 'tool.finished' && event.details ? [event.details] : [])
  function worker(key: string) {
    const todo = service.engine.state.listTodos().find(entry => entry.ticket_key === key)!
    return { todo, id: todo.worker.run_id!, done: runtime.get(todo.worker.run_id!)!.result }
  }
  async function bridge() {
    const registry = new RunRegistry()
    const record = (await registry.start(workspace, { run_id: 'test-run', owner: { kind: 'worker', ref: 'test-run' }, cwd: checkout,
      session: {}, result_file: join(root, 'result.json'), managed_bash: true }))!
    gateway = new ManagedBashGateway(budget, registry, () => {})
    const { url, token } = await gateway.register({ root: checkout, workspace, record,
      env: { ...process.env, WRENYARD_BASH_TOKEN: 'test-secret', WRENYARD_BASH_URL: 'test-url', WRENYARD_GATEWAY_TOKEN: 'test-gateway-secret',
        WRENYARD_BOT_TOOL_TOKEN: 'test-bot-secret' },
      owner: { class: 'worker', runId: 'test-run' } }, new ToolEffects(workspace, 'test-run'))
    return (command: string, cwd = checkout, signal?: AbortSignal, authorization = `Bearer ${token}`) => fetch(url, {
      method: 'POST', headers: { authorization }, body: JSON.stringify({ callId: randomUUID(), command, cwd }), signal,
    })
  }

  function group(command: string): ChildProcess {
    const child = spawn('/bin/sh', ['-c', command], { detached: true, stdio: 'ignore' })
    children.push(child)
    return child
  }

  it('DRC_2a loads the same-name extension and only the light tools for the Router worker', async () => {
    const key = ticket('Worker tools')
    calls = () => [{ command: 'printf tool-output; exit 7' }]
    await service.operations['router.tick']({})
    const run = worker(key)
    expect(await run.done).toMatchObject({ exitCode: 0, outputStarted: true })
    expect(argv.get(run.id)).toMatch(/--extension \S+managed-bash\.mjs/)
    // The coding Worker also carries the `instruction` tool of the daemon-written instructions extension.
    const workerTools = [...lightTools, 'instruction', 'evidence']
    expect(argv.get(run.id)).toContain('--tools ' + workerTools.join(','))
    expect(requests[0].tools).toEqual(workerTools)
    expect(results(run.id)).toEqual([{ isError: true, stdout: 'tool-output', exitCode: 7 }])
  })

  // Cleanup used to signal the group in the exit handler and again in finally, which can fail with EPERM on macOS.
  it('signals the exited process group only once while cleaning up', async () => {
    const request = await bridge()
    const original = process.kill
    const groupKills: number[] = []
    const spy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (pid < 0 && signal === 'SIGKILL') groupKills.push(pid)
      return original(pid, signal)
    })
    try {
      const response = await request('printf cleaned')
      expect(response.status).toBe(200)
      const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line))
      expect(frames.at(-1)).toEqual({ t: 'x', code: 0 })
      await expect.poll(() => pool().active, poll).toBe(0)
      expect(groupKills).toHaveLength(1)
    } finally { spy.mockRestore() }
  })

  it('DRC_2b withholds headers and frames while queued, then streams the direct shell output and exit code', async () => {
    const request = await bridge()
    budget.tryAcquire('pi-worker', { class: 'worker' })
    const held = budget.tryAcquire('bash', bot)!
    const command = 'printf "stdout\\n"; sleep 0.05; printf "stderr\\n" >&2; exit 7'
    let responded = false
    const pending = request(command).then(response => { responded = true; return response })
    await expect.poll(() => pool().queued, poll).toBe(1)
    await delay(100)
    expect(responded).toBe(false)
    held.release()
    const response = await pending
    expect(response.status).toBe(200)
    const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line))
    const direct = spawnSync('/bin/bash', ['-c', command], { cwd: checkout })
    expect(Buffer.concat(frames.filter(frame => frame.t === 'o').map(frame => Buffer.from(frame.d, 'base64')))).toEqual(Buffer.concat([direct.stdout, direct.stderr]))
    expect(frames.at(-1)).toEqual({ t: 'x', code: direct.status })
    expect(pool()).toMatchObject({ active: 0, queued: 0 })
  })

  it('DRC_2c excludes a three-second wait from both deadlines and forwards the execution timeout to the tool', async () => {
    const held = budget.tryAcquire('bash', bot)!
    calls = () => [{ command: 'printf quick', timeout: 2 }, { command: 'printf started; sleep 60', timeout: 0.25 }]
    const key = ticket('Queued deadline')
    await service.operations['router.tick']({ workerTimeoutMs: 2_800 })
    const run = worker(key)
    await expect.poll(() => pool().queued, poll).toBe(1)
    await delay(3_050)
    expect(runtime.get(run.id)).toBeDefined()
    expect(runEvents(run.id).map(event => event.type)).not.toContain('tool.updated')
    expect(requests).toHaveLength(1)
    held.release()
    expect(await run.done).toMatchObject({ exitCode: 0, timedOut: false })
    const [success, timeout] = results(run.id)
    expect(success).toMatchObject({ stdout: 'quick', exitCode: 0 })
    expect(timeout).toMatchObject({ stdout: 'started', error: 'timeout:0.25' })
    const result = (await workerRunResult(run.todo))!
    expect(result.bash_queued_ms).toBeGreaterThanOrEqual(3_000)
    expect(resultRunMs(result)).toBeLessThan(2_800)
  }, 10_000)

  // DRC_2c, DRC_2g: the terminal timeout frame decides the result even if HTTP ends early.
  it('preserves the tool timeout when the connection closes after the timeout frame', async () => {
    const transport = createServer((_req, res) => {
      const socket = res.socket!
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      const output = JSON.stringify({ t: 'o', d: Buffer.from('started').toString('base64') })
      const timeout = JSON.stringify({ t: 'x', timeout: true })
      res.write(`${output}\n${timeout}\n`, () => socket.end())
    })
    transport.listen(0, '127.0.0.1')
    await once(transport, 'listening')
    try {
      calls = () => [{ command: 'printf started; sleep 60', timeout: 0.25 }]
      const run = await runtime.run({
        modelChain: [`pi:${model}`], cwd: checkout, prompt: 'Bash timeout fixture',
        systemPrompt: 'Bash timeout fixture', systemPromptMode: 'replace',
        tools: { builtinTools: ['bash'], managedShell: { owner: {}, externalGateway: true }, disableDefaultExtensions: true, disableMcp: true, disableContextFiles: true, disableSkills: true, isolateToolEnv: true },
        session: { storageDir: join(root, 'bash-session'), storageMode: 'direct' },
        env: { [BASH_URL]: `http://127.0.0.1:${(transport.address() as AddressInfo).port}/bash`, [BASH_TOKEN]: 'fixture' },
        meta: { runId: 'bash-disconnect', resultFilePath: join(root, 'bash-result') },
      })
      expect(await run.result).toMatchObject({ exitCode: 0, timedOut: false })
      expect(results(run.runId)).toEqual([expect.objectContaining({
        stdout: 'started', error: 'timeout:0.25',
      })])
    } finally {
      const closed = new Promise<void>(resolve => transport.close(() => resolve()))
      transport.closeAllConnections()
      await closed
    }
  })

  // DRC_2g: an output update signals that the extension has read all preceding frames.
  it.each([
    { phase: 'after', terminalFrame: '{"t":"x","timeout":true}\n', expected: 'timeout:0.25' },
    { phase: 'before', terminalFrame: '', expected: 'aborted' },
  ])('reports $expected when the signal aborts $phase the timeout frame', async ({ terminalFrame, expected }) => {
    const transport = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      const output = JSON.stringify({ t: 'o', d: Buffer.from('started').toString('base64') })
      // The output frame triggers cancellation while the response is still open.
      res.write(terminalFrame + output + '\n')
    })
    transport.listen(0, '127.0.0.1')
    await once(transport, 'listening')
    try {
      calls = () => [{ command: 'printf started', timeout: 0.25 }]
      const run = await runtime.run({
        modelChain: [`pi:${model}`], cwd: checkout, prompt: 'Bash abort fixture',
        systemPrompt: 'Bash abort fixture', systemPromptMode: 'replace',
        tools: { builtinTools: ['bash'], managedShell: { owner: {}, externalGateway: true }, disableDefaultExtensions: true, disableMcp: true, disableContextFiles: true, disableSkills: true, isolateToolEnv: true },
        session: { storageDir: join(root, 'bash-session'), storageMode: 'direct' },
        env: { [BASH_URL]: `http://127.0.0.1:${(transport.address() as AddressInfo).port}/bash`, [BASH_TOKEN]: 'fixture', MANAGED_BASH_ABORT_ON_OUTPUT: '1' },
        meta: { runId: 'bash-abort', resultFilePath: join(root, 'bash-result') },
      })
      expect(await run.result).toMatchObject({ exitCode: 0, timedOut: false })
      expect(results(run.runId)).toEqual([expect.objectContaining({
        stdout: 'started', error: expected,
      })])
    } finally {
      const closed = new Promise<void>(resolve => transport.close(() => resolve()))
      transport.closeAllConnections()
      await closed
    }
  })

  it('DRC_2d withdraws a disconnected queued request within one second and kills a disconnected running process group', async () => {
    const request = await bridge()
    budget.tryAcquire('pi-worker', { class: 'worker' })
    const held = budget.tryAcquire('bash', bot)!
    const queued = new AbortController()
    const prevented = expect(request('touch queued', checkout, queued.signal)).rejects.toMatchObject({ name: 'AbortError' })
    await expect.poll(() => pool().queued, poll).toBe(1)
    queued.abort()
    await prevented
    await expect.poll(() => pool(), withinSecond).toMatchObject({ active: 1, queued: 0 })
    held.release()
    expect(existsSync(join(checkout, 'queued'))).toBe(false)
    const running = new AbortController()
    const shellFile = join(checkout, 'shell.pid')
    const childFile = join(checkout, 'child.pid')
    const holderFile = join(checkout, 'holder.pid')
    // A helper in a different group can keep the shell's output pipes open after it exits.
    const holdOutput = `const holder = require("node:child_process").spawn("sleep", ["60"], {
      detached: true, stdio: ["ignore", 1, 2],
    }); require("node:fs").writeFileSync("holder.pid", String(holder.pid)); holder.unref()`
    const command = `trap '' TERM; echo $$ > shell.pid; node -e '${holdOutput}'; sleep 60 & echo $! > child.pid; wait`
    const cancelled = expect(request(command, checkout, running.signal)).rejects.toMatchObject({ name: 'AbortError' })
    try {
      await expect.poll(() => existsSync(childFile), poll).toBe(true)
      const shell = Number(readFileSync(shellFile, 'utf8'))
      const child = Number(readFileSync(childFile, 'utf8'))
      const holder = Number(readFileSync(holderFile, 'utf8'))
      expect(groupExists(shell)).toBe(true)
      expect(alive(child)).toBe(true)
      running.abort()
      await cancelled
      await expect.poll(() => pool().active, poll).toBe(0)
      await expect.poll(() => [alive(shell), alive(child)], poll).toEqual([false, false])
      expect(alive(holder)).toBe(true)
    } finally {
      running.abort()
      if (existsSync(holderFile)) {
        const holder = Number(readFileSync(holderFile, 'utf8'))
        if (holder > 1 && groupExists(holder)) process.kill(-holder, 'SIGKILL')
      }
    }
  })

  it('DRC_2d forces only the queued worker on router.drain while the active command reaches turn_end', async () => {
    calls = request => request.prompt.includes('Foreground command')
      ? [{ command: 'touch started; while [ ! -e finish ]; do sleep 0.05; done; printf finished' }]
      : [{ command: 'touch must-not-start' }]
    const runningKey = ticket('Foreground command')
    await service.operations['router.tick']({})
    const running = worker(runningKey)
    await expect.poll(() => existsSync(join(running.todo.worktree_path!, 'started')), poll).toBe(true)
    const queuedKey = ticket('Queued command')
    await service.operations['router.tick']({})
    const queued = worker(queuedKey)
    await expect.poll(() => pool(), poll).toMatchObject({ active: 1, queued: 1 })
    const started = performance.now()
    const unlock = (await service.engine.state.tryRouterLock())!
    try {
      await service.operations['router.drain']({})
      expect(await queued.done).toMatchObject({ cancelled: true, cancelReason: 'pause', pauseForced: true })
      expect(performance.now() - started).toBeLessThan(3_000)
      expect(pool()).toMatchObject({ active: 1, queued: 0 })
      expect(runtime.get(running.id)).toBeDefined()
      expect(runEvents(running.id).map(event => event.type)).not.toContain('turn.finished')
    } finally { await unlock() }
    writeFileSync(join(running.todo.worktree_path!, 'finish'), '')
    expect(await running.done).toMatchObject({ cancelled: true, cancelReason: 'pause', pauseForced: false })
    expect(runEvents(running.id).map(event => event.type)).toContain('turn.finished')
    expect(existsSync(join(queued.todo.worktree_path!, 'must-not-start'))).toBe(false)
    await service.operations['router.tick']({})
    expect(service.engine.state.listSlots()).toMatchObject([{ paused: true }, { paused: true }])
  }, 10_000)

  it('DRC_2e strips gateway credentials, rejects an outside cwd and kills children left holding the output pipes', async () => {
    const request = await bridge()
    const link = join(checkout, 'outside')
    symlinkSync(root, link, 'dir')
    expect((await request('touch sentinel', checkout, undefined, 'Bearer wrong')).status).toBe(401)
    for (const cwd of [root, link]) expect((await request('touch sentinel', cwd)).status).toBe(400)
    expect(existsSync(join(root, 'sentinel'))).toBe(false)
    expect(pool()).toMatchObject({ active: 0, queued: 0 })
    const response = await request('test -z "${WRENYARD_BASH_TOKEN+x}${WRENYARD_BASH_URL+x}${WRENYARD_GATEWAY_TOKEN+x}${WRENYARD_BOT_TOOL_TOKEN+x}" || exit 9; sleep 60 & echo $!')
    const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line))
    expect(frames.at(-1)).toEqual({ t: 'x', code: 0 })
    const descendant = Number(Buffer.from(frames[0].d, 'base64').toString())
    expect(descendant).toBeGreaterThan(1)
    await expect.poll(() => alive(descendant), poll).toBe(false)
    expect((await new RunRegistry().read(workspace, 'test-run'))?.bash_groups).toBeUndefined()
  })

  it('DRC_2e startup preserves legacy groups whose identities cannot be verified', async () => {
    const orphan = group('exec sleep 60')
    const live = group('exec sleep 60')
    const departedOwner = group('exit 0')
    const liveOwner = group('exec sleep 60')
    await once(departedOwner, 'close')
    expect(groupExists(orphan.pid!)).toBe(true)
    expect(groupExists(live.pid!)).toBe(true)
    const journal = join(routerDir, 'bash-pgids.json')
    const keep = { pgid: live.pid, daemonPid: liveOwner.pid }
    const unverified = { pgid: orphan.pid, daemonPid: departedOwner.pid }
    const gone = { pgid: departedOwner.pid, daemonPid: departedOwner.pid }
    writeFileSync(journal, JSON.stringify([unverified, gone, keep]))
    await runtime.recoverOrphans()
    expect(groupExists(orphan.pid!)).toBe(true)
    expect(groupExists(live.pid!)).toBe(true)
    expect(JSON.parse(readFileSync(journal, 'utf8'))).toEqual([unverified, keep])
  })

  it('DRC_2f defers integration while the delivery command budget is full and runs its checks on the next tick', async () => {
    const delivery = { ...router, flow: 'exit' } as const
    const key = ticket('Review lease', [{ feature: 'Review', rule: 'Executes under a lease', kind: 'example', example: 'Spec test', status: 'pending',
      command: 'touch spec-started; until [ -e spec-finish ]; do sleep 0.05; done; rm spec-started spec-finish; printf verified' }])
    calls = request => request.tools.includes('bash')
      ? [{ command: 'git -c user.name=Fixture -c user.email=noreply@example.org commit --allow-empty -qm "feat: record candidate"' }] : []
    await service.operations['router.tick']({})
    const run = worker(key)
    expect(await run.done).toMatchObject({ exitCode: 0 })
    const cwd = run.todo.worktree_path!
    // Default initialLimit is 2 (2 * limit = 4 units = 2 concurrent bash leases).
    const firstHeld = budget.tryAcquire('bash', delivery)!
    const secondHeld = budget.tryAcquire('bash', delivery)!
    try {
      await service.operations['router.tick']({})
      await service.operations['router.tick']({})
      expect(view(key)).toMatchObject({ status: 'in_progress', spec_tests: [{ status: 'pending' }] })
      expect(existsSync(join(cwd, 'spec-started'))).toBe(false)
      secondHeld.release()
      const tick = service.operations['router.tick']({})
      try {
        await expect.poll(() => existsSync(join(cwd, 'spec-started')), poll).toBe(true)
        expect(pool()).toMatchObject({ active: 2, queued: 0 })
        expect(budget.tryAcquire('bash', delivery)).toBeUndefined()
      } finally { writeFileSync(join(cwd, 'spec-finish'), '') }
      await tick
      const checked = view(key)
      expect(checked.spec_tests).toMatchObject([{ status: 'passed', evidence: 'exit 0' }])
      const uri = checked.meta!.ci_runs!.at(-1)!.items[0].log_uri
      expect(await service.operations['ticket.ci.log']({ key, uri })).toMatchObject({ expired: false, chunks: [{ s: 'out', d: 'verified' }] })
      expect(pool().active).toBe(1)
    } finally {
      firstHeld.release()
      secondHeld.release()
    }
    expect(pool().active).toBe(0)
  }, 10_000)
})
