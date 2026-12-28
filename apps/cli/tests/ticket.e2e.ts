/**
 * Formal Spec Tests for `wrenyard ticket` (Jira-style PM board & Spec Tests SSOT).
 * Source: ticket CLI PM board spec (feature/rule/example acceptance baseline).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createTicketDaemon, runCli } from './ticket-daemon.ts'
import { defineSpecSuite, example, feature, rule } from './spec-test-suite.ts'

// ==============================================================================
// SPEC: wrenyard ticket CLI (Jira-style PM board, Story archive & Spec Tests SSOT)
// ==============================================================================
const TICKET_SPEC = [
  feature('issue_hierarchy_and_keys', [
    rule(
      'monotonic_project_keys',
      'Tickets receive stable uppercase <PREFIX>-<SEQ> keys scoped per project, persisting sequences across runs and external file edits',
      [
        example(
          'sequential_keys_and_case_insensitive_lookup',
          'Creating multiple tickets in the same project yields GOL-1, GOL-2 and resolves case-insensitive keys',
        ),
        example(
          'custom_project_prefix_persists_for_project',
          'Passing --prefix WY for --project wrenyard binds WY-1 and reuses WY-2 on subsequent creates without --prefix',
        ),
        example(
          'reconciles_sequence_after_external_ticket_file_edit',
          'Dropping an external GOL-9.json file onto disk advances the next allocated key to GOL-10 without collision',
        ),
      ],
    ),
    rule(
      'jira_issue_type_hierarchy',
      'Supports epic, story, task, bug, and subtask types; subtasks require a non-subtask parent and epics cannot have a parent',
      [
        example(
          'epic_story_subtask_hierarchy_resolves_children',
          'An epic lists child stories and a story lists child subtasks dynamically on show/view',
        ),
        example(
          'rejects_subtask_without_parent_or_under_subtask',
          'Creating a subtask without --parent or under another subtask is rejected with exit code 1',
        ),
        example(
          'rejects_epic_with_parent',
          'Creating or updating an epic with a --parent is rejected with exit code 1',
        ),
      ],
    ),
  ]),

  feature('spec_tests_ssot', [
    rule(
      'structured_spec_tests_archive',
      'Stories and tickets store linked spec document paths and GOL-style feature/rule/example acceptance checklists as single source of truth',
      [
        example(
          'creates_story_with_spec_paths_and_gol_spec_tree_json',
          'Creating a story with --spec and --spec-tests-file imports nested GOL feature/rule/example trees and computes spec_summary',
        ),
        example(
          'mutates_spec_checklist_via_update_and_spec_subcommands',
          'Update flags and `ticket spec` subcommands add, check, fail, skip, uncheck, attach evidence, and remove spec test items',
        ),
      ],
    ),
  ]),

  feature('pm_board_and_queries', [
    rule(
      'filtered_list_board_and_detail_views',
      'CLI list, board, and show/view render human-readable and --json outputs with filtering by status, type, project, priority, label, parent, and assignee',
      [
        example(
          'filters_tickets_across_dimensions_in_list_and_board',
          'List and board filter accurately by status, type, project, priority, label, parent, assignee, and search query in both text and --json modes',
        ),
        example(
          'renders_complete_ticket_detail_in_show_and_view',
          'Show and view display metadata, description, spec paths, spec checklist statuses, hierarchy, blockers, comments, and history',
        ),
      ],
    ),
    rule(
      'coexists_cleanly_with_workspace_todos',
      'Ticket storage lives under <workspaceRoot>/tickets/ without touching <workspaceRoot>/todos/',
      [
        example(
          'isolates_tickets_directory_from_todos_directory_and_resolves_config',
          'Running via --config resolves workspace.root, writes only under tickets/, and leaves existing todos/*.md untouched',
        ),
      ],
    ),
  ]),

  feature('dependency_links_and_comments', [
    rule(
      'bidirectional_acyclic_links',
      'Blocks and blocked_by links stay bidirectionally synchronized across tickets and reject self-links or dependency/parent cycles',
      [
        example(
          'synchronizes_bidirectional_blocks_and_unlinks',
          'Linking A blocks B records B in A.blocks and A in B.blocked_by, and unlinking cleans both sides atomically',
        ),
        example(
          'rejects_self_links_and_dependency_cycles',
          'Self-links, A->B->A blocks cycles, and parent cycles are rejected without partial disk writes',
        ),
      ],
    ),
    rule(
      'ordered_comments_and_audit_history',
      'Comments and field updates append chronological audit records with actor attribution while forbidding status bypasses in update',
      [
        example(
          'records_comments_and_field_update_history',
          'Adding comments and editing fields preserves comment order, records actor history, and rejects --status on update',
        ),
      ],
    ),
  ]),

  feature('kanban_state_machine', [
    rule(
      'strict_status_transitions',
      'Execution ticket transitions follow the Kanban state machine and record transition history. Epics and Stories use backlog, in_progress, done and cancelled.',
      [
        example(
          'walks_happy_path_and_reopen_transitions_with_history',
          'A task moves from todo through in_progress to done, and reopens to in_progress with history',
        ),
        example(
          'rejects_illegal_stage_skipping_transitions',
          'Illegal execution ticket transitions (todo->in_review, todo->done, blocked->done, self-transition) fail with exit code 1',
        ),
        example(
          'tracks_blocked_reason_and_clears_on_unblock',
          'Moving to blocked records blocked_reason and unblocking back to in_progress clears blocked_reason',
        ),
      ],
    ),
    rule(
      'close_and_completion_gates',
      'Closing as done requires in_progress with no unresolved blockers or failed spec tests, while wontfix/duplicate can close from any non-done state',
      [
        example(
          'blocks_done_when_blocker_open_or_spec_test_failed',
          'Transitioning or closing to done is refused while a blocked_by ticket is open or a spec test item is failed, then succeeds once resolved',
        ),
        example(
          'allows_wontfix_or_duplicate_close_from_backlog_or_blocked',
          'Closing a Story as duplicate cancels it, and closing a blocked task as wontfix records its resolution',
        ),
      ],
    ),
  ]),

  // Source: Wrenyard V2 Spec 02, Feature 4 (Ticket Schema V2).
  feature('ticket_schema_v2', [
    rule(
      'optional_project_binding',
      'Tickets may omit --project; project-less tickets store project null, take TKT or an explicit --prefix, and are listed with --project none',
      [
        example(
          'creates_and_lists_project_less_tickets',
          'Creating without --project stores project null under TKT-1 or WY-1 with --prefix, binds no project prefix, and list/board/show render it as project-less',
        ),
      ],
    ),
    rule(
      'exclusive_worktree_binding',
      'A ticket holds at most one worktree and no two tickets may hold the same worktree_id',
      [
        example(
          'rejects_shared_worktree_claim',
          'Binding a worktree already held by another ticket fails with worktree_already_claimed and leaves both tickets unchanged until the holder releases it',
        ),
      ],
    ),
    rule(
      'reopen_for_rework',
      'Reopen returns a done or blocked ticket to todo or in_progress, and one in progress without the Router to todo. Story and Epic can also reopen to backlog. Reopen keeps the worktree and clears resolution and blocked_reason.',
      [
        example(
          'reopens_review_done_and_blocked_tickets_preserving_worktree',
          'Reopening keeps the worktree for in_progress and blocked, uses a new worktree after done, clears resolution and blocked reason, and rejects other sources and targets',
        ),
      ],
    ),
    rule(
      'ticket_sessions',
      'Tickets record their work sessions as TicketSessionRef entries that persist across commands',
      [
        example(
          'adds_and_updates_ticket_sessions',
          'Session add records a running manual session, session update changes status and pi session, and show/list return the persisted entries',
        ),
      ],
    ),
  ]),
] as const

// ==============================================================================
// HARNESS
// ==============================================================================
async function createWorkspaceHarness() {
  const daemon = createTicketDaemon()
  await daemon.start()
  const root = daemon.workspace

  function ticketArgs(...args: string[]): string[] {
    return ['ticket', ...args, '--workspace', root]
  }

  async function ticket(...args: string[]) {
    return runCli(ticketArgs(...args))
  }

  async function ticketJson<T = Record<string, any>>(...args: string[]): Promise<T> {
    const res = await ticket(...args, '--json')
    expect(res.code, `Expected exit 0 for ticket ${args.join(' ')}, stderr: ${res.stderr}`).toBe(0)
    return res.json<T>()
  }

  return { root, config: daemon.config, ticket, ticketJson }
}

// Source: Target branch delivery spec, CLI options.
it('advertises the branch target and rejects the former CLI option', async () => {
  const h = await createWorkspaceHarness()
  const help = await h.ticket('update', '--help')
  expect(help.code).toBe(0)
  expect(help.stdout).toContain('--deliver-to <branch>')
  expect(help.stdout).toContain('--deliver-to default')
  for (const output of [help, await h.ticket('create', '--help')]) {
    expect(output.stdout).toContain('existing local branch')
    expect(output.stdout).not.toMatch(/origin\/|push/i)
  }
  const remote = await h.ticket('create', '--title', 'Check target validation', '--deliver-to', 'origin/main')
  expect(remote.code).toBe(1)
  expect(remote.stderr).toContain('unsupported_delivery_target')
  const removed = await h.ticket('create', '--title', 'Check argument validation', '--delivery', 'push')
  expect(removed.code).toBe(1)
  expect(removed.stderr).toContain('--delivery')
})

// Source: multi-device environment management spec, F3.
it('assigns a device through the CLI and rejects empty or unregistered names', async () => {
  const h = await createWorkspaceHarness()
  const group = join(h.root, 'projects', 'group')
  mkdirSync(group, { recursive: true })
  writeFileSync(join(group, 'group.wyproj'), JSON.stringify({ name: 'group', description: 'Reports' }))
  const created = await h.ticketJson('create', '--project', 'group', '--title', 'Schedule report export', '--env', 'Atlas')
  expect(created.env).toBe('Atlas')
  expect((await h.ticketJson('update', created.key, '--env', 'Boreal')).env).toBe('Boreal')
  for (const env of ['none', '']) {
    expect(await h.ticket('create', '--title', 'Check device validation', '--env', env)).toMatchObject({ code: 1, stderr: expect.stringContaining('invalid_env') })
    expect(await h.ticket('update', created.key, '--env', env)).toMatchObject({ code: 1, stderr: expect.stringContaining('invalid_env') })
  }
  expect(await h.ticketJson('show', created.key)).toHaveProperty('env', 'Boreal')

  // Project assignments accept local-domain aliases but reject unknown devices before saving.
  const dir = join(h.root, 'projects', 'demo')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'demo.wyproj'), JSON.stringify({ name: 'demo', description: 'Reports', hosts: { Atlas: dir, 'Boreal.local': dir } }))
  const create = ['create', '--project', 'demo', '--title', 'Export reports']
  const invalid = { code: 1, stderr: expect.stringMatching(/invalid_env.*Typo.*demo.*Atlas, Boreal/) }
  expect(await h.ticket(...create, '--env', 'Typo')).toMatchObject(invalid)
  const task = await h.ticketJson(...create, '--env', 'atlas.LOCAL')
  expect(task).toMatchObject({ key: 'DEMO-1', env: 'Atlas' })
  expect(await h.ticketJson('update', task.key, '--env', 'BOREAL')).toHaveProperty('env', 'Boreal')
  expect(await h.ticket('update', task.key, '--env', 'Typo')).toMatchObject(invalid)
  expect(await h.ticketJson('show', task.key)).toHaveProperty('env', 'Boreal')
})

// ==============================================================================
// VERIFIERS
// ==============================================================================
defineSpecSuite('wrenyard ticket CLI specification', TICKET_SPEC, {
  // --- issue_hierarchy_and_keys ---
  async verify_sequential_keys_and_case_insensitive_lookup(_d, tag) {
    const h = await createWorkspaceHarness()
    const t1 = await h.ticketJson('create', '--project', 'gol', '--type', 'story', '--title', 'Corpse interaction rules')
    const t2 = await h.ticketJson('create', '--project', 'gol', '--type', 'bug', '--title', 'Fix dead impostor sprite')

    expect(t1.key, tag).toBe('GOL-1')
    expect(t2.key, tag).toBe('GOL-2')
    expect(existsSync(join(h.root, 'tickets', 'GOL-1.json')), tag).toBe(true)
    // Keys and project prefixes derive from the ticket files; the board keeps no metadata file (workspace decision 2026-12-08).
    expect(existsSync(join(h.root, 'tickets', '_board.json')), tag).toBe(false)

    const fetched = await h.ticketJson('show', 'gol-1')
    expect(fetched.key, tag).toBe('GOL-1')
    expect(fetched.title, tag).toBe('Corpse interaction rules')
  },

  async verify_custom_project_prefix_persists_for_project(_d, tag) {
    const h = await createWorkspaceHarness()
    const first = await h.ticketJson(
      'create',
      '--project',
      'wrenyard',
      '--prefix',
      'wy',
      '--type',
      'task',
      '--title',
      'Add ticket board formatter',
    )
    expect(first.key, tag).toBe('WY-1')
    expect(first.project, tag).toBe('wrenyard')

    const second = await h.ticketJson('create', '--project', 'wrenyard', '--type', 'task', '--title', 'Add ticket spec command')
    expect(second.key, tag).toBe('WY-2')

    const conflict = await h.ticket('create', '--project', 'wrenyard', '--prefix', 'OTHER', '--title', 'Mismatched prefix')
    expect(conflict.code, tag).toBe(1)
  },

  async verify_reconciles_sequence_after_external_ticket_file_edit(_d, tag) {
    const h = await createWorkspaceHarness()
    const first = await h.ticketJson('create', '--project', 'gol', '--title', 'First issue')
    expect(first.key, tag).toBe('GOL-1')

    const raw = JSON.parse(readFileSync(join(h.root, 'tickets', 'GOL-1.json'), 'utf8')) as Record<string, unknown>
    raw.key = 'GOL-9'
    raw.title = 'Manually imported issue'
    writeFileSync(join(h.root, 'tickets', 'GOL-9.json'), JSON.stringify(raw, null, 2) + '\n', 'utf8')

    const next = await h.ticketJson('create', '--project', 'gol', '--title', 'After manual import')
    expect(next.key, tag).toBe('GOL-10')
  },

  async verify_epic_story_subtask_hierarchy_resolves_children(_d, tag) {
    const h = await createWorkspaceHarness()
    const epic = await h.ticketJson('create', '--project', 'gol', '--type', 'epic', '--title', 'Survival overhaul', '--background', '生存背景', '--goals', '完成改造', '--in-scope', '生存系统', '--out-of-scope', '其他系统', '--milestones', '完成阶段')
    const story = await h.ticketJson(
      'create',
      '--project',
      'gol',
      '--type',
      'story',
      '--parent',
      epic.key,
      '--title',
      'Death and family takeover',
    )
    const sub = await h.ticketJson(
      'create',
      '--project',
      'gol',
      '--type',
      'subtask',
      '--parent',
      story.key,
      '--title',
      'Disable talk interaction on corpses',
    )

    expect(epic.type, tag).toBe('epic')
    expect(story.parent, tag).toBe(epic.key)
    expect(sub.parent, tag).toBe(story.key)

    const epicView = await h.ticketJson('show', epic.key)
    expect(epicView.children.map((c: { key: string }) => c.key), tag).toEqual([story.key])

    const storyView = await h.ticketJson('view', story.key)
    expect(storyView.children.map((c: { key: string }) => c.key), tag).toEqual([sub.key])
  },

  async verify_rejects_subtask_without_parent_or_under_subtask(_d, tag) {
    const h = await createWorkspaceHarness()
    const noParent = await h.ticket('create', '--project', 'gol', '--type', 'subtask', '--title', 'Orphan subtask')
    expect(noParent.code, tag).toBe(1)

    const story = await h.ticketJson('create', '--project', 'gol', '--type', 'story', '--title', 'Parent story')
    const sub1 = await h.ticketJson(
      'create',
      '--project',
      'gol',
      '--type',
      'subtask',
      '--parent',
      story.key,
      '--title',
      'Valid subtask',
    )
    const nestedSub = await h.ticket(
      'create',
      '--project',
      'gol',
      '--type',
      'subtask',
      '--parent',
      sub1.key,
      '--title',
      'Nested subtask',
    )
    expect(nestedSub.code, tag).toBe(1)
  },

  async verify_rejects_epic_with_parent(_d, tag) {
    const h = await createWorkspaceHarness()
    const top = await h.ticketJson('create', '--project', 'gol', '--type', 'epic', '--title', 'Top epic', '--background', '顶层背景', '--goals', '顶层目标', '--in-scope', '顶层范围', '--out-of-scope', '顶层边界', '--milestones', '顶层里程碑')
    const childEpic = await h.ticket(
      'create',
      '--project',
      'gol',
      '--type',
      'epic',
      '--parent',
      top.key,
      '--title',
      'Nested epic',
    )
    expect(childEpic.code, tag).toBe(1)
  },

  // --- spec_tests_ssot ---
  async verify_creates_story_with_spec_paths_and_gol_spec_tree_json(_d, tag) {
    const h = await createWorkspaceHarness()
    const specTreePath = join(h.root, 'death-spec.json')
    writeFileSync(
      specTreePath,
      JSON.stringify(
        [
          {
            feature: 'corpse',
            rules: [
              {
                id: 'corpse_keeps_look',
                rule: 'Dead characters render with *_dead.png impostor',
                items: [
                  {
                    id: 'dead_impostor_is_own_model_lying',
                    kind: 'example',
                    title: 'Fallen gatherer renders npc_gatherer_dead.png',
                    command: 'gdbg test res://tests/spec/death.gd',
                  },
                ],
              },
              {
                id: 'corpse_no_talk',
                rule: 'Corpses cannot be talked to',
                items: [
                  {
                    id: 'dead_family_member_loses_talk',
                    kind: 'example',
                    title: 'Dead camp member disables dialogue interaction',
                  },
                ],
              },
            ],
          },
        ],
        null,
        2,
      ),
      'utf8',
    )

    const story = await h.ticketJson(
      'create',
      '--project',
      'gol',
      '--type',
      'story',
      '--title',
      'Corpse rendering and interaction',
      '--spec',
      'docs/specs/death.md',
      '--spec-tests-file',
      specTreePath,
      '--spec-test',
      'takeover::countdown_and_family_switch::Switches control to surviving family member::gdbg test res://tests/spec/death.gd',
    )

    expect(story.spec_paths, tag).toEqual(['docs/specs/death.md'])
    expect(story.spec_tests.length, tag).toBe(3)
    expect(story.spec_tests[0], tag).toMatchObject({
      id: 'dead_impostor_is_own_model_lying',
      feature: 'corpse',
      rule: 'corpse_keeps_look',
      rule_description: 'Dead characters render with *_dead.png impostor',
      example: 'Fallen gatherer renders npc_gatherer_dead.png',
      status: 'pending',
      command: 'gdbg test res://tests/spec/death.gd',
    })
    expect(story.spec_summary, tag).toEqual({
      total: 3,
      passed: 0,
      failed: 0,
      skipped: 0,
      pending: 3,
    })
  },

  async verify_mutates_spec_checklist_via_update_and_spec_subcommands(_d, tag) {
    const h = await createWorkspaceHarness()
    const story = await h.ticketJson(
      'create',
      '--project',
      'wrenyard',
      '--prefix',
      'WY',
      '--type',
      'story',
      '--title',
      'Ticket CLI formal verification',
      '--spec-test',
      'board::columns::Renders six Kanban columns::pnpm test',
    )
    const firstId = story.spec_tests[0].id as string

    await h.ticketJson(
      'spec',
      story.key,
      'add',
      '--id',
      'strict_transitions',
      '--feature',
      'state_machine',
      '--rule',
      'no_skip',
      '--rule-desc',
      'Cannot jump from backlog straight to done',
      '--example',
      'Rejects backlog -> done',
      '--command',
      'pnpm test apps/cli/tests/ticket.spec.ts',
    )

    await h.ticketJson('spec', story.key, 'check', firstId, '--evidence', 'vitest green')
    await h.ticketJson('spec', story.key, 'fail', 'strict_transitions', '--evidence', 'missing guard')

    const midList = await h.ticketJson('spec', story.key, 'list')
    expect(midList.spec_summary, tag).toEqual({
      total: 2,
      passed: 1,
      failed: 1,
      skipped: 0,
      pending: 0,
    })

    const afterEdit = await h.ticketJson(
      'edit',
      story.key,
      '--check-spec-test',
      'strict_transitions',
      '--spec-test-evidence',
      'strict_transitions=guard fixed in commit abc1234',
      '--add-spec',
      'docs/specs/ticket-cli-pm-board.md',
    )
    expect(afterEdit.spec_summary, tag).toEqual({
      total: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
      pending: 0,
    })
    const strictItem = afterEdit.spec_tests.find((i: { id: string }) => i.id === 'strict_transitions')
    expect(strictItem.evidence, tag).toBe('guard fixed in commit abc1234')

    const afterUncheckAndRemove = await h.ticketJson(
      'update',
      story.key,
      '--uncheck-spec-test',
      firstId,
      '--remove-spec-test',
      'strict_transitions',
    )
    expect(afterUncheckAndRemove.spec_summary, tag).toEqual({
      total: 1,
      passed: 0,
      failed: 0,
      skipped: 0,
      pending: 1,
    })
  },

  // --- pm_board_and_queries ---
  async verify_filters_tickets_across_dimensions_in_list_and_board(_d, tag) {
    const h = await createWorkspaceHarness()
    const epic = await h.ticketJson(
      'create',
      '--project',
      'wrenyard',
      '--prefix',
      'WY',
      '--type',
      'epic',
      '--priority',
      'highest',
      '--label',
      'pm,cli',
      '--title',
      'PM Kanban Epic',
      '--description',
      'PM Kanban Epic',
    )
    const story1 = await h.ticketJson(
      'create',
      '--project',
      'wrenyard',
      '--type',
      'story',
      '--status',
      'todo',
      '--priority',
      'high',
      '--label',
      'pm',
      '--assignee',
      'pi:astra',
      '--parent',
      epic.key,
      '--title',
      'Implement ticket store',
      '--user-value',
      'Implement ticket store',
      '--ac',
      'a workspace exists::tickets are queried::filters match',
    )
    await h.ticketJson('transition', story1.key, 'in_progress', '--actor', 'pi:astra')

    await h.ticketJson(
      'create',
      '--project',
      'gol',
      '--type',
      'bug',
      '--priority',
      'low',
      '--label',
      'combat',
      '--title',
      'Melee hitbox drift',
    )

    const filteredList = await h.ticketJson(
      'list',
      '--project',
      'wrenyard',
      '--status',
      'in_progress',
      '--type',
      'story',
      '--priority',
      'high',
      '--label',
      'pm',
      '--parent',
      epic.key,
      '--assignee',
      'pi:astra',
    )
    expect(filteredList.total, tag).toBe(1)
    expect(filteredList.tickets[0].key, tag).toBe(story1.key)

    const textList = await h.ticket('ls', '--project', 'wrenyard')
    expect(textList.code, tag).toBe(0)
    expect(textList.stdout, tag).toContain('WY-1')
    expect(textList.stdout, tag).toContain('WY-2')
    expect(textList.stdout, tag).not.toContain('GOL-1')

    const boardJson = await h.ticketJson('board', '--project', 'wrenyard')
    expect(boardJson.total, tag).toBe(2)
    expect(boardJson.columns.map((c: { status: string }) => c.status), tag).toEqual([
      'backlog',
      'todo',
      'in_progress',
      'blocked',
      'done',
      'cancelled',
    ])
    const inProgCol = boardJson.columns.find((c: { status: string }) => c.status === 'in_progress')
    expect(inProgCol.count, tag).toBe(2)
    expect(inProgCol.tickets.map((ticket: { key: string }) => ticket.key), tag).toEqual([epic.key, story1.key])

    const textBoard = await h.ticket('board', '--project', 'wrenyard')
    expect(textBoard.code, tag).toBe(0)
    expect(textBoard.stdout, tag).toContain('IN_PROGRESS')
    expect(textBoard.stdout, tag).toContain('WY-2')
  },

  async verify_renders_complete_ticket_detail_in_show_and_view(_d, tag) {
    const h = await createWorkspaceHarness()
    const story = await h.ticketJson(
      'create',
      '--project',
      'wrenyard',
      '--prefix',
      'WY',
      '--type',
      'story',
      '--priority',
      'high',
      '--assignee',
      'pi:astra',
      '--label',
      'spec,cli',
      '--description',
      'Archive Story requirements and formal Spec Tests directly in tickets.\n\nAcceptance criteria: Reviewers can read the requirements and checklist together.',
      '--spec',
      'docs/specs/ticket-cli-pm-board.md',
      '--spec-test',
      'detail::show::Displays full metadata and checklist::pnpm test',
      '--title',
      'Rich ticket detail view',
    )
    await h.ticketJson('comment', story.key, '--author', 'carbon', '--body', 'Approved baseline spec.')
    await h.ticketJson('transition', story.key, 'in_progress', '--actor', 'carbon')

    const textShow = await h.ticket('show', story.key)
    expect(textShow.code, tag).toBe(0)
    expect(textShow.stdout, tag).toContain('WY-1')
    expect(textShow.stdout, tag).toContain('Rich ticket detail view')
    expect(textShow.stdout, tag).toContain('Archive Story requirements')
    expect(textShow.stdout, tag).toContain('ticket-cli-pm-board.md')
    expect(textShow.stdout, tag).toContain('Displays full metadata and checklist')
    expect(textShow.stdout, tag).toContain('Approved baseline spec.')
    expect(textShow.stdout, tag).toContain('backlog -> in_progress')
  },

  async verify_isolates_tickets_directory_from_todos_directory_and_resolves_config(_d, tag) {
    const h = await createWorkspaceHarness()
    const workspaceDir = h.root
    const todosDir = join(workspaceDir, 'todos')
    mkdirSync(todosDir, { recursive: true })
    const todoFile = join(todosDir, 'a1b2c3d4.md')
    const originalTodo = '---\nid: a1b2c3d4\ntitle: Existing todo\nstatus: open\n---\n'
    writeFileSync(todoFile, originalTodo, 'utf8')

    const createRes = await runCli([
      'ticket',
      'create',
      '--config',
      h.config,
      '--project',
      'wrenyard',
      '--prefix',
      'WY',
      '--title',
      'Config-resolved ticket',
      '--json',
    ])
    expect(createRes.code, tag).toBe(0)
    expect(createRes.json().key, tag).toBe('WY-1')
    expect(existsSync(join(workspaceDir, 'tickets', 'WY-1.json')), tag).toBe(true)
    expect(readdirSync(todosDir), tag).toEqual(['a1b2c3d4.md'])
    expect(readFileSync(todoFile, 'utf8'), tag).toBe(originalTodo)
  },

  // --- dependency_links_and_comments ---
  async verify_synchronizes_bidirectional_blocks_and_unlinks(_d, tag) {
    const h = await createWorkspaceHarness()
    const a = await h.ticketJson('create', '--project', 'wy', '--title', 'Core store')
    const b = await h.ticketJson('create', '--project', 'wy', '--title', 'CLI formatter')

    const linkedA = await h.ticketJson('link', a.key, '--blocks', b.key)
    expect(linkedA.blocks, tag).toEqual([b.key])

    const shownB = await h.ticketJson('show', b.key)
    expect(shownB.blocked_by, tag).toEqual([a.key])

    const unlinkedB = await h.ticketJson('unlink', b.key, '--blocked-by', a.key)
    expect(unlinkedB.blocked_by, tag).toEqual([])

    const shownAAfter = await h.ticketJson('show', a.key)
    expect(shownAAfter.blocks, tag).toEqual([])
  },

  async verify_rejects_self_links_and_dependency_cycles(_d, tag) {
    const h = await createWorkspaceHarness()
    const a = await h.ticketJson('create', '--project', 'wy', '--title', 'Issue A')
    const b = await h.ticketJson('create', '--project', 'wy', '--title', 'Issue B')
    const c = await h.ticketJson('create', '--project', 'wy', '--title', 'Issue C')

    const selfLink = await h.ticket('link', a.key, '--blocks', a.key)
    expect(selfLink.code, tag).toBe(1)

    await h.ticketJson('link', a.key, '--blocks', b.key)
    await h.ticketJson('link', b.key, '--blocks', c.key)

    const cycle = await h.ticket('link', c.key, '--blocks', a.key)
    expect(cycle.code, tag).toBe(1)
    expect((await h.ticketJson('show', c.key)).blocks, tag).toEqual([])

    await h.ticketJson('link', b.key, '--parent', a.key)
    const parentCycle = await h.ticket('link', a.key, '--parent', b.key)
    expect(parentCycle.code, tag).toBe(1)
  },

  async verify_records_comments_and_field_update_history(_d, tag) {
    const h = await createWorkspaceHarness()
    const t = await h.ticketJson('create', '--project', 'wy', '--title', 'Initial title')

    await h.ticketJson('comment', t.key, '--author', 'carbon', '--body', 'First review note')
    await h.ticketJson('comment', t.key, '--author', 'astra', '-m', 'Implemented fix')
    const updated = await h.ticketJson(
      'update',
      t.key,
      '--title',
      'Refined title',
      '--priority',
      'highest',
      '--assignee',
      'pi:astra',
      '--actor',
      'carbon',
    )

    expect(updated.title, tag).toBe('Refined title')
    expect(updated.priority, tag).toBe('highest')
    expect(updated.assignee, tag).toBe('pi:astra')
    expect(updated.comments.map((c: { author: string; body: string }) => `${c.author}:${c.body}`), tag).toEqual([
      'carbon:First review note',
      'astra:Implemented fix',
    ])
    expect(updated.history.some((e: { action: string; actor: string }) => e.action === 'updated' && e.actor === 'carbon'), tag).toBe(true)

    const statusBypass = await h.ticket('update', t.key, '--status', 'done')
    expect(statusBypass.code, tag).toBe(1)
  },

  // --- kanban_state_machine ---
  async verify_walks_happy_path_and_reopen_transitions_with_history(_d, tag) {
    const h = await createWorkspaceHarness()
    const checkout = join(h.root, 'checkout')
    execFileSync('git', ['init', '-qb', 'main', checkout])
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'init'], { cwd: checkout })
    const register = await runCli(['project', 'register', 'wy', '--checkout', checkout, '--remote', checkout, '--description', 'WY project', '--config', h.config])
    expect(register.code, register.stderr).toBe(0)
    const worktree = await runCli(['project', 'worktree', 'create', 'wy', 'c1d2e3f4', '--config', h.config, '--json'])
    expect(worktree.code, worktree.stderr).toBe(0)
    const t = await h.ticketJson('create', '--project', 'wy', '--type', 'task', '--title', 'End-to-end flow')
    expect(t.status, tag).toBe('todo')

    await h.ticketJson('update', t.key, '--worktree', 'c1d2e3f4')
    await h.ticketJson('move', t.key, 'in_progress', '--actor', 'pi:astra')
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'feat: complete end-to-end flow'], { cwd: worktree.json<{ path: string }>().path })
    const done = await h.ticketJson('deliver', t.key, '--actor', 'carbon')

    expect(done.status, tag).toBe('done')
    expect(done.resolution, tag).toBe('done')

    const reopened = await h.ticketJson('reopen', t.key, '--actor', 'carbon', '--reason', 'Follow-up tweak')
    expect(reopened.status, tag).toBe('todo')
    expect(reopened.resolution, tag).toBeNull()

    const resumed = await h.ticketJson('transition', t.key, 'in_progress', '--actor', 'carbon')
    expect(resumed.status, tag).toBe('in_progress')

    const transitions = resumed.history
      .filter((e: { action: string }) => e.action === 'transition')
      .map((e: { from_status: string; to_status: string }) => `${e.from_status}->${e.to_status}`)
    expect(transitions, tag).toEqual([
      'todo->in_progress',
      'in_progress->done',
      'done->todo',
      'todo->in_progress',
    ])
  },

  async verify_rejects_illegal_stage_skipping_transitions(_d, tag) {
    const h = await createWorkspaceHarness()
    const t = await h.ticketJson('create', '--project', 'wy', '--type', 'task', '--title', 'Strict transitions')
    for (const to of ['in_review', 'done', 'todo']) {
      const res = await h.ticket('transition', t.key, to)
      expect(res.code, `${tag} (todo -> ${to})`).toBe(1)
    }
    await h.ticketJson('transition', t.key, 'blocked', '--reason', 'Waiting on upstream')
    const blockedToDone = await h.ticket('transition', t.key, 'done')
    expect(blockedToDone.code, `${tag} (blocked -> done)`).toBe(1)
  },

  async verify_tracks_blocked_reason_and_clears_on_unblock(_d, tag) {
    const h = await createWorkspaceHarness()
    const t = await h.ticketJson('create', '--project', 'wy', '--status', 'todo', '--title', 'External dependency work')
    await h.ticketJson('transition', t.key, 'in_progress')

    const blocked = await h.ticketJson('transition', t.key, 'blocked', '--reason', 'Waiting on Magpie routing update')
    expect(blocked.status, tag).toBe('blocked')
    expect(blocked.blocked_reason, tag).toBe('Waiting on Magpie routing update')

    const resumed = await h.ticketJson('transition', t.key, 'in_progress')
    expect(resumed.status, tag).toBe('in_progress')
    expect(resumed.blocked_reason, tag).toBeNull()
  },

  async verify_blocks_done_when_blocker_open_or_spec_test_failed(_d, tag) {
    const h = await createWorkspaceHarness()
    const blocker = await h.ticketJson('create', '--project', 'wy', '--status', 'todo', '--title', 'Prerequisite API')
    const story = await h.ticketJson(
      'create',
      '--project',
      'wy',
      '--type',
      'story',
      '--status',
      'todo',
      '--blocked-by',
      blocker.key,
      '--spec-test',
      'gate::check::Passes verifier::pnpm test',
      '--title',
      'Dependent feature',
    )
    const testId = story.spec_tests[0].id as string

    await h.ticketJson('transition', story.key, 'in_progress')

    // Refused because blocker is still in `todo`
    const blockedClose = await h.ticket('close', story.key)
    expect(blockedClose.code, `${tag} (open blocker)`).toBe(1)

    // Complete the blocker, but mark the story's spec test as failed
    await h.ticketJson('transition', blocker.key, 'in_progress')
    await h.ticketJson('close', blocker.key)
    await h.ticketJson('spec', story.key, 'fail', testId, '--evidence', 'assertion mismatch')

    const failedSpecClose = await h.ticket('close', story.key)
    expect(failedSpecClose.code, `${tag} (failed spec test)`).toBe(1)

    // Fix and check the spec test, then close succeeds
    await h.ticketJson('spec', story.key, 'check', testId, '--evidence', 'all green')
    const closed = await h.ticketJson('close', story.key)
    expect(closed.status, tag).toBe('done')
    expect(closed.resolution, tag).toBe('done')
  },

  async verify_allows_wontfix_or_duplicate_close_from_backlog_or_blocked(_d, tag) {
    const h = await createWorkspaceHarness()
    const dup = await h.ticketJson('create', '--project', 'wy', '--type', 'story', '--title', 'Duplicate report')
    const closedDup = await h.ticketJson('close', dup.key, '--resolution', 'duplicate', '--reason', 'Same as WY-0')
    expect(closedDup.status, tag).toBe('cancelled')
    expect(closedDup.resolution, tag).toBe('duplicate')
    expect(closedDup.cancelled_reason, tag).toBe('Same as WY-0')

    const wontfix = await h.ticketJson('create', '--project', 'wy', '--title', 'Out of scope idea')
    await h.ticketJson('transition', wontfix.key, 'blocked', '--reason', 'Incompatible')
    const closedWontfix = await h.ticketJson('close', wontfix.key, '--resolution', 'wontfix', '--reason', 'Dropped by PM')
    expect(closedWontfix.status, tag).toBe('cancelled')
    expect(closedWontfix.resolution, tag).toBe('wontfix')
    expect(closedWontfix.blocked_reason, tag).toBeNull()
  },
  // --- ticket_schema_v2 (Spec 02, Feature 4) ---
  async verify_creates_and_lists_project_less_tickets(_d, tag) {
    const h = await createWorkspaceHarness()
    const note = await h.ticketJson('create', '--title', 'Research routing options')
    expect(note.key, tag).toBe('TKT-1')
    expect(note.project, tag).toBeNull()
    expect(note.status, tag).toBe('todo')
    expect(note.sessions, tag).toEqual([])
    const prefixed = await h.ticketJson('create', '--prefix', 'WY', '--title', 'Channel discussion')
    expect(prefixed.key, tag).toBe('WY-1')
    expect(prefixed.project, tag).toBeNull()
    const bound = await h.ticketJson('create', '--project', 'wrenyard', '--title', 'Bound work')
    expect(bound.key, tag).toBe('WRENYARD-1')
    // The project keeps its prefix through its tickets, not a metadata file.
    expect((await h.ticket('create', '--project', 'wrenyard', '--prefix', 'WY', '--title', 'Mismatched prefix')).code, tag).toBe(1)
    expect((await h.ticketJson('create', '--title', 'Second note')).key, tag).toBe('TKT-2')

    const empty = await h.ticket('create', '--project', ' ', '--title', 'Blank project')
    expect(empty.code, tag).toBe(1)

    const unbound = await h.ticketJson('list', '--project', 'none')
    expect(unbound.tickets.map((t: { key: string }) => t.key), tag).toEqual(['TKT-1', 'WY-1', 'TKT-2'])
    expect((await h.ticketJson('list')).total, tag).toBe(4)
    expect((await h.ticketJson('board', '--project', 'wrenyard')).total, tag).toBe(1)

    const textList = await h.ticket('list', '--project', 'none')
    expect(textList.stdout, tag).toMatch(/TKT-1\s+task\s+todo\s+medium\s+-\s+-/)
    expect(textList.stdout, tag).not.toContain('WRENYARD-1')
    expect((await h.ticket('board')).stdout, tag).toContain('TKT-1 [task] Research routing options  |  medium  |  Unassigned  |  No project')
    const show = await h.ticket('show', 'TKT-1')
    expect(show.stdout, tag).toContain('Project: None')
    expect(show.stdout, tag).toContain('Worktree: None')
  },

  async verify_rejects_shared_worktree_claim(_d, tag) {
    const h = await createWorkspaceHarness()
    const first = await h.ticketJson('create', '--project', 'demo', '--title', 'First rework')
    const second = await h.ticketJson('create', '--project', 'demo', '--title', 'Second rework')
    const loose = await h.ticketJson('create', '--title', 'Discussion only')
    const bound = await h.ticketJson('update', first.key, '--worktree', 'wt-shared')
    expect(bound.meta.worktree_id, tag).toBe('wt-shared')

    const dir = join(h.root, 'tickets')
    const before = readFileSync(join(dir, `${second.key}.json`), 'utf8')
    const shared = await h.ticket('update', second.key, '--worktree', 'wt-shared')
    expect(shared.code, tag).toBe(1)
    expect(shared.stderr, tag).toContain('worktree_already_claimed')
    expect(shared.stderr, tag).toContain(first.key)
    expect(readFileSync(join(dir, `${second.key}.json`), 'utf8'), tag).toBe(before)
    expect((await h.ticketJson('show', first.key)).meta.worktree_id, tag).toBe('wt-shared')

    expect((await h.ticket('update', loose.key, '--worktree', 'wt-other')).stderr, tag).toContain('worktree_requires_project')
    // Rebinding the holder to its own worktree is a no-op, not a conflict.
    expect((await h.ticket('update', first.key, '--worktree', 'wt-shared')).code, tag).toBe(0)

    await h.ticketJson('update', first.key, '--release-worktree')
    expect((await h.ticketJson('update', second.key, '--worktree', 'wt-shared')).meta.worktree_id, tag).toBe('wt-shared')
    expect((await h.ticket('list')).stdout, tag).toMatch(new RegExp(`${second.key}\\s+task\\s+todo\\s+medium\\s+demo\\s+wt-shared`))
    expect((await h.ticket('show', second.key)).stdout, tag).toContain('Worktree: wt-shared')
  },

  async verify_reopens_review_done_and_blocked_tickets_preserving_worktree(_d, tag) {
    const h = await createWorkspaceHarness()
    const checkout = join(h.root, 'checkout')
    execFileSync('git', ['init', '-qb', 'main', checkout])
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'init'], { cwd: checkout })
    const register = await runCli(['project', 'register', 'demo', '--checkout', checkout, '--remote', checkout, '--description', 'Demo project', '--config', h.config])
    expect(register.code, register.stderr).toBe(0)
    const worktree = await runCli(['project', 'worktree', 'create', 'demo', 'a1b2c3d4', '--config', h.config, '--json'])
    expect(worktree.code, worktree.stderr).toBe(0)
    const t = await h.ticketJson('create', '--project', 'demo', '--status', 'todo', '--title', 'Rework in place')
    await h.ticketJson('update', t.key, '--worktree', 'a1b2c3d4')
    await h.ticketJson('transition', t.key, 'in_progress')

    const early = await h.ticket('reopen', t.key, '--to', 'in_progress')
    expect(early.code, `${tag} (in_progress source)`).toBe(1)
    expect(early.stderr, tag).toContain('invalid_transition')

    const reworked = await h.ticketJson('rework', t.key, '--text', 'Reviewer asked for changes', '--actor', 'carbon')
    expect(reworked.status, tag).toBe('todo')
    expect(reworked.meta.worktree_id, tag).toBe('a1b2c3d4')

    await h.ticketJson('transition', t.key, 'in_progress')
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'feat: deliver rework'], { cwd: worktree.json<{ path: string }>().path })
    const done = await h.ticketJson('deliver', t.key)
    expect(done.status, tag).toBe('done')
    expect(done.resolution, tag).toBe('done')
    const toBacklog = await h.ticket('reopen', t.key, '--to', 'backlog')
    expect(toBacklog.code, tag).toBe(1)
    expect(toBacklog.stderr, tag).toContain('Backlog is only available for Story and Epic')
    const fromDone = await h.ticketJson('reopen', t.key)
    expect(fromDone.status, tag).toBe('todo')
    expect(fromDone.resolution, tag).toBeNull()
    expect(fromDone.meta.worktree_id, tag).toBeNull()

    const fresh = await runCli(['project', 'worktree', 'create', 'demo', 'b2c3d4e5', '--config', h.config, '--json'])
    expect(fresh.code, fresh.stderr).toBe(0)
    await h.ticketJson('update', t.key, '--worktree', 'b2c3d4e5')
    await h.ticketJson('transition', t.key, 'blocked', '--reason', 'Waiting on design')
    const fromBlocked = await h.ticketJson('rework', t.key, '--text', 'Design ready')
    expect(fromBlocked.status, tag).toBe('todo')
    expect(fromBlocked.blocked_reason, tag).toBeNull()
    expect(fromBlocked.meta.worktree_id, tag).toBe('b2c3d4e5')

    const toTodo = fromBlocked.history.filter((e: { action: string; to_status?: string }) => e.action === 'transition' && e.to_status === 'todo')
    expect(toTodo.map((e: { from_status: string; to_status: string }) => `${e.from_status}->${e.to_status}`), tag)
      .toEqual(['in_progress->todo', 'done->todo', 'blocked->todo'])
    expect(toTodo[0], tag).toMatchObject({ actor: 'carbon', reason: 'Reviewer asked for changes' })

    expect((await h.ticket('reopen', t.key)).code, `${tag} (todo source)`).toBe(1)
    await h.ticketJson('transition', t.key, 'blocked', '--reason', 'Again')
    const badTarget = await h.ticket('reopen', t.key, '--to', 'done')
    expect(badTarget.code, `${tag} (done target)`).toBe(1)
    expect(badTarget.stderr, tag).toContain('todo, backlog, in_progress')
  },

  async verify_adds_and_updates_ticket_sessions(_d, tag) {
    const h = await createWorkspaceHarness()
    const t = await h.ticketJson('create', '--title', 'Ask about rollout')
    expect((await h.ticket('session', t.key, 'add', 'sess-1', '--model', 'reviewer')).stderr, tag).toContain('ticket_not_started')
    await h.ticketJson('transition', t.key, 'in_progress')
    const added = await h.ticketJson('session', t.key, 'add', 'sess-1', '--model', 'zhipu/glm-5.4')
    expect(added.sessions, tag).toEqual([{
      sessionId: 'sess-1', kind: 'manual', model: 'zhipu/glm-5.4', status: 'running',
      createdAt: added.sessions[0].createdAt, updatedAt: added.sessions[0].createdAt,
    }])
    await h.ticketJson('session', t.key, 'add', 'sess-2', '--kind', 'router-worker', '--model', 'codex/gpt-6.2-astra', '--pi-session', 'pi-a')

    expect((await h.ticket('session', t.key, 'add', 'sess-1', '--model', 'other')).stderr, tag).toContain('session_exists')
    expect((await h.ticket('session', t.key, 'add', 'sess-3')).code, `${tag} (missing model)`).toBe(1)
    expect((await h.ticket('session', t.key, 'update', 'sess-9', '--status', 'failed')).stderr, tag).toContain('session_not_found')
    expect((await h.ticket('session', t.key, 'update', 'sess-1', '--kind', 'router-worker')).code, `${tag} (kind change)`).toBe(1)
    expect((await h.ticket('session', t.key, 'update', 'sess-1', '--status', 'paused')).code, `${tag} (bad status)`).toBe(1)

    const updated = await h.ticketJson('session', t.key, 'update', 'sess-1', '--status', 'completed', '--pi-session', 'pi-b')
    expect(updated.sessions[0], tag).toMatchObject({ sessionId: 'sess-1', status: 'completed', piSessionId: 'pi-b', kind: 'manual' })

    const listed = await h.ticketJson('session', t.key, 'list')
    expect(listed.sessions.map((s: { sessionId: string; status: string }) => `${s.sessionId}:${s.status}`), tag)
      .toEqual(['sess-1:completed', 'sess-2:running'])
    const stored = JSON.parse(readFileSync(join(h.root, 'tickets', `${t.key}.json`), 'utf8'))
    expect(stored.sessions, tag).toEqual(listed.sessions)
    expect(stored.history.map((e: { action: string }) => e.action), tag).toEqual(['created', 'transition', 'session_added', 'session_added', 'session_updated'])
    const show = await h.ticket('show', t.key)
    expect(show.stdout, tag).toContain('sess-2  router-worker  running  codex/gpt-6.2-astra  pi pi-a')
  },
})
