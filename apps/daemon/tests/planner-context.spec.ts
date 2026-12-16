import { expect, it } from 'vitest'
import { rpcToolSpec } from '../lib/daemon/services/bot-agents/tools.mts'
import { buildPlannerContext, plannerSystem } from '../lib/daemon/services/planner-context.mts'
import { decidePlannerOutcome, formatSyncSummary } from '../lib/daemon/services/planner-session.mts'
import type { PlannerState } from '@wrenyard/protocol/workspace'
import type { Ticket, TicketSummary } from '../lib/core/ticket/types.mts'
import { isHumanActor } from '../lib/core/ticket/intent.mts'

const human = '原文。'.repeat(1000)
const target = { key: 'RP-1', type: 'story', title: '导出', status: 'in_progress', project: 'reports', spec_paths: [],
  meta: { worktree_path: '/worktrees/private' }, comments: [{ author: '有人', body: human, created_at: '2026-01-01' }, { author: 'bot:reports', body: `摘要\n\n${human}`, created_at: '2026-01-02' }] } as unknown as Ticket
const input = { workspace: '/workspace', checkout: { path: '/checkout', head: 'main' }, rules: [], target, stories: [target], openWork: [], today: '2026-01-01',
  request: { actor: 'local', entry: 'ui' as const }, specs: [{ path: 'large.md', readable: true, content: 'x'.repeat(80 * 1024) },
    { path: 'small.md', readable: true, content: '需求' }, { path: 'missing.md', readable: false }],
  tickets: ['done', 'cancelled', 'todo'].map(status => ({ ...target, status })) as unknown as TicketSummary[] }

it('directs the planner to resolve details without collecting questions in intent_sync_plan', () => {
  expect(plannerSystem).toContain('Do not ask the user')
  expect(plannerSystem).not.toContain('List unresolved decisions in questions')
  const { parameters } = rpcToolSpec('intent_sync_plan', 'ticket.syncPlanned')
  expect(parameters.properties).not.toHaveProperty('questions')
})

it('preserves verbatim discussion and checkout facts without relying on optional feedback', () => {
  const { factPack } = buildPlannerContext(input)
  expect(factPack.thread).toMatchObject([{ verbatim: true, body: human }, { verbatim: false, body: '摘要' }])
  expect(factPack.specs[0]).toEqual({ path: 'large.md', readable: true })
  expect(factPack.specs[1].content).toBe('需求')
  expect(factPack.specs[2].readable).toBe(false)
  expect(factPack.openTickets).toMatchObject([{ status: 'todo' }])
  expect(JSON.stringify(factPack)).not.toContain('worktrees')
  const request = { ...input.request, reason: '合计' }
  expect(buildPlannerContext({ ...input, request }).factPack).toEqual({ ...factPack, request })
})

it('drops inline Specs before Bot text and retains human text at the size limit', () => {
  const specs = Array.from({ length: 5 }, () => ({ path: 'report.md', readable: true, content: 's'.repeat(60 * 1024) }))
  const { factPack } = buildPlannerContext({ ...input, specs })
  expect(factPack.specs.every(item => !item.content)).toBe(true)
  expect(factPack.thread[1].body).toBe('摘要')
  const comments = [target.comments[0], ...Array.from({ length: 100 }, () => ({ ...target.comments[1], body: human }))]
  const pack = buildPlannerContext({ ...input, specs, target: { ...target, comments } }).factPack
  expect(pack.thread[0].body).toBe(human)
  expect(pack.thread[1]).not.toHaveProperty('body')
  expect(Buffer.byteLength(JSON.stringify(pack))).toBeLessThanOrEqual(256 * 1024)
})

it.each(['planner:RP-1', 'ticket-bot', 'worker:one', 'story-bot:RP-1', 'bot:peer', 'router', 'system'])('does not grant %s human authority', actor => {
  expect(isHumanActor(actor)).toBe(false)
})

const state: PlannerState = { request: input.request, deadline: new Date(100).toISOString(), specs: [], stories: ['RP-1'],
  plans: { 'RP-1': { tasks: ['RP-3', 'RP-4'], questions: ['显示合计？'], covered: ['RP-2'] } } }
it.each([
  [0, false, false, false, 0, true, 'completed'], [0, false, false, false, 0, false, 'remind'],
  [0, false, false, true, 0, false, 'failed'], [1, false, false, false, 0, false, 'failed'],
  [0, true, false, false, 0, false, 'timed_out'], [0, false, false, false, 100, false, 'timed_out'],
  [1, false, true, false, 0, false, 'interrupted'],
] as const)('settles a planner result (%s, %s, %s, %s, %s, %s) as %s', (exitCode, timedOut, cancelled, reminded, now, planned, expected) => {
  expect(decidePlannerOutcome({ exitCode, timedOut, cancelled }, { ...state, reminded, plans: planned ? state.plans : {} }, now)).toBe(expected)
})

it('renders ordered work, coverage and bounded failure summaries without legacy questions', () => {
  const tasks = state.plans[target.key].tasks.map((key, i) => ({ key, title: '工作', spec_paths: ['report.md'], blocked_by: i ? ['RP-3'] : [] }))
  const summary = formatSyncSummary(target, state, tasks, 'completed')
  expect(summary).toMatch(/1\. RP-3.*\n2\. RP-4.*依赖 RP-3/)
  expect(summary).toContain('已由未完成单据覆盖：RP-2')
  expect(summary).toContain('report.md')
  expect(summary).not.toMatch(/待拍板|显示合计？/)
  const failed = formatSyncSummary(target, state, tasks.map(task => ({ ...task, title: human })), 'timed_out')
  expect(failed).toContain('可再次点击同步重试')
  expect(failed.length).toBeLessThanOrEqual(2000)
})
