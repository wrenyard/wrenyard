// Source: Desktop V2 Spec 05, ticket workbench and working session history.
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { canPlanTicket } from '@wrenyard/protocol/common';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PiRuntimeService,
  RpcRouter,
  TicketBoard, recordTestDelivery,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  registerTicketHandlers,
  renderTerminalPng,
  resolveWebEvidence,
  workerEventsCopy,
} from '../../../tests/spec/_web-daemon';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { TicketSubtitle } from '../src/renderer/pages/tickets/TicketSubtitle';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { ticketEvidenceCard } from '../src/ticket-evidence';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { TicketSessionInspector } from '../src/renderer/pages/tickets/TicketSessionInspector';
import { normalizeTranscript } from '../src/renderer/pages/tickets/transcript-model';
import { transcriptTailQuery } from '../src/renderer/pages/tickets/use-transcript-stream';
import { appendLive, fromTail } from '../src/renderer/pages/tickets/transcript-window';

let dir: string;
let rpc: RpcRouter;
let cache: QueryClient;
const generation = 1;
const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), '.workbench-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig });
  const service = new TicketRouterService(dir, readConfig, await fixedBudget(), runtime);
  rpc = new RpcRouter();
  registerTicketHandlers(rpc, service, runtime, readConfig);
  cache = new QueryClient();
});
afterEach(async () => {
  cache.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { force: true, recursive: true });
});
function render(content: React.ReactNode) {
  return renderToStaticMarkup(<QueryClientProvider client={cache}>{content}</QueryClientProvider>);
}
async function workbench(key: string, layout: 'regular' | 'compact' = 'regular') {
  const queryKey = ['workspace', generation, 'ticket', key];
  const ticket = await cache.fetchQuery({ queryKey, queryFn: () => api.ticket.get({ key }) });
  if (!canPlanTicket(ticket.type) && !ticket.story_key) {
    await cache.fetchQuery({ queryKey: [...queryKey, 'chat'], queryFn: () => api.ticket.chat.list({ key }) });
    await cache.fetchQuery({ queryKey: [...queryKey, 'sessions'], queryFn: () => api.ticket.session.list({ key }) });
  }
  return render(<LayoutProvider value={layout}>{renderPanelContent({ view: 'ticket', generation, ticketKey: key }, api, null)}</LayoutProvider>);
}
const todoId = '0123abcd';
const sessionId = `router-${todoId}-1`;
async function claimedTicket() {
  const { key } = await api.ticket.create({ title: 'Export report', status: 'todo', project: 'sample', spec_paths: ['docs/export.md'] });
  TicketBoard.run(dir, false, board => {
    board.claim(key, { todo_id: todoId, branch: 'report', worktree_id: 'export-tree' });
    board.addSession(key, { sessionId, kind: 'router-worker', model: 'worker', status: 'running' }, 'router');
  });
  return key;
}

describe('Ticket workbench', () => {
  // Source: unified ticket status and work queue spec, section 5.
  it('ST-3 shows the live capsule next to the status of an execution ticket and opens the topic of a stalled one', async () => {
    const key = await claimedTicket();
    TicketBoard.run(dir, false, board => {
      board.updateSession(key, { sessionId, status: 'completed' }, 'router');
      board.addSession(key, { sessionId: 'review', kind: 'reviewer', model: 'reviewer', status: 'running' }, 'router');
    });
    const property = (html: string, name: string) => html.match(new RegExp(`<span data-property="${name}".*?(?=<button|<time|<span data-property)`, 's'))?.[0] ?? '';
    const reviewing = await workbench(key);
    expect(property(reviewing, 'status')).toContain('进行中');
    expect(property(reviewing, 'live')).toMatch(/data-status-icon="reviewing".*验收中/s);

    const story = await api.ticket.create({ title: 'Export scope', type: 'story' });
    await api.ticket.transition({ key: story.key, to: 'in_progress' });
    const planning = await workbench(story.key);
    expect(planning).toContain(`aria-label="状态 ${story.key}：进行中"`);
    expect(planning).toContain('lucide-chevron-down');
    expect(planning).not.toContain('data-property="live"');

    const win = new Window();
    vi.stubGlobal('window', win);
    for (const name of ['document', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'getComputedStyle', 'MutationObserver'] as const) vi.stubGlobal(name, win[name]);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(win.document.body as unknown as HTMLElement);
    try {
      const topic = { channelId: 'channel', threadRootId: 'topic' };
      const stalled = { ...await api.ticket.get({ key }), run_state: { idle_since: new Date(Date.now() - 90_000).toISOString(), topic } };
      await React.act(async () => root.render(<QueryClientProvider client={cache}>
        <TicketSubtitle ticket={stalled} api={api} generation={generation} /></QueryClientProvider>));
      expect(win.document.querySelector('[data-property="status"]')?.textContent).toBe('进行中');
      const capsule = win.document.querySelector('button [data-property="live"]')!;
      expect(capsule.textContent).toBe('停滞待查');
      await React.act(async () => (capsule.closest('button') as unknown as HTMLButtonElement).click());
      expect(getSidePanelState()).toMatchObject({ view: 'thread', channelPanel: { ...topic, generation } });
    } finally {
      await React.act(async () => root.unmount());
      closeSidePanel();
      vi.unstubAllGlobals();
    }
  });

  it.each(['regular', 'compact'] as const)('shows Story headings, lists and emphasis on opening the %s detail', async layout => {
    const description = '## 背景\n读者需要比较结果。\n\n## 验收标准\n### 导出报告\n- 导出的报告包含**总数**。';
    const { key } = await api.ticket.create({ title: '比较结果', type: 'story', description });
    const html = (await workbench(key, layout)).split('<details')[0];
    expect(html).toMatch(/<h2\b[^>]*>背景<\/h2>/);
    expect(html).toMatch(/<h2\b[^>]*>验收标准<\/h2>/);
    expect(html).toMatch(/<ul\b[^>]*>\s*<li\b/);
    expect(html).toContain('data-streamdown="strong">总数</span>');
  });

  it('opens a historical Story without rewriting its text', async () => {
    const { key } = await api.ticket.create({ title: 'Old export' });
    const file = join(dir, 'tickets', `${key}.json`);
    const record = JSON.parse(await readFile(file, 'utf8'));
    const legacy = { type: 'story', status: 'backlog', title: 'Edit src/export.ts', description: 'Original plain text' };
    await writeFile(file, JSON.stringify({ ...record, ...legacy }));
    expect(await workbench(key)).toContain(legacy.description);
    expect(await api.ticket.update({ key, title: legacy.title, description: legacy.description, priority: 'high' })).toMatchObject(legacy);
    expect(await workbench(key)).not.toContain('批准 → Todo');
  });

  it('renders shared context without manual lifecycle controls', async () => {
    const { key } = await api.ticket.create({ title: 'Research', type: 'story', description: 'Compare the reports\n\nAcceptance criteria: Both totals are visible.', spec_paths: ['docs/report.md'],
      spec_tests: [{ feature: 'Report', rule: 'export', example: 'CSV', kind: 'example', status: 'pending' }] });
    const html = await workbench(key);
    expect(html).toContain('Compare the reports');
    expect(html).not.toContain('aria-label="子任务"');
    expect(html).not.toContain('aria-label="属性"');
    expect(html).not.toMatch(/技术细节|交付到|独占工作树|提交 SHA|规格测试 0\/1/);
    expect(html).not.toMatch(/单据上下文|验收证据 ·/);
    expect(html.match(/<header\b.*?<\/header>/s)?.[0]).toContain('aria-label="编辑标题"');
    expect(html.match(/<header\b.*?<\/header>/s)?.[0]).not.toContain('lucide-bookmark');
    expect(html.match(/<header\b.*?<\/header>/s)?.[0]).not.toMatch(/>TKT-\d+</);
    expect(html).not.toMatch(/批准 → Todo|通过 → Done|打回返工|流转状态/);
    expect(html).not.toContain('开始工作会话');
    await api.ticket.transition({ key, to: 'in_progress' });
    expect(await workbench(key)).not.toContain('开始工作会话');
    expect(await workbench(key)).not.toMatch(/未同步|已同步/);
    expect(await workbench(key)).not.toMatch(/批准交付|打回返工|待审核/);

    const task = await api.ticket.create({ title: 'Verify CSV export' });
    await api.ticket.transition({ key: task.key, to: 'in_progress' });
    const review = await workbench(task.key);
    expect(review).not.toMatch(/批准交付|打回返工|重试交付|批准 → Todo|通过 → Done|流转状态/);
  });

  // Source: project Bot owns Epic and Story spec, section 3.2.
  it.each((['backlog', 'in_progress', 'done'] as const).flatMap(status => (['regular', 'compact'] as const).map(layout => [status, layout] as const)))(
    'ST-2 shows a %s Story without a discussion in the %s layout and keeps the one of its task', async (status, layout) => {
      const criterion = { given: '用户已有报告', when: '用户导出报告', then: '系统显示完整合计' };
      const { key } = await api.ticket.create({ title: '导出报告', type: 'story', project: 'sample',
        story_fields: { user_value: '用户可以核对合计', acceptance_criteria: [criterion], notes: '仅限 CSV' } });
      const task = await api.ticket.create({ title: '实现导出', parent: key, project: 'sample', story_ac_ids: ['ac1'] });
      const sha256 = 'ab'.repeat(32);
      TicketBoard.run(dir, false, board => {
        board.comment(key, '历史讨论内容', 'local');
        board.comment(task.key, '执行单讨论内容', 'local');
        board.move(key, 'in_progress', 'local');
        board.addSession(key, { sessionId: 'planned', kind: 'worker', model: 'planner', status: 'completed' }, 'session');
      });
      const file = join(dir, 'tickets', `${key}.json`);
      const record = JSON.parse(await readFile(file, 'utf8'));
      Object.assign(record.story_fields.acceptance_criteria[0], { status: 'passed', checked_by: 'local', evidence: [
        { ticket_key: task.key, kind: 'screenshot', uri: `state://evidence/${task.key}/todo/total.png`, sha256, bytes: 100, captured_at: record.created_at }] });
      await writeFile(file, JSON.stringify({ ...record, status, ...(status === 'done' && { resolution: 'done' }) }));
      const list = vi.spyOn(api.ticket.chat, 'list');

      const html = await workbench(key, layout);
      expect(list).not.toHaveBeenCalled();
      expect(html).not.toMatch(/讨论|<textarea|data-composer|role="tab/);
      for (const text of ['用户可以核对合计', ...Object.values(criterion), '仅限 CSV', `/api/evidence/${task.key}/${sha256}`, 'data-session-id="planned"', '实现导出']) expect(html).toContain(text);
      for (const section of ['会话', '附件', '相关单据']) expect(html).toContain(`aria-label="${section}"`);

      // A task under a Story runs on its own and keeps its discussion.
      const execution = await workbench(task.key, layout);
      expect(list).toHaveBeenCalledWith({ key: task.key });
      expect(execution).toMatch(layout === 'regular' ? /<section aria-label="讨论"/ : /role="tab"[^>]*>讨论/);
      expect(execution).toContain('执行单讨论内容');
      expect(execution).toContain('<textarea');
    });

  it('opens every delivered evidence attachment by digest', async () => {
    const { key } = await api.ticket.create({ title: 'Review charts', project: 'sample', status: 'todo' });
    await api.ticket.transition({ key, to: 'in_progress' });
    const folder = join(dir, 'evidence', key);
    await mkdir(folder, { recursive: true });
    const evidence = ['before', 'after'].map(name => join(folder, `${name}.png`));
    await Promise.all(evidence.map(async (file, index) => writeFile(file, await renderTerminalPng([`Chart ${index}`]))));
    const ticket = await recordTestDelivery(dir, key, evidence);
    const detail = await workbench(key);
    expect(detail).not.toMatch(/验收证据 ·|打回返工|FF-Merge|清理 Worktree/);
    // Source: three-column workbench spec §7.2. The overview and discussion gallery resolve the same delivered files.
    expect(detail).toContain('aria-label="验收条目"');
    const overview = detail.match(/<section[^>]*aria-label="验收条目"[^>]*>(.*?)<\/section>/s)?.[1] ?? '';
    const thread = detail.match(/<section[^>]*aria-label="Thread"[^>]*>(.*?)<\/section>/s)?.[1] ?? '';
    expect(thread).toContain('data-card-thumbnail=""');
    expect(thread).toContain('data-thumbnail-count="2"');
    const delivered = (await api.ticket.chat.list({ key })).messages.find(message => message.cards?.some(card => card.kind === 'evidence'))!;
    const gallery = render(renderPanelContent({ view: 'evidence', generation, card: delivered.cards![0] as Extract<typeof delivered.cards[number], { kind: 'evidence' }> }, api, null));
    for (const [index, artifact] of ticket.meta!.acceptance_evidence.entries()) {
      const url = ticketEvidenceCard(ticket, ticket.meta!.acceptance_evidence).artifacts[index].uri;
      expect(gallery).toContain(`src="${url}?w=1080"`);
      expect(overview.split(`src="${url}?w=320"`)).toHaveLength(2);
      expect(thread.split(`src="${url}?w=320"`)).toHaveLength(index === 0 ? 2 : 1);
      const preview = await resolveWebEvidence(url, () => dir);
      expect(await readFile(preview!.path)).toEqual(await readFile(evidence[index]));
      expect(preview?.isCurrent()).toBe(true);
    }
  });

  it('lists router and working sessions exclusively for the selected ticket and preserves their worktree on rework', async () => {
    const key = await claimedTicket();
    const other = await api.ticket.create({ title: 'Separate report', project: 'sample', status: 'todo' });
    await api.ticket.transition({ key: other.key, to: 'in_progress' });
    const sha = 'ab'.repeat(20);
    TicketBoard.run(dir, false, board => {
      board.addSession(key, { sessionId: 'follow-up', model: 'reviewer' }, 'local');
      board.addSession(other.key, { sessionId: 'separate-session', model: 'reviewer' }, 'local');
      board.handoff(key, sha);
    });
    const html = await workbench(key);
    // Source: thread activity and system timeline redesign spec, sections 5.2 and 6.
    const thread = html.match(/<section aria-label="Thread"[^>]*>(.*?)<\/section>/s)?.[1] ?? '';
    for (const text of ['系统派发了', '编码实施', '执行员 · 运行中 · Pi · Worker', '工作会话 · 运行中 · Pi · Reviewer']) expect(thread).toContain(text);
    expect(thread.match(/aria-label="工作会话 · 运行中"/g)).toHaveLength(1);
    expect(thread).not.toContain('data-card-kind="live-run"');
    expect(thread).not.toMatch(/在 Thread 中回复/);
    const projectOnly = await workbench(other.key);
    expect(projectOnly).not.toContain(sessionId);
    await expect(api.ticket.session.start({ key: other.key, message: 'Start export' })).rejects.toThrow(/worktree/i);
    TicketBoard.run(dir, false, board => board.handOffFailure(key, 'The report needs a decision.'));
    expect((await api.ticket.rework({ key, text: 'Revise the report' })).meta?.worktree_id).toBe('export-tree');
  });

  it('renders streamed messages once, with Markdown and independently collapsed reasoning and trace', async () => {
    const key = await claimedTicket();
    const log = workerEventsCopy(key, todoId, 1);
    await mkdir(dirname(log), { recursive: true });
    const target = { api, generation, ticketKey: key, sessionId };
    const history = transcriptTailQuery(target);
    const readTail = () => cache.fetchQuery({ ...history, staleTime: 0, gcTime: Infinity });
    await cache.fetchQuery({ queryKey: ['workspace', generation, 'ticket', key, 'sessions'], queryFn: () => api.ticket.session.list({ key }) });
    const inspector = () => render(<TicketSessionInspector {...target} />);
    const append = (events: Record<string, unknown>[]) => appendFile(log, events.map(e => JSON.stringify(e) + '\n').join(''));
    await append([{ type: 'agent_end', messages: [{ content: 'hidden envelope' }] }, { type: 'agent_settled' }]);
    await readTail();
    expect(inspector()).toContain('暂无会话消息');
    const user = { role: 'user', content: 'Check the **status**' };
    const thinking = { type: 'thinking', thinking: 'Inspect the checkout' };
    const answer = { role: 'assistant', content: [thinking, { type: 'text', text: 'Read `HEAD`' },
      { type: 'toolCall', id: 'a', name: 'read', arguments: { path: 'HEAD' } }] };
    await append([{ type: 'message_start', message: user }, { type: 'message_end', message: user },
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'Inspect ' } },
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'the checkout' } },
      { type: 'message_update', message: { role: 'assistant', content: [thinking, { type: 'text', text: 'Read ' }] },
        assistantMessageEvent: { type: 'text_delta', delta: 'Read ' } }]);
    const live = await readTail();
    expect(normalizeTranscript(live.events, live.offsets)).toMatchObject([{ role: 'user', text: user.content },
      { role: 'assistant', thoughts: [{ text: thinking.thinking }], text: 'Read ' }]);
    const result = { role: 'toolResult', toolCallId: 'a', toolName: 'read', content: [{ type: 'text', text: 'missing file' }], isError: true };
    await append([{ type: 'message_end', message: answer }, { type: 'tool_execution_start', toolName: 'read', toolCallId: 'a' },
      { type: 'tool_execution_update', toolCallId: 'a', partialResult: { content: 'reading' } },
      { type: 'tool_execution_end', toolCallId: 'a', result, isError: true }, { type: 'message_end', message: result },
      { type: 'turn_end', message: answer, toolResults: [result] }, { type: 'agent_end', messages: [user, answer, result] }]);
    const final = await readTail();
    expect(normalizeTranscript(final.events, final.offsets)[1].steps).toMatchObject([{ id: 'a', name: 'read', input: JSON.stringify({ path: 'HEAD' }, null, 2), output: 'missing file', status: 'error' }]);
    const html = inspector();
    expect(html.match(/data-slot="message"/g)).toHaveLength(2);
    expect(html).toContain('data-streamdown="strong">status</span>');
    expect(html).toMatch(/<code[^>]*>HEAD<\/code>/);
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(1);
    expect(html).toContain('查看 HEAD');
    expect(html).toContain('失败');
    expect(html).not.toMatch(/hidden envelope|Inspect the checkout|missing file|原始事件|agent_end|turn_end/);
  });

  it('reads a live worker log by byte cursor, loads older content and confines continuation to its session', async () => {
    const key = await claimedTicket();
    const other = await api.ticket.create({ title: 'Unrelated work' });
    const log = workerEventsCopy(key, todoId, 1);
    await mkdir(dirname(log), { recursive: true });
    const first = Array.from({ length: 99 }, (_, index) => ({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'thinking', thinking: `比较 ${index}` }] } }));
    const call = { type: 'tool_execution_start', toolName: 'bash', toolCallId: 'check', args: { command: 'git status' } };
    const output = { type: 'tool_execution_end', toolCallId: 'check', result: { content: [{ type: 'text', text: 'working tree clean' }] } };
    const target = { api, generation, ticketKey: key, sessionId };
    const request = { key, sessionId, view: 'transcript' as const };
    const readTail = () => cache.fetchQuery({ ...transcriptTailQuery(target), staleTime: 0, gcTime: Infinity });
    const prefix = first.map(event => JSON.stringify(event) + '\n').join('');
    await writeFile(log, prefix + JSON.stringify(call));
    const start = await readTail();
    expect(start.events).toEqual([{ ...first.at(-1), provisional: true }]);
    expect(start.nextCursor).toBe(Buffer.byteLength(prefix));
    await cache.fetchQuery({ queryKey: ['workspace', generation, 'ticket', key, 'sessions'], queryFn: () => api.ticket.session.list({ key }) });
    const inspector = () => render(<TicketSessionInspector {...target} />);
    expect(inspector()).toContain('比较 98');
    expect(inspector()).not.toMatch(/<textarea|<form|继续此会话/);
    await appendFile(log, '\n');
    const full = await readTail();
    expect(full.events).toEqual([...start.events, call]);
    expect(inspector()).toContain('查看 git 状态');
    expect(inspector()).not.toContain('执行 查看 git 状态');
    const state = fromTail(full);
    await appendFile(log, JSON.stringify(output) + '\n');
    const next = await api.ticket.session.events({ ...request, direction: 'forward', cursor: state.liveCursor });
    const merged = appendLive(state, next, state.liveCursor);
    expect(normalizeTranscript(merged.events, merged.offsets)[0].steps[0]).toMatchObject({ input: expect.stringContaining('git status'), output: 'working tree clean', status: 'done' });
    expect((await api.ticket.session.events({ ...request, direction: 'backward', cursor: start.nextCursor })).atStart).toBe(true);
    await expect(transcriptTailQuery({ ...target, ticketKey: other.key }).queryFn()).rejects.toThrow(/no session/i);
    await expect(api.ticket.session.send({ key: other.key, sessionId, message: 'Continue' })).rejects.toThrow(/no session/i);
    await expect(api.ticket.session.send({ key, sessionId, message: 'Continue' })).rejects.toThrow(/finish/i);
    TicketBoard.run(dir, false, board => board.updateSession(key, { sessionId, status: 'failed' }, 'router'));
    await expect(api.ticket.session.send({ key, sessionId, message: 'Continue' })).rejects.toThrow(/no Pi session ID/i);
  });
});
