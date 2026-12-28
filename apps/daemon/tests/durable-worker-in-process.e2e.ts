import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { workspaceHash } from '@wrenyard/paths'
import { recordReviewedWork } from '../../../tests/spec/_ticket-delivery.ts'
import { TicketRouter } from '../lib/core/router/engine.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { interruptedRunMs } from '../lib/core/router/worker-runner.mts'
import { repairSessionTail } from '../lib/daemon/execution/drivers/pi/session-repair.mts'
import { ToolEffects } from '../lib/daemon/execution/tool-effects.mts'
import type { ChannelThreadListResult } from '@wrenyard/protocol/channel'
import { ticketCard } from '../lib/core/ticket/channel-events.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { readChannelJournal, type TicketTrigger } from '../lib/daemon/services/ticket-channel.mts'
import type { TicketChatListResult } from '@wrenyard/protocol/workspace'
import type { TicketThreadMessage } from '../lib/protocol/methods/ticket-session.mts'
import type { RouterStatus } from '../lib/protocol/methods/ticket.mts'
import { eventually, git, type TestDaemon } from './durable-fixture.ts'
import { launchInProcess } from './durable-in-process.ts'
import { useWorkers } from './durable-workers-fixture.ts'
import { processAlive } from './fake-pi.ts'
import { fixedBudget } from './resource-fixtures.ts'

// Full durable execution spec, DUR_1a through DUR_1i. Only pi, resource samples and the daemon's process boundary are
// scripted. durable-worker.e2e.ts repeats the key scenarios on real daemon processes.
const { device, board, view, create, current, run, counters, rpc, calls, daemon, startWorker } = useWorkers(launchInProcess)
const store = () => device().store()
const registry = () => device().registry()
const limitWorkerRounds = () => device().configure({ maxWorkerRounds: 1 })
const runtimes: AgentExecutor[] = []

async function prepareIntegration(key: string) {
  await eventually(() => existsSync(join(root, 'review-ready'))).toBe(true)
  board(store => recordReviewedWork(store, key), false)
  await device().waitForReviewCompletion(key)
}

function chatJournal(key: string) {
  const journal = join(state, 'ticket-chats', workspaceHash(workspace), key, 'triggers.jsonl')
  return async () => (await readChannelJournal<{ trigger: TicketTrigger } | { injected: string[] }>(journal)).records
}

async function stop(child: TestDaemon, signal: 'SIGTERM' | 'SIGKILL') {
  child.kill(signal)
  await child.closed
}

let root: string
let state: string
let workspace: string
let checkout: string
beforeEach(() => { ({ root, state, workspace, checkout } = device()) })
afterEach(async () => { await Promise.all(runtimes.splice(0).map(runtime => runtime.shutdown())) })

describe.skipIf(process.platform === 'win32')('Durable Router workers', () => {
  // Source: pi native session transcript spec, section 10 case 6 (Worker part). The messages pi stored since a run began bound its time.
  it('measures a run that left no result by the messages pi stored since it began, leaving the earlier run of its session out (native session)', async () => {
    const dir = join(root, 'sessions')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, '2026-11-01T00-00-00-000Z_session-earlier.jsonl')
    const minute = (n: number) => Date.parse(`2026-11-01T00:${String(n).padStart(2, '0')}:00.000Z`)
    const said = (role: string, at: number) => ({ type: 'message', id: `${role}-${at}`, parentId: null, timestamp: new Date(at).toISOString(),
      message: { role, timestamp: at, content: [{ type: 'text', text: role }] } })
    // Two replies of the run before, then the prompt and three replies of the run a daemon stop cut off.
    writeFileSync(file, ['user', 'assistant', 'assistant', 'user', 'assistant', 'assistant', 'assistant'].map((role, index) =>
      `${JSON.stringify(said(role, minute(index === 3 ? 4 : index < 3 ? index : index + 1)))}\n`).join(''))
    const record = { run_id: 'router-0a1b2c3d-1-r1', owner: { kind: 'worker' as const, ref: '0a1b2c3d' }, daemon: { pid: process.pid, started_at: '' }, cwd: checkout, pgid: null,
      session: { id: 'session-earlier', dir }, started_at: new Date(minute(3)).toISOString(), state: 'interrupted' as const, result_file: join(root, 'missing-result.json') }
    // The run began between the two replies of the earlier run and its own prompt: only its own messages count.
    expect(await interruptedRunMs(record.result_file, record, checkout, record.started_at)).toBe(3 * 60_000)
    // A run that stored no message since it began, and one whose session is gone, have no time on record.
    expect(await interruptedRunMs(record.result_file, { ...record, started_at: new Date(minute(8)).toISOString() }, checkout, new Date(minute(8)).toISOString())).toBe(0)
    expect(await interruptedRunMs(record.result_file, { ...record, session: { id: 'session-gone', dir } }, checkout, record.started_at)).toBe(0)
    expect(await interruptedRunMs(record.result_file, undefined, join(root, 'no-worktree'), record.started_at)).toBe(0)
  })

  it.each(['reject-append', 'reject-both'])('DUR_1a recovers the attempt through %s', async mode => {
    const first = await startWorker('tool')
    await stop(first.child, 'SIGKILL')
    await daemon(mode)
    await eventually(() => calls().length).toBe(2)
    expect(calls()[1]).toMatchObject({ id: first.launch.id, rejected: true })
    expect((await counters(first.ticket.key))).toEqual([1, 1, 0])
    await eventually(() => device().workerSettled(first.ticket.key)).toBe(true)
    await rpc('router.tick')
    await eventually(() => calls().length).toBe(3)
    expect(calls()[2].argv.at(-1)).toContain('ticket_create (pending)')
    expect(calls()[2].argv).toContain(first.launch.id)
    expect((await counters(first.ticket.key))).toEqual([1, 1, 0])
    if (mode === 'reject-both') {
      expect(calls()[2].rejected).toBe(true)
      await eventually(() => device().workerSettled(first.ticket.key)).toBe(true)
      await rpc('router.tick')
      await eventually(() => calls().length).toBe(4)
      expect(calls()[3].argv).not.toContain('--session')
      expect((await current(first.ticket.key)).worker.resume_mode).toBe('degraded')
    } else {
      expect(calls()[2].rejected).toBeUndefined()
      expect((await current(first.ticket.key)).worker.resume_mode).toBe('session-truncated')
    }
    expect((await counters(first.ticket.key))).toEqual([1, 1, 0])
    expect(readFileSync(first.launch.file, 'utf8')).not.toContain('"role":"toolResult"')
    expect((await view(first.ticket.key)).meta?.last_failure).toBeUndefined()
  }, 30_000)

  it('DUR_1b/1e/1f resumes a streamed turn using its registered ID and kills only the dead owner’s group', async () => {
    const first = await startWorker('stream')
    const original = await run(first.todo)
    expect(original).toMatchObject({ daemon: { pid: first.child.pid }, pgid: first.launch.pid, state: 'running', session: { id: first.launch.id } })
    expect(existsSync(first.todo.worker.result_file)).toBe(false)
    expect(readFileSync(first.launch.file, 'utf8')).not.toContain('Incomplete streamed fragment')
    const live = new AgentExecutor({ readConfig: () => ({}), env: { ...process.env, TEST_ROOT: root, TEST_PI_MODE: 'hold' },
      resolveExecutable: async () => device().pi })
    runtimes.push(live)
    const other = await live.run({ modelChain: ['pi:fixture/model'], cwd: checkout, prompt: 'Stay running',
      meta: { runId: 'other-live', workspace, resultFilePath: join(root, 'other-result.json') } })
    await eventually(() => calls().length).toBe(2)
    await stop(first.child, 'SIGKILL')
    expect(processAlive(first.launch.pid)).toBe(true)
    expect(processAlive(first.launch.descendant!)).toBe(true)
    await daemon('inspect')
    await eventually(() => processAlive(first.launch.pid) || processAlive(first.launch.descendant!)).toBe(false)
    expect(processAlive(other.pid!)).toBe(true)
    expect((await registry().read(workspace, other.runId))?.state).toBe('running')
    await eventually(() => calls().length).toBe(3)
    expect(calls()[2].argv).toContain(first.launch.id)
    expect((await current(first.ticket.key)).worker).toMatchObject({ run_id: `${first.todo.worker.run_id}-r1`, resume_mode: 'session' })
    expect((await counters(first.ticket.key))).toEqual([1, 1, 0])
    expect((await view(first.ticket.key)).meta?.last_failure).toBeUndefined()
  }, 30_000)

  it('DUR_1c/1d repairs each unpaired call once and drops a truncated last line before continuing', async () => {
    const first = await startWorker('tool')
    await stop(first.child, 'SIGKILL')
    const effects = new ToolEffects(workspace, first.todo.worker.run_id!)
    expect(await effects.start('logged', 'ticket_inspect')).toBeUndefined()
    await effects.finish('logged', 'ticket_inspect', { content: [{ type: 'text', text: 'Original result' }], details: { complete: true } })
    expect(await effects.start('logged', 'ticket_inspect')).toMatchObject({ state: 'finished' })
    await effects.start('pending', 'ticket_create')
    expect(await effects.start('pending', 'ticket_create')).toMatchObject({ state: 'started' })
    await daemon('inspect')
    await eventually(() => calls().length).toBe(2)
    const repaired = readFileSync(first.launch.file, 'utf8')
    expect(repaired).not.toContain('broken')
    const entries = repaired.trim().split('\n').map(line => JSON.parse(line))
    const results = entries.filter(entry => entry.message?.role === 'toolResult')
    expect(results.map(entry => entry.message.toolCallId)).toEqual(['logged', 'pending', 'builtin', 'missing'])
    expect(results.map(entry => entry.parentId)).toEqual(['00000002', ...results.slice(0, 3).map(entry => entry.id)])
    expect(results[0].message).toMatchObject({ isError: false, details: { complete: true }, content: [{ text: 'Original result' }] })
    expect(results[1].message).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('partial effects') }] })
    expect(results[2].message).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('outcome is unknown') }] })
    expect(results[3].message).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('did not execute') }] })
    await repairSessionTail(first.launch.file, effects)
    expect(readFileSync(first.launch.file, 'utf8')).toBe(repaired)
    const backup = join(dirname(first.launch.file), '.wrenyard', `${basename(first.launch.file, '.jsonl')}.pre-repair.jsonl`)
    expect(readFileSync(backup, 'utf8')).toContain('broken')
    expect((await counters(first.ticket.key))).toEqual([1, 1, 0])
  }, 30_000)

  it.each(['before', 'after'])('DUR_1g reconciles a kill %s claim with no dangling reservation', async checkpoint => {
    const child = await daemon('hold', { TEST_DISPATCH_CRASH: checkpoint })
    const ticket = create()
    await rpc('router.tick').catch(() => {})
    expect(await child.closed).toEqual([null, 'SIGKILL'])
    expect(store().listSlots()).toHaveLength(1)
    expect(store().listTodos()[0]?.status).toBe('queued')
    expect((await view(ticket.key)).status).toBe(checkpoint === 'before' ? 'todo' : 'in_progress')
    const router = new TicketRouter(workspace, await fixedBudget())
    await router.reconcile()
    expect(store().listSlots()).toHaveLength(checkpoint === 'before' ? 0 : 1)
    expect(store().listTodos()).toHaveLength(checkpoint === 'before' ? 0 : 1)
    await daemon('inspect')
    await eventually(() => calls().length).toBe(1)
    expect(store().listSlots()).toHaveLength(1)
    expect((await counters(ticket.key))).toEqual([1, 1, 0])
  }, 30_000)

  it('DUR_1g returns a legacy claim without a todo to the board and preserves attempts', async () => {
    const ticket = create()
    board(store => store.claim(ticket.key, { todo_id: 'ab12cd34', worktree_id: 'ab12cd34', branch: 'wrenyard/ab12cd34' }), false)
    const router = new TicketRouter(workspace, await fixedBudget())
    await router.reconcile()
    expect((await view(ticket.key))).toMatchObject({ status: 'todo', meta: { attempts: 1 }, comments: [{ author: 'router' }] })
    expect(store().listTodos()).toEqual([])
    expect(store().listSlots()).toEqual([])
  })

  // Unified Bot / Worker messaging spec, section 3: a committed gate failure survives a stop before todo cleanup.
  it.each(['dispatch', 'verification', 'delivery'])('reconciles a %s gate failure committed just before SIGKILL', async phase => {
    const child = await daemon('finish', { TEST_GATE_FAILURE_CRASH: '1' })
    const dispatch = phase === 'dispatch'
    const delivery = phase === 'delivery'
    // A missing branch blocks before claim. Keep the ref and fail worktree preparation after claim.
    if (dispatch) git(checkout, 'config', 'core.bare', 'true')
    const command = delivery ? '! git log --format=%s | grep -qx "chore: advance target"' : 'grep -qx correct work.txt'
    const { key } = create('Recover a gate failure', { spec_tests: [{ feature: 'Output', rule: 'Value',
      example: 'Run the correct gate', status: 'pending', kind: 'example', command }] })
    if (!dispatch) {
      await rpc('router.tick')
      await eventually(() => device().workerSettled(key)).toBe(true)
    }
    if (!dispatch) {
      // The result file may be visible while the run is still settling. Stop ticking once the candidate is ready for delivery.
      await eventually(async () => {
        const status = (await current(key)).status
        if (status !== 'ready') await rpc('router.tick')
        return (await current(key)).status
      }).toBe('ready')
      await prepareIntegration(key)
      if (delivery) git(checkout, 'commit', '-q', '--allow-empty', '-m', 'chore: advance target')
    }
    const target = git(checkout, 'rev-parse', 'HEAD')
    await rpc('router.tick').catch(() => {})
    expect(await child.closed).toEqual([null, 'SIGKILL'])
    if (dispatch) git(checkout, 'config', 'core.bare', 'false')
    const failed = (await view(key))
    const code = dispatch ? 'worktree_not_git_root' : delivery ? 'integration_ci_failed' : 'failed_spec_tests'
    // A gate failure keeps the ticket in progress while the ticket Bot handles it.
    const ticketStatus = 'in_progress'
    expect(failed).toMatchObject({ status: ticketStatus, meta: { candidate_commit: delivery ? expect.any(String) : null, last_failure: { code } } })
    const failures = failed.history.filter(entry => entry.field === 'last_failure')
    expect(failures).toHaveLength(1)
    const failureId = failures[0].id
    const triggerId = `gate-${failureId}`
    const stale = (await current(key))
    if (delivery) {
      expect(stale).toMatchObject({ status: 'ready', verified_commit: expect.any(String), verified_intent: expect.any(String),
        verified_fact_pack: expect.any(Number), verified_evidence: [] })
    } else {
      expect(stale.status).toBe(dispatch ? 'queued' : 'ready')
    }
    const records = chatJournal(key)
    const gateTriggers = async () => (await records()).flatMap(record => 'trigger' in record && record.trigger.kind === 'gate.failed' ? [record.trigger] : [])
    const deliveries = async () => (await records()).flatMap(record => 'injected' in record ? record.injected : []).filter(id => id === triggerId)
    expect(await gateTriggers()).toEqual([])

    await daemon('finish', { TEST_GATE_FAILURE_REPORT: '1' })
    await eventually(async () => { await rpc('router.tick'); return deliveries() }).toEqual([triggerId])
    await rpc('router.tick')
    expect(await gateTriggers()).toMatchObject([{ id: triggerId, failureId, failure: { code } }])
    expect((await gateTriggers())[0].factPack).toBe(stale.failed_fact_pack)
    expect(await deliveries()).toEqual([triggerId])
    expect((await view(key))).toMatchObject({ status: ticketStatus, meta: { candidate_commit: failed.meta?.candidate_commit, last_failure: failed.meta?.last_failure } })
    expect((await view(key)).history.filter(entry => entry.field === 'last_failure')).toEqual(failures)
    const recovered = (await current(key))
    expect(recovered).toMatchObject({ status: 'awaiting_bot', candidate_commit: stale.candidate_commit, verified_commit: null })
    if (delivery) {
      expect(git(stale.worktree_path!, 'rev-parse', 'HEAD')).toBe(stale.candidate_commit)
      expect((await view(key)).comments.filter(comment => comment.author === 'system')).toHaveLength(1)
    }
    for (const field of ['verified_intent', 'verified_evidence', 'verified_fact_pack', 'delivery_intent', 'paused']) {
      expect(recovered).not.toHaveProperty(field)
    }
    expect(store().listSlots()).toEqual([])
    await expect(rpc('ticket.deliver', { key })).rejects.toThrow()
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(target)
    expect(calls()).toHaveLength(dispatch ? 0 : 1)
  }, 30_000)

  // Unified Bot / Worker messaging spec, section 3: human chat opens a durable budget window.
  it.each(['workbench', 'channel'].flatMap(source => ['before-trigger', 'after-trigger', 'after-reset'].map(boundary => [source, boundary])))
    ('recovers %s human chat across SIGKILL at %s', async (source, boundary) => {
      const { key } = create('Keep a queued Worker round', { spec_tests: [{ feature: 'Output', rule: 'Value',
        example: 'Output matches the spec', status: 'pending', kind: 'example', command: 'grep -qx correct work.txt' }] })
      limitWorkerRounds()
      const channels = new ChannelStore({ workspaceRoot: workspace, stateRoot: state })
      await channels.reconcileProjectChannels(['app'])
      const channel = (await channels.getChannelByRootProject('app'))!
      // A historical ticket discussion can still receive human replies after a restart.
      const threadRootId = `ticket-message:${key}`
      if (source === 'channel') await channels.postCard({ channelId: channel.id, authorKind: 'system', authorId: 'system',
        card: ticketCard(await view(key)) }, undefined, threadRootId)
      const records = chatJournal(key)
      const humanTriggers = async () => (await records()).flatMap(record => 'trigger' in record && record.trigger.kind === 'human.message' ? [record.trigger] : [])
      const injections = async (id: string) => (await records()).flatMap(record => 'injected' in record ? record.injected : []).filter(injected => injected === id)
      const batchFile = join(root, 'human-batches.jsonl')
      const humanBatches = async () => (await readChannelJournal<unknown>(batchFile)).records
      const child = await daemon('chat-window', { TEST_HUMAN_CHAT_CRASH: boundary })
      const reviewAndCheck = async () => {
        await eventually(() => device().workerSettled(key)).toBe(true)
        await rpc('router.tick')
        await eventually(() => view(key)).toMatchObject({ status: 'in_progress', meta: { worker_rounds: 1, worker_request: { id: expect.any(String) } } })
      }
      await eventually(async () => { await rpc('router.tick'); return calls().length }).toBe(1)
      await reviewAndCheck()
      expect(calls()).toHaveLength(1)
      const queued = (await view(key)).meta!.worker_request!
      const text = 'Keep the queued round and apply this instruction.'
      const sendWorkbench = () => rpc<TicketThreadMessage>('ticket.chat.send', { key, message: text })
      const sent = (source === 'workbench' ? sendWorkbench() : rpc('channel.thread.reply', {
        channelId: channel.id, threadRootId, authorKind: 'user', authorId: 'user', text,
      })).then(() => 'responded', error => error)
      expect(await child.closed).toEqual([null, 'SIGKILL'])
      const outcome = await sent
      if (source === 'workbench' || outcome !== 'responded') expect(outcome).toMatchObject({ message: 'Wrenyard IPC connection closed' })
      expect(await humanTriggers()).toHaveLength(boundary === 'before-trigger' ? 0 : 1)
      expect(await humanBatches()).toEqual([])
      expect((await view(key)).meta?.worker_rounds).toBe(boundary === 'after-reset' ? undefined : 1)
      expect((await view(key)).meta?.worker_request).toEqual(queued)

      const restarted = await daemon('chat-window')
      if (source === 'channel') {
        const { replies } = await rpc<ChannelThreadListResult>('channel.thread.list', { channelId: channel.id, threadRootId })
        expect(replies).toMatchObject([{ authorKind: 'user', text }])
      } else if (boundary === 'before-trigger') {
        expect(await humanTriggers()).toEqual([])
        expect((await view(key)).meta?.worker_rounds).toBe(1)
        // The interrupted RPC never accepted the message. A new send is required.
        await expect(sendWorkbench()).resolves.toMatchObject({ authorKind: 'bot', text: 'Human instruction received' })
      }
      await eventually(() => humanTriggers()).toMatchObject([{ message: { id: expect.any(String), text } }])
      const [trigger] = await humanTriggers()
      await eventually(() => injections(trigger.id)).toEqual([trigger.id])
      expect(await humanBatches()).toMatchObject([{ triggers: [{ id: trigger.id, kind: 'human.message' }], workerRounds: { used: 0, limit: 1 } }])
      expect((await view(key)).meta?.worker_rounds).toBeUndefined()
      expect((await view(key)).meta?.worker_request).toEqual(queued)
      await eventually(async () => { await rpc('router.tick'); return calls().length }).toBe(2)
      const [first, resumed] = calls()
      expect(resumed).toMatchObject({ id: first.id, file: first.file })
      expect(resumed.argv.at(-1)).toContain(queued.id)
      await reviewAndCheck()
      const laterRequest = (await view(key)).meta!.worker_request!
      expect(laterRequest.id).not.toBe(queued.id)

      await stop(restarted, 'SIGKILL')
      await daemon('chat-window', { TEST_GATE_FAILURE_REPORT: '1' })
      const reopened = await device().view(key)
      expect(reopened.meta?.worker_rounds).toBe(1)
      expect(reopened.meta?.worker_request).toEqual(laterRequest)
      expect(await humanTriggers()).toEqual([trigger])
      expect(await injections(trigger.id)).toEqual([trigger.id])
      expect(await humanBatches()).toHaveLength(1)
      const history = (await rpc<TicketChatListResult>('ticket.chat.list', { key })).messages
      expect(history.filter(message => message.text === text)).toMatchObject([{ id: trigger.id, authorKind: 'user' }])
    }, 45_000)

  // Unified Bot / Worker messaging spec, section 3: completing an interrupted turn cannot reopen its spent budget.
  it('keeps the spent budget when restarting before the human Trigger is marked complete', async () => {
    limitWorkerRounds()
    const child = await daemon('chat-window', { TEST_HUMAN_CHAT_CRASH: 'before-complete' })
    const { key } = create('Preserve a spent chat budget', { spec_tests: [{ feature: 'Output', rule: 'Value',
      example: 'Output matches the spec', status: 'pending', kind: 'example', command: 'grep -qx correct work.txt' }] })
    const records = chatJournal(key)
    const injected = async () => (await records()).flatMap(record => 'injected' in record ? record.injected : [])
    const humanTriggers = async () => (await records()).flatMap(record => 'trigger' in record && record.trigger.kind === 'human.message' ? [record.trigger] : [])
    await eventually(async () => { await rpc('router.tick'); return (await injected()).filter(id => id.startsWith('gate-')).length }).toBe(2)
    expect((await view(key))).toMatchObject({ status: 'in_progress', meta: { worker_rounds: 1, last_failure: { code: 'failed_spec_tests' } } })
    const previous = (await view(key)).meta?.worker_request?.id
    const text = 'Retry after exhausting the budget.'
    const sent = rpc<TicketThreadMessage>('ticket.chat.send', { key, message: text }).then(reply => reply, error => error)
    expect(await child.closed).toEqual([null, 'SIGKILL'])
    const reply = await sent
    if (reply instanceof Error) expect(reply.message).toBe('Wrenyard IPC connection closed')
    else expect(reply).toMatchObject({ authorKind: 'bot', text: 'Accepted' })
    expect(await humanTriggers()).toMatchObject([{ kind: 'human.message', message: { text } }])
    const trigger = (await humanTriggers())[0]
    expect(await injected()).not.toContain(trigger.id)
    const queued = (await view(key)).meta?.worker_request
    expect(queued?.id).toBeDefined()
    expect(queued?.id).not.toBe(previous)
    expect((await view(key))).toMatchObject({ status: 'in_progress', meta: { worker_rounds: 1, worker_request: queued } })

    await daemon('chat-window', { TEST_GATE_FAILURE_REPORT: '1' })
    await eventually(async () => (await injected()).filter(id => id === trigger.id)).toEqual([trigger.id])
    expect((await view(key)).meta).toMatchObject({ worker_rounds: 1, worker_request: queued })
    const batches = (await readChannelJournal<unknown>(join(root, 'human-batches.jsonl'))).records
    expect(batches).toMatchObject([{ triggers: [{ id: trigger.id }], workerRounds: { used: 0, limit: 1 } }])
    expect(await humanTriggers()).toEqual([trigger])
  }, 30_000)

  // Unified Bot / Worker messaging spec, section 3.
  it('DUR_1h/1i resumes a Bot-requested round after draining and after a daemon restart', async () => {
    const child = await daemon('follow-up')
    const ticket = create('Continue on the main Worker', { spec_tests: [{ feature: 'Output', rule: 'Value',
      example: 'Output matches the spec', status: 'pending', kind: 'example', command: 'grep -qx correct work.txt' }] })
    // This includes the gate, the ticket Bot turn and a second Worker launch.
    await eventually(async () => { await rpc('router.tick'); return calls().length }).toBe(2)
    const [initial, round] = calls()
    expect(round).toMatchObject({ id: initial.id, file: initial.file })
    expect(round.argv.at(-1)).toContain('Continue on the existing session.')
    await eventually(async () => (await run((await current(ticket.key))))?.session.id).toBe(initial.id)
    expect(await rpc<RouterStatus>('router.drain')).toMatchObject({ draining: true, active: 0, paused: 1 })
    expect((await current(ticket.key)).paused).toMatchObject({ phase: 'worker', pi_session_id: initial.id, forced: true })
    await rpc('router.resume')
    await eventually(() => calls().length).toBe(3)
    expect(calls()[2]).toMatchObject({ id: initial.id, file: initial.file })
    expect(calls()[2].argv.at(-1)).toBe('Continue.')
    await eventually(async () => (await run((await current(ticket.key))))?.session.id).toBe(initial.id)
    await stop(child, 'SIGKILL')
    await daemon('inspect')
    await eventually(() => calls().length).toBe(4)
    expect(calls()[3]).toMatchObject({ id: initial.id, file: initial.file })
    expect((await counters(ticket.key))).toEqual([1, 1, 1])
    // Source: thread activity and system timeline redesign spec, sections 5.2 and 6.
    const { turnId } = (await view(ticket.key)).meta!.worker_request!
    expect(turnId).toBeTruthy()
    const { messages } = await rpc<TicketChatListResult>('ticket.chat.list', { key: ticket.key })
    const sessionId = `router-${(await current(ticket.key)).id}-1`
    expect(messages.filter(message => message.event?.kind === 'round')).toMatchObject([
      { event: { round: 1, absorbed: ['状态：待处理 → 进行中', expect.stringContaining('工作树已创建')], session: { sessionId, title: '执行员' } } },
    ])
    expect(messages.filter(message => message.sessions?.length)).toMatchObject([
      { id: `${turnId}-reply`, sessions: [{ sessionId, title: '执行员返工' }] },
    ])
  }, 30_000)

  // A gate failure the Bot answered with a Worker round leaves the todo awaiting_bot with the request queued.
  it('restarts with an awaiting_bot todo and picks up its queued Worker round on the next tick', async () => {
    const child = await daemon('chat-window')
    const ticket = create('Resume a queued round after restart', { spec_tests: [{ feature: 'Output', rule: 'Value',
      example: 'Output matches the spec', status: 'pending', kind: 'example', command: 'grep -qx correct work.txt' }] })
    await rpc('router.tick')
    await eventually(() => calls().length).toBe(1)
    await eventually(() => device().workerSettled(ticket.key)).toBe(true)
    await eventually(async () => { await rpc('router.tick'); return (await view(ticket.key)).meta?.last_failure?.code }).toBe('failed_spec_tests')
    // No more ticks until the restart: the Bot requests its round asynchronously after the failure settled.
    await eventually(async () => (await view(ticket.key)).meta?.worker_request?.text).toBe('Continue on the existing session.')
    const queued = (await current(ticket.key))
    // The Bot owns the failure: its todo waits for the Bot and holds no slot until the Router runs the round.
    expect(queued.status).toBe('awaiting_bot')
    expect((await view(ticket.key))).toMatchObject({ status: 'in_progress', meta: { worker_rounds: 1 } })
    expect(store().listSlots()).toEqual([])
    await stop(child, 'SIGKILL')

    await daemon('inspect')
    await eventually(() => calls().length).toBe(2)
    expect(calls()[1].argv.at(-1)).toContain('Continue on the existing session.')
    await eventually(() => store().readTodo(queued.id)).toMatchObject({ id: queued.id, status: 'in_progress' })
    expect(store().listSlots()).toMatchObject([{ todo_id: queued.id }])
    expect(await rpc('ticket.get', { key: ticket.key })).toMatchObject({ status: 'in_progress' })
  }, 30_000)

  it('DUR_1h releases the active count immediately for a coding worker and resumes in the same process', async () => {
    const first = await startWorker('stream')
    expect(await rpc('router.drain')).toMatchObject({ draining: true, active: 0, paused: 1 })
    expect(await rpc('router.status')).toMatchObject({ active: 0, paused: 1 })
    expect((await current(first.ticket.key)).paused).toMatchObject({ phase: 'worker', forced: true, pi_session_id: first.launch.id })
    expect(processAlive(first.launch.pid)).toBe(false)
    await rpc('router.resume')
    await eventually(() => calls().length).toBe(2)
    expect(calls()[1].argv).toContain(first.launch.id)
    expect((await counters(first.ticket.key))).toEqual([1, 1, 0])
  }, 30_000)

  it('DUR_1i exits within three seconds of SIGTERM with two active workers, then resumes both', async () => {
    const child = await daemon('stream')
    const tickets = [create('First work item'), create('Second work item')]
    await rpc('router.tick')
    await eventually(() => calls().length).toBe(2)
    for (const ticket of tickets) await eventually(async () => (await run((await current(ticket.key))))?.session.id).toBeTruthy()
    const originalIds = calls().map(call => call.id).sort()
    const start = performance.now()
    await stop(child, 'SIGTERM')
    expect(performance.now() - start).toBeLessThanOrEqual(3000)
    expect(await child.closed).toEqual([0, null])
    await daemon('inspect')
    await eventually(() => calls().length).toBe(4)
    expect(calls().slice(2).map(call => call.id).sort()).toEqual(originalIds)
    for (const { key } of tickets) expect((await counters(key))).toEqual([1, 1, 0])
  }, 30_000)

  it.each(['acceptance', 'review', 'integration'])('DUR_1h keeps a running %s step active in turn-mode drain', async phase => {
    device().configure({ drainMode: 'turn' })
    await daemon('finish', { TEST_GATE: phase })
    const guard = phase === 'acceptance' ? 'true' : phase === 'integration'
      ? 'git log --format=%s | grep -q "^chore: advance target$"' : 'false'
    const command = `if ${guard}; then touch '${join(root, 'gate-ready')}'; while [ ! -f '${join(root, 'gate-release')}' ]; do sleep 0.05; done; fi`
    const ticket = create('Gate delivery', phase === 'acceptance' ? { acceptance: { mode: 'cli-render', command: `${command}; echo verified`, expect_output: ['verified'] } } : { spec_tests: [{ feature: 'Delivery', rule: 'Run gate', example: 'Wait at checkpoint', kind: 'example', status: 'pending', command }] })
    await rpc('router.tick')
    await eventually(() => device().workerSettled(ticket.key)).toBe(true)
    if (phase !== 'acceptance') {
      await rpc('router.tick')
      expect((await view(ticket.key)).status).toBe('in_progress')
      if (phase === 'integration') {
        await prepareIntegration(ticket.key)
        git(checkout, 'commit', '-q', '--allow-empty', '-m', 'chore: advance target')
      }
    }
    const tick = rpc('router.tick')
    try {
      await eventually(() => existsSync(join(root, 'gate-ready'))).toBe(true)
      // The review Bot stays held after the Router has released its verification slot.
      if (phase === 'review') await tick
      const active = phase === 'review' ? 0 : 1
      expect(await rpc('router.drain')).toMatchObject({ draining: true, active, paused: 0 })
      // Drain tracks unfinished Router stages. The session budget counts the reviewing Bot only.
      expect(await rpc('router.status')).toMatchObject({ active: phase === 'review' ? 1 : 0, paused: 0 })
    } finally {
      writeFileSync(join(root, 'gate-release'), '')
      await tick
    }
    if (phase === 'review') {
      await eventually(async () => (await view(ticket.key)).status).toBe('done')
      await rpc('router.resume')
    }
    await eventually(async () => { await rpc('router.tick'); return (await view(ticket.key)).status }).toBe('done')
    await eventually(() => rpc('router.status')).toMatchObject({ active: 0, paused: 0 })
    expect((await view(ticket.key)).status).toBe('done')
  }, 30_000)
})
