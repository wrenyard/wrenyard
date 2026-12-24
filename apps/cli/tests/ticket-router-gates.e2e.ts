/**
 * Formal Spec Tests for the gates between a Worker and the mainline: launch context, handoff checks,
 * spec tests, supplied evidence and the dispositions a reviewer can give.
 * Source: Wave 3 ticket router closed-loop spec and its spec tests baseline
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as paths from '@wrenyard/paths'
import { describe, expect, it, vi } from 'vitest'
import { createLoopSandbox, git, NOREPLY_RE, sampleMp4, sharedScenario, TODO_ID_RE,
  type RuntimeTodo, type TicketJson, type WorkerMode } from './ticket-router-fixture.e2e.ts'
import { listAllManagedWorktreePaths } from '../../daemon/lib/core/project/manager.mts'
import { WORKTREE_METADATA_DIR } from '../../daemon/lib/core/storage/legacy-state.mts'
import { reviewIntentHash } from '../../daemon/lib/core/ticket/intent-tree.mts'
import { TicketBoard } from '../../daemon/lib/core/ticket/store.mts'
import { defineSpecSuite, example, feature, rule } from './spec-test-suite.ts'

describe('a running worker', () => {
  const PROSE = 'UNIQUE-DESCRIPTION-PROSE-7731 should never be copied into runtime state'
  // An older Worker can leave this variable in the environment the daemon starts from.
  const scenario = sharedScenario({}, async s => {
    vi.stubEnv('WRENYARD_INSTRUCTION_DIRS', JSON.stringify(['legacy-directory']))
    mkdirSync(join(s.ws, 'instructions'))
    writeFileSync(join(s.ws, 'instructions', 'delivery.md'), '---\nprojects: [demo]\n---\n# Prepare a delivery\n')
    const head = git(s.checkout, 'rev-parse', 'HEAD')
    s.setMode('block')
    const { key } = await s.create('Add a delivery note', '--status', 'todo', '--description', PROSE)
    // The ticket claim can be visible while the runtime todo is still queued.
    await s.tickUntil(async () => {
      const id = (await s.show(key)).meta?.todo_id
      return !!id && s.runtimeTodo(id).status === 'in_progress'
    })
    const ticket = await s.show(key)
    const todoId = ticket.meta?.todo_id ?? ''
    return { head, ticket, todoId, invocation: await s.called(todoId) }
  })

  defineSpecSuite('ticket router worker launch', [
    feature('vcs_and_state_separation', [
      rule('SEP_1', 'Tickets persist exclusively in version-controlled <workspaceRoot>/tickets/ while runtime todos, slots, worktrees, and evidence live strictly under <stateRoot>/', [
        example('SEP_1b', 'Runtime todo <todoId>.json persists under <stateRoot>/todos/<wsHash>/ by referencing ticket_key without duplicating ticket prose'),
      ]),
    ]),
    feature('worker_pi_astra_worktree_execution', [
      rule('WRK_1', 'Each delegated ticket spawns pi with the configured model and effort, stdin closed, bound exclusively to <stateRoot>/worktrees/<todoId>', [
        example('WRK_1a', 'Worker launch passes --provider magpie --model example/worker --thinking high --mode json -p with closed stdin and cwd=<stateRoot>/worktrees/<todoId>, leaving main checkout untouched'),
        example('WRK_1b', 'Managed worktree_id equals the 8-hex runtime todo_id on branch wrenyard/<todoId> with GitHub noreply commit author configured'),
      ]),
      rule('WRK_2_active', 'A ticket whose Worker still runs cannot be completed', [
        example('WRK_2c', 'Attempting to deliver or complete a router-managed ticket directly from in_progress fails closed with delivery_gate_unmet'),
      ]),
    ]),
  ], {
    async verify_SEP_1b(_d, tag) {
      const { s, todoId } = scenario()
      expect(paths.resolveWrenyardTodosDir(s.ws), tag).toBe(s.todosDir)
      expect(paths.resolveWrenyardRouterDir(s.ws), tag).toBe(s.routerDir)
      expect(paths.resolveWrenyardEvidenceDir(), tag).toBe(join(s.stateRoot, 'evidence'))

      const raw = readFileSync(join(s.todosDir, `${todoId}.json`), 'utf8')
      const record = JSON.parse(raw) as RuntimeTodo
      expect(record.id, tag).toBe(todoId)
      expect(record.ticket_key, tag).toBe('WY-1')
      expect(record.project, tag).toBe('demo')
      expect(record.worktree_id, tag).toBe(todoId)
      expect(record.worktree_path, tag).toBe(join(s.worktreesDir, todoId))
      expect(record.branch, tag).toBe(`wrenyard/${todoId}`)
      expect(record.status, tag).toBe('in_progress')
      const listed = await s.ticket('runtime', 'list', '--project', 'demo', '--status', 'in_progress', '--json')
      const shown = await s.ticket('runtime', 'show', todoId, '--json')
      expect(listed.code, listed.stderr).toBe(0)
      expect(shown.code, shown.stderr).toBe(0)
      expect(listed.json(), tag).toEqual([record])
      expect(shown.json(), tag).toEqual(record)
      expect(raw, tag).not.toContain('UNIQUE-DESCRIPTION-PROSE-7731')
      expect(existsSync(join(s.ws, 'todos')), tag).toBe(false)
    },

    async verify_WRK_1a(_d, tag) {
      const { s, head, ticket, todoId, invocation } = scenario()
      const flag = (name: string) => invocation.argv[invocation.argv.indexOf(name) + 1]
      expect(flag('--provider'), tag).toBe('magpie')
      expect(flag('--model'), tag).toBe('example/worker')
      expect(flag('--thinking'), tag).toBe('medium')
      expect(flag('--mode'), tag).toBe('json')
      expect(invocation.argv, tag).toContain('-p')
      expect(flag('-p'), tag).toBe(`# ${ticket.key} Add a delivery note\n\n${PROSE}`)
      expect(invocation.systemPrompt, tag).not.toContain('every spec_tests item')
      for (const requirement of ['run only the smallest checks', 'Leave full CI to the system', 'notify you of failures', 'stubs', 'before committing',
        'Workspace (read-only)', 'Do not merge or push', 'English Conventional Commit']) {
        expect(invocation.systemPrompt, tag).toContain(requirement)
      }
      expect(invocation.systemPrompt, tag).not.toContain(PROSE)
      const expectedFiles = [join(s.ws, 'projects', 'demo', 'AGENTS.md')]
      expect(invocation.context, tag).toEqual([s.ws, JSON.stringify(expectedFiles), '[]', join(s.stateRoot, 'evidence', ticket.key, todoId, 'current')])
      expect(invocation.instructionDirs, tag).toBeUndefined()
      // The index carries metadata only: the Worker reads the body through the `instruction` tool extension.
      expect(invocation.skillFiles, tag).toBeNull()
      expect(invocation.systemPrompt, tag).toContain('## Instructions\nCall the `instruction` tool with the instruction name only when its description matches the current task.\n- delivery (Prepare a delivery): Prepare a delivery')
      expect(invocation.systemPrompt, tag).not.toContain(join(s.ws, 'instructions', 'delivery.md'))
      expect(flag('-p'), tag).not.toContain('## Instructions')
      expect(invocation.argv, tag).toContain('--no-skills')
      const extension = invocation.argv.find(arg => arg.endsWith('.instructions.mjs')) ?? ''
      expect(extension, tag).toMatch(/\.instructions\.mjs$/)
      expect(flag('--tools'), tag).toBe('read,bash,edit,write,grep,find,ls,instruction,evidence')
      const { default: register } = await import(pathToFileURL(extension).href)
      type InstructionTool = { name: string; execute(id: string, args: { name: string }): Promise<{ content: { text: string }[] }> }
      const tools: Record<string, InstructionTool> = {}
      register({ registerTool: (tool: InstructionTool) => { tools[tool.name] = tool } })
      expect(await tools.instruction!.execute('1', { name: 'delivery' }), tag).toEqual({ content: [{ type: 'text', text: '# Prepare a delivery\n' }], details: {} })
      await expect(tools.instruction!.execute('2', { name: 'gallery' }), tag).rejects.toThrow('Unknown or unapproved instruction')
      for (const path of expectedFiles) expect(invocation.systemPrompt, tag).toContain(path)
      expect(invocation.systemPrompt, tag).not.toMatch(/## Labels|declares no E2E|git log -1 --stat/)
      expect(invocation.scope, tag).toBe('ticket')
      expect(invocation.argv, tag).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp']))
      expect(invocation.stdinDevNull, tag).toBe(true)
      expect(invocation.cwd, tag).toBe(join(s.worktreesDir, todoId))
      expect(existsSync(join(s.stateRoot, 'evidence', 'WY-1', todoId, 'worker-prompt.md')), tag).toBe(true)
      expect(git(s.checkout, 'rev-parse', 'HEAD'), tag).toBe(head)
      expect(git(s.checkout, 'status', '--porcelain', '-uall'), tag).toBe('')
      const record = s.runtimeTodo(todoId)
      expect(record.worker.client, tag).toBe('pi')
      expect(record.worker.model, tag).toBe('example/worker')
      expect(record.worker.reasoning_effort, tag).toBe('medium')
    },

    verify_WRK_1b(_d, tag) {
      const { s, ticket, todoId } = scenario()
      expect(todoId, tag).toMatch(TODO_ID_RE)
      expect(ticket.meta?.worktree_id, tag).toBe(todoId)
      expect(ticket.meta?.branch, tag).toBe(`wrenyard/${todoId}`)
      const worktree = join(s.worktreesDir, todoId)
      expect(existsSync(join(s.worktreesDir, WORKTREE_METADATA_DIR, `${todoId}.json`)), tag).toBe(true)
      expect(listAllManagedWorktreePaths(s.stateRoot).get(worktree), tag).toBe('demo')
      expect(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), tag).toBe(`wrenyard/${todoId}`)
      expect(git(worktree, 'config', 'user.email'), tag).toMatch(NOREPLY_RE)
      expect(git(s.checkout, 'config', 'user.email'), tag).toBe('dev@example.com')
    },

    async verify_WRK_2c(_d, tag) {
      const { s } = scenario()
      expect((await s.show('WY-1')).status, tag).toBe('in_progress')
      for (const command of [['deliver', 'WY-1'], ['transition', 'WY-1', 'done'], ['close', 'WY-1']]) {
        const refused = await s.ticket(...command)
        expect(refused.code, tag).toBe(1)
        expect(refused.stderr, tag).toContain('delivery_gate_unmet')
      }
      expect((await s.show('WY-1')).status, tag).toBe('in_progress')

      const { key } = await s.create('Unmanaged manual item', '--status', 'todo')
      await s.ticketJson('transition', key, 'in_progress')
      expect((await s.ticketJson('transition', key, 'done')).status, tag).toBe('done')
    },
  })
})

describe('handoffs that fail a gate', () => {
  const UNLABELLED = { dirty: 'dirty_worktree', nocommit: 'no_commits', leak: 'private_path_leak', 'scrubbed-leak': 'private_path_leak' } as const
  const LABELLED = [['nocommit', 'research', 'no_commits'], ['nocommit', 'experiment', 'no_commits'],
    ['dirty', 'research', 'dirty_worktree'], ['leak', 'research', 'private_path_leak']] as const
  // The tickets fail independently of each other, so their Workers run side by side.
  const scenario = sharedScenario({}, async s => {
    const keys = new Map<string, string>()
    const submit = async (name: string, mode: WorkerMode, ...extra: string[]) => {
      const { key } = await s.create(`Violating worker ${name}`, '--status', 'todo', ...extra)
      s.setMode(mode, key)
      keys.set(name, key)
    }
    for (const mode of Object.keys(UNLABELLED) as (keyof typeof UNLABELLED)[]) await submit(mode, mode)
    for (const [mode, label] of LABELLED) await submit(`${mode} ${label}`, mode, '--label', label)
    await submit('spec gate', 'commit', '--spec-test', 'loop::spec_gate::passing check::true', '--spec-test', 'loop::spec_gate::failing check::false')
    const tickets = new Map<string, TicketJson>()
    await s.tickUntil(async () => {
      for (const [name, key] of keys) if (!tickets.has(name) && await s.gateFailed(key)()) tickets.set(name, await s.show(key))
      return tickets.size === keys.size
    })
    return { failed: (name: string) => tickets.get(name)!, all: tickets }
  })

  defineSpecSuite('ticket router handoff gates', [
    feature('worker_pi_astra_worktree_execution', [
      rule('WRK_2', 'Worker completion keeps the ticket in progress while its verified candidate awaits automated review', [
        example('WRK_2b', 'Worker exit with dirty worktree, zero new commits, or private path leak reports a gate failure without publishing a candidate for approval'),
        example('WRK_2d', 'Labels cannot bypass the worker commit, cleanliness or privacy gates'),
      ]),
    ]),
    feature('visual_acceptance_and_mainline_delivery_gates', [
      rule('ACC_2', 'Executable spec tests must pass on the final HEAD before merge', [
        example('ACC_2a', 'Router executes ticket spec_tests commands in the worktree, updates item statuses and evidence, and blocks delivery if any item fails or stays pending'),
      ]),
    ]),
  ], {
    verify_WRK_2b(_d, tag) {
      const { s, failed } = scenario()
      for (const [mode, code] of Object.entries(UNLABELLED)) {
        const ticket = failed(mode)
        expect(ticket.status, `${tag} (${mode})`).toBe('in_progress')
        expect(ticket.meta, `${tag} (${mode})`).toMatchObject({ last_failure: { code }, candidate_commit: null })
        expect(s.runtimeTodo(ticket.meta?.todo_id ?? '').status, `${tag} (${mode})`).toBe('awaiting_bot')
      }
      expect(s.originMain(), tag).toBe(git(s.checkout, 'rev-parse', 'HEAD'))
      expect(s.slotCount(), tag).toBe(0)
    },

    verify_WRK_2d(_d, tag) {
      const { failed } = scenario()
      for (const [mode, label, code] of LABELLED) {
        expect(failed(`${mode} ${label}`), `${tag} (${mode} ${label})`).toMatchObject({ labels: [label], meta: { last_failure: { code } } })
      }
    },

    verify_ACC_2a(_d, tag) {
      const { s, failed } = scenario()
      const ticket = failed('spec gate')
      expect(ticket.status, tag).toBe('in_progress')
      expect(ticket.meta, tag).toMatchObject({ last_failure: { code: 'failed_spec_tests' }, candidate_commit: null })
      const byExample = Object.fromEntries(ticket.spec_tests.map(item => [item.example, item]))
      expect(byExample['passing check']?.status, tag).toBe('passed')
      expect(byExample['failing check']?.status, tag).toBe('failed')
      expect(byExample['failing check']?.evidence?.length ?? 0, tag).toBeGreaterThan(0)
      expect(s.originMain(), tag).toBe(git(s.checkout, 'rev-parse', 'HEAD'))
      expect(ticket.meta?.pushed, tag).toBe(false)
    },
  })

  it('preserves the candidate when delivery fails its spec gate', () => {
    const { s, failed, all } = scenario()
    const ticket = failed('spec gate')
    expect(ticket).toMatchObject({ status: 'in_progress', meta: { candidate_commit: null, last_failure: { code: 'failed_spec_tests' } } })
    // Every failed ticket keeps exactly its own worktree.
    expect(s.worktreeDirs().sort()).toEqual([...all.values()].map(({ meta }) => meta!.worktree_id).sort())
    const candidate = s.runtimeTodo(ticket.meta!.todo_id!).candidate_commit
    expect(candidate).toMatch(/^[0-9a-f]{40}$/)
    expect(git(s.checkout, 'rev-parse', ticket.meta!.branch!)).toBe(candidate)
  })
})

describe('verified candidates that await a decision', () => {
  type Sandbox = Awaited<ReturnType<typeof createLoopSandbox>>
  /** The ticket Bot submits a review that needs a decision. This sandbox runs no Bot turn. */
  const hold = (s: Sandbox, key: string) => TicketBoard.run(s.ws, false, board => {
    const ticket = board.view(key)
    board.recordReview(key, ticket.meta!.candidate_commit!, reviewIntentHash(ticket),
      { whatChanged: 'Prepared the change', whatVerified: 'Ran the gates', decisionNeeded: true, reason: 'Confirm the change' }, [])
  })
  const approve = (s: Sandbox, key: string) => TicketBoard.run(s.ws, false, board => board.instruct(key, { kind: 'approve' }, 'local'))
  const COMPLETIONS = ['deliver', 'transition', 'close'] as const
  // Each test below disposes of its own candidate, so the tests do not depend on each other.
  const scenario = sharedScenario({}, async s => {
    const seed = s.originMain()
    const blocker = await s.create('Open prerequisite', '--type', 'story')
    const retargeted = await s.create('Integrate the reviewed change', '--deliver-to', 'main', '--label', 'reviewed')
    const evidence = await s.create('Add a delivery note', '--status', 'todo')
    const closed = await s.create('Close the reviewed candidate', '--status', 'todo')
    const completed = {} as Record<typeof COMPLETIONS[number], TicketJson>
    for (const command of COMPLETIONS) {
      completed[command] = await s.create(`Review with ${command}`, '--status', 'todo', '--spec-test', 'gate::review::pending check::true')
    }
    const waiting = new Set([retargeted, evidence, closed, ...Object.values(completed)].map(({ key }) => key))
    await s.tickUntil(async () => {
      // Hold each candidate as soon as it is verified, before a later tick delivers it.
      for (const key of waiting) {
        if (!await s.candidateReady(key)()) continue
        hold(s, key)
        waiting.delete(key)
      }
      return !waiting.size
    })
    expect(git(s.checkout, 'rev-parse', 'HEAD')).toBe(seed)
    return { seed, blocker, retargeted, evidence, closed, completed }
  })

  // Source: Target branch delivery spec, CLI delivery and target reset.
  it('accepts the default branch by name and delivers through the ticket command', async () => {
    const { s, seed, retargeted } = scenario()
    const { key } = retargeted
    expect(retargeted).toMatchObject({ labels: ['reviewed'], delivery_target: { branch: 'main', push: false, isDefault: true } })
    const updated = await s.ticketJson('update', key, '--deliver-to', 'default')
    expect(updated).toMatchObject({ labels: ['reviewed'], delivery_target: { branch: 'main', push: false, isDefault: true } })
    expect(updated).not.toHaveProperty('deliver_to')
    expect(JSON.parse(readFileSync(s.ticketFile(key), 'utf8'))).not.toHaveProperty('deliver_to')
    expect((await s.ticket('show', key)).stdout).toContain('交付到 main（默认）')
    expect((await s.ticket('deliver', key)).stderr).toContain('instruction_required')
    approve(s, key)
    const merged = await s.ticketJson('deliver', key, '--actor', 'router')
    expect(merged).toMatchObject({ status: 'done', meta: { merged_branch: 'main', pushed: false, worktree_id: null } })
    expect(git(s.checkout, 'rev-parse', 'HEAD')).toBe(merged.meta!.commit)
    expect(s.originMain()).toBe(seed)
    expect(s.worktreeDirs()).not.toContain(merged.meta!.todo_id)
    for (const command of ['merge', 'push', 'cleanup-worktree']) expect((await s.router(command, key)).code).toBe(1)
  }, 60_000)

  defineSpecSuite('ticket router review dispositions', [
    feature('visual_acceptance_and_mainline_delivery_gates', [
      rule('ACC_1', 'Delivery verifies every supplied artifact and accepts omitted evidence once the ticket passes its review gates', [
        example('ACC_1a', 'Any invalid supplied artifact rejects the entire delivery. All delivery metadata can be omitted.'),
        example('ACC_1c', 'Router completion through deliver, transition and close enforces blockers and failures and runs pending commands'),
      ]),
    ]),
    feature('ticket_delivery_target', [
      rule('DLV_1_closed', 'A closed candidate stays out of the project default branch.', [
        example('DLV_1d', 'Closing without integration reclaims the worktree and preserves its branch'),
      ]),
    ]),
  ], {
    async verify_ACC_1a(_d, tag) {
      const { s, evidence } = scenario()
      const { key } = evidence
      const todoId = (await s.show(key)).meta?.todo_id ?? ''
      const evidenceDir = join(s.stateRoot, 'evidence', key, todoId)
      mkdirSync(evidenceDir, { recursive: true })
      const empty = join(evidenceDir, 'empty.png')
      writeFileSync(empty, '')
      const corrupt = join(evidenceDir, 'corrupt.png')
      writeFileSync(corrupt, Buffer.from('not-a-valid-png'))
      const valid = join(evidenceDir, 'valid.mp4')
      writeFileSync(valid, sampleMp4())
      approve(s, key)
      for (const [label, extra] of [['empty', ['--evidence', empty]], ['corrupt', ['--evidence', valid, '--evidence', corrupt]]] as const) {
        const refused = await s.ticket('deliver', key, '--actor', 'router', ...extra)
        expect(refused.code, `${tag} (${label})`).toBe(1)
        expect(refused.stderr, `${tag} (${label})`).toContain('invalid_acceptance_evidence')
        expect((await s.show(key)).status, `${tag} (${label})`).toBe('in_progress')
      }
      const delivered = await s.ticketJson('deliver', key, '--actor', 'router')
      expect(delivered.status, tag).toBe('done')
      expect(delivered.meta, tag).toMatchObject({ todo_id: todoId, pushed: false, acceptance_evidence: [], merged_branch: 'main' })
      await s.tick()
      expect(s.runtimeTodo(todoId).status, tag).toBe('done')
    },

    async verify_ACC_1c(_d, tag) {
      const { s, blocker, completed } = scenario()
      for (const command of COMPLETIONS) {
        const { key, spec_tests: [{ id }] } = completed[command]
        const args = [command, key, ...(command === 'transition' ? ['done'] : []), '--actor', 'router']
        const refusal = async () => (await s.ticket(...args)).stderr
        expect(await refusal(), tag).toContain('instruction_required')
        approve(s, key)
        await s.ticketJson('spec', key, 'fail', id)
        expect(await refusal(), tag).toContain('failed_spec_tests')
        await s.ticketJson('spec', key, 'uncheck', id)
        await s.ticketJson('link', key, '--blocked-by', blocker.key)
        expect(await refusal(), tag).toContain('unresolved_blockers')
        expect((await s.show(key)).status, tag).toBe('in_progress')
        await s.ticketJson('unlink', key, '--blocked-by', blocker.key)
        expect(await s.ticketJson(...args), tag).toMatchObject({ status: 'done', spec_tests: [{ id, status: 'passed', evidence: 'exit 0' }] })
      }
    },

    async verify_DLV_1d(_d, tag) {
      const { s, seed, closed: { key } } = scenario()
      const main = git(s.checkout, 'rev-parse', 'main')
      // Closing without delivery is a human decision and needs no approval.
      const { meta } = await s.show(key)
      const closed = await s.ticketJson('close', key, '--resolution', 'wontfix')
      expect(closed, tag).toMatchObject({ status: 'done', resolution: 'wontfix', meta: { commit: null } })
      await s.tickUntil(async () => (await s.show(key)).meta?.worktree_id === null)
      expect(s.worktreeDirs(), tag).not.toContain(meta!.worktree_id)
      expect(git(s.checkout, 'rev-parse', meta!.branch!), tag).toBe(meta!.candidate_commit)
      expect(git(s.checkout, 'rev-parse', 'main'), tag).toBe(main)
      expect(s.originMain(), tag).toBe(seed)
    },
  })
})

defineSpecSuite('ticket router target validation', [
  feature('ticket_delivery_target', [
    rule('DLV_1_invalid', 'Execution tickets deliver to the project default branch.', [
      example('DLV_1e', 'Unsupported branch targets are rejected'),
    ]),
  ]),
], {
  async verify_DLV_1e(_d, tag) {
    const s = await createLoopSandbox()
    const invalid = await s.ticket('create', '--title', 'Reject another branch', '--project', 'wrenyard', '--deliver-to', 'feature')
    expect(invalid.code, tag).toBe(1)
    expect(invalid.stderr, tag).toContain('unsupported_delivery_target')
    git(s.checkout, 'branch', 'feature')
    const { key } = await s.create('Keep the original target', '--deliver-to', 'feature')
    const update = await s.ticket('update', key, '--deliver-to', 'origin/main')
    expect(update.code, tag).toBe(1)
    expect(update.stderr, tag).toContain('unsupported_delivery_target')
    expect(await s.show(key), tag).toMatchObject({ deliver_to: 'feature' })
    expect(await s.ticketJson('update', key, '--deliver-to', 'default'), tag).not.toHaveProperty('deliver_to')
  },
})
