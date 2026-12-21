import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { workspaceHash } from '@wrenyard/paths'
import type { TicketChatListResult } from '@wrenyard/protocol/workspace'
import { beforeEach, describe, expect, it } from 'vitest'
import { git, poll } from './durable-fixture.ts'
import { launchInProcess } from './durable-in-process.ts'
import { useStages } from './durable-stages-fixture.ts'
import { processAlive } from './fake-pi.ts'

// Full durable execution spec, DUR_2a–DUR_2f. Only pi, resource samples and the daemon's process boundary are scripted.
// durable-router-stages.e2e.ts repeats the key scenarios on real daemon processes.
const { device, head, fixture, lines, launches, board, view, store, todo, rpc, tick, start, kill,
  create, working, candidate, preparedDelivery, assertDelivered } = useStages(launchInProcess)
const registry = () => device().registry()
const waitForRouterIdle = () => device().routerIdle()
const chat = (key: string) => rpc<TicketChatListResult>('ticket.chat.list', { key }).then(result => result.messages.filter(message => message.authorKind !== 'system'))
const turnDir = (key: string, runId: string) => join(device().state, 'ticket-chats', workspaceHash(workspace), key, 'turns', runId)

let root: string
let workspace: string
let checkout: string
beforeEach(() => { ({ root, workspace, checkout } = device()) })

describe.skipIf(process.platform === 'win32')('Durable Router review, instructions, acceptance and integration', () => {
  it('DUR_2a resumes the same review run and records its verdict after a hard stop', async () => {
    const child = await start({ TEST_HOLD: 'review' })
    const key = await candidate()
    await tick()
    const review = tick().catch(() => {})
    await expect.poll(() => launches('review').length, poll).toBe(1)
    const first = launches('review')[0]
    const runId = first.runId
    await expect.poll(async () => (await registry().read(workspace, runId))?.session.id, poll).toBe(first.id)
    await kill(child)
    await review
    expect((await view(key)).status).toBe('in_progress')
    expect((await view(key)).meta?.review_summary).toBeUndefined()
    expect((await view(key)).meta?.escalation).toBeUndefined()
    await start({ TEST_HOLD: 'review' })
    await expect.poll(() => launches('review').length, poll).toBe(2)
    expect(launches('review')[1]).toMatchObject({ continued: true, id: first.id, session: first.session })
    expect((await registry().read(workspace, runId))?.result_file).toMatch(/result-r1\.json$/)
    expect(readFileSync(first.session, 'utf8')).toContain('"toolCallId":"unfinished"')
    expect(processAlive(first.pid)).toBe(false)
    writeFileSync(fixture('review-release'), '')
    await expect.poll(async () => { await tick(); return (await view(key)).status }, poll).toBe('done')
    expect((await view(key)).meta?.review_summary).toMatchObject({ decisionNeeded: false, reason: 'Fixture verdict' })
  }, 30_000)

  // Session repair fallback in section 4.3 also applies to interrupted ticket reviews.
  it.each(['append', 'both'])('DUR_2a records a review verdict when pi rejects %s session repairs', async rejection => {
    await start({ TEST_HOLD: 'review', TEST_REJECT_RESUME: rejection })
    const key = await candidate()
    await expect.poll(async () => { await tick(); return (await todo(key)).status }, poll).toBe('ready')
    await expect.poll(() => launches('review').length, poll).toBe(1)
    const firstRun = launches('review')[0]
    await expect.poll(async () => (await registry().read(workspace, firstRun.runId))?.session.id, poll).toBe(firstRun.id)
    expect(await rpc('router.drain')).toMatchObject({ active: 0, paused: 0 })
    writeFileSync(fixture('review-release'), '')
    await rpc('router.resume')
    await expect.poll(async () => { await tick(); return (await view(key)).status }, poll).toBe('done')
    const [first, appended, truncated, fresh] = launches('review')
    expect(appended).toMatchObject({ id: first.id, continued: true })
    expect(truncated).toMatchObject({ id: first.id, continued: true })
    expect(truncated.prompt).toContain('Continue the interrupted ticket turn')
    expect(readFileSync(first.session, 'utf8')).not.toContain('unfinished')
    if (rejection === 'both') {
      expect(fresh).toMatchObject({ continued: false })
      expect(fresh.id).not.toBe(first.id)
    } else expect(fresh).toBeUndefined()
    expect((await view(key)).meta?.review_summary).toMatchObject({ decisionNeeded: false, reason: 'Fixture verdict' })
    expect((await view(key)).meta?.worker_rounds ?? 0).toBe(0)
  }, 30_000)

  it('DUR_2b reconciles both an interrupted instruction and an instruction that was never started', async () => {
    const child = await start({ TEST_HOLD: 'instruction' })
    const { key } = create()
    await rpc('ticket.instruct', { key, kind: 'follow_up', text: 'Check the candidate' })
    await expect.poll(async () => (await view(key)).meta?.pending_instruction?.id, poll).toBeTruthy()
    const id = (await view(key)).meta!.pending_instruction!.id
    await expect.poll(() => launches('instruction').length, poll).toBe(1)
    await expect.poll(async () => (await registry().read(workspace, launches('instruction')[0].runId))?.session.id, poll).toBeTruthy()
    await kill(child)
    const other = create().key
    board(store => store.instruct(other, { kind: 'follow_up', text: 'Read the verification' }, 'local'), false)
    expect((await view(key)).meta?.pending_instruction?.id).toBe(id)
    await start()
    for (const target of [key, other]) {
      await expect.poll(async () => (await view(target)).meta?.pending_instruction, poll).toBeUndefined()
      expect((await rpc<TicketChatListResult>('ticket.chat.list', { key: target })).messages.filter(message => message.authorKind !== 'system'))
        .toMatchObject([{ authorKind: 'user' }, { authorKind: 'bot', text: 'Stage completed' }])
    }
    const calls = launches('instruction')
    expect(calls).toHaveLength(3)
    expect(calls.slice(1)).toContainEqual(expect.objectContaining({ id: calls[0].id, continued: true }))
    expect(processAlive(calls[0].pid)).toBe(false)
  }, 30_000)

  // Source: Wrenyard V2 pi native session transcript spec, section 10 case 5 (Bot part).
  it('writes only the result beside a ticket Bot turn (no event copy)', async () => {
    await start()
    await waitForRouterIdle()
    const key = await working('Explain the checks')
    await rpc('ticket.instruct', { key, kind: 'follow_up', text: 'Explain the checks' })
    await expect.poll(async () => (await view(key)).meta?.pending_instruction, poll).toBeUndefined()
    const [turn] = launches('instruction')
    expect(readdirSync(turnDir(key, turn.runId)).sort()).toEqual(['result.json', 'tools.mjs'])
    expect(JSON.parse(readFileSync(join(turnDir(key, turn.runId), 'result.json'), 'utf8'))).toMatchObject({ run_id: turn.runId, role: 'bots', exit_code: 0, cancelled: false })
    await expect.poll(() => registry().read(workspace, turn.runId), poll).toBeUndefined()
    // Pi's own session file holds the turn instead.
    expect(readFileSync(turn.session, 'utf8')).toContain('Stage completed')
  }, 30_000)

  // Source: Wrenyard V2 pi native session transcript spec, section 10 case 6 (Bot part).
  it('recovers a ticket Bot answer from the native session after a stop before the result file, and relaunches a turn left unfinished (native session)', async () => {
    const first = await start({ TEST_HOLD: 'instruction' })
    await waitForRouterIdle()
    const key = await working('Explain the checks')
    await rpc('ticket.instruct', { key, kind: 'follow_up', text: 'Explain the checks' })
    await expect.poll(() => launches('instruction').length, poll).toBe(1)
    await kill(first)
    // The turn holds an unfinished tool call only: the Bot resumes it with Pi instead of answering.
    const second = await start()
    await expect.poll(async () => (await view(key)).meta?.pending_instruction, poll).toBeUndefined()
    expect(launches('instruction')).toHaveLength(2)
    expect(launches('instruction')[1].prompt).toContain('Continue the interrupted ticket turn')
    second.kill('SIGTERM')
    expect(await second.closed).toEqual([0, null])
    // Pi saves its answer, then the daemon stops before Pi reports it and before any result file exists.
    const third = await start({ TEST_SAVED_ANSWER: 'instruction', TEST_ANSWER: 'Saved before the stop' })
    await rpc('ticket.instruct', { key, kind: 'follow_up', text: 'Summarize the risks' })
    await expect.poll(() => launches('instruction').length, poll).toBe(3)
    const turn = launches('instruction')[2]!
    await expect.poll(() => readFileSync(turn.session, 'utf8'), poll).toContain('Saved before the stop')
    await kill(third)
    await start()
    await expect.poll(async () => (await view(key)).meta?.pending_instruction, poll).toBeUndefined()
    expect(launches('instruction')).toHaveLength(3)
    expect(readdirSync(turnDir(key, turn.runId))).toEqual(['tools.mjs'])
    expect(await chat(key)).toMatchObject([
      { authorKind: 'user', text: 'Explain the checks' }, { authorKind: 'bot', text: 'Stage completed' },
      { authorKind: 'user', text: 'Summarize the risks' }, { authorKind: 'bot', text: 'Saved before the stop' },
    ])
  }, 30_000)

  // Source: Wrenyard V2 pi native session transcript spec, section 10 case 6 (Bot part).
  it('answers a ticket Bot turn from the native session after a stop that followed its result file, not with an earlier turn (native session)', async () => {
    const first = await start()
    await waitForRouterIdle()
    const key = await working('Explain the checks')
    await rpc('ticket.instruct', { key, kind: 'follow_up', text: 'Explain the checks' })
    await expect.poll(async () => (await view(key)).meta?.pending_instruction, poll).toBeUndefined()
    first.kill('SIGTERM')
    expect(await first.closed).toEqual([0, null])
    // The daemon stops after the result file of the second turn and before the turn uses its answer.
    const second = await start({ TEST_TURN_RESULT_CRASH: 'after-result', TEST_ANSWER: 'Second answer' })
    await rpc('ticket.instruct', { key, kind: 'follow_up', text: 'Summarize the risks' })
    expect(await second.closed).toEqual([null, 'SIGKILL'])
    const turn = launches('instruction').at(-1)!
    expect(existsSync(join(turnDir(key, turn.runId), 'result.json'))).toBe(true)
    expect((await view(key)).meta?.pending_instruction?.text).toBe('Summarize the risks')
    await start()
    await expect.poll(async () => (await view(key)).meta?.pending_instruction, poll).toBeUndefined()
    expect(launches('instruction')).toHaveLength(2)
    expect(await chat(key)).toMatchObject([
      { authorKind: 'user', text: 'Explain the checks' }, { authorKind: 'bot', text: 'Stage completed' },
      { authorKind: 'user', text: 'Summarize the risks' }, { authorKind: 'bot', text: 'Second answer' },
    ])
  }, 30_000)

  it.each(['spec', 'visual', 'custom'])('DUR_2c kills the orphaned %s group and reruns the entire gate', async phase => {
    const child = await start()
    const wait = `if [ ! -f '${fixture('release')}' ]; then sleep 60 & echo "$$ $!" > '${fixture('group')}'; wait; fi; echo verified`
    const key = await candidate([`echo first >> '${fixture('first')}'`, phase === 'spec' ? wait : 'true'])
    if (phase === 'visual') {
      await rpc('ticket.update', { key, acceptance: { mode: 'cli-render', command: wait, expect_output: ['verified'] } })
    } else if (phase === 'custom') {
      copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), fixture('preview.png'))
      const command = `if [ ! -f '${fixture('release')}' ]; then printf partial > "$WRENYARD_EVIDENCE_DIR/partial.png"; fi;
        ${wait}; cp '${fixture('preview.png')}' "$WRENYARD_EVIDENCE_DIR/preview.png"`
      await rpc('ticket.update', { key, acceptance: { mode: 'custom', command, expect_output: ['verified'] } })
    }
    if (phase === 'spec') {
      await tick()
      await device().waitForReviewCompletion(key)
      expect(lines('first')).toHaveLength(0)
    }
    const gate = tick().catch(() => {})
    await expect.poll(() => lines('group').length, poll).toBe(1)
    const pids = lines('group')[0].split(' ').map(Number)
    await kill(child)
    await gate
    expect(pids.every(processAlive)).toBe(true)
    expect((await view(key))).toMatchObject({ status: 'in_progress', spec_summary: { pending: 2, failed: 0 } })
    expect((await view(key)).meta?.last_failure).toBeUndefined()
    writeFileSync(fixture('release'), '')
    await start()
    await expect.poll(() => pids.some(processAlive), poll).toBe(false)
    await expect.poll(async () => { await tick(); return (await view(key)).status }, poll).toBe('done')
    expect((await view(key)).spec_summary).toMatchObject({ passed: 2, failed: 0 })
    expect(lines('first')).toHaveLength(phase === 'spec' ? 2 : 1)
    if (phase === 'custom') expect((await todo(key)).verified_evidence?.map(artifact => artifact.uri.split('/').at(-1))).toEqual(['preview.png'])
    expect((await view(key)).meta?.worker_rounds ?? 0).toBe(0)
  }, 30_000)

  it.each(['before-rebased', 'after-verified', 'before-applied'])('DUR_2d/2e recovers Git and its receipt at %s', async checkpoint => {
    const child = await start({ TEST_DELIVERY_CRASH: checkpoint })
    const { key, before, original, worktree } = await preparedDelivery()
    await tick().catch(() => {})
    expect(await child.closed).toEqual([null, 'SIGKILL'])
    expect((await view(key)).status).toBe('in_progress')
    expect((await view(key)).meta?.pending_cleanup).toBeUndefined()
    expect(head(worktree)).not.toBe(original)
    expect((await todo(key)).delivery_intent?.step).toBe(checkpoint === 'before-rebased' ? 'rebasing' : 'verified')
    expect(head()).toBe(checkpoint === 'before-applied' ? head(worktree) : before)
    const published = head()
    await start()
    await expect.poll(async () => (await view(key)).status, poll).toBe('done')
    await assertDelivered(key, before, worktree)
    expect(lines('spec-runs')).toEqual([head()])
    if (checkpoint === 'before-applied') expect(head()).toBe(published)
  }, 30_000)

  it('DUR_2d restores the original candidate and retests against a target that advanced during downtime', async () => {
    const child = await start({ TEST_DELIVERY_CRASH: 'after-verified' })
    const { key, worktree } = await preparedDelivery()
    await tick().catch(() => {})
    expect(await child.closed).toEqual([null, 'SIGKILL'])
    const tested = head(worktree)
    git(checkout, 'commit', '-q', '--allow-empty', '-m', 'chore: advance again')
    const before = head()
    await start()
    await expect.poll(async () => (await view(key)).status, poll).toBe('done')
    await assertDelivered(key, before, worktree)
    expect(lines('spec-runs')).toEqual([tested, head()])
    expect((await view(key)).history.some(entry => entry.reason === 'candidate_changed')).toBe(false)
  }, 30_000)

  it('DUR_2d waits for the old Git process before recovering an interrupted rebase', async () => {
    const child = await start()
    const { key, before, original, worktree } = await preparedDelivery()
    writeFileSync(join(checkout, '.git', 'hooks', 'pre-rebase'), `#!/bin/sh\nif [ ! -e '${fixture('git-release')}' ]; then echo run >> '${fixture('git-entered')}';\nwhile [ ! -e '${fixture('git-release')}' ]; do sleep 0.05; done; fi\n`, { mode: 0o700 })
    const pending = tick().catch(() => {})
    await expect.poll(() => lines('git-entered').length, poll).toBe(1)
    expect((await todo(key)).delivery_intent).toMatchObject({ step: 'rebasing', candidate: original })
    await kill(child)
    await pending
    await start()
    expect(await rpc('router.tick', { dryRun: true })).toMatchObject({ skipped: 'locked' })
    expect(head()).toBe(before)
    expect(lines('git-entered')).toEqual(['run'])
    writeFileSync(fixture('git-release'), '')
    await expect.poll(async () => (await view(key)).status, poll).toBe('done')
    await assertDelivered(key, before, worktree)
  }, 30_000)

  it('DUR_2e recovers an approved delivery without asking the instruction bot to deliver again', async () => {
    const child = await start({ TEST_DELIVERY_CRASH: 'before-applied', TEST_REVIEW_APPROVAL: '1' })
    const { key, before, worktree } = await preparedDelivery()
    await tick()
    expect((await view(key)).meta?.review_summary?.decisionNeeded).toBe(true)
    await rpc('ticket.instruct', { key, kind: 'approve' })
    expect(await child.closed).toEqual([null, 'SIGKILL'])
    const integrated = head()
    expect(integrated).not.toBe(before)
    expect((await view(key)).meta?.pending_instruction?.kind).toBe('approve')
    await start()
    await expect.poll(async () => (await view(key)).status, poll).toBe('done')
    await assertDelivered(key, before, worktree)
    expect(head()).toBe(integrated)
    await expect.poll(() => launches('instruction').length, poll).toBe(2)
    const [original, resumed] = launches('instruction')
    expect(resumed).toMatchObject({ id: original.id, session: original.session, prompt: expect.stringContaining('recovered the approved delivery with status done') })
    expect(original.id).toBe(launches('review')[0].id)
    expect(readFileSync(resumed.session, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line).message)).toContainEqual(
      expect.objectContaining({ role: 'toolResult', toolCallId: 'deliver', isError: false, content: [expect.objectContaining({ text: expect.stringContaining('"status":"done"') })] }))
    expect(lines('delivery-calls')).toHaveLength(1)
    await expect.poll(() => rpc<TicketChatListResult>('ticket.chat.list', { key }).then(result => result.messages), poll)
      .toContainEqual(expect.objectContaining({ authorKind: 'system', event: { kind: 'merged', target: `main@${integrated.slice(0, 7)}` } }))
  }, 30_000)

  it('DUR_2e resumes a legacy push checkpoint without contacting origin', async () => {
    const child = await start({ TEST_DELIVERY_CRASH: 'before-applied' })
    const remote = fixture('origin.git')
    git(root, 'init', '-q', '--bare', '-b', 'main', remote)
    git(checkout, 'remote', 'add', 'origin', remote)
    git(checkout, 'push', '-q', 'origin', 'main')
    const seed = head(remote)
    const { key, before, worktree } = await preparedDelivery()
    await tick().catch(() => {})
    expect(await child.closed).toEqual([null, 'SIGKILL'])
    const integrated = head()
    expect(head(remote)).toBe(seed)
    const interrupted = await todo(key)
    interrupted.delivery_intent!.push = true
    store().writeTodo(interrupted)
    expect((await todo(key)).delivery_intent?.push).toBe(false)
    writeFileSync(join(checkout, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch '${fixture('repush')}'\nexit 1\n`, { mode: 0o700 })
    await start()
    await expect.poll(async () => (await view(key)).status, poll).toBe('done')
    await assertDelivered(key, before, worktree)
    expect((await view(key)).meta?.pushed).toBe(false)
    expect(head()).toBe(integrated)
    expect(head(remote)).toBe(seed)
    expect(existsSync(fixture('repush'))).toBe(false)
  }, 30_000)

  it('DUR_2e recovers a direct delivery that has a managed worktree and no Router todo', async () => {
    const child = await start({ TEST_DELIVERY_CRASH: 'before-applied' })
    await rpc('router.drain')
    const { path, worktree_id } = await rpc<{ path: string; worktree_id: string }>('project.worktree.create', { project: 'app' })
    const { key } = create()
    writeFileSync(join(path, 'change.txt'), 'manually prepared\n')
    git(path, 'add', 'change.txt')
    git(path, 'commit', '-qm', 'feat: prepare direct delivery')
    await rpc('ticket.update', { key, worktree_id })
    await rpc('ticket.transition', { key, to: 'in_progress' })
    await rpc('ticket.transition', { key, to: 'in_review' })
    await rpc('ticket.deliver', { key: key.toLowerCase(), evidence_summary: 'Reviewed direct delivery' }).catch(() => {})
    expect(await child.closed).toEqual([null, 'SIGKILL'])
    const integrated = head()
    expect((await view(key)).meta?.todo_id).toBeNull()
    await start()
    await expect.poll(async () => (await view(key)).status, poll).toBe('done')
    await expect.poll(() => store().listManualDeliveries(), poll).toEqual([])
    expect((await view(key)).history.at(-1)?.reason).toBe('Reviewed direct delivery')
    expect((await view(key)).meta?.commit).toBe(integrated)
    expect(head()).toBe(integrated)
    expect(existsSync(path)).toBe(false)
  }, 30_000)

  it('DUR_2e retains and resumes a direct manual delivery deferred by CI and a new target', async () => {
    // BDC_3a: without a Router todo, listManualDeliveries is the only durable recovery entry point.
    await start()
    const { path, worktree_id } = await rpc<{ path: string; worktree_id: string }>('project.worktree.create', { project: 'app' })
    const command = `if [ -f integration-base.txt ] && [ ! -f '${fixture('manual-ci-done')}' ]; then printf 'ci-dirty\\n' >> change.txt; printf 'generated\\n' > generated.txt; touch '${fixture('manual-ci-started')}'; while [ ! -f '${fixture('manual-ci-release')}' ]; do sleep 0.05; done; touch '${fixture('manual-ci-done')}'; fi; git rev-parse HEAD >> '${fixture('manual-spec-runs')}'`
    const { key } = create([command])
    const specId = (await view(key)).spec_tests[0].id
    board(store => store.recordSpecResults(key, [{ id: specId, status: 'passed' }]), false)
    writeFileSync(join(path, 'change.txt'), 'manually prepared\n')
    git(path, 'add', 'change.txt')
    git(path, 'commit', '-qm', 'feat: prepare direct delivery')
    const original = head(path)
    await rpc('ticket.update', { key, worktree_id })
    await rpc('ticket.transition', { key, to: 'in_progress' })
    await rpc('ticket.transition', { key, to: 'in_review' })
    writeFileSync(join(checkout, 'integration-base.txt'), 'first target\n')
    git(checkout, 'add', 'integration-base.txt')
    git(checkout, 'commit', '-qm', 'chore: advance integration base')
    const first = rpc('ticket.deliver', { key, evidence_summary: 'Reviewed deferred direct delivery' })
    await expect.poll(() => existsSync(fixture('manual-ci-started')), poll).toBe(true)
    const tested = head(path)
    expect(tested).not.toBe(original)
    writeFileSync(join(checkout, 'target-late.txt'), 'target advanced during CI\n')
    git(checkout, 'add', 'target-late.txt')
    git(checkout, 'commit', '-qm', 'chore: advance target during verification')
    const before = head()
    writeFileSync(fixture('manual-ci-release'), '')
    await expect(first).rejects.toMatchObject({ data: { code: 'delivery_deferred' } })
    expect((await view(key)).status).toBe('in_review')
    expect(await store().listManualDeliveries()).toEqual([key])
    expect(store().readManualDelivery(key)).toMatchObject({ candidate: original, step: 'verified',
      input: { actor: 'local', evidence_summary: 'Reviewed deferred direct delivery' } })
    expect(head(path)).toBe(original)
    expect(git(path, 'status', '--porcelain', '-uall')).toBe('')
    expect(existsSync(join(path, 'generated.txt'))).toBe(false)

    // A direct delivery's worktree is a person's checkout: edits made after the deferral are reported, never discarded.
    writeFileSync(join(path, 'change.txt'), 'manually prepared\nlocal edit\n')
    writeFileSync(join(path, 'notes.txt'), 'keep me\n')
    await tick()
    expect(readFileSync(join(path, 'change.txt'), 'utf8')).toBe('manually prepared\nlocal edit\n')
    expect(readFileSync(join(path, 'notes.txt'), 'utf8')).toBe('keep me\n')
    expect(head(path)).toBe(original)
    expect(head()).toBe(before)
    expect((await view(key)).status).toBe('in_review')
    expect(await store().listManualDeliveries()).toEqual([key])
    await expect(rpc('ticket.deliver', { key })).rejects.toMatchObject({ data: { code: 'recovery_required' } })
    expect(readFileSync(join(path, 'change.txt'), 'utf8')).toBe('manually prepared\nlocal edit\n')
    expect(existsSync(join(path, 'notes.txt'))).toBe(true)
    git(path, 'checkout', '--', 'change.txt')
    rmSync(join(path, 'notes.txt'))

    await tick()
    expect((await view(key))).toMatchObject({ status: 'done', meta: { commit: head(), todo_id: null } })
    expect((await view(key)).history.at(-1)?.reason).toBe('Reviewed deferred direct delivery')
    expect((await view(key)).history.filter(entry => entry.to_status === 'done')).toHaveLength(1)
    expect(git(checkout, 'rev-list', '--count', `${before}..HEAD`)).toBe('1')
    expect(lines('manual-spec-runs')).toEqual([tested, head()])
    expect(existsSync(path)).toBe(false)
    expect(await store().listManualDeliveries()).toEqual([])
  }, 30_000)

  it.each(['pass', 'fail', 'blocked'])('DUR_2d/2f reconciles a hard stop during the rebased gate with outcome %s', async outcome => {
    const child = await start()
    const { key, before, original, worktree } = await preparedDelivery(`git rev-parse HEAD >> '${fixture('spec-runs')}';
      if [ -f upstream.txt ]; then touch '${fixture('rebased')}';
        while [ ! -f '${fixture('release')}' ]; do sleep 0.05; done;
        test ! -f '${fixture('fail')}'; fi`)
    const pending = tick().catch(() => {})
    await expect.poll(() => existsSync(fixture('rebased')), poll).toBe(true)
    const rebased = head(worktree)
    expect((await todo(key)).delivery_intent).toMatchObject({ step: 'rebased', rebased, target_before: before })
    expect(head()).toBe(before)
    await kill(child)
    await pending
    if (outcome === 'blocked') board(store => store.block(key, 'Hold this delivery'), false)
    if (outcome === 'fail') writeFileSync(fixture('fail'), '')
    writeFileSync(fixture('release'), '')
    await start()
    if (outcome === 'pass') {
      await expect.poll(async () => (await view(key)).status, poll).toBe('done')
      await assertDelivered(key, before, worktree)
    } else if (outcome === 'fail') {
      await expect.poll(async () => (await view(key)).meta?.last_failure?.code, poll).toBe('integration_ci_failed')
      expect(head()).toBe(before)
      expect((await view(key)).status).toBe('in_progress')
      expect((await view(key)).meta?.ci_runs?.at(-1)).toMatchObject({ phase: 'integration', items: [{ source: 'ticket', status: 'failed' }] })
      await expect.poll(async () => (await todo(key)).status, poll).toBe('awaiting_bot')
      expect(head(worktree)).toBe(original)
    } else {
      await expect.poll(() => store().listSlots(), poll).toEqual([])
      await expect.poll(async () => (await todo(key)), poll).toMatchObject({ status: 'blocked', blocked_reason: 'Hold this delivery' })
      expect((await todo(key)).delivery_intent).toBeUndefined()
      expect((await view(key)).meta?.worker_rounds ?? 0).toBe(0)
      expect(head()).toBe(before)
    }
    expect(lines('spec-runs')).toEqual(outcome === 'blocked' ? [rebased] : [rebased, rebased])
  }, 30_000)

  it.each([
    ['review', 'drain/resume'], ['instruction', 'drain/resume'], ['acceptance', 'drain/resume'], ['integration', 'drain/resume'],
    ['review', 'drain/restart'], ['instruction', 'SIGTERM/restart'],
  ])('DUR_2d resumes %s after %s', async (phase, recovery) => {
    const child = await start({ TEST_HOLD: phase })
    const wait = `touch '${fixture('gate')}'; while [ ! -f '${fixture('release')}' ]; do sleep 0.05; done`
    const isInstruction = phase === 'instruction'
    const isPiStage = phase === 'review' || isInstruction
    let key: string
    if (isInstruction) {
      // The startup tick must have ended: a todo ticket created during it is dispatched before its instruction arrives.
      await waitForRouterIdle()
      key = create().key
      await rpc('ticket.instruct', { key, kind: 'follow_up', text: 'Explain the checks' })
    } else {
      key = phase === 'integration' ? (await preparedDelivery(`if [ -f upstream.txt ]; then ${wait}; fi`)).key : await candidate()
      if (phase === 'acceptance') await rpc('ticket.update', { key, acceptance: { mode: 'cli-render', command: `${wait}; echo verified`, expect_output: ['verified'] } })
      if (phase === 'review') await tick()
    }
    const pending = isInstruction ? undefined : tick()
    const instructionId = isInstruction ? (await view(key)).meta!.pending_instruction!.id : undefined
    let runId: string | undefined
    if (isPiStage) {
      await expect.poll(() => launches(phase).length, poll).toBe(1)
      runId = launches(phase)[0].runId
      await expect.poll(async () => (await registry().read(workspace, runId!))?.session.id, poll).toBe(launches(phase)[0].id)
    } else await expect.poll(() => existsSync(fixture('gate')), poll).toBe(true)

    if (isInstruction) {
      // No Worker ran: the ticket stays with the instruction Bot and holds no slot.
      expect(store().listSlots()).toEqual([])
    } else {
      // Automated stages run under in_progress until a human decision is needed.
      expect(await rpc('ticket.get', { key })).toMatchObject({ status: 'in_progress' })
      expect(await rpc('ticket.list', { status: ['in_review'] })).toEqual([])
    }
    // Independent Bot Harness spec, section 9: ticket Bot exposes typing only while active.
    const discussion = await rpc<TicketChatListResult>('ticket.chat.list', { key })
    expect(discussion.messages).not.toContainEqual(expect.objectContaining({ event: expect.objectContaining({ kind: 'stage' }) }))
    expect(discussion.activeRuns).toEqual(isPiStage ? [expect.objectContaining({ botId: 'ticket-bot', status: 'typing' })] : [])

    if (recovery.startsWith('drain/')) {
      expect(await rpc('router.drain')).toMatchObject({ draining: true, active: 0, paused: isPiStage ? 0 : 1 })
      await pending
      expect(await rpc('router.status')).toMatchObject({ active: 0 })
      expect((await rpc<TicketChatListResult>('ticket.chat.list', { key })).activeRuns).toEqual([])
    }
    if (recovery.endsWith('/restart')) {
      child.kill('SIGTERM')
      expect(await child.closed).toEqual([0, null])
    }
    expect((await view(key)).meta?.last_failure).toBeUndefined()
    expect((await view(key)).meta?.review_summary?.decisionNeeded).not.toBe(true)
    if (isInstruction) expect((await view(key)).meta?.pending_instruction?.id).toBe(instructionId)

    const previous = runId && await registry().read(workspace, runId)
    if (isPiStage) expect(previous).toMatchObject({ state: 'interrupted', run_id: runId })
    const originalEvidence = previous ? [previous.result_file].map(path => ({ path, text: readFileSync(path, 'utf8') })) : []
    writeFileSync(fixture('release'), '')
    if (recovery === 'drain/resume') await rpc('router.resume')
    else await start({ TEST_HOLD: phase })

    let resumedResult: string | undefined
    if (runId) {
      await expect.poll(() => launches(phase).length, poll).toBe(2)
      const [first, resumed] = launches(phase)
      expect(resumed).toMatchObject({ continued: true, id: first.id, session: first.session })
      expect(resumed.prompt).toContain('Continue the interrupted ticket turn')
      expect(readFileSync(first.session, 'utf8')).toContain('"toolCallId":"unfinished"')
      const record = (await registry().read(workspace, runId))!
      expect(record.result_file).toMatch(/result-r1\.json$/)
      await expect.poll(async () => (await registry().read(workspace, runId))?.session.id, poll).toBe(first.id)
      resumedResult = record.result_file
      writeFileSync(fixture(`${phase}-release`), '')
    }
    if (isInstruction) {
      await expect.poll(async () => (await view(key)).meta?.pending_instruction, poll).toBeUndefined()
      expect((await rpc<TicketChatListResult>('ticket.chat.list', { key })).messages.filter(message => message.authorKind !== 'system'))
        .toMatchObject([{ authorKind: 'user' }, { authorKind: 'bot', text: 'Stage completed' }])
    } else {
      await expect.poll(async () => { await tick(); return (await view(key)).status }, poll).toBe('done')
      expect((await view(key)).meta?.review_summary).toMatchObject({ decisionNeeded: false, reason: 'Fixture verdict' })
    }
    if (runId && resumedResult) {
      expect(JSON.parse(readFileSync(resumedResult, 'utf8'))).toMatchObject({ cancelled: false, exit_code: 0 })
      if (isInstruction) expect(await registry().read(workspace, runId)).toBeUndefined()
      else await expect.poll(() => registry().read(workspace, runId), poll).toBeUndefined()
      // The native session holds the whole turn: the interrupted tool call, its repair and the resumed answer.
      const saved = readFileSync(launches(phase)[0].session, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line).message)
      expect(saved).toContainEqual(expect.objectContaining({ role: 'toolResult', toolCallId: 'unfinished' }))
      expect(saved.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Stage completed' }] })
    }
    for (const { path, text } of originalEvidence) expect(readFileSync(path, 'utf8')).toBe(text)
    expect((await view(key)).meta?.worker_rounds ?? 0).toBe(0)
  }, 30_000)
})
