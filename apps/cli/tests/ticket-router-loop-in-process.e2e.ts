/**
 * Formal Spec Tests for the Wave 3 closed loop: Ticket -> Router Loop -> Worker -> delivery.
 * Source: Wave 3 ticket router closed-loop spec and its spec tests baseline
 *
 * Scheduling is in `ticket-router-scheduling.e2e.ts`, the gates are in `ticket-router-gates.e2e.ts` and
 * the loop across real process boundaries is in `ticket-router-loop.e2e.ts`.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { createLoopSandbox, git, sampleMp4, sharedScenario, tinyPng, TODO_ID_RE, type TicketJson } from './ticket-router-fixture.e2e.ts'
import { WORKTREE_METADATA_DIR } from '../../daemon/lib/core/storage/legacy-state.mts'
import { verifyAcceptanceArtifact } from '../src/router/acceptance.mts'
import { defineSpecSuite, example, feature, property, rule } from './spec-test-suite.ts'

const transitions = (ticket: TicketJson) =>
  ticket.history.filter(entry => entry.action === 'transition').map(entry => `${entry.from_status}->${entry.to_status}`)
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n')
const sha256File = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

function parsePng(file: string) {
  const buffer = readFileSync(file)
  const signature = buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
  const idat: Buffer[] = []
  for (let offset = 8; offset + 8 <= buffer.length;) {
    const length = buffer.readUInt32BE(offset)
    if (buffer.toString('ascii', offset + 4, offset + 8) === 'IDAT') idat.push(buffer.subarray(offset + 8, offset + 8 + length))
    offset += length + 12
  }
  return { signature, ihdr: buffer.toString('ascii', 12, 16) === 'IHDR', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20),
    bytes: buffer.length, distinctBytes: new Set(inflateSync(Buffer.concat(idat))).size, sha256: sha256File(file) }
}

describe('a delivery to the local default branch', () => {
  // One ticket, observed at pickup, at its verified candidate and after delivery.
  const scenario = sharedScenario({}, async s => {
    const wsStatus = () => git(s.ws, 'status', '--porcelain', '-uall').split('\n').filter(Boolean).map(line => line.slice(3)).sort()
    const repositories = () => ({ workspace: wsStatus(), checkout: git(s.checkout, 'status', '--porcelain', '-uall') })
    // The daemon registered the project's Bot on start. Commit it so that the baseline is a clean workspace.
    git(s.ws, 'add', '-A')
    git(s.ws, 'commit', '-q', '-m', 'chore: register this host')
    s.setMode('screenshot')
    const seed = s.originMain()
    const before = repositories()
    await s.create('Add a delivery note', '--status', 'todo')
    await s.tick()
    const todoId = (await s.show('WY-1')).meta?.todo_id ?? ''
    const runtimeFiles = [join(s.todosDir, `${todoId}.json`), join(s.slotsDir, `${todoId}.json`), join(s.worktreesDir, todoId)]
    const pickup = { ...repositories(), missing: runtimeFiles.filter(path => !existsSync(path)) }

    await s.tickUntil(s.candidateReady('WY-1'))
    const candidate = { ticket: await s.show('WY-1'), todo: s.runtimeTodo(todoId), head: git(join(s.worktreesDir, todoId), 'rev-parse', 'HEAD'),
      refusal: (await s.ticket('deliver', 'WY-1')).stderr }

    await s.tickUntil(s.statusIs('WY-1', 'done'))
    return { seed, before, todoId, pickup, candidate, delivered: { ...repositories(), ticket: await s.show('WY-1') } }
  })

  defineSpecSuite('ticket router local delivery', [
    feature('vcs_and_state_separation', [
      rule('SEP_1', 'Tickets persist exclusively in version-controlled <workspaceRoot>/tickets/ while runtime todos, slots, worktrees, and evidence live strictly under <stateRoot>/', [
        example('SEP_1a', 'Picking up and executing a ticket writes only <KEY>.json in <workspaceRoot>/tickets/ and leaves zero runtime todo, slot, worktree, or evidence files in workspace or project git status'),
      ]),
      rule('SEP_2', 'Ticket delivery metadata stores portable state:// URIs and commit/todo anchors without leaking host absolute paths', [
        property('SEP_2a', 'Delivered <KEY>.json records the candidate, todo and verified evidence with portable references and accurate integration metadata'),
      ]),
    ]),
    feature('worker_pi_astra_worktree_execution', [
      rule('WRK_2', 'Worker completion keeps the ticket in progress while its verified candidate awaits automated review', [
        example('WRK_2a', 'Clean worker exit with a valid worktree commit moves the runtime todo to ready and records meta.candidate_commit while the ticket stays in progress'),
      ]),
    ]),
  ], {
    verify_SEP_1a(_d, tag) {
      const { s, before, todoId, pickup, delivered } = scenario()
      expect(before, tag).toEqual({ workspace: [], checkout: '' })
      expect(todoId, tag).toMatch(TODO_ID_RE)
      // The board writes ticket files only; sequences and prefixes derive from them (workspace decision 2026-12-08).
      expect(pickup, tag).toEqual({ workspace: ['tickets/WY-1.json'], checkout: '', missing: [] })
      expect(delivered, tag).toMatchObject({ workspace: ['tickets/WY-1.json'], checkout: '' })
      expect(readdirSync(join(s.stateRoot, 'evidence', 'WY-1', todoId)).length, tag).toBeGreaterThan(0)
      for (const dir of ['todos', 'router', 'worktrees', 'evidence']) expect(existsSync(join(s.ws, dir)), `${tag} (${dir})`).toBe(false)
    },

    async verify_SEP_2a(_d, tag) {
      const { s, seed } = scenario()
      const raw = readFileSync(s.ticketFile('WY-1'), 'utf8')
      expect(raw, tag).not.toMatch(/\/Users\/|[A-Za-z]:\\Users\\/i)
      expect(raw, tag).not.toContain(s.tmp)
      expect(raw, tag).not.toContain(s.stateRoot)
      const meta = (JSON.parse(raw) as TicketJson).meta
      expect(meta?.commit, tag).toMatch(/^[0-9a-f]{40}$/)
      expect(meta?.todo_id, tag).toMatch(TODO_ID_RE)
      expect(meta?.merged_branch, tag).toBe('main')
      expect(meta?.remote_ref, tag).toBeNull()
      expect(meta?.merged_at, tag).toEqual(expect.any(String))
      expect(meta?.pushed, tag).toBe(false)
      const todo = s.runtimeTodo(meta!.todo_id!)
      expect(todo.status, tag).toBe('done')
      expect(todo.merged_commit, tag).toBe(meta?.commit)
      expect(todo.worktree_path, tag).toBeNull()
      expect(git(s.checkout, 'rev-parse', 'HEAD'), tag).toBe(meta?.commit)
      expect(git(s.checkout, 'branch', '--list', `wrenyard/${todo.id}`), tag).toBe('')
      expect((await s.ticket('show', 'WY-1')).stdout, tag).toContain(`Worktree: None    Branch: ${todo.branch}`)
      expect(meta?.commit, tag).toBe(meta?.candidate_commit)
      expect(meta?.commit, tag).not.toBe(seed)
      expect(s.originMain(), tag).toBe(seed)
      expect(s.slotCount(), tag).toBe(0)
      expect(meta?.acceptance_evidence.length, tag).toBeGreaterThanOrEqual(1)
      expect(meta?.acceptance_evidence[0]?.uri, tag).toMatch(new RegExp(`^state://evidence/WY-1/${meta?.todo_id}/`))
      expect(meta?.acceptance_evidence[0]?.sha256, tag).toMatch(/^[0-9a-f]{64}$/)
    },

    async verify_WRK_2a(_d, tag) {
      const { s, candidate: { ticket, todo, head, refusal }, delivered } = scenario()
      expect(ticket.meta?.candidate_commit, tag).toBe(head)
      expect(ticket.meta?.pushed, tag).toBe(false)
      expect(todo.status, tag).toBe('ready')
      expect(todo.candidate_commit, tag).toBe(ticket.meta?.candidate_commit)
      expect(transitions(ticket), tag).toEqual(['todo->in_progress'])
      // A managed candidate delivers only through the Router: the ticket Bot approves it and the next ticks deliver without a review stop.
      expect(refusal, tag).toContain('delivery_gate_unmet')
      expect(delivered.ticket.status, tag).toBe('done')
      expect(delivered.ticket.history.some(entry => entry.to_status === 'in_review'), tag).toBe(false)

      const manual = await s.create('Manual review item', '--status', 'todo')
      await s.ticketJson('transition', manual.key, 'in_progress')
      const aliased = await s.ticket('transition', manual.key, 'awaiting_acceptance')
      expect(aliased.code, tag).toBe(1)
      expect((await s.show(manual.key)).status, tag).toBe('in_progress')
    },
  })
})

describe('two parallel deliveries to the local branch', () => {
  // The second ticket to arrive finds that main moved.
  const scenario = sharedScenario({}, async s => {
    const seed = s.originMain()
    const created: TicketJson[] = []
    for (const key of ['WY-1', 'WY-2']) {
      created.push(await s.create(`Parallel delivery ${key}`, '--deliver-to', 'main', '--spec-test', `loop::rebase::counted run::echo run >> ${join(s.ctl, `count-${key}`)}`))
    }
    await s.tickUntil(async () => (await s.show('WY-1')).status === 'done' && (await s.show('WY-2')).status === 'done')
    const tickets = [await s.show('WY-1'), await s.show('WY-2')]
    const head = git(s.checkout, 'rev-parse', 'main')
    return { seed, created, tickets, ticket: tickets.find(entry => entry.meta?.commit === head)! }
  })

  defineSpecSuite('ticket router parallel delivery', [
    feature('mvp_closed_loop_smoke', [
      rule('SMK_1', 'End-to-end 1-2 line change flows automatically from creation in todo to router pickup, worker, review and delivery', [
        example('SMK_1a', 'A 2-line change ticket completes the full closed loop against a real local git project and bare origin.git with history todo->in_progress->done'),
      ]),
    ]),
    feature('visual_acceptance_and_mainline_delivery_gates', [
      rule('ACC_2', 'Executable spec tests must pass on the final HEAD before merge', [
        example('ACC_2b', 'When main advances concurrently across parallel workers, serial integration runs spec_tests once on each final SHA before ff-merge'),
      ]),
      rule('ACC_3', 'Verified tickets integrate into the project default branch.', [
        example('ACC_3b', 'Successful delivery fast-forwards main, leaves origin unchanged, removes worktree and branch, and transitions ticket to done with complete meta'),
      ]),
    ]),
    feature('ticket_delivery_target', [
      rule('DLV_1', 'Execution tickets deliver to the project default branch.', [
        example('DLV_1b', 'An explicit local target integrates and reclaims the worktree without updating origin'),
      ]),
    ]),
  ], {
    verify_SMK_1a(_d, tag) {
      const { s, created, ticket } = scenario()
      for (const entry of created) expect(entry, tag).toMatchObject({ status: 'todo', delivery_target: { branch: 'main', push: false }, labels: [] })
      expect(ticket.status, tag).toBe('done')
      expect(ticket.resolution, tag).toBe('done')
      expect(transitions(ticket), tag).toEqual(['todo->in_progress', 'in_progress->done'])
      const numstat = git(s.checkout, 'diff', '--numstat', 'refs/heads/main~1', 'refs/heads/main').split('\n').filter(Boolean)
      const changed = numstat.reduce((sum, line) => sum + Number(line.split('\t')[0]) + Number(line.split('\t')[1]), 0)
      expect(changed, tag).toBe(2)
      expect(ticket.meta?.commit, tag).toBe(git(s.checkout, 'rev-parse', 'main'))
      const todoId = ticket.meta?.todo_id ?? ''
      expect(todoId, tag).toMatch(TODO_ID_RE)
      expect(s.runtimeTodo(todoId).status, tag).toBe('done')
      expect(ticket.meta?.acceptance_evidence, tag).toEqual([])
    },

    verify_ACC_2b(_d, tag) {
      const { s, seed, tickets } = scenario()
      const commits = git(s.checkout, 'rev-list', '--reverse', 'refs/heads/main').split('\n')
      expect(commits.length, tag).toBe(3)
      expect(commits[0], tag).toBe(seed)
      expect(git(s.checkout, 'rev-list', '--merges', 'refs/heads/main'), tag).toBe('')
      const first = tickets.find(entry => entry.meta?.commit === commits[1])
      const second = tickets.find(entry => entry.meta?.commit === commits[2])
      expect(first && second, tag).toBeTruthy()
      const runs = (key: string) => lines(join(s.ctl, `count-${key}`)).length
      expect(runs(first?.key ?? ''), tag).toBe(1)
      expect(runs(second?.key ?? ''), tag).toBe(1)
      expect(first?.meta?.commit, tag).toBe(first?.meta?.candidate_commit)
      expect(second?.meta?.commit, tag).not.toBe(second?.meta?.candidate_commit)
      expect(git(s.checkout, 'rev-parse', `${commits[2]}^`), tag).toBe(commits[1])
    },

    verify_ACC_3b(_d, tag) {
      const { s, ticket } = scenario()
      const meta = ticket.meta
      const todoId = meta?.todo_id ?? ''
      expect(ticket.resolution, tag).toBe('done')
      expect(git(s.checkout, 'rev-parse', 'HEAD'), tag).toBe(meta?.commit)
      expect(git(s.checkout, 'rev-parse', 'HEAD^'), tag).not.toBe('')
      expect(existsSync(join(s.worktreesDir, todoId)), tag).toBe(false)
      expect(existsSync(join(s.worktreesDir, WORKTREE_METADATA_DIR, `${todoId}.json`)), tag).toBe(false)
      expect(git(s.checkout, 'branch', '--list', `wrenyard/${todoId}`), tag).toBe('')
      expect(s.slotCount(), tag).toBe(0)
      expect(s.runtimeTodo(todoId).status, tag).toBe('done')
      expect(meta?.merged_branch, tag).toBe('main')
      expect(meta?.remote_ref, tag).toBeNull()
      expect(meta?.pushed, tag).toBe(false)
      expect(meta?.merged_at, tag).toBeTruthy()
      expect(meta?.attempts, tag).toBeGreaterThanOrEqual(1)
      expect(meta?.candidate_commit, tag).toMatch(/^[0-9a-f]{40}$/)
      expect(meta?.acceptance_evidence, tag).toEqual([])
    },

    verify_DLV_1b(_d, tag) {
      const { s, seed, ticket: { meta } } = scenario()
      expect(meta, tag).toMatchObject({ merged_branch: 'main', remote_ref: null, pushed: false })
      expect(s.originMain(), tag).toBe(seed)
      expect(meta!.commit, tag).not.toBe(seed)
      expect(git(s.checkout, 'rev-parse', 'main'), tag).toBe(meta!.commit)
      expect(s.worktreeDirs(), tag).toEqual([])
      expect(git(s.checkout, 'branch', '--list', meta!.branch!), tag).toBe('')
    },
  })
})

describe('a delivery in a project without a remote', () => {
  // The target advances while the Worker runs, so the candidate is rebased before it is merged.
  const scenario = sharedScenario({ defaultBranch: 'rsi' }, async s => {
    const seed = git(s.origin, 'rev-parse', 'rsi')
    const runs = join(s.ctl, 'tested-commits')
    git(s.checkout, 'remote', 'remove', 'origin')
    const { key } = await s.create('Integrate locally', '--status', 'todo', '--spec-test', `loop::merge::record head::git rev-parse HEAD >> ${runs}`)
    await s.tick()
    git(s.checkout, 'commit', '-q', '--allow-empty', '-m', 'chore: advance local branch')
    const base = git(s.checkout, 'rev-parse', 'HEAD')
    await s.tickUntil(s.statusIs(key, 'done'))
    return { seed, base, tested: lines(runs), meta: (await s.show(key)).meta! }
  })

  defineSpecSuite('ticket router local branch', [
    feature('visual_acceptance_and_mainline_delivery_gates', [
      rule('ACC_3', 'Verified tickets integrate into the project default branch.', [
        example('ACC_3c', 'Local merge rebases onto the current default branch, verifies the new head and cleans up without contacting a remote'),
      ]),
    ]),
    feature('ticket_delivery_target', [
      rule('DLV_1', 'Execution tickets deliver to the project default branch.', [
        example('DLV_1a', 'The configured local rsi branch receives the candidate and the worktree is reclaimed'),
      ]),
    ]),
  ], {
    verify_ACC_3c(_d, tag) {
      const { s, seed, base, tested, meta } = scenario()
      expect(meta, tag).toMatchObject({ merged_branch: 'rsi', pushed: false, remote_ref: null })
      expect(git(s.checkout, 'rev-parse', 'HEAD'), tag).toBe(meta.commit)
      expect(git(s.checkout, 'rev-parse', 'HEAD^'), tag).toBe(base)
      expect(meta.commit, tag).not.toBe(meta.candidate_commit)
      expect(tested, tag).toEqual([meta.commit])
      expect(git(s.origin, 'rev-parse', 'rsi'), tag).toBe(seed)
      expect(s.worktreeDirs(), tag).toEqual([])
      expect(git(s.checkout, 'branch', '--list', meta.branch!), tag).toBe('')
      expect(s.slotCount(), tag).toBe(0)
    },

    verify_DLV_1a(_d, tag) {
      const { s, seed, meta } = scenario()
      expect(meta, tag).toMatchObject({ merged_branch: 'rsi', remote_ref: null, pushed: false })
      expect(git(s.checkout, 'rev-parse', 'rsi'), tag).toBe(meta.commit)
      expect(git(s.checkout, 'rev-parse', 'rsi~2'), tag).toBe(seed)
      expect(git(s.origin, 'rev-parse', 'rsi'), tag).toBe(seed)
      expect(s.worktreeDirs(), tag).toEqual([])
      expect(git(s.checkout, 'branch', '--list', meta.branch!), tag).toBe('')
    },
  })
})

describe('acceptance evidence', () => {
  const scenario = sharedScenario({}, async s => {
    const seed = s.originMain()
    const specRuns = join(s.ctl, 'spec-runs')
    const captures = join(s.ctl, 'captures')
    const counts = () => ({ specRuns: existsSync(specRuns) ? readFileSync(specRuns, 'utf8') : null, captures: readFileSync(captures, 'utf8') })
    await s.create('Render terminal evidence', '--status', 'todo', '--spec-test', `loop::review::count::echo run >> ${specRuns}`,
      '--acceptance-mode', 'cli-render', '--acceptance-cmd', `echo capture >> ${captures}; printf 'ACCEPTANCE-RENDER-OK\\nsecond line\\n'`,
      '--expect-output', 'ACCEPTANCE-RENDER-OK')
    await s.tickUntil(s.candidateReady('WY-1'))
    const ticket = await s.show('WY-1')
    const held = { ticket, todo: s.runtimeTodo(ticket.meta!.todo_id!), slots: s.slotCount(), originMain: s.originMain(), ...counts() }
    await s.tickUntil(s.statusIs('WY-1', 'done'))
    const delivered = { ticket: await s.show('WY-1'), ...counts() }

    const video = sampleMp4()
    const script = join(s.tmp, 'make-video.mjs')
    writeFileSync(join(s.tmp, 'sample.mp4'), video)
    writeFileSync(script, `import { copyFileSync } from 'node:fs'\nimport { join } from 'node:path'\ncopyFileSync(${JSON.stringify(join(s.tmp, 'sample.mp4'))}, join(process.env.WRENYARD_EVIDENCE_DIR, 'acceptance.mp4'))\n`)
    await s.create('Record video evidence', '--status', 'todo', '--acceptance-mode', 'custom', '--acceptance-cmd', `node ${script}`)
    await s.tickUntil(s.statusIs('WY-2', 'done'))
    return { seed, held, delivered, video, recorded: await s.show('WY-2') }
  })

  defineSpecSuite('ticket router acceptance', [
    feature('visual_acceptance_and_mainline_delivery_gates', [
      rule('ACC_1', 'Delivery verifies every supplied artifact and accepts omitted evidence once the ticket passes its review gates', [
        example('ACC_1b', 'Worker screenshot and custom video capture produce verified media'),
      ]),
      rule('ACC_3', 'Verified tickets integrate into the project default branch.', [
        example('ACC_3a', 'An unchanged candidate reuses acceptance evidence and runs its spec once before merge.'),
      ]),
    ]),
  ], {
    async verify_ACC_1b(_d, tag) {
      const { s, delivered, recorded, video } = scenario()
      const shot = delivered.ticket.meta?.acceptance_evidence.find(entry => entry.kind === 'screenshot')
      expect(shot, tag).toBeDefined()
      const png = parsePng(s.statePath(shot?.uri ?? ''))
      expect(png.signature && png.ihdr, tag).toBe(true)
      expect(png.width, tag).toBeGreaterThanOrEqual(1200)
      expect(png.height, tag).toBeGreaterThanOrEqual(360)
      expect(png.bytes, tag).toBeGreaterThanOrEqual(1024)
      expect(png.distinctBytes, tag).toBeGreaterThan(2)
      expect(shot?.sha256, tag).toBe(png.sha256)
      expect(shot?.width, tag).toBe(png.width)
      expect(shot?.height, tag).toBe(png.height)

      const clip = recorded.meta?.acceptance_evidence.find(entry => entry.kind === 'video')
      expect(clip, tag).toBeDefined()
      expect(clip?.sha256, tag).toBe(createHash('sha256').update(video).digest('hex'))
      const evidence = `state://evidence/${recorded.key}/${recorded.meta!.todo_id}`
      expect(clip?.uri, tag).toBe(`${evidence}/attempt-1-round-0/acceptance.mp4`)
      expect(sha256File(s.statePath(`${evidence}/current/acceptance.mp4`)), tag).toBe(clip?.sha256)

      const clipFile = s.statePath(clip?.uri ?? '')
      const verified = await verifyAcceptanceArtifact(clipFile, join(clipFile, '..'))
      expect(verified.kind, tag).toBe('video')
      expect(verified.sha256, tag).toBe(sha256File(clipFile))
      const stub = join(clipFile, '..', 'stub.png')
      writeFileSync(stub, tinyPng())
      expect(await verifyAcceptanceArtifact(stub, join(clipFile, '..')), tag).toMatchObject({ kind: 'screenshot', width: 1, height: 1, bytes: tinyPng().length })
      const corrupt = join(clipFile, '..', 'corrupt.png')
      writeFileSync(corrupt, Buffer.from('not-a-valid-png'))
      await expect(verifyAcceptanceArtifact(corrupt, join(clipFile, '..')), tag).rejects.toMatchObject({ code: 'invalid_acceptance_evidence' })
    },

    verify_ACC_3a(_d, tag) {
      const { s, seed, held, delivered } = scenario()
      expect(held.todo.verified_commit, tag).toBe(held.ticket.meta?.candidate_commit)
      expect(held.ticket.meta?.candidate_commit, tag).toMatch(/^[0-9a-f]{40}$/)
      expect(held.slots, tag).toBe(0)
      expect(held, tag).toMatchObject({ specRuns: null, captures: 'capture\n', originMain: seed })
      expect(held.ticket.status, tag).toBe('in_progress')
      expect(held.ticket.meta?.pushed, tag).toBe(false)

      expect(delivered, tag).toMatchObject({ ticket: { status: 'done' }, specRuns: 'run\n', captures: 'capture\n' })
      expect(s.originMain(), tag).toBe(seed)
    },
  })
})

defineSpecSuite('ticket router closed loop', [
  feature('visual_acceptance_and_mainline_delivery_gates', [
    rule('ACC_3', 'Verified tickets integrate into the project default branch.', [
      example('ACC_3d', 'Delivery rejects replaced acceptance evidence before local integration'),
    ]),
  ]),
  feature('ticket_delivery_target', [
    rule('DLV_1', 'Execution tickets deliver to the project default branch.', [
      example('DLV_1c', 'Legacy project auto-push settings have no effect on default delivery'),
    ]),
  ]),
  feature('mvp_closed_loop_smoke', [
    rule('SMK_1', 'End-to-end 1-2 line change flows automatically from creation in todo to router pickup, worker, review and delivery', [
      example('SMK_1b', 'When a gate fails, the worktree and todo_id are preserved so rework in place can deliver to done'),
    ]),
  ]),
], {
  async verify_ACC_3d(_d, tag) {
    const s = await createLoopSandbox()
    const seed = s.originMain()
    s.setMode('screenshot')
    const { key } = await s.create('Review verified evidence')
    await s.tickUntil(s.candidateReady(key))
    const id = (await s.show(key)).meta!.todo_id!
    writeFileSync(join(s.stateRoot, 'evidence', key, id, 'attempt-1-round-0', 'product.png'), sampleMp4())
    await s.tickUntil(s.gateFailed(key))
    const rejected = await s.show(key)
    expect(rejected.status, tag).toBe('in_progress')
    expect(rejected.meta?.last_failure?.code, tag).toBe('invalid_acceptance_evidence')
    expect(git(s.checkout, 'rev-parse', 'HEAD'), tag).toBe(seed)
    expect(s.originMain(), tag).toBe(seed)
    expect(s.worktreeDirs(), tag).toEqual([id])
  },

  async verify_DLV_1c(_d, tag) {
    const s = await createLoopSandbox({ autoPush: true })
    const seed = s.originMain()
    const { key } = await s.create('Publish to the project default', '--status', 'todo')
    await s.tickUntil(s.statusIs(key, 'done'))
    const ticket = await s.show(key)
    expect(ticket, tag).toMatchObject({ delivery_target: { branch: 'main', push: false, isDefault: true }, meta: { pushed: false, worktree_id: null } })
    expect(ticket, tag).not.toHaveProperty('deliver_to')
    expect(git(s.checkout, 'rev-parse', 'main'), tag).toBe(ticket.meta!.commit)
    expect(s.originMain(), tag).toBe(seed)
  },

  async verify_SMK_1b(_d, tag) {
    const s = await createLoopSandbox()
    const flag = join(s.tmp, 'acceptance-flag.txt')
    writeFileSync(flag, 'NOT YET\n')
    await s.create('Rework after failed acceptance', '--acceptance-mode', 'cli-render',
      '--acceptance-cmd', `cat ${flag}`, '--expect-output', 'READY')
    await s.tickUntil(s.gateFailed('WY-1'))
    const failed = await s.show('WY-1')
    const todoId = failed.meta?.todo_id ?? ''
    expect(failed.meta?.last_failure?.code, tag).toBe('acceptance_failed')
    expect(existsSync(join(s.worktreesDir, todoId)), tag).toBe(true)
    expect(s.runtimeTodo(todoId).status, tag).toBe('awaiting_bot')
    expect(s.slotCount(), tag).toBe(0)

    writeFileSync(flag, 'READY\n')
    // A failed ticket waits in progress; sending it back to todo keeps its worktree and redispatches in place.
    await s.ticketJson('transition', 'WY-1', 'todo', '--actor', 'human', '--reason', 'Acceptance environment repaired')
    await s.tickUntil(s.statusIs('WY-1', 'done'))
    const done = await s.show('WY-1')
    expect(done.meta?.todo_id, tag).toBe(todoId)
    expect(done.meta?.attempts, tag).toBeGreaterThanOrEqual(2)
    expect(done.meta?.pushed, tag).toBe(false)
    expect(git(s.checkout, 'rev-parse', 'main'), tag).toBe(done.meta?.commit)
    expect(existsSync(join(s.worktreesDir, todoId)), tag).toBe(false)
    expect(statSync(join(s.todosDir, `${todoId}.json`)).isFile(), tag).toBe(true)
  },
})
