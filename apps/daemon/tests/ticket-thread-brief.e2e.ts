// L3 half of ticket-thread-brief.spec.ts: these tests start real child processes (git, sh, ps). The in-process cases stay in
// ticket-thread-brief.spec.ts. docs/development.md describes the test tiers.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { installFakePi } from './fake-pi.ts'

// Source: V2 comment-trigger and worker-context spec, section B (TTB_1a–TTB_1d).
const heading = '## Latest instructions (take precedence over earlier description text)'
const oldDescription = '## Previous attempt\nKeep the original orientation.'
const reworkComment = 'Rotate the resting character to face the door.\nCapture a new screenshot after the change.'
const reopenReason = 'The character faces away from the door in the review screenshot.'
const time = (minute: number) => new Date(Date.UTC(2025, 0, 1, 12, minute)).toISOString()
const commentLine = `- NEW Comment c3 by local at ${time(4)}: ${reworkComment}`
const reopenLine = `- NEW Reopened ${time(5)} by local: ${reopenReason}`
const poll = { timeout: 10_000, interval: 25 }

async function at<T>(minute: number, action: () => T | Promise<T>): Promise<T> {
  vi.setSystemTime(new Date(time(minute)))
  try { return await action() } finally { vi.useRealTimers() }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

describe('Thread instructions in ticket prompts', () => {
  let root: string
  let workspace: string
  let runtime: PiRuntimeService
  let service: TicketRouterService
  let sessions: TicketSessionService
  let rpc: RpcRouter
  const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'ticket-thread-brief-'))
    workspace = join(root, 'workspace')
    const project = join(workspace, 'projects', 'preview')
    const checkout = join(root, 'checkout')
    mkdirSync(project, { recursive: true })
    git(root, 'init', '-q', '-b', 'main', checkout)
    git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'chore: initialize fixture')
    writeFileSync(join(project, 'preview.fmproj'), JSON.stringify({ name: 'preview', description: 'Preview fixture',
      hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'pi'))
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
      models: { default: { model: 'ok/preview', reasoningEffort: 'low' } } }, { configDir: root })
    const executable = installFakePi(root)
    runtime = new PiRuntimeService({ readConfig, resolveExecutable: async () => executable,
      env: { ...process.env, FAKE_PI_ARGV_LOG: join(root, 'argv.jsonl') } })
    service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    sessions = new TicketSessionService(workspace, service.engine.projects, runtime, readConfig)
    rpc = new RpcRouter()
    registerTicketHandlers(rpc, service, runtime, readConfig)
  })

  afterEach(async () => {
    await service.stop()
    await runtime.shutdown()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  async function dispatchRework() {
    const { key } = await at(0, () => call('ticket.create', { title: 'Correct the character preview', type: 'bug',
      project: 'preview', description: oldDescription, spec_paths: ['docs/preview.md'] }))
    const move = (to: 'in_progress' | 'in_review') => call('ticket.transition', { key, to })
    const addComment = (body: string) => TicketBoard.run(workspace, false, board => board.comment(key, body, 'local'))
    await at(1, () => move('in_progress'))
    await at(1, () => addComment('Verify the initial layout.'))
    await at(2, () => addComment('Keep the full character visible.'))
    await at(3, () => move('in_review'))
    await at(4, () => addComment(reworkComment))
    await at(5, () => call('ticket.reopen', { key, to: 'todo', reason: reopenReason }))
    expect(await call('router.tick', { project: 'preview' })).toMatchObject({ picked_up: [key] })
    const ticket = await call('ticket.get', { key })
    const todo = await call('ticket.runtime.get', { id: ticket.meta!.todo_id! })
    return { key, todo }
  }

  const argv = (): string[][] => readFileSync(join(root, 'argv.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const systemPrompt = (args: string[], flag: string) => args[args.indexOf(flag) + 1]

  it('TTB_1a writes the newest rework instructions to the redispatched Worker prompt', async () => {
    const { todo } = await dispatchRework()
    const prompt = readFileSync(join(dirname(todo.worker.result_file), 'worker-prompt.md'), 'utf8')
    const start = prompt.indexOf(heading)
    const end = prompt.indexOf('## Spec paths')
    expect(start).toBeGreaterThan(prompt.indexOf(oldDescription) + oldDescription.length)
    expect(end).toBeGreaterThan(start)
    expect(prompt).toContain(oldDescription)
    const brief = prompt.slice(start, end)
    expect(brief).toContain(commentLine)
    expect(brief).toContain(reopenLine)
    expect(brief).toContain(`- Comment c2 by local at ${time(2)}: Keep the full character visible.`)
    expect(prompt).not.toContain('## Verification before committing')
    await expect.poll(() => argv().some(args => args.at(-1) === prompt), poll).toBe(true)
    const system = systemPrompt(argv().find(args => args.at(-1) === prompt)!, '--append-system-prompt')
    expect(system).toContain('Address every item under Latest instructions. In your final report, state how each item was addressed or why it could not be.')
    expect(system).not.toContain(reopenReason)
    expect(system).not.toContain(reworkComment)
  })

  it('TTB_1b passes the same entries to the manual session and the ticket Bot', async () => {
    const { key, todo } = await dispatchRework()
    const workerPrompt = readFileSync(join(dirname(todo.worker.result_file), 'worker-prompt.md'), 'utf8')
    const brief = workerPrompt.slice(workerPrompt.indexOf(heading), workerPrompt.indexOf('## Spec paths')).trimEnd()
    expect(brief).toContain(commentLine)
    expect(brief).toContain(reopenLine)

    // One writer per worktree: wait for Pi to release its registration before the Router reaps the Worker.
    await runtime.get(todo.worker.run_id!)?.wait()
    expect(existsSync(todo.worker.result_file)).toBe(true)
    await call('router.tick', { project: 'preview' })
    await expect.poll(async () => (await sessions.list(key)).some(ref => ref.status === 'running'), poll).toBe(false)
    const manual = await call('ticket.session.start', { key, message: 'Inspect the requested changes.' })
    await expect.poll(async () => (await sessions.list(key)).find(ref => ref.sessionId === manual.sessionId)?.status, poll).toBe('completed')
    const manualArgs = argv().find(args => args.at(-1) === 'Inspect the requested changes.')!
    expect(systemPrompt(manualArgs, '--append-system-prompt')).toContain(brief)

    await call('ticket.chat.send', { key, message: 'Summarize the requested changes.' })
    await expect.poll(() => {
      const chatArgs = argv().find(args => args.at(-1)?.includes('Summarize the requested changes.'))
      return chatArgs && JSON.parse(chatArgs.at(-1)!.split('\n')[1]).factPack.sections.thread.content.text
    }, poll).toBe(brief)
  })
})
