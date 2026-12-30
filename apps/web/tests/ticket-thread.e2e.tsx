// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Source: Branch delivery and ticket detail redesign spec D6, BDC_6a. The ticket thread reuses the channel timeline.
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceHash } from '@wrenyard/paths';
import type { BotActivity } from '@wrenyard/protocol/common';
import {
  ChannelStore,
  ChannelTicketBridge,
  PiRuntimeService,
  RpcRouter,
  TicketBoard,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  registerChannelHandlers,
  registerProjectHandlers,
  registerTicketHandlers,
  reviewIntentHash,
  verifyAcceptanceArtifact,
  workerEventsCopy,
  workerFiles,
} from '../../../tests/spec/_web-daemon';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { WorkQueue } from '../src/renderer/pages/board/WorkQueue';
import { groupWork } from '../src/renderer/pages/board/model';
import { setLightboxState } from '../src/renderer/components/lightbox-store';

vi.mock('../src/renderer/lib/web-transport', async importOriginal => ({
  ...await importOriginal<typeof import('../src/renderer/lib/web-transport')>(), apiFetch: vi.fn(),
}));

const { act } = React;
const generation = 7;
const todo = '1234abcd';
const day = 86_400_000;
const base = Date.parse('2026-12-05T02:00:00Z');       // 10:00 on the first day of the fixture
const at = (offset: number) => new Date(base + offset).toISOString();
let workspace: string, checkout: string, rpc: RpcRouter, cache: QueryClient, container: HTMLElement, root: ReturnType<typeof createRoot>;
let service: TicketRouterService, runtime: PiRuntimeService, store: ChannelStore, channel: { id: string; ownerBotId: string };
const errors: unknown[] = [];
const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
const screenshot = join(import.meta.dirname, '../../../docs/images/agents.png');

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'ticket-thread-'));
  vi.stubEnv('WRENYARD_STATE_HOME', workspace);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setLightboxState(null);
  checkout = join(workspace, 'checkout');
  execFileSync('git', ['init', '-qb', 'main', checkout]);
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'feat: add the caption'], { cwd: checkout });
  await mkdir(join(workspace, 'projects', 'sample'), { recursive: true });
  await writeFile(join(workspace, 'projects', 'sample', 'sample.fmproj'), JSON.stringify({
    name: 'sample', description: 'Thread fixture', hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' },
    delivery: { checks: [{ command: 'pnpm test', name: '单元测试' }] },
  }));
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: workspace });
  runtime = new PiRuntimeService({ readConfig });
  store = new ChannelStore({ stateRoot: workspace, workspaceRoot: workspace });
  service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime, new ChannelTicketBridge(workspace, store, error => errors.push(error)));
  rpc = new RpcRouter();
  registerProjectHandlers(rpc, { workspaceRoot: workspace });
  registerTicketHandlers(rpc, service, runtime, readConfig);
  registerChannelHandlers(rpc, store, service.channelBridge!);
  await store.reconcileProjectChannels(['sample']);
  channel = await store.getChannelByRootProject('sample') as unknown as typeof channel;
  cache = new QueryClient();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  closeSidePanel();
});

afterEach(async () => {
  vi.useRealTimers();
  setLightboxState(null);
  await act(() => root.unmount());
  container.remove();
  cache.clear();
  closeSidePanel();
  vi.restoreAllMocks();
  await service.stop();
  await runtime.shutdown();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(workspace, { recursive: true, force: true });
  expect(errors.splice(0)).toEqual([]);
});

function journal(key: string, records: Record<string, unknown>[]) {
  const file = join(workspace, 'ticket-chats', workspaceHash(workspace), `${key}.jsonl`);
  mkdirSync(join(file, '..'), { recursive: true });
  appendFileSync(file, records.map(record => `${JSON.stringify(record)}\n`).join(''));
}
const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const time = (offset: number) => clock.format(new Date(base + day + offset));

async function openTicket(key: string, layout: 'regular' | 'compact' = 'regular') {
  const queryKey = ['workspace', generation, 'ticket', key];
  await cache.fetchQuery({ queryKey, queryFn: () => api.ticket.get({ key }) });
  await cache.fetchQuery({ queryKey: [...queryKey, 'chat'], queryFn: () => api.ticket.chat.list({ key }) });
  await cache.fetchQuery({ queryKey: [...queryKey, 'sessions'], queryFn: () => api.ticket.session.list({ key }) });
  await act(() => root.render(<QueryClientProvider client={cache}><LayoutProvider value={layout}>
    {renderPanelContent({ view: 'ticket', generation, ticketKey: key }, api, null)}
  </LayoutProvider></QueryClientProvider>));
  const panel = container.querySelector('article')!;
  await click(panel.querySelector('[role="tab"][id$="-discussion"]')!);
  return panel;
}
async function click(element: Element) { await act(() => { element.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); }
async function type(field: HTMLTextAreaElement, value: string) {
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** A reviewed ticket whose thread holds two days of speech, a Worker run and system events. Its decision card stays in the channel. */
async function richTicket() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(base);
  const { key } = await api.ticket.create({ title: 'Export the caption', project: 'sample',
    ac: [{ title: 'Caption is visible' }, { title: 'Caption is readable' }],
    spec_tests: [{ feature: 'Export', rule: 'caption', example: 'file exists', kind: 'example', status: 'pending', command: 'true' }] });
  vi.setSystemTime(base + 60_000);
  TicketBoard.run(workspace, false, board => board.claim(key, { todo_id: todo, worktree_id: todo, branch: `wrenyard/${todo}` }));
  vi.setSystemTime(base + 2 * 60_000);
  TicketBoard.run(workspace, false, board => board.addSession(key, { sessionId: `router-${todo}-1`, kind: 'router-worker', model: 'fixture/worker' }, 'router'));
  journal(key, [
    { id: 'ask', role: 'user', text: '请顺便补上**测试**。', createdAt: at(3 * 60_000) },
    { id: 'thanks', role: 'user', text: '谢谢。', createdAt: at(4 * 60_000) },
    { id: 'notice', role: 'system', text: '已更新资料', createdAt: at(5 * 60_000) },
    { id: 'repair', role: 'assistant', text: `Auto-repair 1/3 · failed_spec_tests\n${'3 repair attempts exhausted. detail line\n'.repeat(60)}`, createdAt: at(day + 60_000) },
    { id: 'next-day', role: 'user', text: '新的一天，继续。', createdAt: at(day + 2 * 60_000) },
  ]);
  vi.setSystemTime(base + day + 3 * 60_000);
  const directory = join(workspace, 'evidence', key, todo, 'ac', 'ac1');
  await mkdir(directory, { recursive: true });
  await copyFile(screenshot, join(directory, 'caption.png'));
  const now = new Date(base + day + 3 * 60_000);
  await utimes(join(directory, 'caption.png'), now, now);
  const artifacts = [{ uri: `state://evidence/${key}/${todo}/ac/ac1/caption.png`, ...await verifyAcceptanceArtifact(join(directory, 'caption.png'), join(workspace, 'evidence', key, todo)) }];
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
  TicketBoard.run(workspace, false, board => {
    const candidate = board.handoff(key, sha, artifacts);
    board.recordSpecResults(key, [{ id: candidate.spec_tests[0].id, status: 'passed', evidence: 'exit 0' }]);
    // A verdict that needs a human parks the ticket in review; automation alone keeps it in progress.
    board.recordReview(key, sha, reviewIntentHash(candidate), { whatChanged: 'Added the caption.', whatVerified: 'Ran the command.', decisionNeeded: true, reason: 'Confirm the caption.' }, []);
  });
  vi.setSystemTime(base + day + 4 * 60_000);
  TicketBoard.run(workspace, false, board => board.recordCiRun(key, { seq: 1, phase: 'handoff', commit: sha, started_at: new Date().toISOString(),
    items: [{ source: 'ticket', command: 'true', status: 'passed', exit: 0, duration_ms: 2000, log_uri: 'state://evidence/1.jsonl' }] }));
  vi.setSystemTime(base + day + 4 * 60_000 + 30_000);
  TicketBoard.run(workspace, false, board => board.markAc(key, 'ac2', 'failed', 'The caption is too small.', 'ticket-bot'));
  vi.setSystemTime(base + day + 5 * 60_000);
  TicketBoard.run(workspace, false, board => board.markAc(key, 'ac1', 'failed', 'The caption is cropped.', 'ticket-bot'));
  vi.setSystemTime(base + day + 6 * 60_000);
  TicketBoard.run(workspace, false, board => board.recordCiRun(key, { seq: 2, phase: 'integration', commit: sha, target: `main@${sha.slice(0, 7)}`, started_at: new Date().toISOString(),
    items: [{ source: 'ticket', command: 'true', status: 'passed', exit: 0, duration_ms: 2100, log_uri: 'state://evidence/2.jsonl' },
      { source: 'project', command: 'pnpm test', name: '单元测试', status: 'failed', exit: 1, duration_ms: 424_000, log_uri: 'state://evidence/3.jsonl' }] }));
  vi.setSystemTime(base + day + 7 * 60_000);
  journal(key, [{ id: 'approve', role: 'user', text: '批准。', createdAt: at(day + 7 * 60_000) }]);
  vi.setSystemTime(base + day + 7 * 60_000 + 30_000);
  await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
    card: { kind: 'decision', decisionId: 'caption', ticketKey: key, prompt: '接受这次交付？', options: [{ id: 'rework', label: '退回修改' }, { id: 'accept', label: '接受' }] } });
  return { key, sha };
}

describe('Ticket thread', () => {
  it('reuses the channel grouping, day dividers, cards and compact composer, and folds system events', async () => {
    const { key, sha } = await richTicket();
    vi.setSystemTime(base + day + 8 * 60_000);
    const panel = await openTicket(key);
    const thread = panel.querySelector('[aria-label="Thread"]')!;
    expect(thread.closest('[role="tabpanel"]')).toBeTruthy();
    // Same author within the grouping window continues without a header; a new day gets a divider.
    const rows = Array.from(thread.querySelectorAll('[data-message-id]:not([data-event])'));
    expect(rows.map(row => row.getAttribute('data-message-id'))).toEqual(['ask', 'thanks', 'next-day', 'comment:c1', 'approve']);
    expect(thread.querySelector('[data-message-id="thanks"]')?.getAttribute('data-continued')).toBe('true');
    expect(thread.querySelector('[data-message-id="ask"] strong')?.textContent).toBe('你');
    expect(thread.querySelector('[data-message-id="ask"]')?.textContent).toContain('测试');
    expect(Array.from(thread.querySelectorAll('[role="separator"]'), node => node.getAttribute('aria-label'))).toEqual(['昨天', '今天']);
    expect(thread.querySelector('[data-message-id="comment:c1"] strong')?.textContent).toBe('单据助手');
    expect(thread.querySelector('[data-message-id="comment:c1"]')?.textContent).toContain('BOT');
    expect(thread.querySelector('[data-card-kind="live-run"]')).toBeNull();
    expect(thread.querySelector('[data-card-kind="evidence"]')?.textContent).toContain('1 个附件');
    expect(thread.querySelector('[data-message-id="next-day"]')?.textContent).toContain('新的一天');
    // Midnight separates consecutive events. Four later events fold to the last two.
    const events = () => Array.from(thread.querySelectorAll<HTMLElement>('[data-event][data-message-id]'));
    const titles = () => events().map(node => node.title);
    expect(events().map(node => node.dataset.event)).toEqual(['round', 'notice', 'archived', 'ac', 'ci']);
    expect(titles()).toEqual([expect.stringContaining('状态：待处理 → 进行中'), '已更新资料', '历史自动修复记录（已折叠）', 'AC「Caption is visible」未通过', '合入前 CI 未通过：`pnpm test` 退出 1']);
    expect(events().every(node => node.firstElementChild?.classList.contains('size-[18px]') && node.querySelector('time') && !node.querySelector('pre'))).toBe(true);
    expect(events().filter(node => node.querySelector('button')).map(node => node.dataset.event)).toEqual(['round', 'archived', 'ci']);
    expect(thread.textContent).not.toMatch(/system/);
    const failed = thread.querySelector('[data-event="ci"]')!;
    expect(failed.textContent).toContain('合入前 CI 未通过：`pnpm test` 退出 1');
    expect(failed.querySelector('time')?.textContent).toBe(time(6 * 60_000));
    expect(failed.querySelector('time')?.className).not.toContain('opacity-0');
    expect(failed.querySelector('span.text-destructive')).toBeTruthy();
    expect(thread.textContent).not.toContain('3 repair attempts exhausted');
    const archived = thread.querySelector('[data-event="archived"]')!;
    expect(archived.previousElementSibling?.getAttribute('aria-label')).toBe('今天');
    expect(thread.textContent).not.toContain('在 Thread 中回复');
    // Four consecutive events fold to the last two and expand again.
    const more = Array.from(thread.querySelectorAll('button')).find(button => button.textContent === '展开 2 条系统事件')!;
    await click(more);
    expect(titles()).toEqual([expect.stringContaining('状态：待处理 → 进行中'), '已更新资料', '历史自动修复记录（已折叠）', `提交 ${sha.slice(0, 7)} feat: add the caption`,
      'AC「Caption is readable」未通过', 'AC「Caption is visible」未通过', '合入前 CI 未通过：`pnpm test` 退出 1']);
    await click(Array.from(thread.querySelectorAll('button')).find(button => button.textContent === '收起系统事件')!);
    expect(events()).toHaveLength(5);
    // Source: three-column workbench spec §7.2.
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    const discussionTab = panel.querySelector('[role="tab"][id$="-discussion"]')!;
    for (const attempt of [1, 2]) {
      await click(failed.querySelector('button')!);
      expect(panel.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toMatch(/^测试/);
      const commands = Array.from(panel.querySelectorAll('[aria-label="CI 命令"] details'));
      expect(commands.map(node => node.open)).toEqual([true, false]);
      const summaries = commands.map(row => row.querySelector('summary')!);
      expect(summaries.map(summary => summary.querySelector('code.font-mono')?.textContent)).toEqual(['pnpm test', 'true']);
      expect(summaries.map(summary => summary.querySelector('span.font-mono')?.textContent)).toEqual(['7m 4s', '2.1s']);
      expect(commands[0].querySelectorAll('code')).toHaveLength(1);
      expect(document.activeElement).toBe(summaries[0]);
      expect(scroll.mock.contexts.filter(element => element === commands[0])).toHaveLength(1);
      expect(scroll).toHaveBeenNthCalledWith(attempt, { block: 'start' });
      if (attempt === 1) await click(discussionTab);
    }
    await click(discussionTab);
    // A decision card raised in the project channel stays there; the ticket keeps its decision area above the thread.
    expect((await store.listMessages({ channelId: channel.id })).messages.at(-1)?.cards).toMatchObject([{ kind: 'decision', prompt: '接受这次交付？' }]);
    expect(await api.ticket.get({ key })).toMatchObject({ decisionCard: { card: { decisionId: 'caption' } } });
    expect(thread.querySelector('[data-card-kind="decision"]')).toBeNull();
    expect(panel.querySelector('[aria-label="决策请求"]')?.textContent).toContain('Confirm the caption.');
    // A folded repair record opens its full text beside the ticket.
    await click(archived.querySelector('button')!);
    const record = getSidePanelState();
    expect(record).toMatchObject({ view: 'ticket-record', ticketKey: key, messageId: 'repair' });
    if (record.view !== 'ticket-record') throw new Error('Expected the record view');
    const beside = document.body.appendChild(document.createElement('div'));
    const side = createRoot(beside);
    try {
      await act(() => side.render(<QueryClientProvider client={cache}><LayoutProvider>{renderPanelContent(record, api, null)}</LayoutProvider></QueryClientProvider>));
      expect(beside.textContent).toContain('3 repair attempts exhausted.');
    } finally { await act(() => side.unmount()); beside.remove(); }
  }, 30_000);

  // Source: thread activity and system timeline redesign spec, sections 5.1 and 9.C.
  it('renders each session status on the card below the requesting reply', async () => {
    const { key } = await api.ticket.create({ title: 'Review the export', project: 'sample' });
    await api.ticket.transition({ key, to: 'in_progress' });
    journal(key, [{ id: 'review-reply', role: 'assistant', text: '已安排评审。', createdAt: new Date().toISOString() }]);
    const cases = [
      ['queued', '排队中', 'outline-muted-foreground'], ['running', '运行中', 'bg-success'], ['completed', '已完成', 'text-success'],
      ['failed', '失败', 'bg-destructive'], ['interrupted', '未完成', 'bg-muted-foreground/50'],
    ] as const;
    TicketBoard.run(workspace, false, board => cases.forEach(([status]) => board.addSession(key, {
      sessionId: status, kind: 'reviewer', focus: 'code', status, model: 'fixture/reviewer', origin: { by: 'ticket-bot', turns: ['review'] },
    }, 'session')));
    const panel = await openTicket(key, 'compact');
    const reply = panel.querySelector('[data-message-id="review-reply"]')!;
    for (const [status, label, statusClass] of cases) {
      const card = reply.querySelector<HTMLButtonElement>(`button[aria-label="代码评审 · ${label}"]`)!;
      const mark = card.querySelector('[data-status-dot]')!;
      expect(mark.classList).toContain(statusClass);
      expect(mark.hasAttribute('data-live')).toBe(status === 'running');
      expect(card.className).toContain('min-h-11');
    }
    expect(reply.querySelectorAll('[data-live]')).toHaveLength(1);
    const chatKey = ['workspace', generation, 'ticket', key, 'chat'];
    TicketBoard.run(workspace, false, board => board.updateSession(key, { sessionId: 'running', status: 'completed' }, 'session'));
    await act(() => cache.refetchQueries({ queryKey: chatKey }));
    await act(() => vi.waitFor(() => expect(reply.querySelectorAll('.lucide-check')).toHaveLength(2)));
    expect(reply.querySelector('[data-live]')).toBeNull();
  });

  // Source: thread activity and system timeline redesign spec, sections 6 and 9.C.
  it('marks the second system start as round two and separates the surrounding system events', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(base);
    const { key } = await api.ticket.create({ title: 'Retry export', project: 'sample' });
    for (const attempt of [1, 2]) {
      vi.setSystemTime(base + attempt * 60_000);
      TicketBoard.run(workspace, false, board => {
        if (attempt > 1) board.move(key, 'todo', 'router');
        board.claim(key, { todo_id: todo, worktree_id: todo, branch: `wrenyard/${todo}` });
        board.addSession(key, { sessionId: `router-${todo}-${attempt}`, kind: 'router-worker', model: 'fixture/worker', origin: { by: 'router' } }, 'router');
      });
    }
    journal(key, [90_000, 100_000, 130_000, 140_000].map((offset, index) => ({
      id: `notice-${index}`, role: 'system', text: `自动检查 ${index + 1}`, createdAt: at(offset),
    })));
    const panel = await openTicket(key);
    const timeline = panel.querySelector('[aria-label="讨论串消息"]')!;
    const dividers = [...timeline.querySelectorAll('[role="separator"]')];
    expect(dividers.map(node => node.textContent)).toEqual(['今天']);
    const rounds = [...timeline.querySelectorAll('[data-event="round"]')];
    expect(rounds[0].textContent).toContain('系统派发了');
    expect(rounds[1].textContent).toContain('第 2 轮派发了');
    expect(rounds[1].getAttribute('title')).toContain('状态：待处理 → 进行中');
    const roundButton = rounds[1].querySelector('button[aria-label="编码实施 · 运行中"]')!;
    expect(roundButton.textContent).toContain('Worker');
    expect(roundButton.textContent).not.toContain('Pi · Worker');
    expect(roundButton.querySelector('[data-client-icon="pi"]')?.getAttribute('aria-label')).toBe('Pi');
    expect(roundButton.getAttribute('title')).toContain('Pi · Worker');
    expect(roundButton.className).toContain('rounded-sm');
    expect(roundButton.className).not.toContain('rounded-full');
    expect(timeline.querySelectorAll('[data-event="notice"]')).toHaveLength(4);
    expect(timeline.textContent).not.toContain('展开');
  });

  it('keeps transition lines concise and never merges rework-linked comments with following bot replies', async () => {
    const { key } = await api.ticket.create({ title: 'Rework comment boundary', project: 'sample' });
    const brief = '请去除系统状态行里的重复原因，并保持返工回复标题清晰。';
    vi.setSystemTime(base);
    TicketBoard.run(workspace, false, board => board.claim(key, { todo_id: todo, worktree_id: todo, branch: `wrenyard/${todo}` }));
    vi.setSystemTime(base + 60_000);
    TicketBoard.run(workspace, false, board => board.queueRework(key, brief, 'bot:sample-bot'));
    vi.setSystemTime(base + 60_045);
    TicketBoard.run(workspace, false, board => board.comment(key, '已按照评论要求安排返工。', 'bot:sample-bot'));

    const panel = await openTicket(key);
    const thread = panel.querySelector('[aria-label="Thread"]')!;
    const statusLines = [...thread.querySelectorAll<HTMLElement>('[data-event="status"]')].map(node => node.textContent);
    expect(statusLines.some(line => line?.includes('状态：进行中 → 待处理'))).toBe(true);
    expect(statusLines.some(line => line?.includes(brief))).toBe(false);

    const reworkRow = thread.querySelector<HTMLElement>('[data-message-id="comment:c1"]')!;
    const followUpRow = thread.querySelector<HTMLElement>('[data-message-id="comment:c2"]')!;
    expect(reworkRow.getAttribute('data-continued')).not.toBe('true');
    expect(reworkRow.querySelector('strong')?.textContent).toBe('#sample');
    expect(followUpRow.getAttribute('data-continued')).not.toBe('true');
    expect(followUpRow.querySelector('strong')?.textContent).toBe('#sample');
    expect(followUpRow.textContent).toContain('已按照评论要求安排返工。');
  });

  it('keeps the composer at the bottom and sends on Enter without a Thread reply action', async () => {
    const { key } = await richTicket();
    const panel = await openTicket(key);
    const form = panel.querySelector<HTMLFormElement>('form[data-composer]')!;
    const footer = form.parentElement!;
    const content = panel.querySelector('[aria-label="讨论串消息"]')!.closest('.overflow-y-auto');
    expect(content?.classList).toContain('overscroll-none');
    expect(content?.contains(footer)).toBe(true);
    expect(footer.classList).toContain('sticky');
    expect(footer.classList).toContain('bottom-0');
    expect(footer.classList).not.toContain('border-t');
    expect(footer.textContent).not.toContain('在 Thread 中回复');
    expect(panel.textContent).not.toContain('自动修复中');
    const field = form.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送给单据助手"]')!;
    await type(field, '请再确认一次 **画布**。');
    const send = vi.spyOn(api.ticket, 'comment');
    await act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await act(async () => vi.waitFor(() => expect(send).toHaveBeenCalledWith({ key, body: '请再确认一次 **画布**。' })));
    await act(async () => vi.waitFor(() => expect(field.value).toBe('')));
    await act(async () => vi.waitFor(() => expect(panel.querySelector('[aria-label="Thread"]')?.textContent).toContain('请再确认一次')));
    expect(panel.querySelector('[role="toolbar"][aria-label="消息操作"]')).toBeTruthy();
    const tools = Array.from(panel.querySelectorAll('[aria-label="消息操作"] button'));
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every(node => node.getAttribute('aria-label') === '复制消息')).toBe(true);
  }, 30_000);

  it('uses the channel compact behavior: a long press opens the sheet and hover tools stay hidden', async () => {
    const { key } = await richTicket();
    const panel = await openTicket(key, 'compact');
    const thread = panel.querySelector('[aria-label="Thread"]')!;
    expect(thread.querySelector('[role="toolbar"][aria-label="消息操作"]')).toBeNull();
    expect(thread.querySelector('[aria-label="消息操作"]')).toBeTruthy();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const row = thread.querySelector('[data-message-id="next-day"]')!;
    await act(() => { row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, clientX: 10, clientY: 10 })); });
    await act(() => { vi.advanceTimersByTime(450); });
    const sheet = document.querySelector('[role="dialog"]')!;
    expect(sheet.textContent).toContain('复制消息');
    expect(sheet.textContent).not.toContain('在 Thread 中回复');
    const archived = thread.querySelector('[data-event="archived"]')!;
    expect(archived.className).toContain('min-h-11');
    expect(archived.querySelector('button')).toBeTruthy();
    expect(thread.querySelector('[data-message-id="next-day"]')?.className).toContain('px-0');
  }, 30_000);

  // Source: Independent Bot Harness spec, section 9 (2026-12-11): when an execution stage is already active,
  // only that single status row appears above the composer while the ticket Bot still polls every second,
  // and errors render as a dismissible failure row in the thread.
  it('shows the ticket Bot as typing while working and as a dismissible failure on error', async () => {
    const { key } = await richTicket();
    const chatKey = ['workspace', generation, 'ticket', key, 'chat'];
    const startedAt = new Date(base + day + 8 * 60_000).toISOString();
    vi.setSystemTime(base + day + 8 * 60_000 + 12_000);
    // The daemon reports typing with live action detail until the turn ends.
    let runs: BotActivity[] = [{ botId: 'ticket-bot', status: 'typing', detail: '正在查看单据…', startedAt, updatedAt: startedAt }];
    const read = api.ticket.chat.list;
    const list = vi.spyOn(api.ticket.chat, 'list').mockImplementation(async params => ({ ...await read(params), activeRuns: runs }));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    notifyManager.setScheduler(queueMicrotask);
    const settle = () => act(() => cache.getQueryCache().find({ queryKey: chatKey })?.promise ?? Promise.resolve());
    try {
      const panel = await openTicket(key);
      await settle();
      const thread = panel.querySelector('[aria-label="Thread"]')!;
      const form = panel.querySelector('[data-composer]')!;
      const footer = form.parentElement!;
      const status = form.previousElementSibling!;
      expect(footer.querySelectorAll('[role="status"]')).toHaveLength(1);
      expect(status.getAttribute('data-event')).toBe('live');
      expect(status.getAttribute('aria-live')).toBe('polite');
      expect(status.textContent).toContain('执行员正在执行');
      expect(panel.querySelector('[data-bot-activity]')).toBeNull();
      expect(thread.querySelector('[data-bot-activity]')).toBeNull();
      const reads = () => list.mock.calls.length;
      // A typing turn still polls every second while keeping the single live execution stage row above the composer.
      runs = [{ botId: 'ticket-bot', status: 'typing', detail: '正在阅读文档…', startedAt, updatedAt: new Date(base + day + 8 * 60_000 + 12_500).toISOString() }];
      const working = reads();
      await act(async () => { vi.advanceTimersByTime(999); });
      expect(reads()).toBe(working);
      await act(async () => { vi.advanceTimersByTime(1); });
      await settle();
      expect(reads()).toBe(working + 1);
      expect(footer.querySelectorAll('[role="status"]')).toHaveLength(1);
      expect(form.previousElementSibling?.getAttribute('data-event')).toBe('live');
      expect(panel.querySelector('[data-bot-activity]')).toBeNull();
      // Legacy peers without detail also keep the single status row cleanly.
      runs = [{ botId: 'ticket-bot', status: 'typing', startedAt, updatedAt: new Date(base + day + 8 * 60_000 + 12_800).toISOString() }];
      await act(() => cache.refetchQueries({ queryKey: chatKey }));
      await settle();
      expect(footer.querySelectorAll('[role="status"]')).toHaveLength(1);
      expect(form.previousElementSibling?.getAttribute('data-event')).toBe('live');
      expect(panel.querySelector('[data-bot-activity]')).toBeNull();
      // A failed turn shows a dismissible alert in the thread without fast polling.
      runs = [{ botId: 'ticket-bot', status: 'failed', error: '模型不可用', startedAt, updatedAt: new Date(base + day + 8 * 60_000 + 13_000).toISOString() }];
      await act(() => cache.refetchQueries({ queryKey: chatKey }));
      await settle();
      expect(footer.querySelectorAll('[role="status"]')).toHaveLength(1);
      expect(footer.querySelector('[data-bot-activity]')).toBeNull();
      const failedRow = thread.querySelector<HTMLElement>('ol > li[data-bot-activity="ticket-bot"]')!;
      expect(failedRow.querySelector('[role="alert"]')?.textContent).toBe('回复失败：模型不可用');
      const failedReads = reads();
      await act(async () => { vi.advanceTimersByTime(1999); });
      expect(reads()).toBe(failedReads);
      await act(async () => { vi.advanceTimersByTime(1); });
      await settle();
      expect(reads()).toBe(failedReads + 1);
      await act(() => failedRow.querySelector<HTMLButtonElement>('button[aria-label="关闭 单据助手 的失败提示"]')!.click());
      expect(thread.querySelector('[data-bot-activity]')).toBeNull();
      // The turn ends: no bot activity row remains.
      runs = [];
      await act(() => cache.refetchQueries({ queryKey: chatKey }));
      await settle();
      expect(footer.querySelectorAll('[role="status"]')).toHaveLength(1);
      expect(panel.querySelector('[data-bot-activity]')).toBeNull();
    } finally { vi.useRealTimers(); notifyManager.setScheduler(defaultScheduler); }
  }, 30_000);

  // Source: three-column workbench spec §4.2.
  it('shows the gate failure beside a ticket that is still in progress', async () => {
    const { key } = await richTicket();
    const row = (await api.ticket.list({})).find(ticket => ticket.key === key)!;
    const tickets = [{ ...row, decisionCard: undefined, needsHumanDecision: false, sessions: [], status: 'in_progress' as const, meta: { ...row.meta!, last_failure: { code: 'failed_spec_tests', detail: 'x' } } }];
    const html = renderToStaticMarkup(<QueryClientProvider client={cache}><LayoutProvider>
      <WorkQueue tickets={tickets} work={groupWork(tickets)} generation={generation} />
    </LayoutProvider></QueryClientProvider>);
    expect(html).toContain('工作中（1）');
    expect(html).toContain('门禁未通过');
    expect(html).toContain('aria-label="工作中"');
  });
});

describe('Unified session view', () => {
  // Source: unified durable session view spec, section 2.
  it('shows a Worker continued across runs as one Session, without an interruption notice, and opens its one transcript from the thread', async () => {
    const { key } = await api.ticket.create({ title: 'Resume the caption', project: 'sample' });
    TicketBoard.run(workspace, false, board => board.claim(key, { todo_id: todo, worktree_id: todo, branch: `wrenyard/${todo}` }));
    // The records the Router wrote before one attempt kept one session, each beside its own run's log.
    TicketBoard.run(workspace, false, board => {
      board.addSession(key, { sessionId: `router-${todo}-1`, kind: 'router-worker', model: 'fixture/worker', status: 'interrupted' }, 'router');
      board.addSession(key, { sessionId: `router-${todo}-1-r1`, kind: 'router-worker', model: 'fixture/worker' }, 'router');
      board.addSession(key, { sessionId: 'reviewer-1', kind: 'reviewer', model: 'fixture/reviewer', focus: 'code', status: 'completed' }, 'router');
    });
    const answer = (text: string) => `${JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } })}\n`;
    const first = workerEventsCopy(key, todo, 1);
    mkdirSync(join(first, '..'), { recursive: true });
    appendFileSync(first, answer('The first run stopped at the cutover.'));
    appendFileSync(workerEventsCopy(key, todo, 1, 1), answer('The caption export continues.'));
    // A continuation is on record through its run's result, never through its log alone.
    writeFileSync(workerFiles(key, todo, 1, 1).result_file, JSON.stringify({ run_id: `router-${todo}-1-r1` }));
    const panel = await openTicket(key);
    expect(panel.querySelector('[role="tab"][id$="-sessions"]')?.textContent).toBe('会话2');
    expect(panel.textContent).not.toMatch(/已中断|守护进程|Pi 会话运行中/);
    const run = panel.querySelector('[aria-label="执行员返工 · 运行中"]')!;
    expect(run.getAttribute('title')).toContain('执行员返工 · 运行中 · Pi · Worker · ');
    // Source: thread activity and system timeline redesign spec, sections 5.1 and 9.C.
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    await click(run);
    expect(panel.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('会话2');
    const row = panel.querySelector(`[data-session-id="router-${todo}-1"]`)!;
    expect(row.getAttribute('data-highlighted')).toBe('true');
    expect(panel.querySelectorAll('[aria-label="会话记录"] > li')).toHaveLength(2);
    expect(row.querySelector('[data-session-running]')).toBeTruthy();
    expect(row.textContent).toContain('编码实施');
    expect(row.textContent).toContain('执行员');
    expect(run.textContent).toContain('执行员返工');
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest', behavior: 'instant' });
    expect(getSidePanelState()).toMatchObject({ view: 'transcript', ticketKey: key, sessionId: `router-${todo}-1` });
    const target = { view: 'transcript', generation, ticketKey: key, sessionId: `router-${todo}-1` } as const;
    await act(() => root.render(<QueryClientProvider client={cache}><LayoutProvider>{renderPanelContent(target, api, null)}</LayoutProvider></QueryClientProvider>));
    await act(async () => vi.waitFor(() => expect(container.querySelector('[role="log"]')?.textContent).toContain('The caption export continues.')));
    const transcript = container.querySelector('[aria-label="Transcript"]')!;
    expect(transcript.textContent).toContain('The first run stopped at the cutover.');
    expect(transcript.querySelector('header')?.textContent).toContain('运行中');
    expect(transcript.textContent).not.toMatch(/已中断|守护进程/);
  }, 30_000);
});
